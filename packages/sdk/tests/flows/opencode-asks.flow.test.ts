/**
 * OpenCode in a Band room, end to end: people talk in the room through the
 * real platform runtime, and the adapter's real HTTP client talks to an
 * OpenCode server on a local port. Each flow asserts what the room saw, what
 * OpenCode was sent, and how the platform settled each message.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { OPENCODE_DECISION_MESSAGES as SAYS, formatQuestionPrompt } from "../../src/adapters/opencode/messages";
import { FAILURE_EVENT_TYPE } from "../../src/contracts/protocols";
import { REJECTED_PERMISSION_FEEDBACK } from "../../src/adapters/opencode/replies";
import { MISSING_REPLY } from "../support/utils/failures";
import { recordRuntimeActivity } from "../support/utils/activityReports";

import { APPROVER, DEADLINE_MS, DECLINED, DONE, INTRUDER, OWNER, SHORT_DEADLINE_MS, approvalPrompt, opencodeRoom } from "../support/utils/opencodeRoom";

describe("OpenCode in a Band room", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("routes a busy room's replies to the asks still awaiting one, and only from allowed senders", async () => {
    const reports = recordRuntimeActivity();
    await using session = await opencodeRoom({}, { decisionAuthorizedSenders: [OWNER, APPROVER] });
    const { room, server } = session;
    const [first, second, question] = ["per_first", "per_second", "que_branch"];
    await session.start(async (turn) => {
      const asks = [turn.askPermission({ id: first }), turn.askPermission({ id: second }), turn.askQuestion([{ question: "Which branch?" }], question)];
      await Promise.all(asks.map((ask) => ask.reply));
      turn.answer("Done.");
    });
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Which branch?" }], question));

    expect(await room.exchange(OWNER, "approve")).toEqual([SAYS.whichPermissionHint([first, second])]);
    expect(await room.exchange(OWNER, "reject")).toEqual([SAYS.dualRejectHint([first, second], [question])]);
    expect(await room.exchange(INTRUDER, `approve ${second}`)).toEqual([SAYS.notAuthorized()]);
    expect(await room.exchange(APPROVER, `@[[agent-1]] approve ${second}`)).toEqual([SAYS.approvalHandled(second, "once")]);
    expect(reports.entries.at(-1)?.activity).toEqual({ kind: "permission" });
    // With `second` answered, a bare command means the one ask of its kind still open.
    expect(await room.exchange(OWNER, "always")).toEqual([SAYS.approvalHandled(first, "always")]);
    expect(reports.entries.at(-1)?.activity).toEqual({ kind: "permission" });
    expect(await room.exchange(OWNER, "reject")).toContain(SAYS.questionRejected(question));

    await room.nextMessage((posted) => posted.content === "Done.");
    expect(server.permissionReplies()).toEqual([[second, "once"], [first, "always"]]);
    expect(server.questionReplies()).toEqual([[question, DECLINED]]);
    expect(await room.exchange(OWNER, `approve ${first}`)).toEqual([SAYS.noLongerPending("permission", first)]);
  });

  it("answers questions line by line, oldest first, and hints when an answer is short or aimed wrong", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const [pair, single] = ["que_pair", "que_single"];
    await session.start(async (turn) => {
      const asks = [turn.askQuestion([{ question: "Name?" }, { question: "Role?" }], pair), turn.askQuestion([{ question: "Colour?" }], single)];
      await Promise.all(asks.map((ask) => ask.reply));
      turn.answer("Thanks.");
    });
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Colour?" }], single));

    expect(await room.exchange(OWNER, "Alice")).toEqual([SAYS.waitingForAnswers()]);
    expect(await room.exchange(OWNER, `approve ${pair}`)).toEqual([SAYS.questionHint([pair, single])]);
    expect(await room.exchange(OWNER, "reject que_wrong")).toEqual([SAYS.noLongerPending("question", "que_wrong")]);
    expect(await room.exchange(OWNER, "Alice\nEngineer")).toEqual([SAYS.questionAnswered(pair)]);
    expect(await room.exchange(OWNER, "approve the blue one")).toContain(SAYS.questionAnswered(single));

    await room.nextMessage((posted) => posted.content === "Thanks.");
    expect(server.questionReplies()).toEqual([[pair, [["Alice"], ["Engineer"]]], [single, [["approve the blue one"]]]]);
  });

  it("confirms an answer to the person who gave it even when OpenCode finishes before the reply returns", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    await session.start((turn) => void turn.askQuestion([{ question: "Proceed?" }], "que_last"));
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Proceed?" }], "que_last"));
    const slowReply = server.hold("POST /question/que_:id/reply");

    const confirmation = room.exchange(OWNER, "yes");
    await slowReply.sending;
    (await server.turn()).answer("Done.");
    await room.nextMessage((posted) => posted.content === "Done.");
    slowReply.release();

    expect(await confirmation).toContain(SAYS.questionAnswered("que_last"));
  });

  it.each([
    { timeoutReply: "reject", expected: "reject" },
    { timeoutReply: "once", expected: "once" },
    { timeoutReply: "always", expected: "always" },
  ] as const)("applies `$timeoutReply` to an approval nobody answers, and restarts the clock on redelivery", async ({ timeoutReply, expected }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ approvalWaitTimeoutMs: DEADLINE_MS, approvalTimeoutReply: timeoutReply, questionWaitTimeoutMs: SHORT_DEADLINE_MS });
    const { room, server } = session;
    const [permission, question] = ["per_unanswered", "que_unanswered"];
    await session.start(async (turn) => {
      const asks = [turn.askPermission({ id: permission }), turn.askQuestion([{ question: "Proceed?" }], question)];
      await Promise.all(asks.map((ask) => ask.reply));
      turn.idle();
    });
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Proceed?" }], question));

    await vi.advanceTimersByTimeAsync(SHORT_DEADLINE_MS);
    await server.until(() => server.questionReplies().length === 1);
    (await server.turn()).askPermission({ id: permission });
    await room.until(() => room.messages.filter((posted) => posted.content === approvalPrompt(permission)).length === 2);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(server.permissionReplies()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await server.until(() => server.permissionReplies().length === 1);

    expect(server.permissionReplies()).toEqual([[permission, expected]]);
    expect(server.questionReplies()).toEqual([[question, DECLINED]]);
    await room.until(() => room.events("error").length === 2);
    expect(room.events("error").map((event) => event.content)).toEqual([
      SAYS.questionTimedOut(question),
      SAYS.approvalTimedOut(permission, expected),
    ]);
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.noLongerPending("permission", permission)]);
  });

  // A question with nothing to answer is rejected under every policy, rather than left blocking OpenCode.
  it("approves automatically under auto_accept, and still asks the room its questions", async () => {
    await using session = await opencodeRoom({ approvalMode: "auto_accept", questionMode: "manual" });
    const { room, server } = session;
    await session.start(async (turn) => {
      const asks = [turn.askPermission({ id: "per_auto" }), turn.askQuestion([], "que_empty"), turn.askQuestion([{ question: "Proceed?" }], "que_ask")];
      await Promise.all(asks.map((ask) => ask.reply));
      turn.answer("Done.");
    });
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Proceed?" }], "que_ask"));
    // OpenCode resumes on its reply event, so the answer can land before the room's acknowledgement.
    expect(await room.exchange(OWNER, "yes")).toContain(SAYS.questionAnswered("que_ask"));

    await room.nextMessage((posted) => posted.content === "Done.");
    expect(server.permissionReplies()).toEqual([["per_auto", "once"]]);
    expect(new Map(server.questionReplies())).toEqual(new Map<string, unknown>([["que_empty", []], ["que_ask", [["yes"]]]]));
    expect(room.messages).not.toContainEqual(expect.objectContaining({ content: approvalPrompt("per_auto") }));
  });

  it("declines approvals and rejects questions without asking the room under auto_decline and auto_reject", async () => {
    const reports = recordRuntimeActivity();
    await using session = await opencodeRoom({ approvalMode: "auto_decline", questionMode: "auto_reject" });
    const { room, server } = session;
    await session.start(async (turn) => {
      const asks = [turn.askPermission({ id: "per_auto" }), turn.askQuestion([], "que_empty"), turn.askQuestion([{ question: "Proceed?" }], "que_ask")];
      await Promise.all(asks.map((ask) => ask.reply));
      turn.answer("Done.");
    });

    await room.nextMessage((posted) => posted.content === "Done.");
    expect(server.permissionReplies()).toEqual([["per_auto", "reject"]]);
    expect(new Map(server.questionReplies())).toEqual(new Map<string, unknown>([["que_empty", []], ["que_ask", DECLINED]]));
    expect(room.messages.map((posted) => posted.content)).toEqual(["Done."]);
    expect(reports.entries.some(({ activity }) => activity?.kind === "permission")).toBe(false);
  });

  it("fails the turn when OpenCode refuses a room's reply, drops the sibling asks, and serves the next request on the same session", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const [refused, sibling] = ["per_refused", "per_sibling"];
    const first = await session.start((turn) => {
      turn.askPermission({ id: refused });
      turn.askPermission({ id: sibling });
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(sibling));
    server.failNext("POST /permission/per_:id/reply", { status: 503, body: { name: "UnavailableError", data: { message: "busy" } } });

    const reply = await room.say(OWNER, `approve ${refused}`);
    expect(await room.outcome(reply)).toBe("failed");
    expect(await room.outcome(first)).toBe("processed");
    const [failure] = room.events(FAILURE_EVENT_TYPE);
    expect(failure?.metadata?.failure).toMatchObject({ code: "503" });
    expect(await room.exchange(OWNER, `approve ${sibling}`)).toEqual([SAYS.noLongerPending("permission", sibling)]);
    await server.until(() => server.requestsTo("POST", /\/abort$/).length === 1);

    const next = await session.start((turn) => turn.answer("Second answer."), "Try again");
    await room.nextMessage((posted) => posted.content === "Second answer.");
    expect(await room.outcome(next)).toBe("processed");
    // The failed turn's session was aborted, so the retry opens a fresh one with the room's history replayed.
    const prompts = server.requestsTo("POST", /\/prompt_async$/);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.path).not.toBe(prompts[0]!.path);
    expect(prompts[1]!.body.parts).toEqual([{ type: "text", text: expect.stringContaining("Recovered room history") }]);
  });

  it("lets a reply that claimed an ask while its prompt was failing answer it, and rejects an unclaimed one on OpenCode", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const landed = "per_landed";
    await session.start(async (turn) => {
      await turn.askPermission({ id: landed }).reply;
      turn.answer("Done.");
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(landed));
    const failedPrompt = room.holdMessage((content) => content === approvalPrompt("per_claimed"), { error: new Error("platform timed out") });
    const claimed = (await server.turn()).askPermission({ id: "per_claimed" });
    await failedPrompt.sending;

    expect(await room.exchange(OWNER, "approve per_claimed")).toEqual([SAYS.approvalHandled("per_claimed", "once")]);
    failedPrompt.release();
    expect(await room.exchange(OWNER, `approve ${landed}`)).toContain(SAYS.approvalHandled(landed, "once"));

    await room.nextMessage((posted) => posted.content === "Done.");
    expect(await claimed.reply).toEqual({ reply: "once" });
    expect(server.permissionReplies()).toEqual([["per_claimed", "once"], [landed, "once"]]);
    expect(room.events(FAILURE_EVENT_TYPE)).toEqual([]);
  });

  it("mentions the requester on an ask raised after the turn's answer went out", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const message = await session.start((turn) => turn.answer("Done."));
    await room.nextMessage((posted) => posted.content === "Done.");
    expect(await room.outcome(message)).toBe("processed");

    const { reply } = (await server.turn()).askPermission({ id: "per_late" });
    expect(await room.nextMessage((posted) => posted.content === approvalPrompt("per_late"))).toMatchObject({ mentions: [OWNER] });
    expect(await room.exchange(OWNER, "approve per_late")).toEqual([SAYS.approvalHandled("per_late", "once")]);
    expect(await reply).toEqual({ reply: "once" });
    expect(server.requestsTo("POST", /\/abort$/)).toEqual([]);
  });

  it("holds a requester's message while OpenCode waits on an approval, and runs it as the next turn", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const permission = "per_busy";
    await session.start(async (turn) => {
      await turn.askPermission({ id: permission }).reply;
      turn.answer("Done.");
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    server.onPrompt((turn) => turn.answer("It is done."));

    const hurry = await room.say(OWNER, "Is it done yet?");
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);
    expect(await room.outcome(hurry)).toBe("processed");

    expect(room.messages.map((posted) => posted.content)).toEqual([
      approvalPrompt(permission),
      SAYS.approvalHandled(permission, "once"),
      "Done.",
      "It is done.",
    ]);
    const prompts = server.requestsTo("POST", /\/prompt_async$/);
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1]?.body)).toContain("Is it done yet?");
    expect(room.events("error")).toEqual([]);
  });

  it("tells a late room reply that an expiry already replying owns its ask, and lets that expiry own a redelivery", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ approvalWaitTimeoutMs: DEADLINE_MS, questionWaitTimeoutMs: DEADLINE_MS });
    const { room, server } = session;
    const [permission, question] = ["per_expiring", "que_expiring"];
    await session.start(async (turn) => {
      const asks = [turn.askPermission({ id: permission }), turn.askQuestion([{ question: "Proceed?" }], question)];
      await Promise.all(asks.map((ask) => ask.reply));
      turn.idle();
    });
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Proceed?" }], question));
    const expiryReplies = [server.hold("POST /permission/per_:id/reply"), server.hold("POST /question/que_:id/reply")];

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    await Promise.all(expiryReplies.map((reply) => reply.sending));
    // The expiries own both asks now: a reply naming one during the room's hold is consumed, and only its sender is told.
    expect(await room.sayAndSettle(APPROVER, `approve ${permission}`)).toEqual({
      outcome: "processed",
      messages: [expect.objectContaining({ content: SAYS.noLongerPending("permission", permission), mentions: [APPROVER] })],
    });
    expect(await room.sayAndSettle(APPROVER, `reject ${question}`)).toEqual({
      outcome: "processed",
      messages: [expect.objectContaining({ content: SAYS.noLongerPending("question", question), mentions: [APPROVER] })],
    });
    // With no live ask to answer, this is an ordinary message: held until the turn ends.
    const later = await room.say(OWNER, "yes please");
    // OpenCode redelivers the ask being expired; the marker behind it shows it was handled, and not prompted again.
    const turn = await server.turn();
    turn.askPermission({ id: permission });
    turn.askPermission({ id: "per_marker" });
    await room.nextMessage((posted) => posted.content === approvalPrompt("per_marker"));
    server.onPrompt((next) => next.answer(DONE));
    expiryReplies.forEach((reply) => reply.release());
    expect(await room.outcome(later)).toBe("processed");
    expect(room.messages.at(-1)?.content).toBe(DONE);
    expect(room.events("error").map((event) => event.content).sort()).toEqual([
      MISSING_REPLY.content,
      SAYS.approvalTimedOut(permission, "reject"),
      SAYS.questionTimedOut(question),
    ].sort());

    // Once the expiry has landed, the same reply hears the same thing.
    expect(await room.exchange(APPROVER, `approve ${permission}`)).toEqual([SAYS.noLongerPending("permission", permission)]);

    expect(server.permissionReplies()).toEqual([[permission, "reject"]]);
    expect(server.questionReplies()).toEqual([[question, DECLINED]]);
    expect(room.messages.filter((posted) => posted.content === approvalPrompt(permission))).toHaveLength(1);
  });

  it("rejects an approval on OpenCode when the room never got its prompt, fails the turn, and starts fresh next time", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const refused = room.holdMessage((content) => content === approvalPrompt("per_unseen"), { error: new Error("platform unavailable") });
    const message = await session.start((turn) => void turn.askPermission({ id: "per_unseen" }));
    await refused.sending;
    refused.release();

    expect(await room.outcome(message)).toBe("failed");
    await server.until(() => server.permissionReplies().length === 1);
    expect(server.permissionReplies()).toEqual([["per_unseen", "reject"]]);
    expect(server.permissionFeedback(), "a reject that only unblocks OpenCode ends its loop").toEqual([["per_unseen", undefined]]);
    expect(room.events(FAILURE_EVENT_TYPE)).toEqual([]);

    const next = await session.start((turn) => turn.answer("Fresh start."), "Try again");
    await room.nextMessage((posted) => posted.content === "Fresh start.");
    expect(await room.outcome(next)).toBe("processed");
    expect(server.requestsTo("POST", /^\/session$/)).toHaveLength(2);
  });

  it.each([
    { reply: "an automatic approval", config: { approvalMode: "auto_accept" }, waitMs: 0 },
    { reply: "an expired approval's reply", config: { approvalWaitTimeoutMs: DEADLINE_MS }, waitMs: DEADLINE_MS },
  ] as const)("reports $reply OpenCode refuses once, with no timeout notice", async ({ config, waitMs }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ turnTimeoutMs: DEADLINE_MS * 2, ...config });
    const { room, server } = session;
    server.failNext("POST /permission/per_:id/reply", { status: 503, body: { name: "UnavailableError", data: { message: "busy" } } });
    const reply = server.awaitRequest("POST", "/permission/per_asked/reply");
    await session.start((turn) => void turn.askPermission({ id: "per_asked" }));
    if (waitMs > 0) {
      await room.nextMessage((posted) => posted.content === approvalPrompt("per_asked"));
      await vi.advanceTimersByTimeAsync(waitMs);
    }
    await reply;
    await room.until(() => room.events(FAILURE_EVENT_TYPE).length === 1);
    expect(room.events(FAILURE_EVENT_TYPE)[0]?.metadata?.failure).toMatchObject({ code: "503" });
    expect(room.events("error").map((event) => event.content)).toEqual([room.events(FAILURE_EVENT_TYPE)[0]?.content]);
    expect(server.eventStreamCount).toBe(1);
  });

  it("blames only the timeout when a reply still in flight is refused after its turn gave up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ approvalMode: "auto_accept", turnTimeoutMs: DEADLINE_MS });
    const { room, server } = session;
    const inFlight = server.hold("POST /permission/per_:id/reply");
    server.failNext("POST /permission/per_:id/reply", { status: 503, body: "busy" });
    const message = await session.start((turn) => void turn.askPermission());
    await inFlight.sending;

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    expect(await room.outcome(message)).toBe("failed");
    inFlight.release();
    await server.until(() => server.requestsTo("POST", /\/abort$/).length === 1);

    expect(room.events(FAILURE_EVENT_TYPE).map((event) => event.metadata?.failure)).toEqual([expect.objectContaining({ code: "timeout" })]);
  });

  it("lets an approval expire while its prompt is still being posted, and finishes the turn on that reply", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ approvalWaitTimeoutMs: SHORT_DEADLINE_MS, turnTimeoutMs: DEADLINE_MS });
    const { room, server } = session;
    const slowPrompt = room.holdMessage((content) => content === approvalPrompt("per_slow"));
    const message = await session.start(async (turn) => {
      await turn.askPermission({ id: "per_slow" }).reply;
      turn.answer("Went ahead without it.");
    });
    await slowPrompt.sending;

    await vi.advanceTimersByTimeAsync(SHORT_DEADLINE_MS);
    await room.until(() => room.events("error").length === 1);
    slowPrompt.release();

    await room.nextMessage((posted) => posted.content === "Went ahead without it.");
    expect(await room.outcome(message)).toBe("processed");
    expect(server.permissionReplies()).toEqual([["per_slow", "reject"]]);
    expect(server.permissionFeedback()).toEqual([["per_slow", REJECTED_PERMISSION_FEEDBACK]]);
    expect(room.events("error").map((event) => event.content)).toEqual([SAYS.approvalTimedOut("per_slow", "reject")]);
  });

  it("drops a room's open asks when the agent leaves it mid-turn", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const permission = "per_dropped";
    const message = await session.start((turn) => void turn.askPermission({ id: permission }));
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    expect(await room.outcome(message)).toBe("processed");

    await room.remove();
    await server.until(() => server.mcpDeregistrations().length === 1);

    expect(server.permissionReplies()).toEqual([]);
    expect(room.failures, "a cancelled turn is not a missing reply").toEqual([]);
    expect(room.messages.filter((posted) => posted.content === approvalPrompt(permission))).toHaveLength(1);
  });
});
