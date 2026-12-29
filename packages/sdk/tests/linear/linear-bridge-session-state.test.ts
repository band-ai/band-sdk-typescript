import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { BandClient } from "@band-ai/rest-client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { FernRestAdapter } from "../../src/client/rest/FernRestAdapter";
import {
  createLinearWebhookHandler,
  createSqliteSessionRoomStore,
  StaleSessionGuard,
  type LinearBandBridgeConfig,
  type SessionRoomRecord,
} from "../../src/linear";
import { activityPeer, json, type ActivityRequest } from "../support/fakes/band/activityPeer";
import { CallHolds } from "../support/utils/callHolds";
import { listenOnLoopback } from "../support/utils/loopback";
import { RecordLog } from "../support/utils/recordLog";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { SKIP_WITHOUT_NODE_SQLITE } from "./nodeSqlite";

const ISSUE = "issue-1";
const SECRET = "linear_webhook_secret";
const HOST = "linear-host";
const PAST_STALE_THRESHOLD_MS = 26 * 60_000;
const UNASSIGNED = "[Linear]: Issue unassigned from agent.";

interface Refusal { status: number; message: string; writesOnly?: boolean }
interface RoomEvent { roomId: string; content: string }

const FORBIDDEN: Refusal = { status: 403, message: "Forbidden" };
const NOT_FOUND: Refusal = { status: 404, message: "Not found" };
const STOPPED: Refusal = { status: 403, message: "Agent execution is stopped in this room", writesOnly: true };
const INVALID: Refusal = { status: 422, message: "Unprocessable" };

/** Band's agent API over HTTP, as far as the bridge uses it. `roomRefusals` answers every request about a room, as a dead one would. */
async function fakeBand() {
  const events: RoomEvent[] = [];
  const roomRefusals = new Map<string, Refusal>();
  const holds = new CallHolds<[endpoint: string, roomId?: string]>();
  const state = {
    rooms: 0,
    participants: [{ id: "host", handle: HOST, name: HOST, type: "Agent" }],
    identityRefusal: undefined as Refusal | undefined,
    addPeerRefusal: undefined as Refusal | undefined,
  };

  const page = (data: unknown[]) => ({ data, metadata: { page: 1, page_size: 100, total_count: data.length, total_pages: 1 } });
  const refuse = (response: ActivityRequest["response"], { status, message }: Refusal) =>
    json(response, { error: { code: "refused", message } }, status);

  const peer = await activityPeer(async ({ request, response, body }) => {
    const path = new URL(request.url!, "http://band.test").pathname;
    const endpoint = path.split("/").at(-1)!;
    const roomId = /\/chats\/([^/]+)\//.exec(path)?.[1];
    await holds.pass(endpoint, roomId);

    const refusal = roomRefusals.get(roomId ?? "")
      ?? (endpoint === "me" ? state.identityRefusal : undefined)
      ?? (endpoint === "participants" && request.method === "POST" ? state.addPeerRefusal : undefined);
    if (refusal && !(refusal.writesOnly && request.method === "GET")) return refuse(response, refusal);

    switch (endpoint) {
      case "events":
        events.push({ roomId: roomId!, content: (body.event as { content: string }).content });
        return json(response, { data: { id: randomUUID() } });
      case "chats":
        state.rooms += 1;
        return json(response, { data: { id: `room-${state.rooms}` } });
      case "participants":
        return json(response, { data: state.participants });
      default:
        return json(response, page([{ id: "host", handle: HOST, name: HOST }]));
    }
  });
  onTestFinished(() => peer[Symbol.asyncDispose]());

  const rest = new FernRestAdapter(new BandClient({ apiKey: "test-key", baseUrl: peer.origin }));
  return { rest, events, roomRefusals, holds, state };
}

