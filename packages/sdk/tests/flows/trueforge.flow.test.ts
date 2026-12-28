/**
 * TrueForge in a Band room, end to end: people talk in the room through the
 * real platform runtime, the adapter's real SDK client talks to a TrueForge
 * server on a local port, and that server's agent calls the adapter's real MCP
 * endpoint. Each flow asserts what the room saw and which turns TrueForge ran.
 */
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { TrueForgeAdapter, type TrueForgeAdapterOptions } from "../../src/adapters/trueforge";
import { NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { createDeferred } from "../../src/core/deferred";
import { ValidationError } from "../../src/core/errors";
import { MISSING_REPLY, type ReportedFailure } from "../testUtils";
import { ACT_TOOL, CLOSING_TEXT, contractRows, NO_REPLY_ARGS, TOOL_REPLY, type TurnScript } from "../turnOutcomeContract";
import { AGENT_ID, BandPlatform, person, type Outcome, type RecordingRestApi } from "./support/bandPlatform";
import { FakeTrueForgeServer, type AgentScript, type FakeTurn } from "./support/fakeTrueForgeServer";

const OWNER = "owner";
const PEOPLE = [OWNER, "guest"].map(person);
const ROOM = { room_id: "room-1" };
const SECRET = "connector-secret";
const PAUSE_TIMEOUT_MS = 10 * 60_000;
const IDLE_TIMEOUT_MS = 2 * 60_000;

const send = (turn: FakeTurn, content: string) => turn.callTool(SEND_MESSAGE_TOOL_NAME, { ...ROOM, content, mentions: [OWNER] });
const says = (text: string): AgentScript => (turn) => turn.finish(text);
const invite: AgentScript = async (turn) => {
  const result = await turn.callTool(ACT_TOOL, { ...ROOM, name: "guest" }, { approval: true });
  turn.finish(result === "denied" ? "I was not allowed to." : "Invited.");
};

interface RoomOptions extends Partial<TrueForgeAdapterOptions> {
  rest?: RecordingRestApi;
}

/** A TrueForge-backed agent on the platform, in room-1. Pass an earlier one's `rest` to restart it. */
async function trueForgeRoom(server: FakeTrueForgeServer, { rest, ...options }: RoomOptions = {}) {
  const port = server.connector.url ? Number(new URL(server.connector.url).port) : await freePort();
  server.connector = { name: "band", url: `http://127.0.0.1:${port}/mcp`, authToken: SECRET };
  const adapter = new TrueForgeAdapter({
    baseUrl: server.url, agent: "implementer", bandAgentId: AGENT_ID, mcp: { authToken: SECRET, port },
    pauseTimeoutMs: PAUSE_TIMEOUT_MS, idleTimeoutMs: IDLE_TIMEOUT_MS, ...options,
  });
  const platform = await BandPlatform.start(adapter, PEOPLE, rest);
  // The guest is left out, for the agent to invite.
  const room = await platform.room(ROOM.room_id, [person(OWNER)]);
  const texts = () => room.messages.map(({ content }) => content);
  return {
    platform,
    room,
    texts,
    /** The process dies with its turn unfinished. */
    crash: () => platform.stop(0),
    [Symbol.asyncDispose]: () => platform[Symbol.asyncDispose](),
  };
}

async function startServer(): Promise<FakeTrueForgeServer> {
  const server = await FakeTrueForgeServer.start();
  onTestFinished(() => server[Symbol.asyncDispose]());
  return server;
}

async function freePort(): Promise<number> {
  const probe = await FakeTrueForgeServer.start();
  const { port } = new URL(probe.url);
  await probe[Symbol.asyncDispose]();
  return Number(port);
}

/** Moves the adapter's deadlines; sockets and `node:timers/promises` keep real time. */
function controlClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
}

