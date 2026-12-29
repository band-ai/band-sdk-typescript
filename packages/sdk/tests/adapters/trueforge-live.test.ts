/**
 * Opt-in check against real TrueForge servers: two replicas on one database,
 * their real agent loop and MCP client, and a scripted model instead of a paid
 * one. The offline flows run against a fake; this proves what the fake assumes.
 *
 * Skipped unless `BAND_TRUEFORGE_LIVE_URLS` names both replicas, comma
 * separated. They must reach this machine at `BAND_TRUEFORGE_LIVE_HOST`
 * (default `host.docker.internal`), and be disposable: the check writes
 * connectors, agents and sessions, and kills the first replica when
 * `BAND_TRUEFORGE_LIVE_CONTAINER` names its Docker container.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import { pipeline } from "node:stream";

import { TrueForge, type TrueForgeApi } from "@truefoundry/trueforge-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { TrueForgeAdapter, type TrueForgeAdapterOptions } from "../../src/adapters/trueforge";
import { createDeferred } from "../../src/core/deferred";
import { AGENT_ID, BandPlatform, person, type RecordingRestApi } from "../support/fakes/band/bandPlatform";
import { freePort, listenOnLoopback } from "../support/utils/loopback";
import { ScriptedModel, textOf } from "../support/fakes/agents/scriptedModel";

const URLS = (process.env.BAND_TRUEFORGE_LIVE_URLS ?? "").split(",").filter(Boolean);
const HOST = process.env.BAND_TRUEFORGE_LIVE_HOST ?? "host.docker.internal";
const CONTAINER = process.env.BAND_TRUEFORGE_LIVE_CONTAINER;
const OWNER = "owner";
const PEOPLE = [OWNER, "guest", "helper"].map(person);
const SAY = "band_send_message";
const ADD = "band_add_participant";
const TEST_TIMEOUT_MS = 30_000;

describe.skipIf(URLS.length < 2)("TrueForge, live on two replicas", { concurrent: true, timeout: TEST_TIMEOUT_MS }, () => {
  const [first, second] = URLS as [string, string];
  const run = randomUUID().slice(0, 8);
  const secret = randomUUID();
  let model: ScriptedModel;
  let agents = 0;

  beforeAll(async () => {
    model = await ScriptedModel.start();
    await client(first).settings.modelProviders.createOrUpdate({
      manifest: [{
        type: "custom", name: `scripted-${run}`, baseUrl: `http://${HOST}:${model.port}/v1`, auth: { apiKey: "unused" },
        models: [{ name: "scripted", modelId: "scripted", properties: {} }],
      }],
    });
  });

  afterAll(async () => {
    await model?.[Symbol.asyncDispose]();
  });

  interface SavedAgent {
    readonly name: string;
    readonly mcpPort: number;
  }

  /** A saved agent whose connector is this Band agent's own endpoint, so tests can run side by side. */
  async function savedAgent(requireApprovalForTools: string[] = []): Promise<SavedAgent> {
    const name = `band-${run}-${++agents}`;
    const mcpPort = await freePort();
    await client(first).settings.mcpServers.createOrUpdate({
      manifest: {
        type: "remote", name, description: "Band", url: `http://${HOST}:${mcpPort}/mcp`,
        auth: { type: "header", headers: { Authorization: `Bearer ${secret}` } },
      },
    });
    await client(first).agents.create({
      name, description: "Live check",
      manifest: {
        model: { type: "fixed", name: `scripted-${run}/scripted` },
        instructions: "Follow the script.",
        mcpServers: [{ name, preload: true, requireApprovalForTools }],
      },
    });
    return { name, mcpPort };
  }

  async function bandAgent({ name, mcpPort }: SavedAgent, options: Partial<TrueForgeAdapterOptions> = {}, rest?: RecordingRestApi) {
    const adapter = new TrueForgeAdapter({ baseUrl: first, agent: name, bandAgentId: AGENT_ID, mcp: { connector: name, authToken: secret, port: mcpPort }, ...options });
    const platform = await BandPlatform.start(adapter, PEOPLE, rest);
    // Only the owner, so the agent can invite the others.
    const room = await platform.room(`room-${name}`, [person(OWNER)]);
    return { platform, room, [Symbol.asyncDispose]: () => platform[Symbol.asyncDispose]() };
  }

  const client = (url: string) => new TrueForge({ baseUrl: url });

  async function sessionOf(roomId: string): Promise<TrueForgeApi.Session> {
    for await (const session of await client(second).sessions.list({ metadata: { band_room_id: roomId } })) return session;
    throw new Error(`No session for ${roomId}`);
  }

  async function lastTurn(roomId: string): Promise<TrueForgeApi.Turn> {
    const { id, lastTurnDetails } = await sessionOf(roomId);
    return (await client(second).sessions.getTurn(id, lastTurnDetails!.id)).data;
  }

  /** How each of the room's turns ended, oldest first. */
  async function turnStates(roomId: string): Promise<string[]> {
    const states: string[] = [];
    let turn: TrueForgeApi.Turn | null = await lastTurn(roomId);
    while (turn) {
      states.unshift(turn.state.status);
      turn = turn.previousTurnId === null ? null : (await client(second).sessions.getTurn(turn.sessionId, turn.previousTurnId)).data;
    }
    return states;
  }

  /** Answers the open approval of the room's turn through the other replica, as its owner would in the UI. */
  async function decide(roomId: string, approval: TrueForgeApi.ApprovalDecision): Promise<void> {
    const turn = await lastTurn(roomId);
    for await (const event of await client(second).sessions.listTurnEvents(turn.sessionId, turn.id)) {
      if (event.type !== "tool.approval_required") continue;
      const events = event.toolCalls.map(({ id }) => ({ type: "user.tool_approval" as const, threadId: event.threadId, toolCallId: id, approval }));
      await client(second).sessions.createTurnEvents(turn.sessionId, turn.id, { events });
      return;
    }
    throw new Error("Nothing waits for approval");
  }

  it("replies through Band's own tool, once, and keeps the room's session for the next message", async () => {
    await using live = await bandAgent(await savedAgent());
    const { room } = live;
    model.on("greet", (_request, step) => step === 0 ? { call: SAY, args: { room_id: room.id, content: "Hello from the tool", mentions: [OWNER] } } : { say: "closing words" });
    model.on("recall", ({ messages }) => ({ say: `I saw ${messages.filter((message) => message.role === "user" && textOf(message).includes("greet")).length} greeting` }));

    expect(await room.sayAndSettle(OWNER, "please greet")).toMatchObject({ outcome: "processed", messages: [{ content: "Hello from the tool" }] });
    expect(await room.sayAndSettle(OWNER, "please recall")).toMatchObject({ outcome: "processed", messages: [{ content: "I saw 1 greeting" }] });
  });

  it("keeps two rooms' turns apart, even when one asks for the other's room", async () => {
    await using live = await bandAgent(await savedAgent());
    const { room, platform } = live;
    const other = await platform.room(`${room.id}-other`);
    const bothRunning = createDeferred<void>();
    model.on("private", async (_request, step) => {
      if (step === 0) await bothRunning.promise;
      return step === 0 ? { call: SAY, args: { room_id: room.id, content: "for this room", mentions: [OWNER] } } : { say: "closing words" };
    });
    model.on("intrude", ({ messages }, step) => {
      bothRunning.resolve();
      return step === 0 ? { call: SAY, args: { room_id: room.id, content: "from outside", mentions: [OWNER] } } : { say: `refused: ${/error|not|no /i.test(textOf(messages.at(-1)))}` };
    });

    const [own, intruding] = await Promise.all([room.sayAndSettle(OWNER, "private"), other.sayAndSettle(OWNER, "intrude")]);
    expect(own.messages.map(({ content }) => content)).toEqual(["for this room"]);
    expect(intruding.messages.map(({ content }) => content)).toEqual(["refused: true"]);
  });

  it.each([
    { decision: { status: "allow" } as const, added: ["helper"] },
    { decision: { status: "deny", reason: "not now" } as const, added: [] },
  ])("waits for an approval given through the other replica: $decision.status", async ({ decision, added }) => {
    await using live = await bandAgent(await savedAgent([ADD]));
    const { room, platform } = live;
    model.on(`invite-${decision.status}`, (_request, step) => step === 0 ? { call: ADD, args: { room_id: room.id, name: "helper" } } : { say: "all done" });

    const id = await room.say(OWNER, `invite-${decision.status}`);
    await room.nextMessage(({ content }) => content.includes(`approval of ${ADD}`));
    await decide(room.id, decision);

    expect(await room.outcome(id)).toBe("processed");
    expect(platform.rest.added.entries.map(({ participantId }) => participantId)).toEqual(added);
    expect(room.messages.at(-1)?.content).toBe("all done");
  });

  it("cancels a running turn on interrupt, and its late tool call does nothing", async () => {
    await using live = await bandAgent(await savedAgent());
    const { room, platform } = live;
    const thinking = createDeferred<void>();
    const answer = createDeferred<void>();
    model.on("interrupted", async () => {
      thinking.resolve();
      await answer.promise;
      return { call: SAY, args: { room_id: room.id, content: "too late", mentions: [OWNER] } };
    });
    model.on("next-one", () => ({ say: "back" }));

    const id = await room.say(OWNER, "interrupted");
    await thinking.promise;
    platform.control("interrupt", room.id);
    expect(await room.outcome(id)).toBe("processed");
    expect(await room.exchange(OWNER, "next-one")).toEqual(["back"]);
    const { sessionId, previousTurnId } = await lastTurn(room.id);
    expect((await client(second).sessions.getTurn(sessionId, previousTurnId!)).data.state.status).toBe("cancelled");
    answer.resolve();

    expect(room.messages.map(({ content }) => content)).toEqual(["back"]);
  });

  it("cancels a paused turn nobody answers, through whichever replica holds it", async () => {
    await using live = await bandAgent(await savedAgent([ADD]), { pauseTimeoutMs: 1_000 });
    const { room } = live;
    model.on("unanswered", () => ({ call: ADD, args: { room_id: room.id, name: "helper" } }));

    expect((await room.sayAndSettle(OWNER, "unanswered")).outcome).toBe("failed");
    expect(room.failures.at(-1)?.content).toContain("Nobody answered");
    expect((await lastTurn(room.id)).state.status).toBe("cancelled");
  });

  it("picks a running turn up again after Band restarts, and replies once", async () => {
    const agent = await savedAgent();
    const thinking = createDeferred<void>();
    const answer = createDeferred<void>();
    model.on("restarted", async ({ messages }) => {
      thinking.resolve();
      await answer.promise;
      const result = textOf(messages.at(-1));
      // Until the new process has found the turn again, its calls are refused; the model tries again.
      const isServed = messages.at(-1)?.role === "tool" && !/Forbidden|ECONNREFUSED/.test(result);
      return isServed ? { say: "closing words" } : { call: SAY, args: { room_id: `room-${agent.name}`, content: "the answer", mentions: [OWNER] } };
    });
    const before = await bandAgent(agent);
    const id = await before.room.say(OWNER, "restarted");
    await thinking.promise;
    await before.platform.stop(0);

    await using after = await bandAgent(agent, {}, before.platform.rest);
    answer.resolve();
    expect(await after.room.outcome(id)).toBe("processed");
    expect(after.room.messages.map(({ content }) => content)).toEqual(["the answer"]);
    expect((await lastTurn(after.room.id)).previousTurnId, "a second turn ran for the same message").toBeNull();
  });

  it("carries one conversation through an approval, a Band restart and an interrupt, doing each thing once", async ({ onTestFinished }) => {
    const agent = await savedAgent([ADD]);
    const thinking = createDeferred<void>();
    const never = createDeferred<void>();
    onTestFinished(() => never.resolve());
    const roomId = `room-${agent.name}`;
    model.on("bring-in", ({ messages }, step) => {
      if (step === 0) return { call: ADD, args: { room_id: roomId, name: "helper" } };
      if (step === 1) return { call: SAY, args: { room_id: roomId, content: `invited: ${!/error|Forbidden/i.test(textOf(messages.at(-1)))}`, mentions: [OWNER] } };
      return { say: "closing words" };
    });
    model.on("ponder", async () => {
      thinking.resolve();
      await never.promise;
      return { say: "too late" };
    });
    model.on("summarize", ({ messages }) => ({ say: `asked: ${["bring-in", "ponder", "summarize"].filter((word) => messages.some((message) => message.role === "user" && textOf(message).includes(word))).join(", ")}` }));

    const before = await bandAgent(agent);
    const invited = await before.room.say(OWNER, "bring-in the helper");
    await before.room.nextMessage(({ content }) => content.includes(`approval of ${ADD}`));
    await before.platform.stop(0);

    await using after = await bandAgent(agent, {}, before.platform.rest);
    const { room, platform } = after;
    await room.nextMessage(({ content }) => content.includes(`approval of ${ADD}`));
    await decide(room.id, { status: "allow" });
    expect(await room.outcome(invited)).toBe("processed");

    const pondered = await room.say(OWNER, "ponder this");
    await thinking.promise;
    platform.control("interrupt", room.id);
    expect(await room.outcome(pondered)).toBe("processed");

    expect(await room.exchange(OWNER, "summarize please")).toEqual(["asked: bring-in, ponder, summarize"]);
    expect(room.messages.map(({ content }) => content).filter((content) => !content.includes("Paused"))).toEqual(["invited: true", "asked: bring-in, ponder, summarize"]);
    expect(platform.rest.added.entries.map(({ participantId }) => participantId)).toEqual(["helper"]);
    expect(await turnStates(room.id), "one session holds one turn per message").toEqual(["done", "cancelled", "done"]);
  });

  // Apart from the rest, whose replica it would take away.
  describe.skipIf(!CONTAINER)("when a replica dies", { concurrent: false }, () => {
    let service: ReplicaService;

    beforeAll(async () => {
      service = await ReplicaService.start([first, second]);
    });

    afterEach(async () => {
      execFileSync("docker", ["start", CONTAINER!]);
      await reachable(first);
    });

    afterAll(() => service?.close());

    it("finishes a turn paused there once it is approved on the other", async () => {
      await using live = await bandAgent(await savedAgent([ADD]), { baseUrl: service.url });
      const { room, platform } = live;
      model.on("orphan-paused", (_request, step) => step === 0 ? { call: ADD, args: { room_id: room.id, name: "helper" } } : { say: "all done" });

      const id = await room.say(OWNER, "orphan-paused");
      await room.nextMessage(({ content }) => content.includes(`approval of ${ADD}`));
      execFileSync("docker", ["kill", CONTAINER!]);
      await decide(room.id, { status: "allow" });

      expect(await room.outcome(id)).toBe("processed");
      expect(platform.rest.added.entries).toHaveLength(1);
      expect(room.messages.at(-1)?.content).toBe("all done");
    });

    it("reports a turn that was running there instead of running it twice, and serves the next message", async () => {
      await using live = await bandAgent(await savedAgent(), { baseUrl: service.url, idleTimeoutMs: 3_000 });
      const { room } = live;
      const thinking = createDeferred<void>();
      model.on("orphan-running", async () => {
        thinking.resolve();
        await new Promise<never>(() => undefined);
        return { say: "never" };
      });
      model.on("after-crash", () => ({ say: "back" }));

      const id = await room.say(OWNER, "orphan-running");
      await thinking.promise;
      execFileSync("docker", ["kill", CONTAINER!]);

      expect(await room.outcome(id)).toBe("failed");
      expect(room.failures.at(-1)?.content).toContain("stopped making progress");
      expect(await room.exchange(OWNER, "after-crash")).toEqual(["back"]);
    });
  });
});

/** One address in front of the replicas, as a Kubernetes Service is: each connection goes to the first that accepts it. */
class ReplicaService {
  private readonly sockets = new Set<Socket>();
  private constructor(private readonly server: Server, public readonly url: string) {}

  public static async start(urls: readonly string[]): Promise<ReplicaService> {
    const server = createServer((client) => {
      service.track(client);
      void (async () => {
        for (const url of urls) {
          if (!(await fetch(`${url}/healthz`).then(({ ok }) => ok, () => false))) continue;
          const upstream = service.track(connect(Number(new URL(url).port), "127.0.0.1"));
          pipeline(client, upstream, client, () => undefined);
          return;
        }
        client.destroy();
      })();
    });
    const service = new ReplicaService(server, await listenOnLoopback(server));
    return service;
  }

  private track(socket: Socket): Socket {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket)).on("error", () => socket.destroy());
    return socket;
  }

  public close(): void {
    this.sockets.forEach((socket) => socket.destroy());
    this.server.close();
  }
}

async function reachable(url: string): Promise<void> {
  await vi.waitFor(async () => expect((await fetch(`${url}/healthz`)).ok).toBe(true), { timeout: 50_000, interval: 250 });
}
