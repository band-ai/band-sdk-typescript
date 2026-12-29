/**
 * OpenCode in a Band room, end to end: people talk in the room through the
 * real platform runtime, and the adapter's real HTTP client talks to an
 * OpenCode server on a local port. Each flow asserts what the room saw, what
 * OpenCode was sent, and how the platform settled each message.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { type OpencodeAdapterConfig } from "../../src/adapters/opencode";
import { OPENCODE_DECISION_MESSAGES as SAYS, formatQuestionPrompt } from "../../src/adapters/opencode/messages";
import { createDeferred } from "../../src/core/deferred";
import { FAILURE_EVENT_TYPE } from "../../src/contracts/protocols";
import { type OpencodeTurn } from "../support/fakes/agents/fakeOpencodeServer";
import { activitySequence, recordRuntimeActivity } from "../support/utils/activityReports";
import { SlowFailureRest } from "../support/fakes/band/slowFailureRest";

import { OWNER, PEOPLE, ROOM, TURN_TIMEOUT_MS, WORKING_HEARTBEAT_MS, approvalPrompt, opencodeRoom } from "../support/utils/opencodeRoom";

/** OpenCode's own assistant message for the current prompt, and a `bash` part of it in `status`. */
function nativeBash(turn: OpencodeTurn) {
  turn.emit("message.updated", { info: { id: "native-assistant", parentID: turn.prompt.messageID, role: "assistant", sessionID: turn.sessionId } });
  return (status: string) => turn.emit("message.part.updated", {
    part: { sessionID: turn.sessionId, messageID: "native-assistant", id: "native", type: "tool", tool: "bash", state: { status } },
  });
}

type ActivityReports = ReturnType<typeof recordRuntimeActivity>;

/** Waits until the provider has opened something, so the turn's watchdog is running, then runs out its clock. */
async function timeOut(reports: ActivityReports): Promise<void> {
  await reports.next((entry) => entry.activity !== undefined && entry.activity.kind !== "reasoning");
  await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
}

type OpencodeRoom = Awaited<ReturnType<typeof opencodeRoom>>;

/**
 * What the room's activity read while a turn's failure was still being posted; `fail` makes the turn
 * fail, and `meanwhile` is what the room and OpenCode do before the failure lands.
 */
async function activityWhileFailing(
  script: (turn: OpencodeTurn, reports: ActivityReports) => Promise<void> | void,
  config: OpencodeAdapterConfig,
  fail: (reports: ActivityReports) => Promise<void> = async () => {},
  meanwhile: (session: OpencodeRoom) => Promise<unknown> = async () => {},
) {
  const reports = recordRuntimeActivity();
  const rest = new SlowFailureRest(PEOPLE);
  onTestFinished(() => rest.gate.resolve());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await using session = await opencodeRoom({ turnTimeoutMs: TURN_TIMEOUT_MS, ...config }, { rest });
  await session.start((turn) => script(turn, reports));
  await fail(reports);
  await rest.failurePosting.promise;
  await meanwhile(session);
  await vi.advanceTimersByTimeAsync(WORKING_HEARTBEAT_MS);
  const activity = reports.entries.at(-1)?.activity;
  rest.gate.resolve();
  await session.room.until(() => session.room.events(FAILURE_EVENT_TYPE).length === 1);
  return activity;
}

