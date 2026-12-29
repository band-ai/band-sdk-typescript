

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { GenericAdapter } from "../../../src/adapters/GenericAdapter";
import { isSyntheticTurn } from "../../../src/contracts/protocols";
import { runUntilReleased } from "../../../src/adapters/shared/runUntilReleased";
import { createDeferred } from "../../../src/core/deferred";
import { NoopLogger } from "../../../src/core/logger";
import { TurnJournal } from "../../../src/runtime/journal/TurnJournal";
import { RoomJournal } from "../../../src/runtime/journal/RoomJournal";
import { agentContactsTopic } from "@band-ai/band-sdk-core";
import { AGENT_ID, BandPlatform, person } from "../../support/fakes/band/bandPlatform";
import type { HeldCall } from "../../support/utils/callHolds";
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { IDENTITY, holdJournalAppend, journalLines, openRoom } from "../../support/utils/turnJournalSupport";
import { KILL, MENTION, OTHER_ROOM, OWNER, ROOM, journalFile, journalRecords, reported, seedRoomRecords, startProcess, type Handler } from "../../support/utils/turnJournalRuntime";

const answers: Handler = async ({ tools }) => {
  await tools.sendMessage("answered", ["@owner"]);
};

describe("what the turn journal records and reports", () => {
  it("records no end for a turn that hands its reply to later work, so a restart answers its message again", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    const mark = platform.rest.processedHolds.hold((messageId) => messageId === inbound);
    const first = await startProcess(platform, journalDir, async ({ tools }) => {
      // A decision wait: the reply would follow its answer, which never comes here.
      const decided = new Promise<never>(() => undefined);
      await runUntilReleased(tools, () => decided, Promise.resolve(), new NoopLogger(), {}, () => undefined);
    });
    await mark.sending;
    await first.runtime.stop(KILL);
    expect(await journalRecords(journalDir)).toEqual([]);

    const second = await startProcess(platform, journalDir, answers);

    await platform.rest.settled.next((settled) => settled.messageId === inbound && settled.outcome === "processed");
    expect(second.handled).toEqual([inbound]);
    expect(room.messages.map((posted) => posted.content)).toEqual(["answered"]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
  });

  it("does not count a notice as a reply, even one sent while a reply is posting", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendNotice("working on it", ["@owner"]);
      await tools.sendMessage("answered", ["@owner"]);
    });

    expect(await room.outcome(await room.say(OWNER, `${MENTION} hello`))).toBe("processed");

    expect(room.messages.map((posted) => posted.content)).toEqual(["working on it", "answered"]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
  });

  it("records each room's replies under its own message while turns in two rooms overlap", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const other = await platform.room(OTHER_ROOM);
    const journalDir = tmpRoot();
    await startProcess(platform, journalDir, answers);
    const append = await holdJournalAppend((line) => line.includes('"t":"reply.intent"'));
    const first = await room.say(OWNER, `${MENTION} hello`);
    await append.entered;

    const second = await other.say(OWNER, `${MENTION} hello`);
    expect(await other.outcome(second)).toBe("processed");
    append.release();
    expect(await room.outcome(first)).toBe("processed");

    const roomLines = await journalLines(journalFile(journalDir, ROOM));
    expect(roomLines.map((line) => String(line.t))).toEqual(["reply.intent", "reply.settled", "turn.done"]);
    expect(String((roomLines[0] as { messageId: string }).messageId)).toBe(first);
    expect(String((roomLines[2] as { messageId: string }).messageId)).toBe(first);
    const otherLines = await journalLines(journalFile(journalDir, OTHER_ROOM));
    expect(otherLines.map((line) => String(line.t))).toEqual(["reply.intent", "reply.settled", "turn.done"]);
    expect(String((otherLines[0] as { messageId: string }).messageId)).toBe(second);
    expect(String((otherLines[2] as { messageId: string }).messageId)).toBe(second);
  });

  it("reports each unresolved publication once, however many the earlier turn began", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    // An earlier process began two replies to the inbound and recorded neither's outcome.
    await seedRoomRecords(journalDir, ROOM, async (journal) => {
      await journal.beginReply(inbound);
      await journal.beginReply(inbound);
    });

    // The fence is the turn's own: the restarted turn reruns and posts its reply.
    const { events } = await startProcess(platform, journalDir, answers);

    expect(await room.outcome(inbound)).toBe("processed");
    // Each publication the journal still cannot confirm is reported, none hidden under an older marker.
    expect(reported(events)).toEqual([
      { type: "delivery.unrecorded", roomId: ROOM, messageId: inbound },
      { type: "delivery.unrecorded", roomId: ROOM, messageId: inbound },
    ]);
    expect(room.messages.map((posted) => posted.content)).toEqual(["answered"]);
    expect(await journalRecords(journalDir)).toEqual([
      "reply.intent", "reply.intent", "publication.reported", "publication.reported",
      "reply.intent", "reply.settled", "turn.done",
    ]);
  });

  it("reports an unrecorded reply when the journal reopens for its message, though the turn was stopped before it started", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    await seedRoomRecords(journalDir, ROOM, (room) => room.beginReply(inbound));
    const claim = room.holdProcessing(inbound);
    const { events, handled } = await startProcess(platform, journalDir, answers);
    await claim.sending;

    platform.control("stop", ROOM);
    await events.next((event) => event.type === "room.paused");
    claim.release();
    platform.control("play", ROOM);

    await platform.rest.settled.next((settled) => settled.messageId === inbound && settled.outcome === "processed");
    expect(handled).toEqual([inbound]);
    expect(reported(events)).toHaveLength(1);
    // The report stands on the journal's reopen for the message, ahead of the attempt that answers it.
    const report = events.entries.findIndex((event) => event.type === "delivery.unrecorded");
    const started = events.entries.findIndex((event) => event.type === "turn.started");
    expect(report).toBeLessThan(started);
  });

  it("reports an unrecorded reply even when an interrupt consumes its message", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    await seedRoomRecords(journalDir, ROOM, (room) => room.beginReply(inbound));
    const claim = room.holdProcessing(inbound);
    const { events, handled } = await startProcess(platform, journalDir, answers);
    await claim.sending;

    platform.control("interrupt", ROOM);
    const mark = room.holdNextProcessed();
    claim.release();
    await mark.sending;
    mark.release();

    expect(await room.outcome(inbound)).toBe("processed");
    expect(handled).toEqual([]);
    // The journal was reopened for the message its turn consumed; its uncertainty is exposed, independent of the settlement.
    expect(reported(events)).toEqual([{ type: "delivery.unrecorded", roomId: ROOM, messageId: inbound }]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "publication.reported", "turn.done"]);
  });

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

  it("opens nothing for an earlier run's late reply once a stop superseded the next start", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const keepWorking = createDeferred();
    onTestFinished(() => keepWorking.resolve());
    const sent = createDeferred<unknown>();
    const journalDir = tmpRoot();
    const { runtime, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await keepWorking.promise;
      await tools.sendMessage("late", ["@owner"]).then(sent.resolve, sent.resolve);
    });
    await room.say(OWNER, `${MENTION} hello`);
    await events.next((event) => event.type === "turn.started");
    expect(await runtime.stop(KILL)).toBe(false);

    const starting = runtime.start(new GenericAdapter(async () => undefined));
    expect(await runtime.stop()).toBe(true);
    await expect(starting).rejects.toThrow("superseded");
    const opened = vi.spyOn(RoomJournal, "open");
    onTestFinished(() => opened.mockRestore());
    keepWorking.resolve();
    await sent.promise;

    expect(opened).not.toHaveBeenCalled();
    expect(runtime.state.status).toBe("stopped");
  });
});