/** The real webhook handler and SQLite store, between a fake Linear and {@link fakeBand}. */
async function startBridge(configOverrides: Partial<LinearBandBridgeConfig> = {}) {
  const band = await fakeBand();
  const store = createSqliteSessionRoomStore(`${tmpRoot()}/sessions.sqlite`);
  onTestFinished(() => store.close?.());

  const issueLookups = new RecordLog<string>();
  const getByIssueId = store.getByIssueId.bind(store);
  store.getByIssueId = async (issueId) => {
    issueLookups.record(issueId);
    return await getByIssueId(issueId);
  };

  const activities: string[] = [];
  const activityHolds = new CallHolds<[body: string]>();
  const links = new Map<string, string>();
  const linkHolds = new CallHolds<[roomId: string]>();
  const logs = new RecordLog<string>();
  const log = (message: string) => logs.record(message);
  const linearClient = {
    createAgentActivity: async ({ content }: { content: { body: string } }) => {
      await activityHolds.pass(content.body);
      activities.push(content.body);
      return { success: true };
    },
    agentSessionUpdateExternalUrl: async (sessionId: string, { externalUrls }: { externalUrls: Array<{ url: string }> }) => {
      const roomId = externalUrls[0]!.url.split("/").at(-1)!;
      await linkHolds.pass(roomId);
      links.set(sessionId, roomId);
      return { success: true };
    },
    issue: async () => ({ id: ISSUE, delegateId: "someone" }),
  } as never;

  const handler = createLinearWebhookHandler({
    config: {
      linearAccessToken: "lin_api_test",
      linearWebhookSecret: SECRET,
      hostAgentHandle: HOST,
      recoveredRoomRetryBaseDelayMs: 0,
      ...configOverrides,
    },
    deps: { bandRest: band.rest, linearClient, store, logger: { debug: log, info: log, warn: log, error: log } },
  });
  const server = createServer((request, response) => void handler(request, response));
  const url = await listenOnLoopback(server);
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const deliver = async (payload: { webhookTimestamp: number }): Promise<number> => {
    const body = JSON.stringify(payload);
    const response = await fetch(url, {
      method: "POST",
      body,
      headers: {
        "linear-signature": createHmac("sha256", SECRET).update(body).digest("hex"),
        "linear-timestamp": String(payload.webhookTimestamp),
      },
    });
    return response.status;
  };
  return {
    band,
    store,
    linearClient,
    issueLookups,
    activityHolds,
    links,
    linkHolds,
    logs,
    deliver,
    resumed: () => activities.filter((body) => body.startsWith("Resuming session")).length,
  };
}

function envelope() {
  return {
    appUserId: "app-user",
    createdAt: new Date().toISOString(),
    oauthClientId: "oauth-client",
    organizationId: "org-1",
    webhookId: "webhook-1",
    webhookTimestamp: Date.now(),
  };
}

function sessionEvent(action: "created" | "updated" | "prompted" | "canceled", sessionId: string, response?: string) {
  const now = new Date().toISOString();
  return {
    ...envelope(),
    type: "AgentSessionEvent",
    action,
    agentSession: {
      id: sessionId,
      issueId: ISSUE,
      status: "active",
      type: "issue",
      appUserId: "app-user",
      createdAt: now,
      updatedAt: now,
      organizationId: "org-1",
      issue: { id: ISSUE, title: "Investigate bug", identifier: "INT-1", teamId: "team-1", url: "https://linear.test/INT-1" },
    },
    ...(response ? { agentActivity: { id: randomUUID(), content: { type: "prompt", body: response } } } : {}),
  };
}

function unassigned() {
  return {
    ...envelope(),
    type: "AppUserNotification",
    action: "issueUnassignedFromYou",
    notification: {
      __typename: "IssueUnassignedFromYouNotificationWebhookPayload",
      id: randomUUID(),
      issueId: ISSUE,
      actorId: "user-1",
      userId: "app-user",
    },
  };
}

function storedSession(sessionId: string, overrides: Partial<SessionRoomRecord> = {}): SessionRoomRecord {
  const now = new Date().toISOString();
  return { linearSessionId: sessionId, linearIssueId: ISSUE, bandRoomId: "room-saved", status: "active", createdAt: now, updatedAt: now, ...overrides };
}