describe("OpenCode in a Band room", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("suppresses uncorrelated shared MCP activity while preserving execution", async () => {
    const reports = recordRuntimeActivity();
    await using session = await opencodeRoom({ enableExecutionReporting: false });
    const message = await session.start(async (turn) => {
      const result = await turn.callTool("band_get_participants", ROOM);
      expect(result.isError).toBeUndefined();
      expect(result.text).toContain(OWNER);
      turn.answer("Done.");
    });
    expect(await session.room.outcome(message)).toBe("processed");
    await reports.next((entry) => !entry.working);
    expect(reports.entries.map(({ working, activity }) => working ? activity : false)).toEqual([
      { kind: "reasoning" }, false,
    ]);
    expect(session.room.messages.at(-1)?.content).toBe("Done.");
  });

  it("suppresses uncorrelated shared MCP activity for a custom tool too, preserving its execution", async () => {
    const reports = recordRuntimeActivity();
    const handler = vi.fn(() => ({ id: "T-1" }));
    await using session = await opencodeRoom({ enableExecutionReporting: false }, {
      customTools: [{ name: "file_ticket", schema: z.object({ title: z.string() }), handler, effect: "act" }],
    });
    const message = await session.start(async (turn) => {
      const result = await turn.callTool("file_ticket", { ...ROOM, title: "Broken build" });
      expect(result.isError).toBeUndefined();
      turn.answer("Done.");
    });
    expect(await session.room.outcome(message)).toBe("processed");
    await reports.next((entry) => !entry.working);
    expect(handler).toHaveBeenCalledWith({ title: "Broken build" });
    expect(reports.entries.map(({ working, activity }) => working ? activity : false)).toEqual([
      { kind: "reasoning" }, false,
    ]);
  });

  it("attributes native parts to the submitted prompt and suppresses shared MCP observations", async () => {
    const reports = recordRuntimeActivity();
    await using session = await opencodeRoom({ enableExecutionReporting: false });
    let oldPrompt: unknown;
    await session.start((turn) => { oldPrompt = turn.prompt.messageID; turn.answer("First answer."); });
    await reports.next((entry) => !entry.working);
    await session.afterTurn();
    const from = reports.entries.length;
    const release = createDeferred();
    const localFinished = createDeferred();
    const message = await session.start(async (turn) => {
      expect(turn.prompt.messageID).toMatch(/^msg_[0-9a-f]{12}[A-Za-z0-9]{14}$/);
      expect(turn.prompt.messageID).not.toBe(oldPrompt);
      const assistant = (id: string, parentID: unknown) => turn.emit("message.updated", { info: { id, parentID, role: "assistant", sessionID: turn.sessionId } });
      const part = (messageID: string, id: string, status: string, tool = "bash") => turn.emit("message.part.updated", {
        part: { sessionID: turn.sessionId, messageID, id, type: "tool", tool, state: { status, input: { command: "private-command-marker" } } },
      });
      assistant("old-assistant", oldPrompt);
      part("old-assistant", "unseen-old-tool", "running", "stale_tool");
      part("unmatched-assistant", "unmatched-part", "running", "unmatched_tool");
      assistant("current-assistant", turn.prompt.messageID);
      part("current-assistant", "native", "pending");
      part("current-assistant", "native", "running");
      const result = await turn.callTool("band_get_participants", ROOM);
      expect(result.isError).toBeUndefined();
      expect(result.text).toContain(OWNER);
      localFinished.resolve();
      await release.promise;
      part("old-assistant", "unseen-old-tool", "completed", "stale_tool");
      part("current-assistant", "native", "completed");
      part("current-assistant", "native", "completed");
      turn.answer("Done.");
    });
    try {
      await reports.next((entry) => entry.activity?.kind === "tool_call" && entry.activity.name === "bash", from);
      await localFinished.promise;
      expect(reports.entries.slice(from).map(({ activity }) => activity)).toEqual([{ kind: "reasoning" }, { kind: "tool_call", name: "bash" }]);
      release.resolve();
      expect(await session.room.outcome(message)).toBe("processed");
      await reports.next((entry) => !entry.working, from);
      expect(reports.entries.slice(from).map(({ working, activity }) => working ? activity : false)).toEqual([
        { kind: "reasoning" }, { kind: "tool_call", name: "bash" }, { kind: "reasoning" }, false,
      ]);
      expect(session.room.messages.at(-1)?.content).toBe("Done.");
      expect([...session.room.events("tool_call"), ...session.room.events("tool_result")]).toEqual([]);
      expect(JSON.stringify(reports.entries)).not.toContain("private-command-marker");
    } finally { release.resolve(); }
  });

  it.each(["completed", "error"])("ends a native part that finishes as %s", async (status) => {
    const reports = recordRuntimeActivity();
    await using session = await opencodeRoom({ enableExecutionReporting: false });
    const message = await session.start(async (turn) => {
      const part = nativeBash(turn);
      part("running");
      await reports.next((entry) => entry.activity?.kind === "tool_call");
      part(status);
      await reports.next((entry) => entry.activity?.kind === "reasoning", 2);
      turn.answer("Done.");
    });
    expect(await session.room.outcome(message)).toBe("processed");
    await reports.next((entry) => !entry.working);
    expect(activitySequence(reports)).toEqual([{ kind: "reasoning" }, { kind: "tool_call", name: "bash" }, { kind: "reasoning" }, false]);
  });

  it("ends a running native part before a turn timeout's failure is delivered", async () => {
    expect(await activityWhileFailing((turn) => { nativeBash(turn)("running"); }, { enableExecutionReporting: false }, timeOut))
      .toEqual({ kind: "reasoning" });
  });

  it("ends an open permission wait before a turn timeout's failure is delivered", async () => {
    expect(await activityWhileFailing((turn) => void turn.askPermission({ id: "per_open" }), { approvalWaitTimeoutMs: TURN_TIMEOUT_MS * 2 }, timeOut))
      .toEqual({ kind: "reasoning" });
  });

  it("keeps the wait ended when the room answers one of the failed turn's asks before its failure is delivered", async () => {
    const asks = (turn: OpencodeTurn) => { turn.askPermission({ id: "per_first" }); turn.askPermission({ id: "per_second" }); };
    expect(await activityWhileFailing(asks, { approvalWaitTimeoutMs: TURN_TIMEOUT_MS * 2 }, timeOut, ({ room }) => room.exchange(OWNER, "approve per_first")))
      .toEqual({ kind: "reasoning" });
  });

  it("keeps the wait ended when OpenCode asks again after a session error, before its failure is delivered", async () => {
    expect(await activityWhileFailing(async (turn, reports) => {
      turn.askPermission({ id: "per_first" });
      await reports.next((entry) => entry.activity?.kind === "permission");
      turn.error("boom");
    }, {}, undefined, async ({ server }) => (await server.turn()).askPermission({ id: "per_late" }))).toEqual({ kind: "reasoning" });
  });

  it.each(["always", "reject"])("stops waiting once an `%s` reply settles the session's other asks on OpenCode", async (reply) => {
    const reports = recordRuntimeActivity();
    await using session = await opencodeRoom({ enableExecutionReporting: false });
    const { room } = session;
    await session.start(async (turn) => {
      await Promise.all([turn.askPermission({ id: "per_first" }), turn.askPermission({ id: "per_second" })].map((ask) => ask.reply));
      nativeBash(turn)("running");
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt("per_second"));
    await room.exchange(OWNER, `${reply} per_first`);

    await reports.next((entry) => entry.activity?.kind === "tool_call");
    expect(await room.exchange(OWNER, "approve per_second")).toEqual([SAYS.noLongerPending("permission", "per_second")]);
  });

  it("stops waiting once another OpenCode client answers the room's asks", async () => {
    const reports = recordRuntimeActivity();
    await using session = await opencodeRoom({ enableExecutionReporting: false });
    const { room, server } = session;
    await session.start(async (turn) => {
      await Promise.all([turn.askPermission({ id: "per_tui" }), turn.askQuestion([{ question: "Proceed?" }], "que_tui")].map((ask) => ask.reply));
      nativeBash(turn)("running");
    });
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Proceed?" }], "que_tui"));
    server.replyPermission("per_tui", { reply: "once" });
    server.replyQuestion("que_tui", [["yes"]]);

    await reports.next((entry) => entry.activity?.kind === "tool_call");
    expect(await room.exchange(OWNER, "approve per_tui")).toEqual([SAYS.noLongerPending("permission", "per_tui")]);
    expect(await room.exchange(OWNER, "reject que_tui")).toEqual([SAYS.noLongerPending("question", "que_tui")]);
  });

  it("ends a running native part before a reply-less turn's failure is delivered", async () => {
    expect(await activityWhileFailing(async (turn, reports) => {
      nativeBash(turn)("running");
      await reports.next((entry) => entry.activity?.kind === "tool_call");
      turn.idle();
    }, { enableExecutionReporting: false })).toEqual({ kind: "reasoning" });
  });

  it("ends a running native part before a session error's failure is delivered", async () => {
    expect(await activityWhileFailing(async (turn, reports) => {
      nativeBash(turn)("running");
      await reports.next((entry) => entry.activity?.kind === "tool_call");
      turn.error("boom");
    }, { enableExecutionReporting: false })).toEqual({ kind: "reasoning" });
  });

  it("keeps working across a detached approval and its reply I/O until the provider terminates", async () => {
    const reports = recordRuntimeActivity();
    await using session = await opencodeRoom({ enableExecutionReporting: false });
    const { room, platform, server } = session;
    const resumed = createDeferred();
    const terminal = createDeferred();
    const reply = server.hold("POST /permission/per_:id/reply");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const message = await session.start(async (turn) => {
      await turn.askPermission({ id: "per_working" }).reply;
      resumed.resolve();
      await terminal.promise;
      turn.answer("Done.");
    });
    try {
      await room.nextMessage((posted) => posted.content === approvalPrompt("per_working"));
      await room.outcome(message);
      expect(reports.entries.at(-1)?.activity).toEqual({ kind: "permission" });
      await vi.advanceTimersByTimeAsync(6000);
      // Initial reasoning, permission change, then two refreshes.
      expect(platform.rest.workingReports.entries.map((entry) => entry.working)).toEqual([true, true, true, true]);
      const control = room.exchange(OWNER, "approve per_working");
      await reply.sending;
      await vi.advanceTimersByTimeAsync(3000);
      expect(reports.entries.at(-1)?.activity).toEqual({ kind: "permission" });
      expect(platform.rest.workingReports.entries.at(-1)?.working).toBe(true);
      reply.release();
      await resumed.promise;
      await control;
      expect(reports.entries.at(-1)?.activity).toEqual({ kind: "reasoning" });
      expect(platform.rest.workingReports.entries.every((entry) => entry.working)).toBe(true);
      terminal.resolve();
      await platform.rest.workingReports.next((entry) => !entry.working);
      expect(platform.rest.workingReports.entries.at(-1)?.working).toBe(false);
    } finally { reply.release(); terminal.resolve(); vi.useRealTimers(); }
  });

});
