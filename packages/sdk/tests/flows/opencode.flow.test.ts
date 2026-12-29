/**
 * OpenCode in a Band room, end to end: people talk in the room through the
 * real platform runtime, and the adapter's real HTTP client talks to an
 * OpenCode server on a local port. Each flow asserts what the room saw, what
 * OpenCode was sent, and how the platform settled each message.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { OpencodeAdapter } from "../../src/adapters/opencode";
import { CustomToolDefinitionError } from "../../src/runtime/tools/customTools";
import { OPENCODE_DECISION_MESSAGES as SAYS, formatQuestionPrompt } from "../../src/adapters/opencode/messages";
import { createDeferred } from "../../src/core/deferred";
import { REJECTED_PERMISSION_FEEDBACK } from "../../src/adapters/opencode/replies";
import { NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { MISSING_REPLY, type ReportedFailure } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { type Outcome } from "../support/fakes/band/bandPlatform";
import { FakeOpencodeServer, type OpencodeTurn } from "../support/fakes/agents/fakeOpencodeServer";
import { ACT_TOOL, CLOSING_TEXT, contractRows, NO_REPLY_ARGS, TOOL_REPLY, turnInput, type TurnScript } from "../support/contracts/turnOutcomeContract";

import { APPROVER, DECLINED, DONE, OWNER, ROOM, SHORT_DEADLINE_MS, approvalPrompt, opencodeRoom } from "../support/utils/opencodeRoom";

/** What OpenCode's model does in one turn-outcome row; its Band calls go through the adapter's real MCP backend. */
const TURN_SCRIPTS: Record<TurnScript, (turn: OpencodeTurn) => Promise<void> | void> = {
  decline: async (turn) => {
    await turn.callTool(NO_REPLY_TOOL_NAME, { ...ROOM, ...NO_REPLY_ARGS });
    turn.answer(CLOSING_TEXT);
  },
  toolReply: async (turn) => {
    await turn.callTool(SEND_MESSAGE_TOOL_NAME, { ...ROOM, content: TOOL_REPLY, mentions: ["@owner"] });
    turn.answer(CLOSING_TEXT);
  },
  act: async (turn) => {
    await turn.callTool(ACT_TOOL, { ...ROOM, name: APPROVER });
    turn.idle();
  },
  finalText: (turn) => turn.answer(CLOSING_TEXT),
  nothing: (turn) => turn.idle(),
};

const DECLINED_ANSWER = "Understood, I won't run it.";

