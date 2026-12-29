/**
 * OpenCode in a Band room, end to end: people talk in the room through the
 * real platform runtime, and the adapter's real HTTP client talks to an
 * OpenCode server on a local port. Each flow asserts what the room saw, what
 * OpenCode was sent, and how the platform settled each message.
 */
import { chatRoomTopic } from "@band-ai/band-sdk-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OpencodeAdapter } from "../../src/adapters/opencode";
import { OPENCODE_DECISION_MESSAGES as SAYS, formatQuestionPrompt } from "../../src/adapters/opencode/messages";
import { createDeferred } from "../../src/core/deferred";
import { SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { AGENT_ID, BandPlatform } from "../support/fakes/band/bandPlatform";
import { FakeOpencodeServer } from "../support/fakes/agents/fakeOpencodeServer";
import { TOOL_REPLY } from "../support/contracts/turnOutcomeContract";

import { DEADLINE_MS, DONE, OWNER, PEOPLE, ROOM, TURN_TIMEOUT_MS, approvalPrompt, approvedThenDone, opencodeRoom } from "../support/utils/opencodeRoom";

describe("OpenCode holds the room's other work until a handed-back turn ends", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers a follow-up sent after the closing reply but before OpenCode goes idle, as its own turn", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const permission = "per_closing";
    const idle = createDeferred();
    await session.start(async (turn) => {
      await turn.askPermission({ id: permission }).reply;
      await turn.callTool(SEND_MESSAGE_TOOL_NAME, { ...ROOM, content: TOOL_REPLY, mentions: ["@owner"] });
      await idle.promise;
      turn.idle();
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);
    await room.nextMessage((posted) => posted.content === TOOL_REPLY);
    server.onPrompt((turn) => turn.answer("Marker 42."));

    const followUp = await room.say(OWNER, "Which marker?");
    idle.resolve();

    expect(await room.outcome(followUp)).toBe("processed");
    expect(room.messages.at(-1)?.content).toBe("Marker 42.");
    expect(JSON.stringify(server.requestsTo("POST", /\/prompt_async$/)[1]?.body)).toContain("Which marker?");
    expect(room.events("error")).toEqual([]);
  });

  it("runs the messages that waited, in arrival order and each as its own turn, after the decision it waited on", async () => {
    await using session = await opencodeRoom();
    const { room, server, platform } = session;
    const permission = "per_order";
    const asked = await session.start(approvedThenDone(permission));
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    server.onPrompt((turn) => turn.answer("First answer."));
    server.onPrompt((turn) => turn.answer("Second answer."));

    const first = await room.say(OWNER, "First question");
    const second = await room.say(OWNER, "Second question");
    const approval = await room.say(OWNER, `approve ${permission}`);
    expect(await room.outcome(second)).toBe("processed");

    expect(room.messages.map((posted) => posted.content)).toEqual([
      approvalPrompt(permission), SAYS.approvalHandled(permission, "once"), DONE, "First answer.", "Second answer.",
    ]);
    const processed = platform.rest.settled.entries.filter((entry) => entry.outcome === "processed").map((entry) => entry.messageId);
    expect(processed).toEqual([asked, approval, first, second]);
    const prompts = server.requestsTo("POST", /\/prompt_async$/).map((request) => JSON.stringify(request.body));
    expect(prompts[1]).toContain("First question");
    expect(prompts[2]).toContain("Second question");
  });

  it("lets a waiting message run once the handed-back turn times out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ turnTimeoutMs: TURN_TIMEOUT_MS, approvalWaitTimeoutMs: TURN_TIMEOUT_MS * 2 });
    const { room, server } = session;
    const stuck = await session.start((turn) => void turn.askPermission({ id: "per_stuck" }));
    expect(await room.outcome(stuck)).toBe("processed");
    server.onPrompt((turn) => turn.answer("Back to work."));

    const waiting = await room.say(OWNER, "Still there?");
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);

    expect(await room.outcome(waiting)).toBe("processed");
    expect(room.messages.at(-1)?.content).toBe("Back to work.");
  });

  it("stops during a handed-back turn without marking the message that waited, so Band serves it again", async () => {
    await using session = await opencodeRoom();
    const { room, platform } = session;
    const [first, second] = ["per_stop_1", "per_stop_2"];
    await session.start(async (turn) => {
      await turn.askPermission({ id: first }).reply;
      await turn.askPermission({ id: second }).reply;
      turn.answer(DONE);
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(first));

    const waiting = await room.say(OWNER, "Is it done yet?");
    // A control queued behind the waiting message: once it settles, the room has seen both.
    expect(await room.exchange(OWNER, `approve ${first}`)).toEqual([SAYS.approvalHandled(first, "once")]);
    await room.nextMessage((posted) => posted.content === approvalPrompt(second));
    await platform[Symbol.asyncDispose]();

    expect(room.outcomes(waiting)).toEqual([]);
    expect((await platform.rest.getNextMessage({ chatId: room.id }))?.id).toBe(waiting);
  });

  it("leaves an approval the socket missed waiting until the ask expires, then tells its sender the ask is gone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ approvalWaitTimeoutMs: DEADLINE_MS });
    const { room, server, platform } = session;
    const permission = "per_offline";
    await session.start(approvedThenDone(permission));
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    server.onPrompt((turn) => turn.answer("It is done."));

    const waiting = await room.say(OWNER, "Is it done yet?");
    const approval = room.postBeforeConnect(OWNER, `approve ${permission}`);
    platform.transport.triggerRejoin(chatRoomTopic(room.id));
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    expect(await room.outcome(waiting)).toBe("processed");
    expect(await room.outcome(approval)).toBe("processed");
    expect(server.permissionReplies()).toEqual([[permission, "reject"]]);
    expect(room.messages.map((posted) => posted.content)).toContain(SAYS.noLongerPending("permission", permission));
    expect(server.requestsTo("POST", /\/prompt_async$/)).toHaveLength(2);
  });

  it("runs a bootstrap message aimed at a held room as the next turn, not beside the one handed back", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const permission = "per_bootstrap";
    await session.start(approvedThenDone(permission));
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    server.onPrompt((turn) => turn.answer("Bootstrapped answer."));

    const bootstrapped = room.bootstrap(OWNER, "Picked up from Linear");
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);
    await bootstrapped.ran;

    expect(await room.outcome(bootstrapped.id)).toBe("processed");
    expect(room.messages.map((posted) => posted.content)).toEqual([
      approvalPrompt(permission), SAYS.approvalHandled(permission, "once"), DONE, "Bootstrapped answer.",
    ]);
    expect(room.events("error")).toEqual([]);
  });

  it("does not take free text sent before a question was asked as its answer", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const [permission, question] = ["per_before", "que_late"];
    const proceed = createDeferred();
    await session.start(async (turn) => {
      await turn.askPermission({ id: permission }).reply;
      await proceed.promise;
      await turn.askQuestion([{ question: "Which file?" }], question).reply;
      turn.answer(DONE);
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);
    server.onPrompt((turn) => turn.answer("Noted."));

    const early = await room.say(OWNER, "src/a.ts");
    // A control behind the free text: once it settles, the room has classified both.
    await room.outcome(await room.say(OWNER, `approve ${permission}`));
    proceed.resolve();
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Which file?" }], question));
    await room.outcome(await room.say(OWNER, "src/b.ts"));

    expect(await room.outcome(early)).toBe("processed");
    expect(server.questionReplies()).toEqual([[question, [["src/b.ts"]]]]);
    expect(room.messages.at(-1)?.content).toBe("Noted.");
    expect(JSON.stringify(server.requestsTo("POST", /\/prompt_async$/)[1]?.body)).toContain("src/a.ts");
  });

  it("holds the room for a turn that asks before OpenCode has accepted its prompt", async () => {
    await using session = await opencodeRoom();
    const { room, server } = session;
    const permission = "per_early";
    const accepted = server.holdPromptAcceptance();
    await session.start(approvedThenDone(permission));
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    server.onPrompt((turn) => turn.answer("It is done."));

    const waiting = await room.say(OWNER, "Is it done yet?");
    accepted.release();
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);

    expect(await room.outcome(waiting)).toBe("processed");
    expect(room.messages.map((posted) => posted.content)).toEqual([
      approvalPrompt(permission), SAYS.approvalHandled(permission, "once"), DONE, "It is done.",
    ]);
  });

  it("never treats the agent's own ask prompt, served again after a reconnect, as a decision", async () => {
    await using session = await opencodeRoom();
    const { room, server, platform } = session;
    const permission = "per_echo";
    await session.start(approvedThenDone(permission));
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));

    room.postBeforeConnect(AGENT_ID, `approve ${permission}`, { senderType: "Agent" });
    platform.transport.triggerRejoin(chatRoomTopic(room.id));
    expect(await room.exchange(OWNER, `reject ${permission}`)).toEqual([SAYS.approvalHandled(permission, "reject")]);
    await room.nextMessage((posted) => posted.content === DONE);

    expect(server.permissionReplies()).toEqual([[permission, "reject"]]);
  });

  it("does not run a decision reply again after the hold when Band refused its processed mark", async () => {
    await using session = await opencodeRoom();
    const { room, server, platform } = session;
    const permission = "per_once";
    expect(await room.outcome(await session.start(approvedThenDone(permission)))).toBe("processed");
    platform.transport.triggerRejoin(chatRoomTopic(room.id));
    const refusedMark = room.holdNextProcessed({ error: new Error("processed mark refused") });

    const said = room.say(OWNER, `approve ${permission}`);
    const [refusedId] = await refusedMark.sending;
    refusedMark.release();
    const approval = await said;
    expect(refusedId).toBe(approval);

    await room.nextMessage((posted) => posted.content === DONE);
    expect(await room.outcome(approval)).toBe("processed");
    expect(server.permissionReplies()).toEqual([[permission, "once"]]);
    expect(room.messages.map((posted) => posted.content)).toEqual([
      approvalPrompt(permission), SAYS.approvalHandled(permission, "once"), DONE,
    ]);
  });

  it("keeps the room held when a waiting message's own turn is handed back, during the catch-up after a hold", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using session = await opencodeRoom({ approvalWaitTimeoutMs: DEADLINE_MS });
    const { room, server, platform } = session;
    await session.start(approvedThenDone("per_a"));
    await room.nextMessage((posted) => posted.content === approvalPrompt("per_a"));
    server.onPrompt(approvedThenDone("per_b1"));
    server.onPrompt((turn) => turn.answer("B2 answer."));

    const b1 = await room.say(OWNER, "B1 question");
    const b2 = await room.say(OWNER, "B2 question");
    const approval = room.postBeforeConnect(OWNER, "approve per_a");
    platform.transport.triggerRejoin(chatRoomTopic(room.id));
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    await room.nextMessage((posted) => posted.content === approvalPrompt("per_b1"));
    expect(room.outcomes(b2)).toEqual([]);
    expect(await room.exchange(OWNER, "approve per_b1")).toEqual([SAYS.approvalHandled("per_b1", "once")]);

    expect(await room.outcome(approval)).toBe("processed");
    expect(room.outcomes(b1)).toEqual(["processed"]);
    expect(room.outcomes(b2)).toEqual(["processed"]);
    expect(server.permissionReplies()).toEqual([["per_a", "reject"], ["per_b1", "once"]]);
    expect(room.messages.map((posted) => posted.content)).toContain("B2 answer.");
    expect(room.events("error").map((event) => event.content)).toEqual([SAYS.approvalTimedOut("per_a", "reject")]);
    expect(server.requestsTo("POST", /\/prompt_async$/)).toHaveLength(3);
  });

  it("holds the rest of a startup backlog behind a backlog turn that is handed back", async () => {
    await using server = await FakeOpencodeServer.start();
    const adapter = new OpencodeAdapter({ config: { baseUrl: server.url, approvalMode: "manual" } });
    server.onPrompt(approvedThenDone("per_x"));
    server.onPrompt((turn) => turn.answer("Y answer."));
    await using platform = await BandPlatform.start(adapter, PEOPLE);
    platform.rest.addRoom("room-1");
    platform.postBeforeConnect("room-1", OWNER, "X question");
    const y = platform.postBeforeConnect("room-1", OWNER, "Y question");
    const room = await platform.room("room-1");

    await room.nextMessage((posted) => posted.content === approvalPrompt("per_x"));
    expect(await room.exchange(OWNER, "approve per_x")).toEqual([SAYS.approvalHandled("per_x", "once")]);

    expect(await room.outcome(y)).toBe("processed");
    expect(room.messages.at(-1)?.content).toBe("Y answer.");
    expect(room.events("error")).toEqual([]);
  });

  it("does not let a reconnect take free text that waited from before a question as its answer", async () => {
    await using session = await opencodeRoom();
    const { room, server, platform } = session;
    const [permission, question] = ["per_before", "que_late"];
    const proceed = createDeferred();
    await session.start(async (turn) => {
      await turn.askPermission({ id: permission }).reply;
      await proceed.promise;
      await turn.askQuestion([{ question: "Which file?" }], question).reply;
      turn.answer(DONE);
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);
    server.onPrompt((turn) => turn.answer("Noted."));
    const early = await room.say(OWNER, "src/a.ts");
    proceed.resolve();
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Which file?" }], question));

    platform.transport.triggerRejoin(chatRoomTopic(room.id));
    // Queued behind the reconnect, so the scan has finished once this is answered.
    expect(await room.outcome(await room.say(OWNER, "src/b.ts"))).toBe("processed");

    expect(server.questionReplies()).toEqual([[question, [["src/b.ts"]]]]);
    expect(await room.outcome(early)).toBe("processed");
    expect(room.messages.at(-1)?.content).toBe("Noted.");
  });

  it("does not let a reconnect take free text the catch-up left waiting as a later question's answer", async () => {
    await using server = await FakeOpencodeServer.start();
    const adapter = new OpencodeAdapter({ config: { baseUrl: server.url, approvalMode: "manual" } });
    const question = "que_x";
    server.onPrompt(async (turn) => {
      await turn.askQuestion([{ question: "Which file?" }], question).reply;
      turn.answer(DONE);
    });
    server.onPrompt((turn) => turn.answer("Noted."));
    await using platform = await BandPlatform.start(adapter, PEOPLE);
    platform.rest.addRoom("room-1");
    platform.postBeforeConnect("room-1", OWNER, "X question");
    const early = platform.postBeforeConnect("room-1", OWNER, "src/a.ts");
    const room = await platform.room("room-1");
    await room.nextMessage((posted) => posted.content === formatQuestionPrompt([{ question: "Which file?" }], question));

    platform.transport.triggerRejoin(chatRoomTopic(room.id));
    // Queued behind the reconnect, so the scan has finished once this is answered.
    expect(await room.outcome(await room.say(OWNER, "src/b.ts"))).toBe("processed");

    expect(server.questionReplies()).toEqual([[question, [["src/b.ts"]]]]);
    expect(await room.outcome(early)).toBe("processed");
    expect(room.messages.at(-1)?.content).toBe("Noted.");
  });
});
