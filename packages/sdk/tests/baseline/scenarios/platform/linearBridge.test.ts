/**
 * The Linear bridge against real Band rooms, with a stand-in for Linear: the
 * webhook payloads are built here, and Linear's API accepts every call.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createLinearBridgeRuntime,
  createSqliteSessionRoomStore,
  handleAgentSessionEvent,
  type HandleAgentSessionEventInput,
} from "../../../../src/linear";
import { hasStatusCode, HTTP_FORBIDDEN, HTTP_NOT_FOUND } from "../../../../src/core/errors";
import { LIVE_EVENT_TIMEOUT_MS } from "../../../integration/support/liveHarness";
import { tmpRoot } from "../../../support/utils/tempWorkspace";
import { Agents, type AgentIdentity } from "../../toolkit/agents";
import { history, MESSAGE_TYPE } from "../../toolkit/observeMessages";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms, type CreatedRoom } from "../../toolkit/rooms";

const SCENARIO = scenarioId(CATEGORY.platform, "linearBridge");

type Payload = HandleAgentSessionEventInput["payload"];
type LinearClient = HandleAgentSessionEventInput["deps"]["linearClient"];

/** Linear's API: accepts every call and offers no workflow states to move the issue to. */
const linearClient = {
  createAgentActivity: async () => ({ success: true }),
  agentSessionUpdateExternalUrl: async () => ({ success: true }),
  issue: async () => ({ id: "issue", delegateId: null }),
  workflowStates: async () => ({ nodes: [] }),
  updateIssue: async () => ({ success: true }),
} as unknown as LinearClient;

/** Band deletes a room in the background. */
const DELETION_WAIT = { interval: 500, timeout: LIVE_EVENT_TIMEOUT_MS };

function event(action: string, sessionId: string, issueId: string): Payload {
  const at = new Date();
  return {
    action, type: "AgentSessionEvent", appUserId: "app-user", createdAt: at, oauthClientId: "oauth-client",
    organizationId: "org", webhookId: "webhook", webhookTimestamp: at.getTime(), promptContext: `Handle ${sessionId}`,
    agentSession: {
      id: sessionId, issueId, status: "active", type: "issue", appUserId: "app-user", organizationId: "org",
      createdAt: at.toISOString(), updatedAt: at.toISOString(),
      issue: {
        id: issueId, title: "Investigate a bug", identifier: "INT-1", teamId: "team",
        team: { id: "team", key: "INT", name: "Integrations" }, url: "https://linear.app/example/issue/INT-1",
      },
    },
  };
}

/** The bridge running as `host`, for one issue. */
function bridgeFor(host: AgentIdentity) {
  // The rooms the bridge creates belong to this test, so they are deleted with it.
  const rooms = new Map<string, CreatedRoom>();
  const bandRest = Object.assign(Object.create(host.rest) as typeof host.rest, {
    createChat: async () => {
      const room = await Rooms.createAs(host);
      rooms.set(room.id, room);
      return room;
    },
  });
  const issueId = `issue-${randomUUID()}`;
  const store = createSqliteSessionRoomStore(join(tmpRoot(), "sessions.db"));
  const runtime = createLinearBridgeRuntime();
  return {
    send: (action: string, sessionId: string) => handleAgentSessionEvent({
      payload: event(action, sessionId, issueId),
      config: { linearAccessToken: "unused", linearWebhookSecret: "unused", roomStrategy: "issue" },
      deps: { bandRest, linearClient, store },
    }, { runtime }),
    session: async (sessionId: string) => {
      const record = await store.getBySessionId(sessionId);
      if (!record) throw new Error(`the bridge stored no session ${sessionId}`);
      return record;
    },
    deleteRoom: async (roomId: string) => { await rooms.get(roomId)?.[Symbol.asyncDispose](); },
    [Symbol.asyncDispose]: async () => { await store.close?.(); },
  };
}

/** The Linear sessions and actions the room was told about, oldest first. */
async function toldIn(roomId: string): Promise<unknown[]> {
  return (await history({ id: roomId }, MESSAGE_TYPE.Task))
    .map(({ metadata }) => [metadata.linear_session_id, metadata.linear_event_action]);
}

/** Whether Band still lets the host into the room; any other failure is worth asking again. */
async function isRefused(host: AgentIdentity, roomId: string): Promise<boolean> {
  try {
    await host.rest.listChatParticipants(roomId);
    return false;
  } catch (error) {
    return hasStatusCode(error, HTTP_NOT_FOUND) || hasStatusCode(error, HTTP_FORBIDDEN);
  }
}

describe(SCENARIO, () => {
  it("shares one room between sessions, replaces a deleted room, and cancels only the canceled session", async () => {
    await using host = await Agents.provision(SCENARIO, "host");
    await using bridge = bridgeFor(host);

    await Promise.all([bridge.send("created", "first"), bridge.send("created", "second")]);
    const { bandRoomId: shared } = await bridge.session("first");
    expect((await bridge.session("second")).bandRoomId).toBe(shared);
    expect(await toldIn(shared)).toEqual(expect.arrayContaining([["first", "created"], ["second", "created"]]));

    await bridge.deleteRoom(shared);
    await expect.poll(() => isRefused(host, shared), DELETION_WAIT).toBe(true);
    await Promise.all([bridge.send("updated", "first"), bridge.send("updated", "second")]);
    const { bandRoomId: replacement } = await bridge.session("first");
    expect(replacement).not.toBe(shared);
    expect((await bridge.session("second")).bandRoomId).toBe(replacement);
    expect(await toldIn(replacement)).toEqual(expect.arrayContaining([["first", "updated"], ["second", "updated"]]));

    await bridge.send("canceled", "first");
    expect(await bridge.session("first")).toMatchObject({ status: "canceled", bandRoomId: replacement });
    expect(await bridge.session("second")).toMatchObject({ status: "active", bandRoomId: replacement });
    expect((await toldIn(replacement)).at(-1)).toEqual(["first", "canceled"]);
  });
});