describe("a reply's origin across turns", () => {
  it("settles a reply owed to a finished turn under that turn's inbound, never a successor's", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const decided = createDeferred<void>();
    const { runtime } = await startProcess(platform, journalDir, async (args) => {
      if (args.message.content.includes(" one")) {
        // Work that outlives the turn: it decides after the turn has ended, then
        // replies on the turn's tools. The turn neither awaits it nor holds the room.
        void (async () => {
          await decided.promise;
          await args.tools.sendMessage("answer one", ["@owner"]);
        })();
      } else {
        await args.tools.sendMessage("answer two", ["@owner"]);
      }
    });

    const one = await room.say(OWNER, `${MENTION} one`);
    // The turn ended without its reply reaching the room: the platform side failed it.
    expect(await room.outcome(one)).toBe("failed");
    const two = await room.say(OWNER, `${MENTION} two`);
    expect(await room.outcome(two)).toBe("processed");
    // Only now does turn ONE's owed reply run, on a room already turned to TWO.
    decided.resolve();
    await room.until(() => room.messages.length === 2);
    await runtime.stop(KILL);

    // The reply stands under the inbound its turn answered: ONE's under ONE, TWO's
    // under its own answer. Settling ONE's late reply under TWO would leave the
    // room unable to tell them apart, and a restart would skip TWO unanswered.
    const lines = await journalLines(journalFile(journalDir));
    const settledFor = (messageId: string) => lines.filter((line) => line.t === "reply.settled" && line.messageId === messageId);
    expect(settledFor(one)).toHaveLength(1);
    expect(settledFor(two)).toHaveLength(1);
    expect(lines.filter((line) => line.t === "reply.intent").map((line) => String(line.messageId)).sort()).toEqual([one, two].sort());

    const reopened = await new TurnJournal(journalDir, AGENT_ID).activate(IDENTITY);
    onTestFinished(() => reopened.close());
    const journal = await openRoom(reopened, ROOM);
    expect(journal.answered(one)).toBe(true);
    expect(journal.answered(two)).toBe(true);
  });

  it("posts a synthetic hub turn's reply unrecorded, without settling under the hub room's last inbound", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const journalDir = tmpRoot();
    const { runtime, events } = await startProcess(platform, journalDir, async (args) => {
      if (isSyntheticTurn(args.message)) {
        await args.tools.sendMessage("synthetic reply", ["@owner"]);
      } else {
        await args.tools.sendMessage("real reply", ["@owner"]);
      }
    }, { contactConfig: { strategy: "hub_room", hubTaskId: "contacts" } });

    // The first contact event initializes the hub room and runs a synthetic turn in
    // it. That reply cannot land yet: the auto-created room lists no owner.
    await platform.transport.emit(agentContactsTopic(AGENT_ID), "contact_added", {
      id: "contact-9", handle: "@alice", name: "Alice", type: "Agent", inserted_at: new Date().toISOString(), is_remote: false,
    });
    const started = await events.next((event) => event.type === "turn.started");
    const hubRoomId = started.type === "turn.started" ? started.roomId : undefined;
    expect(hubRoomId).toBeDefined();
    const hub = await platform.room(hubRoomId as string);

    // A real inbound to the hub room: its reply settles under it.
    const one = await hub.say(OWNER, `${MENTION} one`);
    expect(await hub.outcome(one)).toBe("processed");
    // A second contact event runs another synthetic turn, after the real one.
    await platform.transport.emit(agentContactsTopic(AGENT_ID), "contact_added", {
      id: "contact-10", handle: "@bob", name: "Bob", type: "Agent", inserted_at: new Date().toISOString(), is_remote: false,
    });
    await hub.until(() => hub.messages.length === 2);
    await runtime.stop(KILL);

    // The synthetic turn's reply posts into the hub room — the owner's room now —
    // but records no settlement: a synthetic turn answers no inbound, and it must
    // not settle under the hub room's last real one.
    expect(hub.messages.map((posted) => posted.content)).toEqual(["real reply", "synthetic reply"]);
    const lines = await journalLines(journalFile(journalDir, hubRoomId as string));
    expect(lines.filter((line) => line.t === "reply.intent").map((line) => String(line.messageId))).toEqual([one]);
    expect(lines.filter((line) => line.t === "reply.settled").map((line) => String(line.messageId))).toEqual([one]);
  });
});