describe("TrueForge turn outcome", () => {
  const SCRIPTS: Record<TurnScript, AgentScript> = {
    decline: async (turn) => {
      await turn.callTool(NO_REPLY_TOOL_NAME, { ...ROOM, ...NO_REPLY_ARGS });
      turn.finish(CLOSING_TEXT);
    },
    toolReply: async (turn) => {
      await send(turn, TOOL_REPLY);
      turn.finish(CLOSING_TEXT);
    },
    act: async (turn) => {
      await turn.callTool(ACT_TOOL, { ...ROOM, name: "guest" });
      turn.finish();
    },
    finalText: says(CLOSING_TEXT),
    nothing: (turn) => turn.finish(),
  };

  it.each(contractRows<{ posted: string[]; failures: ReportedFailure[]; outcome: Outcome }>({
    decline: { posted: [], failures: [], outcome: "processed" },
    toolReply: { posted: [TOOL_REPLY], failures: [], outcome: "processed" },
    act: { posted: [], failures: [], outcome: "processed" },
    finalText: { posted: [CLOSING_TEXT], failures: [], outcome: "processed" },
    nothing: { posted: [], failures: [MISSING_REPLY], outcome: "failed" },
  }))("settles a `$script` turn as $outcome", async ({ script, posted, failures, outcome }) => {
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    server.onTurn(SCRIPTS[script]);

    expect((await live.room.sayAndSettle(OWNER, "Go")).outcome).toBe(outcome);
    expect(live.texts()).toEqual(posted);
    expect(live.room.failures).toEqual(failures);
  });

  it("reports a turn TrueForge failed", async () => {
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    server.onTurn(async (turn) => {
      await turn.callTool("band_get_participants", ROOM);
      turn.fail("model unavailable");
    });

    expect((await live.room.sayAndSettle(OWNER, "Go")).outcome).toBe("failed");
    expect(live.room.failures).toEqual([{ content: expect.stringContaining("model unavailable") as string, provider: "trueforge" }]);
  });
});