const tasksIn = (events: RoomEvent[]) => events.filter(({ content }) => !content.startsWith(UNASSIGNED));

function useControlledDate(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
}

function advanceDate(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

afterEach(() => {
  vi.useRealTimers();
});

describe.skipIf(SKIP_WITHOUT_NODE_SQLITE)("Linear bridge session state over webhooks", () => {
  describe("a reused room that refuses the task", () => {
    it.each([FORBIDDEN, NOT_FOUND])("moves the session to a fresh room on $status", async (refusal) => {
      const { band, store, deliver } = await startBridge();
      await deliver(sessionEvent("created", "session-1"));
      band.roomRefusals.set("room-1", refusal);

      expect(await deliver(sessionEvent("created", "session-2"))).toBe(200);

      expect(band.events.map(({ roomId }) => roomId)).toEqual(["room-1", "room-2"]);
      expect(await store.getBySessionId("session-2")).toMatchObject({ bandRoomId: "room-2", status: "active" });
    });

    it("keeps the room when Band has stopped the agent in it", async () => {
      const { band, store, deliver } = await startBridge();
      await deliver(sessionEvent("created", "session-1"));
      band.roomRefusals.set("room-1", STOPPED);

      expect(await deliver(sessionEvent("created", "session-2"))).toBe(500);

      expect(band.state.rooms).toBe(1);
      expect(await store.getBySessionId("session-2")).toMatchObject({ bandRoomId: "room-1", status: "errored" });
    });

    it("remembers the fresh room when that one fails too", async () => {
      const { band, store, deliver } = await startBridge();
      await deliver(sessionEvent("created", "session-1"));
      band.roomRefusals.set("room-1", FORBIDDEN).set("room-2", INVALID);

      expect(await deliver(sessionEvent("created", "session-2"))).toBe(500);

      expect(await store.getBySessionId("session-2")).toMatchObject({ bandRoomId: "room-2", status: "errored" });
    });

    it("keeps the room when only adding the host agent to it is refused", async () => {
      const { band, deliver } = await startBridge();
      band.state.participants = [];
      band.state.addPeerRefusal = FORBIDDEN;

      expect(await deliver(sessionEvent("created", "session-1"))).toBe(500);

      expect(band.state.rooms).toBe(1);
    });

    it("moves two sessions at once to the same fresh room", async () => {
      useControlledDate();
      const { band, store, deliver, logs } = await startBridge();
      await deliver(sessionEvent("created", "session-1"));
      const posts = [2, 3].map((n) => ({ sessionId: `session-${n}`, held: band.holds.hold((endpoint) => endpoint === "events") }));
      const created = [];
      for (const { sessionId, held } of posts) {
        created.push(deliver(sessionEvent("created", sessionId)));
        await held.sending;
      }
      band.roomRefusals.set("room-1", FORBIDDEN);
      advanceDate(1_000);
      const recoveries = () => logs.entries.filter((entry) => entry.endsWith("recovering_with_fresh_room")).length;

      const roomCreation = band.holds.hold((endpoint) => endpoint === "chats");
      posts[0]!.held.release();
      await roomCreation.sending;
      posts[1]!.held.release();
      await logs.until(() => recoveries() === 2);
      roomCreation.release();
      expect(await Promise.all(created)).toEqual([200, 200]);

      expect(band.state.rooms).toBe(2);
      expect(await store.getBySessionId("session-2")).toMatchObject({ bandRoomId: "room-2" });
      expect(await store.getBySessionId("session-3")).toMatchObject({ bandRoomId: "room-2" });
    });

    it("joins the room a sibling moved to, though its own record or another in the dead room is newer", async () => {
      useControlledDate();
      const { band, store, deliver } = await startBridge();
      await deliver(sessionEvent("created", "session-1"));
      await deliver(sessionEvent("created", "session-2"));
      band.roomRefusals.set("room-1", FORBIDDEN);
      advanceDate(PAST_STALE_THRESHOLD_MS);
      await deliver(sessionEvent("updated", "session-1"));
      advanceDate(1_000);
      await store.upsert(storedSession("session-2", { bandRoomId: "room-1" }));

      await deliver(sessionEvent("created", "session-3"));
      advanceDate(PAST_STALE_THRESHOLD_MS);
      await deliver(sessionEvent("updated", "session-2"));

      expect(band.state.rooms).toBe(2);
      expect(await store.getBySessionId("session-3")).toMatchObject({ bandRoomId: "room-2" });
      expect(await store.getBySessionId("session-2")).toMatchObject({ bandRoomId: "room-2" });
    });

    it.each(["created", "updated"] as const)("links Linear to the fresh room on %s", async (action) => {
      const { band, store, deliver, links } = await startBridge();
      await store.upsert(storedSession("session-1"));
      band.roomRefusals.set("room-saved", FORBIDDEN);

      await deliver(sessionEvent(action, "session-1"));

      expect(links.get("session-1")).toBe("room-1");
    });

    it("keeps the link to the fresh room when the first link update is slow", async () => {
      const { band, store, deliver, links, linkHolds } = await startBridge();
      await store.upsert(storedSession("session-1"));
      band.roomRefusals.set("room-saved", FORBIDDEN);
      const firstLink = linkHolds.hold((roomId) => roomId === "room-saved");
      const freshPost = band.holds.hold((endpoint, roomId) => endpoint === "events" && roomId === "room-1");
      const created = deliver(sessionEvent("created", "session-1"));
      await freshPost.sending;
      firstLink.release();
      freshPost.release();
      await created;

      expect(links.get("session-1")).toBe("room-1");
    });

    it.each([
      { moment: "before the fresh room is created", endpoint: "events", rooms: 0 },
      { moment: "while the fresh room is created", endpoint: "chats", rooms: 1 },
    ])("drops the task when the session is canceled $moment", async ({ endpoint, rooms }) => {
      const { band, store, deliver } = await startBridge();
      await store.upsert(storedSession("session-1"));
      const held = band.holds.hold((candidate) => candidate === endpoint);
      if (endpoint === "chats") band.roomRefusals.set("room-saved", FORBIDDEN);
      const created = deliver(sessionEvent("created", "session-1"));
      await held.sending;
      band.roomRefusals.set("room-saved", FORBIDDEN);
      await deliver(sessionEvent("canceled", "session-1"));
      held.release();

      expect(await created).toBe(200);
      expect(band.state.rooms).toBe(rooms);
      expect(band.events).toEqual([]);
      expect(await store.getBySessionId("session-1")).toMatchObject({ status: "canceled" });
    });
  });

  it("stores each of two sessions created at once on an issue, in one shared room", async () => {
    const { band, store, deliver, issueLookups } = await startBridge();
    const roomCreation = band.holds.hold((endpoint) => endpoint === "chats");
    const first = deliver(sessionEvent("created", "session-1"));
    await roomCreation.sending;
    const lookupsBefore = issueLookups.entries.length;
    const second = deliver(sessionEvent("created", "session-2"));
    // The second session's last step before it waits for the room.
    await issueLookups.until(() => issueLookups.entries.length > lookupsBefore);
    roomCreation.release();
    expect(await Promise.all([first, second])).toEqual([200, 200]);

    expect(band.state.rooms).toBe(1);
    expect(await store.getBySessionId("session-1")).toMatchObject({ bandRoomId: "room-1", status: "active" });
    expect(await store.getBySessionId("session-2")).toMatchObject({ bandRoomId: "room-1", status: "active" });

    await deliver(sessionEvent("prompted", "session-2", "answer for session 2"));
    expect(band.events.at(-1)).toEqual({ roomId: "room-1", content: "[Linear User Response]: answer for session 2" });
  });

  describe("an issue unassigned while its session is being created", () => {
    it("never sends the task, even on redelivery, until a new event picks the session up", async () => {
      useControlledDate();
      const { band, store, deliver } = await startBridge();
      const setup = band.holds.hold((endpoint) => endpoint === "participants");
      const event = sessionEvent("created", "session-1");
      const created = deliver(event);
      await setup.sending;
      await deliver(unassigned());
      setup.release();

      expect(await created).toBe(200);
      expect(await deliver(event)).toBe(200);
      expect(tasksIn(band.events)).toEqual([]);
      expect(await store.getBySessionId("session-1")).toMatchObject({ status: "canceled" });

      advanceDate(1_000);
      await deliver(sessionEvent("created", "session-1"));
      expect(tasksIn(band.events)).toHaveLength(1);
      expect(await store.getBySessionId("session-1")).toMatchObject({ status: "active" });
    });

    it.each([
      { outcome: "is accepted", refusal: undefined, status: 200 },
      { outcome: "fails", refusal: INVALID, status: 500 },
    ])("stays canceled when the task already being sent $outcome", async ({ refusal, status }) => {
      const { band, store, deliver } = await startBridge();
      const task = band.holds.hold((endpoint) => endpoint === "events");
      const created = deliver(sessionEvent("created", "session-1"));
      await task.sending;
      await deliver(unassigned());
      if (refusal) band.roomRefusals.set("room-1", refusal);
      task.release();

      expect(await created).toBe(status);
      expect(await store.getBySessionId("session-1")).toMatchObject({ status: "canceled" });
    });
  });

  it("stays canceled when unassigned again while a new event reactivates it", async () => {
    const { band, store, deliver } = await startBridge();
    await store.upsert(storedSession("session-1", { status: "canceled" }));
    const setup = band.holds.hold((endpoint) => endpoint === "participants");
    const created = deliver(sessionEvent("created", "session-1"));
    await setup.sending;
    await deliver(unassigned());
    setup.release();
    await created;

    expect(tasksIn(band.events)).toEqual([]);
    expect(await store.getBySessionId("session-1")).toMatchObject({ status: "canceled" });
  });

  it.each(["completed", "errored"] as const)("can be unassigned while a new event restarts a %s session", async (status) => {
    const { band, store, deliver } = await startBridge();
    await store.upsert(storedSession("session-1", { status }));
    const setup = band.holds.hold((endpoint) => endpoint === "participants");
    const created = deliver(sessionEvent("created", "session-1"));
    await setup.sending;
    await deliver(unassigned());
    setup.release();
    await created;

    expect(tasksIn(band.events)).toEqual([]);
    expect(await store.getBySessionId("session-1")).toMatchObject({ status: "canceled" });
  });

  describe("an issue unassigned with several sessions", () => {
    const EARLIER = new Date(0).toISOString();

    async function startWithSessions() {
      const bridge = await startBridge();
      await bridge.store.upsert(storedSession("session-1", { bandRoomId: "room-a" }));
      await bridge.store.upsert(storedSession("session-2", { bandRoomId: "room-a", status: "waiting" }));
      await bridge.store.upsert(storedSession("session-3", { bandRoomId: "room-b" }));
      await bridge.store.upsert(storedSession("session-4", { bandRoomId: "room-c", status: "completed", updatedAt: EARLIER }));
      await bridge.store.upsert(storedSession("other-issue", { linearIssueId: "issue-2" }));
      const statuses = async () => Promise.all(["session-1", "session-2", "session-3", "session-4", "other-issue"]
        .map(async (id) => (await bridge.store.getBySessionId(id))?.status));
      return { ...bridge, statuses };
    }

    it.each([
      { ability: "can", lists: true },
      { ability: "cannot", lists: false },
    ])("cancels each open one and tells each room once, with a store that $ability list sessions", async ({ lists }) => {
      const { band, store, deliver, statuses } = await startWithSessions();
      if (!lists) store.listActiveSessions = undefined;

      await deliver(unassigned());

      expect(await statuses()).toEqual(["canceled", "canceled", "canceled", "completed", "active"]);
      expect(band.events.map(({ roomId }) => roomId).sort()).toEqual(["room-a", "room-b"]);
    });

    it("still cancels the others when one room cannot be told", async () => {
      const { band, deliver, statuses } = await startWithSessions();
      band.roomRefusals.set("room-a", NOT_FOUND);

      await deliver(unassigned());

      expect(await statuses()).toEqual(["active", "waiting", "canceled", "completed", "active"]);
    });

    it("finishes when the store keeps returning the session it was told to cancel", async () => {
      const { band, store, deliver } = await startWithSessions();
      store.listActiveSessions = undefined;
      store.markCanceled = async () => {};

      expect(await deliver(unassigned())).toBe(200);
      expect(band.events).toHaveLength(1);
    });
  });

  describe("a session idle past the stale threshold", () => {
    it("is resumed once for two replies in a row", async () => {
      useControlledDate();
      const { store, deliver, resumed } = await startBridge();
      await deliver(sessionEvent("created", "session-1"));
      advanceDate(PAST_STALE_THRESHOLD_MS);
      const resumedAt = new Date().toISOString();

      await deliver(sessionEvent("prompted", "session-1", "one"));
      advanceDate(5_000);
      await deliver(sessionEvent("prompted", "session-1", "two"));

      expect(resumed()).toBe(1);
      expect(await store.getBySessionId("session-1")).toMatchObject({ status: "waiting", lastLinearActivityAt: resumedAt });
    });

    it("is resumed once when the update that resumed it fails", async () => {
      useControlledDate();
      const { band, store, deliver, resumed } = await startBridge({ hostAgentHandle: undefined });
      band.state.identityRefusal = FORBIDDEN;
      await store.upsert(storedSession("session-1", { lastLinearActivityAt: new Date().toISOString() }));
      advanceDate(PAST_STALE_THRESHOLD_MS);

      expect(await deliver(sessionEvent("updated", "session-1"))).toBe(500);
      advanceDate(5_000);
      expect(await deliver(sessionEvent("updated", "session-1"))).toBe(500);

      expect(resumed()).toBe(1);
    });

    it.each(["prompted", "updated"] as const)("stays canceled when unassigned while a %s event resumes it", async (action) => {
      useControlledDate();
      const { band, store, deliver, activityHolds } = await startBridge();
      await deliver(sessionEvent("created", "session-1"));
      advanceDate(PAST_STALE_THRESHOLD_MS);
      const resuming = activityHolds.hold((body) => body.startsWith("Resuming session"));
      const resumed = deliver(sessionEvent(action, "session-1", "one"));
      await resuming.sending;
      await deliver(unassigned());
      resuming.release();

      expect(await resumed).toBe(200);
      expect(band.state.rooms).toBe(1);
      expect(tasksIn(band.events)).toHaveLength(1);
      expect(await store.getBySessionId("session-1")).toMatchObject({ status: "canceled" });
    });

    it("stays canceled when unassigned during a keepalive", async () => {
      useControlledDate();
      const { store, deliver, linearClient, activityHolds } = await startBridge();
      await deliver(sessionEvent("created", "session-1"));
      advanceDate(PAST_STALE_THRESHOLD_MS);
      const keepalive = activityHolds.hold((body) => body.startsWith("Still working"));
      const tick = new StaleSessionGuard({ store, linearClient }).tick();
      await keepalive.sending;
      await deliver(unassigned());
      keepalive.release();
      await tick;

      expect(await store.getBySessionId("session-1")).toMatchObject({ status: "canceled" });
    });
  });

  it("reactivates a canceled session when the user replies in it", async () => {
    const { store, deliver } = await startBridge();
    await store.upsert(storedSession("session-1", { status: "canceled" }));

    await deliver(sessionEvent("prompted", "session-1", "carry on"));

    expect(await store.getBySessionId("session-1")).toMatchObject({ status: "waiting" });
  });
});