describe("OpenCode in a Band room", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("streams one answer to the requester, reporting each tool once and ignoring what is not the assistant's", async () => {
    await using session = await opencodeRoom({ enableExecutionReporting: true, providerId: "anthropic", modelId: "claude-test" });
    const { room, server } = session;
    const message = await session.start((turn) => {
      turn.emit("server.heartbeat", {});
      turn.emit("message.updated", { info: { id: "msg_user", role: "user", sessionID: turn.sessionId } });
      turn.emit("message.part.updated", { part: { id: "prt_user", messageID: "msg_user", sessionID: turn.sessionId, type: "text", text: "echoed prompt" } });
      turn.emit("message.updated", { info: { id: "msg_other", role: "assistant", sessionID: "ses_elsewhere" } });
      turn.emit("message.updated", { info: { id: "msg_think", role: "assistant", sessionID: turn.sessionId } });
      turn.emit("message.part.updated", { part: { id: "prt_think", messageID: "msg_think", sessionID: turn.sessionId, type: "reasoning", text: "thinking" } });
      turn.emit("message.part.delta", { sessionID: turn.sessionId, messageID: "msg_think", partID: "prt_think", field: "text", delta: " harder" });
      const tool = (part: Record<string, unknown>) => turn.emit("message.part.updated", { part: { messageID: "msg_think", sessionID: turn.sessionId, type: "tool", ...part } });
      tool({ id: "prt_t1", tool: "bash", callID: "call_1", state: { status: "pending", input: { command: "npm test" } } });
      tool({ id: "prt_t1", tool: "bash", callID: "call_1", state: { status: "running", input: { command: "npm test" } } });
      tool({ id: "prt_t1", tool: "bash", callID: "call_1", state: { status: "completed", output: "12 passed" } });
      tool({ id: "prt_t1", tool: "bash", callID: "call_1", state: { status: "completed", output: "12 passed" } });
      tool({ id: "prt_t2", tool: "read", state: { status: "error" } });
      turn.reply("All", " 12 tests", " pass.");
      turn.idle();
    });

    expect(await room.nextMessage((posted) => posted.content === "All 12 tests pass.")).toMatchObject({ mentions: [OWNER] });
    expect(await room.outcome(message)).toBe("processed");
    expect(room.events("tool_call").map((event) => JSON.parse(event.content))).toEqual([
      { name: "bash", args: { command: "npm test" }, tool_call_id: "call_1" },
      { name: "read", args: {}, tool_call_id: "prt_t2" },
    ]);
    expect(room.events("tool_result").map((event) => JSON.parse(event.content))).toEqual([
      { output: "12 passed", tool_call_id: "call_1" },
      { output: { error: "OpenCode tool failed" }, tool_call_id: "prt_t2" },
    ]);
    const [prompt] = server.requestsTo("POST", /\/prompt_async$/);
    expect(prompt!.body).toMatchObject({ model: { providerID: "anthropic", modelID: "claude-test" }, parts: [{ type: "text", text: expect.stringContaining("[owner]: Please run the tests") }] });
    expect(server.requestsTo("POST", /^\/session$/)[0]!.body).toEqual({ title: "Band: Agent / room-1" });
    const [registration] = server.mcpRegistrations();
    expect(registration!.body).toMatchObject({ name: "band", config: { type: "remote", headers: { Authorization: expect.stringMatching(/^Bearer /) } } });
  });

  it("tells OpenCode which room and requester each turn is for, so its Band tools are callable", async () => {
    await using session = await opencodeRoom();
    await session.start((turn) => turn.answer("Done."));
    await session.room.nextMessage((posted) => posted.content === "Done.");

    const [prompt] = session.server.requestsTo("POST", /\/prompt_async$/);
    expect(prompt!.body.system).toEqual(expect.stringContaining("Current room_id: room-1"));
    expect(prompt!.body.system).toEqual(expect.stringContaining(`Current requester id: ${OWNER}`));
  });

  it("reaches OpenCode's routes when the base URL is written with trailing slashes", async () => {
    await using server = await FakeOpencodeServer.start();
    await using session = await opencodeRoom({ baseUrl: `${server.url}//` }, { server });
    await session.start((turn) => turn.answer("Done."));
    await session.room.nextMessage((posted) => posted.content === "Done.");

    expect(server.requestsTo("POST", /^\/session$/)).toHaveLength(1);
  });

  it("ignores what a finished turn's session sends once the turn is over", async () => {
    await using session = await opencodeRoom({ enableExecutionReporting: true });
    const { room, server } = session;
    const first = await session.start((turn) => turn.answer("First answer."));
    expect(await room.outcome(first)).toBe("processed");

    const finished = await server.turn();
    finished.emit("message.part.updated", { part: { id: "prt_late", messageID: "msg_late", sessionID: finished.sessionId, type: "tool", tool: "bash", callID: "call_late", state: { status: "running" } } });
    finished.idle();
    const second = await session.start((turn) => turn.answer("Second answer."), "And again");

    expect(await room.outcome(second)).toBe("processed");
    expect(room.messages.map((posted) => posted.content)).toEqual(["First answer.", "Second answer."]);
    expect(room.events("tool_call")).toEqual([]);
  });

  it("lets OpenCode talk through Band's tools and the app's own, scoped to its directory and workspace", async () => {
    await using session = await opencodeRoom({ directory: "/work/repo", workspace: "ws-1", fallbackSendAgentText: false }, {
      customTools: [
        { name: "lookup_ticket", description: "Find a ticket", schema: z.object({ id: z.string() }), handler: ({ id }) => ({ title: `Ticket ${String(id)}` }) },
        { name: "flaky_tool", schema: z.object({}), handler: () => { throw new Error("upstream down"); } },
      ],
    });
    const { room, server } = session;
    const calls = createDeferred<Array<{ isError?: boolean; text: string }>>();
    const message = await session.start(async (turn) => {
      calls.resolve([
        await turn.callTool("band_send_message", { room_id: "room-1", content: "Looking into it", mentions: ["@owner"] }),
        await turn.callTool("band_send_message", { room_id: "room-9", content: "Wrong room", mentions: ["@owner"] }),
        await turn.callTool("lookup_ticket", { room_id: "room-1", id: "T-7" }),
        await turn.callTool("flaky_tool", { room_id: "room-1" }),
      ]);
      // With fallback off, only what OpenCode sends through Band's tools reaches the room.
      turn.answer("Plain text nobody sees.");
    });

    const [sent, wrongRoom, lookup, flaky] = await calls.promise;
    expect(sent?.isError).toBeUndefined();
    expect(await room.outcome(message)).toBe("processed");
    expect(room.messages).toEqual([expect.objectContaining({ content: "Looking into it", mentions: [OWNER] })]);
    expect(wrongRoom).toMatchObject({ isError: true, text: expect.stringContaining("room-9") });
    expect(JSON.parse(lookup!.text)).toEqual({ title: "Ticket T-7" });
    expect(flaky).toMatchObject({ isError: true, text: expect.stringContaining("upstream down") });
    // Every OpenCode call is scoped to the configured project.
    expect(server.requests.entries.filter((request) => request.path !== "/mcp/band" || request.method !== "DELETE").every((request) => request.query.directory === "/work/repo" && request.query.workspace === "ws-1")).toBe(true);
  });

  it("ignores malformed and foreign events, and still answers", async () => {
    await using session = await opencodeRoom({ enableExecutionReporting: true });
    const { room } = session;
    const message = await session.start((turn) => {
      const garbage: Array<[string, Record<string, unknown>]> = [
        ["", {}],
        ["message.updated", {}],
        ["message.updated", { info: { role: "assistant", sessionID: turn.sessionId } }],
        ["message.part.updated", { sessionID: turn.sessionId }],
        ["message.part.updated", { part: { sessionID: turn.sessionId, type: "text", text: "no id" } }],
        ["message.part.delta", { sessionID: turn.sessionId, messageID: "msg_unknown", partID: "prt_x", field: "text", delta: "stray" }],
        ["message.part.delta", { sessionID: turn.sessionId, field: "text", delta: "no ids" }],
        ["permission.asked", { sessionID: turn.sessionId, permission: "bash" }],
        ["question.asked", { sessionID: turn.sessionId, questions: [{ question: "no id" }] }],
        ["session.status", { sessionID: turn.sessionId, status: "busy" }],
        ["permission.asked", { sessionID: "ses_foreign", id: "per_foreign" }],
      ];
      garbage.forEach(([type, properties]) => turn.emit(type, properties));
      const messageId = turn.reply("Answer");
      turn.emit("message.part.delta", { sessionID: turn.sessionId, messageID: messageId, partID: "prt_1", field: "reasoning", delta: " ignored" });
      turn.emit("message.part.delta", { sessionID: turn.sessionId, messageID: messageId, partID: "prt_1", field: "text" });
      turn.emit("message.part.updated", { part: { id: "prt_tool", messageID: messageId, sessionID: turn.sessionId, type: "tool" } });
      turn.idle();
    });

    expect(await room.outcome(message)).toBe("processed");
    await room.nextMessage((posted) => posted.content === "Answer");
    expect(room.messages.map((posted) => posted.content)).toEqual(["Answer"]);
    // A tool part with no state yet has nothing to report.
    expect(room.events("tool_call")).toEqual([]);
  });

  describe("turn outcome", () => {
    // OpenCode's loop on a reject: a bare reject ends it, one with feedback hands the decision back to the model.
    const answersOnFeedback = (permission: string) => async (turn: OpencodeTurn) => {
      const reply = await turn.askPermission({ id: permission }).reply;
      if (typeof reply.message === "string") {
        turn.answer(DECLINED_ANSWER);
      } else {
        turn.idle();
      }
    };

    it.each([
      { decision: "the room's reject", approvalMode: "manual" },
      { decision: "auto_decline", approvalMode: "auto_decline" },
    ] as const)("hands $decision back to the model, whose answer completes the turn", async ({ approvalMode }) => {
      await using session = await opencodeRoom({ approvalMode });
      const { room, server } = session;
      const permission = "per_declined";
      const message = await session.start(answersOnFeedback(permission));
      if (approvalMode === "manual") {
        await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
        await room.exchange(OWNER, `reject ${permission}`);
      }

      await room.until(() => room.messages.some((posted) => posted.content === DECLINED_ANSWER));

      expect(await room.outcome(message)).toBe("processed");
      expect(server.permissionFeedback()).toEqual([[permission, REJECTED_PERMISSION_FEEDBACK]]);
      expect(room.failures).toEqual([]);
    });

    // OpenCode ends the turn on a question reject, which carries no feedback; a decline is an answer instead.
    const answersWhenHandedBack = (question: string) => async (turn: OpencodeTurn) => {
      const reply = await turn.askQuestion([{ question: "Proceed?" }], question).reply;
      if (reply === "rejected") {
        turn.idle();
      } else {
        turn.answer(DECLINED_ANSWER);
      }
    };

    it.each([
      { decision: "the room's reject", questionMode: "manual" },
      { decision: "auto_reject", questionMode: "auto_reject" },
    ] as const)("hands a question $decision declines back to the model, whose answer completes the turn", async ({ questionMode }) => {
      await using session = await opencodeRoom({ questionMode });
      const { room, server } = session;
      const question = "que_declined";
      const message = await session.start(answersWhenHandedBack(question));
      if (questionMode === "manual") {
        await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Proceed?" }], question));
        await room.exchange(OWNER, `reject ${question}`);
      }

      await room.until(() => room.messages.some((posted) => posted.content === DECLINED_ANSWER));

      expect(await room.outcome(message)).toBe("processed");
      expect(server.questionReplies()).toEqual([[question, DECLINED]]);
      expect(room.failures).toEqual([]);
    });

    it.each(contractRows<{ posted: string[]; failures: ReportedFailure[]; outcome: Outcome }>({
      decline: { posted: [], failures: [], outcome: "processed" },
      toolReply: { posted: [TOOL_REPLY], failures: [], outcome: "processed" },
      act: { posted: [], failures: [], outcome: "processed" },
      finalText: { posted: [CLOSING_TEXT], failures: [], outcome: "processed" },
      // No filler stands in for the missing answer.
      nothing: { posted: [], failures: [MISSING_REPLY], outcome: "failed" },
    }))("settles a `$script` turn as $outcome, relaying OpenCode's text only when no Band tool answered", async ({ script, posted, failures, outcome }) => {
      await using session = await opencodeRoom();
      const { room } = session;
      const message = await session.start(TURN_SCRIPTS[script]);

      expect(await room.outcome(message)).toBe(outcome);
      expect(room.messages.map((entry) => entry.content)).toEqual(posted);
      expect(room.failures).toEqual(failures);
    });

    it.each([
      { effect: "act" as const, outcome: "processed", failures: [] },
      { effect: undefined, outcome: "failed", failures: [MISSING_REPLY] },
    ])("settles a turn whose only call is a custom tool declaring $effect as $outcome", async ({ effect, outcome, failures }) => {
      const fileTicket = { name: "file_ticket", schema: z.object({ title: z.string() }), handler: () => ({ id: "T-1" }), effect };
      await using session = await opencodeRoom({}, { customTools: [fileTicket] });
      const { room } = session;
      const message = await session.start(async (turn) => {
        await turn.callTool("file_ticket", { ...ROOM, title: "Broken build" });
        turn.idle();
      });

      expect(await room.outcome(message)).toBe(outcome);
      expect(room.failures).toEqual(failures);
    });

    it("refuses a custom tool call naming no known room, without running it", async () => {
      const handler = vi.fn(() => ({ id: "T-1" }));
      await using session = await opencodeRoom({}, { customTools: [{ name: "file_ticket", schema: z.object({}), handler, effect: "act" }] });
      const results = createDeferred<Array<{ isError?: boolean; text: string }>>();
      await session.start(async (turn) => {
        results.resolve([await turn.callTool("file_ticket", {}), await turn.callTool("file_ticket", { room_id: "room-9" })]);
        turn.answer(CLOSING_TEXT);
      });

      expect(await results.promise).toMatchObject([
        { isError: true, text: expect.stringContaining("room_id") },
        { isError: true, text: expect.stringContaining("room-9") },
      ]);
      expect(handler).not.toHaveBeenCalled();
    });

    // A bootstrap message runs beside the room's sync loop, so two first messages can overlap.
    it("holds the room through a turn's setup, so an overlapping first message waits as busy", async () => {
      await using session = await opencodeRoom();
      const { adapter, server } = session;
      const [first, second] = [new FakeTools(), new FakeTools()];
      const sessionCreated = server.hold("POST /session");
      server.onPrompt((turn) => turn.answer(CLOSING_TEXT));

      const firstTurn = adapter.onEvent(turnInput(first, makeMessage("First", "room-race")));
      await sessionCreated.sending;
      await adapter.onEvent(turnInput(second, makeMessage("Second", "room-race")));
      sessionCreated.release();
      await firstTurn;

      expect(second.events.map((event) => event.content)).toEqual([SAYS.turnInProgress()]);
      expect(first.messages).toEqual([CLOSING_TEXT]);
    });

    it("rejects a custom tool that declares room_id, which OpenCode passes the room through", () => {
      const takesRoom = { name: "move_to_room", schema: z.object({ room_id: z.string() }), handler: () => "moved" };

      expect(() => new OpencodeAdapter({ customTools: [takesRoom] })).toThrow(CustomToolDefinitionError);
    });

    it("reports a silent turn when its text is not relayed", async () => {
      await using session = await opencodeRoom({ fallbackSendAgentText: false });
      const { room } = session;
      const message = await session.start((turn) => turn.answer("Plain text nobody sees."));

      expect(await room.outcome(message)).toBe("failed");
      expect(room.messages).toEqual([]);
      expect(room.failures).toEqual([MISSING_REPLY]);
    });

    it.each([
      { decision: "the room's reject", expires: false },
      { decision: "expiry", expires: true },
    ])("reports a turn whose model goes silent after $decision declines its question, once", async ({ expires }) => {
      if (expires) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      }
      await using session = await opencodeRoom({ questionWaitTimeoutMs: SHORT_DEADLINE_MS });
      const { room, server } = session;
      const question = "que_silent";
      const ended = createDeferred<void>();
      const message = await session.start(async (turn) => {
        await turn.askQuestion([{ question: "Proceed?" }], question).reply;
        turn.idle();
        ended.resolve();
      });
      await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Proceed?" }], question));
      if (expires) {
        await vi.advanceTimersByTimeAsync(SHORT_DEADLINE_MS);
      } else {
        await room.exchange(OWNER, `reject ${question}`);
      }
      await ended.promise;
      await room.until(() => room.failures.length > 0);

      expect(server.questionReplies()).toEqual([[question, DECLINED]]);
      expect(room.failures).toEqual([MISSING_REPLY]);
      expect(room.outcomes(message), "the request was already handed back").toEqual(["processed"]);
    });

    it.each([
      { ending: "answers after the decision", finish: TURN_SCRIPTS.finalText, posted: [CLOSING_TEXT], failures: [] },
      { ending: "ends with nothing", finish: TURN_SCRIPTS.nothing, posted: [], failures: [MISSING_REPLY] },
    ])("judges a turn handed back to the room for an approval when it really ends: one that $ending", async ({ finish, posted, failures }) => {
      await using session = await opencodeRoom();
      const { room } = session;
      const permission = "per_detached";
      const ended = createDeferred<void>();
      const message = await session.start(async (turn) => {
        await turn.askPermission({ id: permission }).reply;
        await finish(turn);
        ended.resolve();
      });
      expect(await room.outcome(message)).toBe("processed");

      expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);
      await ended.promise;
      await session.afterTurn();

      // The approval prompt was only a notice, so the answer after it is still relayed.
      expect(room.messages.map((entry) => entry.content)).toEqual([approvalPrompt(permission), SAYS.approvalHandled(permission, "once"), ...posted, DONE]);
      expect(room.failures).toEqual(failures);
      expect(room.outcomes(message), "the request was already handed back").toEqual(["processed"]);
    });

    it("passes a control past a held message during a handed-back turn, and keeps that turn's own reply on it", async () => {
      await using session = await opencodeRoom();
      const { room, server } = session;
      const permission = "per_busy_reply";
      const ended = createDeferred<void>();
      const message = await session.start(async (turn) => {
        await turn.askPermission({ id: permission }).reply;
        await TURN_SCRIPTS.toolReply(turn);
        ended.resolve();
      });
      await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
      server.onPrompt((turn) => turn.answer(DONE));

      const hurry = await room.say(OWNER, "Is it done yet?");
      expect(await room.outcome(await room.say(OWNER, `approve ${permission}`))).toBe("processed");
      await ended.promise;
      expect(await room.outcome(hurry)).toBe("processed");
      expect(room.messages.at(-1)?.content).toBe(DONE);

      // OpenCode's tool reply counted on its own turn: the closing text is not relayed, and nothing is reported.
      expect(room.messages.map((entry) => entry.content)).not.toContain(CLOSING_TEXT);
      expect(room.failures).toEqual([]);
      expect(room.outcomes(message)).toEqual(["processed"]);
    });
  });
});
