
import { BandError } from "@band-ai/rest-client";

import { describe, expect, it, onTestFinished } from "vitest";

import { GenericAdapter } from "../../../src/adapters/GenericAdapter";
import { runUntilReleased } from "../../../src/adapters/shared/runUntilReleased";
import { createDeferred } from "../../../src/core/deferred";
import { NoopLogger } from "../../../src/core/logger";
import { BandPlatform, person } from "../../support/fakes/band/bandPlatform";
import type { HeldCall } from "../../support/utils/callHolds";
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { holdJournalAppend } from "../../support/utils/turnJournalSupport";
import { MENTION, OWNER, ROOM, journalRecords, reported, serviceUnavailable, startProcess, type Handler } from "../../support/utils/turnJournalRuntime";

/** The message `ControlAwareAdapter` takes as a control message, run as a nested turn. */
const CONTROL = "CONTROL: proceed";

class ControlAwareAdapter extends GenericAdapter {
  public isControlMessage(message: { content: string }): boolean {
    return message.content === CONTROL;
  }
}

describe("the turn journal across a restart", () => {
  it("does not post a reply whose turn is interrupted while its record is written", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const append = await holdJournalAppend((line) => line.includes('"t":"reply.intent"'));
    const sent = createDeferred<unknown>();
    const { events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("late", ["@owner"]).then(sent.resolve, sent.resolve);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await append.entered;

    platform.control("interrupt", ROOM);
    await events.next((event) => event.type === "turn.stopped");
    append.release();

    // The turn was cut short after its intent stood: the reply is refused, and its
    // refusal is recorded. Its message is settled and consumed with its turn's end.
    const error = await sent.promise;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("cut short");
    expect(await room.outcome(inbound)).toBe("processed");
    expect(room.messages).toEqual([]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "turn.done", "reply.refused"]);
  });

  it("refuses a late reply from a turn cut short while its handler still runs", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const parked = createDeferred();
    onTestFinished(() => parked.resolve());
    const late = createDeferred<unknown>();
    const { events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await parked.promise;
      await tools.sendMessage("late", ["@owner"]).then(late.resolve, late.resolve);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await events.next((event) => event.type === "turn.started");

    platform.control("interrupt", ROOM);
    await events.next((event) => event.type === "turn.stopped");

    // The turn stopped while its handler still runs: its late reply must stay refused.
    parked.resolve();
    const error = await late.promise;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("cut short");
    expect(room.messages).toEqual([]);
    expect(await room.outcome(inbound)).toBe("processed");
  });

  it("still refuses a late reply from the outer cut-short turn after a nested control turn ends", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const parked = createDeferred();
    onTestFinished(() => parked.resolve());
    const late = createDeferred<unknown>();
    const controlDone = createDeferred();
    const { events } = await startProcess(platform, journalDir, async ({ message, tools }) => {
      if (message.content === CONTROL) {
        await tools.turn.settle();
        controlDone.resolve();
        return;
      }
      await parked.promise;
      await tools.sendMessage("late", ["@owner"]).then(late.resolve, late.resolve);
    }, { adapter: ControlAwareAdapter });

    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await events.next((event) => event.type === "turn.started");

    platform.control("interrupt", ROOM);
    await events.next((event) => event.type === "turn.stopped");

    // A nested control turn runs and ends during the cut-short hold; the outer
    // turn's late reply must still be refused after it.
    const control = await room.say(OWNER, CONTROL);
    await controlDone.promise;
    expect(await room.outcome(control)).toBe("processed");

    parked.resolve();
    const error = await late.promise;
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("cut short");
    expect(room.messages).toEqual([]);
    expect(await room.outcome(inbound)).toBe("processed");
  });

  it("replies normally after a nested control turn is also cut short during an outer hold", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const outerParked = createDeferred();
    const nestedParked = createDeferred();
    onTestFinished(() => {
      outerParked.resolve();
      nestedParked.resolve();
    });
    const late = createDeferred<unknown>();

    const nestedStarted = createDeferred();
    const { events } = await startProcess(platform, journalDir, async ({ message, tools }) => {
      if (message.content === CONTROL) {
        nestedStarted.resolve();
        await nestedParked.promise;
        return;
      }
      if (message.content.includes("fresh")) {
        await tools.sendMessage("fresh reply", ["@owner"]);
        return;
      }
      await outerParked.promise;
      await tools.sendMessage("late", ["@owner"]).then(late.resolve, late.resolve);
    }, { adapter: ControlAwareAdapter });

    await room.say(OWNER, `${MENTION} hello`);
    await events.next((event) => event.type === "turn.started");

    platform.control("interrupt", ROOM);
    await events.next((event) => event.type === "turn.stopped");

    void room.say(OWNER, CONTROL);
    await nestedStarted.promise;
    const stoppedSoFar = events.entries.length;
    platform.control("interrupt", ROOM);
    await events.next((event) => event.type === "turn.stopped", stoppedSoFar);

    // The outer turn's hold ends first while the nested one's still stands.
    outerParked.resolve();
    await late.promise;

    nestedParked.resolve();
    // Once both cut-short turns end, the room's next turn replies normally.
    expect(await room.exchange(OWNER, `${MENTION} fresh`)).toEqual(["fresh reply"]);
  });
});