describe("TrueForge sessions", () => {
  it("keeps one session per room, and shows a new one what was said before", async () => {
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    const other = await live.platform.room("room-2");
    live.platform.rest.remember(other.id, {
      id: "msg-earlier", content: "The build is red", message_type: "text", metadata: {}, sender_id: "guest", sender_type: "User", sender_name: "guest",
      inserted_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    server.onTurn(says("One."), says("Two."), says("Other."));

    await live.room.exchange(OWNER, "First");
    await live.room.exchange(OWNER, "Second");
    await other.exchange(OWNER, "What happened?");

    expect(server.sessions.map(({ metadata, turns }) => [metadata.band_room_id, turns.length])).toContainEqual(["room-1", 2]);
    const inOther = server.sessions.filter(({ metadata }) => metadata.band_room_id === "room-2");
    expect(inOther).toHaveLength(1);
    expect(inOther[0]!.turns.map(({ input }) => input).join("\n")).toContain("The build is red");
  });

  it("finds the room's session again after a restart", async () => {
    const server = await startServer();
    server.onTurn(says("One."), says("Two."));
    const before = await trueForgeRoom(server);
    await before.room.exchange(OWNER, "First");
    await before.platform.stop();
    await using after = await trueForgeRoom(server, { rest: before.platform.rest });

    expect(await after.room.exchange(OWNER, "Second")).toEqual(["Two."]);
    expect(server.sessions).toHaveLength(1);
    expect(server.started.entries[1]!.input, "the session already holds the history").not.toContain("First");
  });

  it("uses none of several sessions for one room, and names them", async () => {
    const server = await startServer();
    server.onTurn(says("One."));
    await using live = await trueForgeRoom(server);
    await live.room.exchange(OWNER, "First");
    server.sessions.push(Object.assign(Object.create(Object.getPrototypeOf(server.sessions[0]!) as object), server.sessions[0], { id: "session_twin", turns: [] }) as (typeof server.sessions)[0]);

    expect((await live.room.sayAndSettle(OWNER, "Second")).outcome).toBe("failed");
    expect(live.room.failures.at(-1)?.content).toMatch(/session_twin/);
    expect(server.started.entries).toHaveLength(1);
  });

  it("does not create a second session when the first creation's response was lost", async () => {
    const server = await startServer();
    server.lostResponses.add("createSession");
    server.onTurn(says("Found it."));
    await using live = await trueForgeRoom(server);

    expect((await live.room.sayAndSettle(OWNER, "First")).outcome).toBe("failed");
    expect(await live.room.exchange(OWNER, "Second")).toEqual(["Found it."]);
    expect(server.sessions).toHaveLength(1);
  });

  it("leaves a turn a person started in the session alone", async () => {
    const server = await startServer();
    server.onTurn(says("One."));
    await using live = await trueForgeRoom(server);
    await live.room.exchange(OWNER, "First");
    const { FakeTurn: Turn } = await import("./support/fakeTrueForgeServer");
    const session = server.sessions[0]!;
    const foreign = new Turn(server, session, "typed in TrueForge", session.latest!.id, {});
    session.turns.push(foreign);

    expect((await live.room.sayAndSettle(OWNER, "Second")).outcome).toBe("failed");
    expect(live.room.failures.at(-1)?.content).toContain("Band did not start");
    expect(foreign.state.status).toBe("running");
  });

  it("asks for a fresh login token on every request", async () => {
    const server = await startServer();
    let asked = 0;
    server.onTurn(says("One."));
    await using live = await trueForgeRoom(server, { token: () => `token-${++asked}` });
    await live.room.exchange(OWNER, "First");

    const sent = server.requests.entries.map(({ headers }) => headers.authorization);
    expect(sent.length).toBeGreaterThan(2);
    expect(new Set(sent).size).toBe(sent.length);
  });
});

describe("a TrueForge turn runs and replies once", () => {
  it("when the response to its creation is lost", async () => {
    const server = await startServer();
    server.lostResponses.add("createTurn");
    server.onTurn(says("Done."));
    await using live = await trueForgeRoom(server);

    expect(await live.room.exchange(OWNER, "Go")).toEqual(["Done."]);
    expect(server.started.entries).toHaveLength(1);
  });

  it("when its creation may or may not have happened", async () => {
    const server = await startServer();
    server.hold("createTurn", { error: new Error("bad gateway") }).release();
    await using live = await trueForgeRoom(server);

    expect((await live.room.sayAndSettle(OWNER, "Go")).outcome).toBe("failed");
    expect(live.room.failures.at(-1)?.content).toContain("not sent again");
    expect(server.requests.entries.filter(({ route }) => route === "createTurn")).toHaveLength(1);
  });

  it("when TrueForge first could not reach Band to start it", async () => {
    const server = await startServer();
    server.onTurn((turn) => turn.fail("connect ECONNREFUSED"), says("Reached you."));
    await using live = await trueForgeRoom(server);

    expect(await live.room.exchange(OWNER, "Go")).toEqual(["Reached you."]);
    expect(live.room.failures).toEqual([]);
    expect(server.started.entries).toHaveLength(2);
  });

  it("when its event stream keeps dropping", async () => {
    const server = await startServer();
    server.onTurn(async (turn) => {
      for (const watchers of [1, 2]) {
        await turn.watchers.until(() => turn.watchers.entries.length === watchers);
        turn.dropStreams();
      }
      turn.finish("Still here.");
    });
    await using live = await trueForgeRoom(server);

    expect(await live.room.exchange(OWNER, "Go")).toEqual(["Still here."]);
  });

  /** Runs `script` until it says so, kills Band, lets the turn end, and starts Band again. */
  async function acrossCrash(run: (turn: FakeTurn) => Promise<void> | void, end: (turn: FakeTurn) => void) {
    const server = await startServer();
    const ready = createDeferred<void>();
    server.onTurn(async (turn) => {
      await run(turn);
      ready.resolve();
    });
    const before = await trueForgeRoom(server);
    const id = await before.room.say(OWNER, "Go");
    await ready.promise;
    await before.crash();
    end(server.started.entries[0]!);
    const after = await trueForgeRoom(server, { rest: before.platform.rest });
    const outcome = await after.room.outcome(id);
    return { server, after, outcome, [Symbol.asyncDispose]: () => after[Symbol.asyncDispose]() };
  }

  it("when Band restarts and the turn ended meanwhile", async () => {
    await using run = await acrossCrash(() => undefined, (turn) => turn.finish("Finished alone."));
    expect(run.outcome).toBe("processed");
    expect(run.after.texts()).toEqual(["Finished alone."]);
    expect(run.server.started.entries).toHaveLength(1);
  });

  it.each(["Here you go.", "@owner here you go.", "Here you go, @owner: both fixed."])("when Band restarts after the agent had already replied `%s`", async (reply) => {
    await using run = await acrossCrash(async (turn) => void (await send(turn, reply)), (turn) => turn.finish("Closing words."));
    expect(run.outcome).toBe("processed");
    expect(run.after.texts()).toEqual([reply]);
    expect(run.server.started.entries).toHaveLength(1);
  });

  it("when Band restarts and the turn had declined to reply", async () => {
    await using run = await acrossCrash(async (turn) => void (await turn.callTool(NO_REPLY_TOOL_NAME, { ...ROOM, ...NO_REPLY_ARGS })), (turn) => turn.finish("Nothing to add."));
    expect(run.outcome).toBe("processed");
    expect(run.after.texts()).toEqual([]);
  });

  it("and is not run again when it failed while Band was away", async () => {
    await using run = await acrossCrash(async (turn) => void (await turn.callTool("band_get_participants", ROOM)), (turn) => turn.fail("out of memory"));
    expect(run.outcome).toBe("failed");
    expect(run.after.room.failures.at(-1)?.content).toContain("not run again");
    expect(run.server.started.entries).toHaveLength(1);
  });

  it("and goes on using Band's tools when Band is back before it ends", async () => {
    const server = await startServer();
    const started = createDeferred<void>();
    const goOn = createDeferred<void>();
    server.onTurn(async (turn) => {
      started.resolve();
      await goOn.promise;
      await send(turn, "Back with you.");
      turn.finish("Closing words.");
    });
    const before = await trueForgeRoom(server);
    const id = await before.room.say(OWNER, "Go");
    await started.promise;
    await before.crash();
    const subscribed = server.requests.next(({ route }) => route === "subscribe", server.requests.entries.length);
    await using after = await trueForgeRoom(server, { rest: before.platform.rest });
    await subscribed;
    goOn.resolve();

    expect(await after.room.outcome(id)).toBe("processed");
    expect(after.texts()).toEqual(["Back with you."]);
    expect(server.started.entries).toHaveLength(1);
  });
});

describe("a paused TrueForge turn", () => {
  it.each([
    { decision: "allow" as const, reply: "Invited." },
    { decision: "deny" as const, reply: "I was not allowed to." },
  ])("says what it waits for, and goes on once its owner decides: $decision", async ({ decision, reply }) => {
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    server.onTurn(invite);

    const id = await live.room.say(OWNER, "Invite them");
    await live.room.nextMessage(({ content }) => content.includes(`approval of ${ACT_TOOL}`));
    server.decide(decision);

    expect(await live.room.outcome(id)).toBe("processed");
    expect(live.texts()).toEqual([expect.stringContaining(server.sessions[0]!.id), reply]);
  });

  it("keeps its open connection to Band when it resumes without our header", async () => {
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    server.onTurn(async (turn) => {
      await turn.callTool("band_get_participants", ROOM);
      turn.forgetHeaders();
      await turn.callTool(ACT_TOOL, { ...ROOM, name: "guest" }, { approval: true });
      await send(turn, "Approved and done.");
      turn.finish("Closing words.");
    });

    const id = await live.room.say(OWNER, "Invite them");
    await live.room.nextMessage(({ content }) => content.includes("Paused"));
    server.decide("allow");
    expect(await live.room.outcome(id)).toBe("processed");
    expect(live.texts().at(-1)).toBe("Approved and done.");
  });

  it("is cancelled, never approved, when nobody answers in time", async () => {
    controlClock();
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    server.onTurn(invite);

    const id = await live.room.say(OWNER, "Invite them");
    await live.room.nextMessage(({ content }) => content.includes("Paused"));
    await vi.advanceTimersByTimeAsync(PAUSE_TIMEOUT_MS / 2);
    expect(live.room.outcomes(id)).toEqual([]);
    await vi.advanceTimersByTimeAsync(PAUSE_TIMEOUT_MS);

    expect(await live.room.outcome(id)).toBe("failed");
    expect(live.room.failures.at(-1)?.content).toContain("Nobody answered");
    expect(server.started.entries[0]!.state.status).toBe("cancelled");
    expect(live.platform.rest.added.entries).toEqual([]);
  });
});

describe("a TrueForge turn Band cuts short", () => {
  /** Starts a turn that hangs until the test ends it. */
  async function hanging(server: FakeTrueForgeServer) {
    const started = createDeferred<FakeTurn>();
    server.onTurn((turn) => started.resolve(turn));
    return started.promise;
  }

  it("is cancelled on interrupt; its late tool call is refused and the next message runs after it", async () => {
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    const turnStarted = hanging(server);
    const id = await live.room.say(OWNER, "Go");
    const turn = await turnStarted;
    await turn.callTool("band_get_participants", ROOM);
    live.platform.control("interrupt", live.room.id);
    expect(await live.room.outcome(id)).toBe("processed");

    server.onTurn(async (next) => {
      expect(turn.state.status).toBe("cancelled");
      expect(await send(turn, "too late")).toMatchObject({ isError: true });
      next.finish("Second answer.");
    });
    expect(await live.room.exchange(OWNER, "Again")).toEqual(["Second answer."]);
    expect(live.texts()).toEqual(["Second answer."]);
  });

  it("is started afresh on play after a stop, told that it is a retry", async () => {
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    const turnStarted = hanging(server);
    const id = await live.room.say(OWNER, "Go");
    const turn = await turnStarted;
    live.platform.control("stop", live.room.id);
    await server.requests.next(({ route }) => route === "cancel");

    server.onTurn(says("Done after all."));
    live.platform.control("play", live.room.id);
    expect(await live.room.outcome(id)).toBe("processed");
    expect(live.texts()).toEqual(["Done after all."]);
    expect(turn.state.status).toBe("cancelled");
    expect(server.started.entries[1]!.input).toContain("was stopped");
  });

  it("fails when it makes no progress, but not while it does", async () => {
    controlClock();
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    const turnStarted = hanging(server);
    const id = await live.room.say(OWNER, "Go");
    const turn = await turnStarted;
    await turn.watchers.until(() => turn.watchers.entries.length > 0);
    for (let step = 0; step < 8; step += 1) {
      await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS / 6);
      const seen = server.requests.entries.length;
      turn.move({ status: "running" });
      // The adapter reads the turn's state once it has taken the event in.
      await server.requests.next(({ route }) => route === "subscribe", seen);
    }
    expect(live.room.outcomes(id)).toEqual([]);
    await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS * 2);

    expect(await live.room.outcome(id)).toBe("failed");
    expect(live.room.failures.at(-1)?.content).toContain("stopped making progress");
    expect(turn.state.status).toBe("cancelled");
  });

  it("does not fail while one long message is still being written, though its stream drops", async () => {
    controlClock();
    const server = await startServer();
    await using live = await trueForgeRoom(server);
    const turnStarted = hanging(server);
    const id = await live.room.say(OWNER, "Go");
    const turn = await turnStarted;
    const writeMore = turn.write();
    for (let step = 1; step <= 8; step += 1) {
      await turn.watchers.until(() => turn.watchers.entries.length >= step);
      writeMore();
      await vi.advanceTimersByTimeAsync(IDLE_TIMEOUT_MS / 6);
      turn.dropStreams();
    }
    expect(live.room.outcomes(id)).toEqual([]);
    turn.finish("A long answer.");
    expect(await live.room.outcome(id)).toBe("processed");
    expect(live.texts()).toEqual(["A long answer."]);
  });

  it("says so when its cancellation cannot be confirmed, and ends it before the next message", async () => {
    const server = await startServer();
    await using live = await trueForgeRoom(server, { idleTimeoutMs: 50, cancelTimeoutMs: 1_000 });
    const turnStarted = hanging(server);
    server.hold("cancel", { error: new Error("unavailable") }).release();
    const id = await live.room.say(OWNER, "Go");
    const turn = await turnStarted;

    expect(await live.room.outcome(id)).toBe("failed");
    expect(live.room.failures.at(-1)?.content).toContain("could not be confirmed");
    expect(turn.state.status).toBe("running");
    expect(await send(turn, "unseen")).toMatchObject({ isError: true });

    server.onTurn(says("Moved on."));
    expect(await live.room.exchange(OWNER, "Next")).toEqual(["Moved on."]);
    expect(turn.state.status).toBe("cancelled");
    expect(server.replaced, "a new turn started beside the open one").toEqual([]);
  });
});

describe("TrueForgeAdapter lifecycle", () => {
  it("closes its MCP endpoint when stopped while starting", async () => {
    const port = await freePort();
    const adapter = new TrueForgeAdapter({ baseUrl: "http://localhost:8790", agent: "implementer", bandAgentId: AGENT_ID, mcp: { authToken: SECRET, port } });
    const starting = adapter.onStarted("Agent", "");
    await adapter.onRuntimeStop();
    await starting;
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });
});

describe("TrueForgeAdapter options", () => {
  const valid: TrueForgeAdapterOptions = { baseUrl: "http://localhost:8790", agent: "implementer", bandAgentId: AGENT_ID, mcp: { authToken: SECRET } };

  it.each([
    ["no agent", { agent: " " }],
    ["no connector secret", { mcp: { authToken: "" } }],
    ["a zero timeout", { pauseTimeoutMs: 0 }],
    ["a timeout past what a timer can hold", { idleTimeoutMs: 2 ** 31 }],
  ])("refuses %s", (_name, options) => {
    expect(() => new TrueForgeAdapter({ ...valid, ...options })).toThrow(ValidationError);
  });
});
