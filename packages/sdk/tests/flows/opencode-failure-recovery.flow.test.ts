/**
 * OpenCode in a Band room, end to end: people talk in the room through the
 * real platform runtime, and the adapter's real HTTP client talks to an
 * OpenCode server on a local port. Each flow asserts what the room saw, what
 * OpenCode was sent, and how the platform settled each message.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { OPENCODE_DECISION_MESSAGES as SAYS } from "../../src/adapters/opencode/messages";
import { FAILURE_EVENT_TYPE } from "../../src/contracts/protocols";
import { type RecordingRestApi } from "../support/fakes/band/bandPlatform";
import { FakeOpencodeServer } from "../support/fakes/agents/fakeOpencodeServer";

import { OWNER, TURN_TIMEOUT_MS, approvalPrompt, opencodeRoom } from "../support/utils/opencodeRoom";

/** Runs one answered turn on `server` and returns the platform an agent restarting on it resumes from. */
async function seedRoom(server: FakeOpencodeServer, content?: string): Promise<RecordingRestApi> {
  await using first = await opencodeRoom({}, { server });
  await first.start((turn) => turn.answer("First answer."), content);
  await first.room.nextMessage((posted) => posted.content === "First answer.");
  return first.platform.rest;
}

describe("OpenCode in a Band room", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resumes the room's OpenCode session after the agent restarts, and starts over when OpenCode lost it", async () => {
    await using server = await FakeOpencodeServer.start();
    const rest = await seedRoom(server, "Remember the number 7");
    {
      await using restarted = await opencodeRoom({}, { server, rest });
      await restarted.start((turn) => turn.answer("Second answer."), "What was the number?");
      await restarted.room.nextMessage((posted) => posted.content === "Second answer.");
      expect(restarted.room.events("task").at(-1)?.content).toMatch(/resumed/i);
    }
    server.forgetSessions();
    {
      await using restarted = await opencodeRoom({}, { server, rest });
      await restarted.start((turn) => turn.answer("Third answer."), "And now?");
      await restarted.room.nextMessage((posted) => posted.content === "Third answer.");
    }

    const prompts = server.requestsTo("POST", /\/prompt_async$/);
    expect(server.requestsTo("POST", /^\/session$/)).toHaveLength(2);
    expect(prompts[1]!.path).toBe(prompts[0]!.path);
    expect(prompts[2]!.path).not.toBe(prompts[0]!.path);
    expect(prompts[2]!.body.parts).toEqual([{ type: "text", text: expect.stringMatching(/Recovered room history[\s\S]*Remember the number 7[\s\S]*\[owner\]: And now\?/) }]);
  });

  it.each([
    { failure: "a plain-text 500", response: { status: 500, body: "database locked" }, detail: "database locked" },
    { failure: "a structured 500", response: { status: 500, body: { name: "StorageError", data: { message: "disk full" } } }, detail: "disk full" },
  ])("fails the turn when restoring the session hits $failure", async ({ response, detail }) => {
    await using server = await FakeOpencodeServer.start();
    await using restarted = await opencodeRoom({}, { server, rest: await seedRoom(server) });
    server.failNext("GET /session/ses_:id", response);

    const message = await restarted.room.say(OWNER, "Continue");
    expect(await restarted.room.outcome(message)).toBe("failed");
    expect(JSON.stringify(restarted.room.events(FAILURE_EVENT_TYPE)[0]?.metadata)).toContain(detail);
  });

  it.each([
    { payload: "a nested message", error: { name: "ProviderAuthError", data: { message: "invalid key" } }, shows: "invalid key" },
    { payload: "only a name", error: { name: "UnknownError" }, shows: "UnknownError" },
    { payload: "a bare string", error: "boom", shows: "OpenCode" },
    { payload: "a message but no name", error: { data: { message: "quota exceeded" } }, shows: "OpenCodeError: quota exceeded" },
  ])("fails the turn on a session error carrying $payload, after delivering the text streamed so far", async ({ error, shows }) => {
    await using session = await opencodeRoom();
    const { room } = session;
    const message = await session.start((turn) => {
      turn.reply("Partial work.");
      turn.error(error);
    });

    expect(await room.outcome(message)).toBe("failed");
    expect(room.messages.map((posted) => posted.content)).toEqual(["Partial work."]);
    expect(room.events(FAILURE_EVENT_TYPE)[0]?.content).toContain(shows);
  });

  it("times out a turn stuck on an unanswered ask, aborts it even if the abort never answers, and opens a fresh session next time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ turnTimeoutMs: TURN_TIMEOUT_MS, approvalWaitTimeoutMs: TURN_TIMEOUT_MS * 2 });
    const { room, server } = session;
    const hungAbort = server.hold("POST /session/ses_:id/abort");
    const stuck = await session.start((turn) => void turn.askPermission({ id: "per_stuck" }));
    // The room gets its queue back once OpenCode asks, and by then the turn's watchdog is running.
    expect(await room.outcome(stuck)).toBe("processed");

    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
    await hungAbort.sending;
    await room.until(() => room.events(FAILURE_EVENT_TYPE).length === 1);
    hungAbort.release();
    expect(await room.exchange(OWNER, "approve per_stuck")).toEqual([SAYS.noLongerPending("permission", "per_stuck")]);

    vi.useRealTimers();
    const next = await session.start((turn) => {
      // A late event from the abandoned session must not leak into this turn.
      server.broadcast({ type: "permission.asked", properties: { id: "per_stale", sessionID: "ses_0001", permission: "bash", patterns: [] } });
      turn.answer("Fresh answer.");
    }, "Try again");
    await room.nextMessage((posted) => posted.content === "Fresh answer.");
    expect(await room.outcome(next)).toBe("processed");
    expect(server.requestsTo("POST", /^\/session$/)).toHaveLength(2);
    expect(room.messages.some((posted) => posted.content.includes("per_stale"))).toBe(false);
  });

  it("keeps serving a turn when OpenCode's event stream drops and reconnects", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const permission = "per_reconnect";
    await session.start(async (turn) => {
      await turn.askPermission({ id: permission }).reply;
      turn.answer("Survived the reconnect.");
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));

    server.dropEventStreams();
    await server.until(() => server.eventStreamCount === 2);
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);

    await room.nextMessage((posted) => posted.content === "Survived the reconnect.");
  });

  it.each([
    { outcome: "recovers", recovery: "Recovered after a retry.", settles: "processed" },
    { outcome: "never recovers", recovery: null, settles: "failed" },
  ] as const)("settles a turn whose message error $outcome", async ({ recovery, settles }) => {
    await using session = await opencodeRoom();
    const { room } = session;
    const message = await session.start((turn) => {
      turn.emit("message.updated", { info: { id: "msg_failed", role: "assistant", sessionID: turn.sessionId, error: { name: "APIError", data: { message: "rate limited" } } } });
      if (recovery) {
        turn.reply(recovery);
      }
      turn.idle();
    });

    expect(await room.outcome(message)).toBe(settles);
    expect(room.messages.map((posted) => posted.content)).toEqual(recovery ? [recovery] : []);
    expect(room.events(FAILURE_EVENT_TYPE).map((event) => event.content)).toEqual(recovery ? [] : [expect.stringContaining("rate limited")]);
  });

  it.each([
    { cause: "the server is gone", setup: async (server: FakeOpencodeServer) => server[Symbol.asyncDispose](), shows: "OpenCode failed while processing the message" },
    { cause: "a session comes back without an id", setup: (server: FakeOpencodeServer) => server.failNext("POST /session", { status: 200, body: {} }), shows: "session without an id" },
  ])("fails the turn when $cause", async ({ setup, shows }) => {
    await using server = await FakeOpencodeServer.start();
    await using session = await opencodeRoom({}, { server });
    const { room } = session;
    await setup(server);

    const message = await room.say(OWNER, "Please run the tests");
    expect(await room.outcome(message)).toBe("failed");
    expect(room.events(FAILURE_EVENT_TYPE)[0]?.content).toContain(shows);
  });

  it("fails a turn whose answer the platform refuses, so it is retried, without blaming OpenCode", async () => {
    await using session = await opencodeRoom();
    const { room } = session;
    const refused = room.holdMessage((content) => content === "The answer.", { error: new Error("platform unavailable") });
    const message = await session.start((turn) => turn.answer("The answer."));
    await refused.sending;
    refused.release();

    expect(await room.outcome(message)).toBe("failed");
    expect(room.events(FAILURE_EVENT_TYPE)).toEqual([]);
  });

  it.each([
    { failure: "a structured error", response: { status: 500, body: { name: "ProviderError", data: { message: "model overloaded" } } }, shows: "model overloaded" },
    { failure: "a plain-text error", response: { status: 502, body: "bad gateway" }, shows: "bad gateway" },
  ])("fails the turn with OpenCode's status when submitting the prompt returns $failure", async ({ response, shows }) => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    server.failNext("POST /session/ses_:id/prompt_async", response);

    const message = await room.say(OWNER, "Please run the tests");
    expect(await room.outcome(message)).toBe("failed");
    const [failure] = room.events(FAILURE_EVENT_TYPE);
    expect(failure?.metadata?.failure).toMatchObject({ code: String(response.status) });
    expect(JSON.stringify(failure?.metadata)).toContain(shows);
  });

  it("keeps starting fresh, with the room's history, until a replacement session actually takes a prompt", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const refused = room.holdMessage((content) => content === approvalPrompt("per_unseen"), { error: new Error("platform unavailable") });
    const first = await session.start((turn) => void turn.askPermission({ id: "per_unseen" }));
    await refused.sending;
    refused.release();
    expect(await room.outcome(first)).toBe("failed");

    server.failNext("POST /session", { status: 500, body: "cannot create" });
    expect(await room.outcome(await room.say(OWNER, "Retry once"))).toBe("failed");
    server.failNext("POST /session/ses_:id/prompt_async", { status: 500, body: "cannot prompt" });
    expect(await room.outcome(await room.say(OWNER, "Retry twice"))).toBe("failed");
    const recovered = await session.start((turn) => turn.answer("Back on track."), "Retry again");

    await room.nextMessage((posted) => posted.content === "Back on track.");
    expect(await room.outcome(recovered)).toBe("processed");
    const prompts = server.requestsTo("POST", /\/prompt_async$/);
    expect(new Set(prompts.map((prompt) => prompt.path)).size).toBe(3);
    expect(prompts.at(-1)!.body.parts).toEqual([{ type: "text", text: expect.stringMatching(/Recovered room history[\s\S]*\[owner\]: Retry again/) }]);
  });

});