describe("a detached turn's reply while a control turn runs", () => {
  it("posts the detached turn's reply though only the control turn was interrupted", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const decided = createDeferred();
    const controlParked = createDeferred();
    onTestFinished(() => {
      decided.resolve();
      controlParked.resolve();
    });
    const answered = createDeferred<unknown>();
    const { events } = await startProcess(platform, tmpRoot(), async ({ message, tools }) => {
      if (message.content === CONTROL) {
        await controlParked.promise;
        return;
      }
      // A decision wait: the turn detaches and answers once decided.
      await runUntilReleased(tools, async () => {
        await decided.promise;
        await tools.sendMessage("answer", ["@owner"]).then(answered.resolve, answered.resolve);
      }, Promise.resolve(), new NoopLogger(), {}, () => undefined);
    }, { adapter: ControlAwareAdapter });

    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await room.outcome(inbound);

    // A control turn runs during the detached turn's hold; Band interrupts it alone.
    void room.say(OWNER, CONTROL);
    await events.next((event) => event.type === "turn.started" && event.messageId !== inbound);
    platform.control("interrupt", ROOM);
    await events.next((event) => event.type === "turn.stopped");

    decided.resolve();
    expect(await answered.promise).toMatchObject({ id: expect.any(String) });
    expect(room.messages.map((posted) => posted.content)).toEqual(["answer"]);
  });
});

describe("a stopped message whose first reply is still posting", () => {
  it("does not answer it again on play: the replay waits for the reply in flight", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const firstPost = room.holdMessage((content) => content === "reply from run 1");
    const cancelled = createDeferred();
    onTestFinished(() => cancelled.resolve());
    let runs = 0;
    const { events } = await startProcess(platform, tmpRoot(), async ({ tools }) => {
      runs += 1;
      if (runs === 1) {
        // As an MCP tool call a cancelled SDK query leaves running: the post is admitted and in flight,
        // and the adapter honours the stop by ending its turn without waiting on it.
        void tools.sendMessage("reply from run 1", ["@owner"]).catch(() => undefined);
        await cancelled.promise;
        return;
      }
      await tools.sendMessage("reply from run 2", ["@owner"]);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await firstPost.sending;
    platform.control("stop", ROOM);
    await events.next((event) => event.type === "turn.stopped");
    cancelled.resolve();

    // Band serves the message again on play while its first reply is still posting.
    const served = platform.rest.nextMessageHolds.hold((roomId) => roomId === ROOM);
    platform.control("play", ROOM);
    await served.sending;
    served.release();
    firstPost.release();

    expect(await room.outcome(inbound)).toBe("processed");
    expect(room.messages.map((posted) => posted.content)).toEqual(["reply from run 1"]);
    expect(runs).toBe(1);
  });

  it("reports the first reply's unknown delivery before the replay answers the message again", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const firstPost = room.holdMessage((content) => content === "reply from run 1", { error: serviceUnavailable() });
    const cancelled = createDeferred();
    onTestFinished(() => cancelled.resolve());
    let runs = 0;
    const reportedBeforeReplay: number[] = [];
    const journalDir = tmpRoot();
    const { events } = await startProcess(platform, journalDir, async ({ tools }) => {
      runs += 1;
      if (runs === 1) {
        void tools.sendMessage("reply from run 1", ["@owner"]).catch(() => undefined);
        await cancelled.promise;
        return;
      }
      reportedBeforeReplay.push(reported(events).length);
      await tools.sendMessage("reply from run 2", ["@owner"]);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await firstPost.sending;
    platform.control("stop", ROOM);
    await events.next((event) => event.type === "turn.stopped");
    cancelled.resolve();

    // Band serves the message again on play; the first reply then ends unknown while the replay waits on it.
    const served = platform.rest.nextMessageHolds.hold((roomId) => roomId === ROOM);
    platform.control("play", ROOM);
    await served.sending;
    served.release();
    firstPost.release();

    expect(await room.outcome(inbound)).toBe("processed");
    expect(reportedBeforeReplay).toEqual([1]);
    expect(reported(events)).toEqual([{ type: "delivery.unrecorded", roomId: ROOM, messageId: inbound }]);
    expect(room.messages.map((posted) => posted.content)).toEqual(["reply from run 2"]);
  });

  it("refuses a reply queued behind the first once the turn is cut short, so the replay's answer is the only one", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    // Band refuses run 1's first reply, so the message stands unanswered and replays.
    const firstPost = room.holdMessage((content) => content === "run 1 first", {
      error: new BandError({ statusCode: 422, body: { error: { code: "validation_error", message: "refused" } } }),
    });
    const cancelled = createDeferred();
    onTestFinished(() => cancelled.resolve());
    const queued = createDeferred<unknown>();
    let runs = 0;
    const { events } = await startProcess(platform, tmpRoot(), async ({ tools }) => {
      runs += 1;
      if (runs === 1) {
        // Two parallel replies, as MCP calls a cancelled query leaves running: the second,
        // admitted before the stop, waits behind the first.
        void tools.sendMessage("run 1 first", ["@owner"]).catch(() => undefined);
        void tools.sendMessage("run 1 second", ["@owner"]).then(queued.resolve, queued.resolve);
        await cancelled.promise;
        return;
      }
      await tools.sendMessage("run 2", ["@owner"]);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await firstPost.sending;
    platform.control("stop", ROOM);
    const stoppedAt = events.entries.length;
    await events.next((event) => event.type === "turn.stopped");
    cancelled.resolve();

    const served = platform.rest.nextMessageHolds.hold((roomId) => roomId === ROOM);
    platform.control("play", ROOM);
    await served.sending;
    served.release();
    firstPost.release();

    expect(await room.outcome(inbound)).toBe("processed");
    await events.next((event) => event.type === "turn.completed", stoppedAt);
    expect(String(await queued.promise)).toContain("cut short");
    expect(room.messages.map((posted) => posted.content)).toEqual(["run 2"]);
  });
});

describe("a reply still resolving its mentions when its turn is cut short", () => {
  /** Starts a turn whose reply to a newly added peer waits on the held participants fetch, as an MCP call the cut turn leaves running. */
  async function lateReplyWaitingOnMentions(replay: Handler = async () => undefined) {
    const platform = BandPlatform.host([person(OWNER), person("bob")]);
    const room = await platform.room(ROOM, [person(OWNER)]);
    const lookup = createDeferred<HeldCall<[roomId: string]>>();
    const late = createDeferred<unknown>();
    const cancelled = createDeferred();
    onTestFinished(() => cancelled.resolve());
    let turns = 0;
    const { events } = await startProcess(platform, tmpRoot(), async (args) => {
      turns += 1;
      if (turns > 1) {
        await replay(args);
        return;
      }
      await platform.rest.addChatParticipant(ROOM, { participantId: "bob" });
      lookup.resolve(platform.rest.participantHolds.hold(() => true));
      void args.tools.sendMessage("late", ["@bob"]).then(late.resolve, late.resolve);
      await cancelled.promise;
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    const fetch = await lookup.promise;
    await fetch.sending;
    return { platform, room, events, inbound, fetch, late, cancelled };
  }

  it("does not post it after an interrupt ended the turn", async () => {
    const { platform, room, events, inbound, fetch, late, cancelled } = await lateReplyWaitingOnMentions();

    platform.control("interrupt", ROOM);
    await events.next((event) => event.type === "turn.stopped");
    expect(await room.outcome(inbound)).toBe("processed");
    cancelled.resolve();
    // The room wakes, and serves its next message, only once the cut turn's hold has ended.
    await room.outcome(await room.say(OWNER, `${MENTION} again`));
    fetch.release();

    expect(String(await late.promise)).toContain("cut short");
    expect(room.messages.map((posted) => posted.content)).toEqual([]);
  });

  it("does not post it beside the replay's reply after a stop and play", async () => {
    const replayGate = createDeferred();
    onTestFinished(() => replayGate.resolve());
    const { platform, room, events, inbound, fetch, late, cancelled } = await lateReplyWaitingOnMentions(async ({ tools }) => {
      await replayGate.promise;
      await tools.sendMessage("answered", ["@owner"]);
    });

    platform.control("stop", ROOM);
    const stoppedAt = events.entries.length;
    await events.next((event) => event.type === "turn.stopped");
    cancelled.resolve();
    platform.control("play", ROOM);
    await events.next((event) => event.type === "turn.started", stoppedAt);
    fetch.release();
    await late.promise;
    replayGate.resolve();

    expect(await room.outcome(inbound)).toBe("processed");
    expect(room.messages.map((posted) => posted.content)).toEqual(["answered"]);
  });
});

describe("what the turn journal records and reports", () => {
  it("refuses a reply cut short while its mentions resolve, recording nothing for it, and answers on play", async () => {
    const platform = BandPlatform.host([person(OWNER), person("bob")]);
    const room = await platform.room(ROOM, [person(OWNER)]);
    const journalDir = tmpRoot();
    const lookup = createDeferred<HeldCall<[roomId: string]>>();
    const refused = createDeferred<unknown>();
    let turns = 0;
    const { events, handled } = await startProcess(platform, journalDir, async ({ tools }) => {
      turns += 1;
      if (turns > 1) {
        await tools.sendMessage("answered", ["@owner"]);
        return;
      }
      // Bob joined without the agent hearing of it, so mentioning him fetches the room's participants.
      await platform.rest.addChatParticipant(ROOM, { participantId: "bob" });
      lookup.resolve(platform.rest.participantHolds.hold(() => true));
      await tools.sendMessage("late", ["@bob"]).then(refused.resolve, refused.resolve);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    const fetch = await lookup.promise;
    await fetch.sending;

    platform.control("stop", ROOM);
    await events.next((event) => event.type === "turn.stopped");
    fetch.release();

    // The turn was cut short before its reply began: it is refused with no intent recorded,
    // so nothing stands to report.
    const error = await refused.promise;
    expect(String(error)).toContain("cut short");
    expect(await journalRecords(journalDir)).toEqual([]);
    platform.control("play", ROOM);
    expect(await room.outcome(inbound)).toBe("processed");
    expect(handled).toEqual([inbound, inbound]);
    expect(room.messages.map((posted) => posted.content)).toEqual(["answered"]);
    expect(reported(events)).toEqual([]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
  });
});
