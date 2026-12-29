import { readdir } from "node:fs/promises";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { runUntilReleased } from "../../../src/adapters/shared/runUntilReleased";
import { createDeferred } from "../../../src/core/deferred";
import { NoopLogger } from "../../../src/core/logger";
import { RECOVERY_SLOTS } from "../../../src/runtime/PlatformRuntime";
import { agentJournalDir, identityDirectoryComponent, JOURNAL_FILE_EXTENSION } from "../../../src/runtime/journal/records";
import { TurnJournal } from "../../../src/runtime/journal/TurnJournal";
import { RoomJournal } from "../../../src/runtime/journal/RoomJournal";
import { JournalPublicationError } from "../../../src/runtime/journal/errors";
import { DeliveryFailedError, DeliveryUnknownError } from "../../../src/core/deliveryFailedError";
import { agentContactsTopic } from "@band-ai/band-sdk-core";
import { AGENT_ID, BandPlatform, person } from "../../support/fakes/band/bandPlatform";
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { IDENTITY, flushMicrotasks, interceptJournalAppends } from "../../support/utils/turnJournalSupport";
import { KILL, MENTION, OWNER, ROOM, journalRecords, reported, seedJournal, startProcess, journalFile } from "../../support/utils/turnJournalRuntime";
import path from "node:path";

describe("the turn journal while a room's handling stops and starts", () => {
  it("records a reset turn's late reply when its journal reopens for it, leaving the message unmarked", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const keepWorking = createDeferred();
    onTestFinished(() => keepWorking.resolve());
    const lateSent = createDeferred<unknown>();
    const reached = createDeferred();
    let turns = 0;
    room.postBeforeConnect(OWNER, `${MENTION} hello`);
    const { runtime, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      turns += 1;
      if (turns === 1) {
        reached.resolve();
        // An adapter that cannot be cancelled keeps working past the reset's budget; its turn detaches.
        await keepWorking.promise;
        await tools.sendMessage("late", ["@owner"]).then(lateSent.resolve, lateSent.resolve);
        return;
      }
      await tools.sendMessage("answered", ["@owner"]);
    });
    await reached.promise;

    // The turn cannot be cancelled within the budget: the reset fails and detaches the turn.
    // The room's execution stops with the reset, so the turn's settlement is dropped when
    // it ends: its message stands unmarked on the platform.
    expect(await runtime.resetRoomSession(ROOM, KILL)).toBe(false);
    await events.next((event) => event.type === "room.stopped");

    keepWorking.resolve();
    // The room's journal closed with the reset: the late reply posts unrecorded, and is delivered.
    await lateSent.promise;
// The process dies before the detached turn can settle its message: it is left unmarked.
    await runtime.stop(KILL);

    // The reset closed the room's journal, but the still-running detached turn reopens it on
    // demand when its late reply posts: the reply stands recorded, while the message itself is
    // left unmarked and the turn writes no end — a later process answers the message again.
    expect(room.messages.map((posted) => posted.content)).toEqual(["late"]);
    expect(reported(events)).toEqual([]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled"]);
  });

  it("settles a finished message Band serves again after its room was left and rejoined, without running it", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const { handled, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    });
    // The turn finishes but Band never hears it was processed.
    const mark = room.holdNextProcessed({ error: new Error("503 from Band") });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await mark.sending;
    mark.release();
    await room.remove();
    await events.next((event) => event.type === "room.stopped");

    const rejoined = await platform.room(ROOM);
    await platform.rest.settled.next((settled) => settled.messageId === inbound && settled.outcome === "processed");

    expect(handled).toEqual([inbound]);
    expect(rejoined.messages.map((posted) => posted.content)).toEqual(["answered"]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
  });

  it("settles an interrupted message whose room was left meanwhile, recording its end on the journal its turn still holds", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    const opening = createDeferred();
    const openStarted = createDeferred();
    const openRoom = RoomJournal.open.bind(RoomJournal);
    const open = vi.spyOn(RoomJournal, "open").mockImplementationOnce(async (...args) => {
      openStarted.resolve();
      await opening.promise;
      return openRoom(...args);
    });
    onTestFinished(() => open.mockRestore());
    const claim = room.holdProcessing(inbound);
    const journalDir = tmpRoot();
    const { handled, events } = await startProcess(platform, journalDir, async () => undefined);
    await openStarted.promise;

    // Interrupted before it was claimed, then the claim is held while the room is left.
    platform.control("interrupt", ROOM);
    opening.resolve();
    await claim.sending;
    await room.remove();
    await events.next((event) => event.type === "room.stopped");
    claim.release();

    expect(await room.outcome(inbound)).toBe("processed");
    expect(handled).toEqual([]);
    // The turn held the room's journal through the release, so its true end lands there.
    expect(await journalRecords(journalDir)).toEqual(["turn.done"]);
  });

  it("refuses a reply a turn makes after the runtime stopped waiting on it, rather than post it unjournaled", async () => {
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
    // The runtime is killed with the turn still owed: its generation closes, and the
    // turn outlives it, still holding its context.
    expect(await runtime.stop(KILL)).toBe(false);

    keepWorking.resolve();
    const error: unknown = await sent.promise;

    // The generation closed while the reply was owed: the publication is refused
    // on its closed generation, and nothing is delivered unjournaled.
    expect(error).toBeInstanceOf(DeliveryFailedError);
    expect(error).not.toBeInstanceOf(DeliveryUnknownError);
    const cause = (error as DeliveryFailedError).cause;
    expect(cause).toBeInstanceOf(JournalPublicationError);
    expect((cause as JournalPublicationError).kind).toBe("closed");
    expect(room.messages).toEqual([]);
    expect(await journalRecords(journalDir)).toEqual([]);
  });

  it("binds its journal to the attested identity and opens nothing for a synthetic contact-hub turn", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const journalDir = tmpRoot();
    const released = createDeferred();
    onTestFinished(() => released.resolve());
    let turns = 0;
    const { handled, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      turns += 1;
      if (turns === 1) await released.promise;
      tools.turn.settle();
    }, { contactConfig: { strategy: "hub_room", hubTaskId: "contacts" } });
    await platform.transport.emit(agentContactsTopic(AGENT_ID), "contact_request_received", {
      id: "request-1", from_handle: "alice", from_name: "alice", message: "Hello", status: "pending", inserted_at: new Date().toISOString(),
    });
    const started = await events.next((event) => event.type === "turn.started");
    if (started.type !== "turn.started") throw new Error("expected the hub turn to start");

    platform.control("stop", started.roomId);
    await events.next((event) => event.type === "turn.stopped");
    released.resolve();
    platform.control("play", started.roomId);
    const ended = await events.next((event) => event.type === "turn.completed" || event.type === "turn.failed");

    expect(ended.type).toBe("turn.completed");

    expect(handled).toEqual([started.messageId, started.messageId]);
    expect(reported(events)).toEqual([]);
    expect((await readdir(agentJournalDir(journalDir, AGENT_ID))).sort()).toEqual([
      ".ownership.sqlite",
      // The lock connection holds its write transaction open for the run's lifetime.
      ".ownership.sqlite-journal",
      identityDirectoryComponent(IDENTITY),
    ]);
  });
});

describe("a room left while work in it still needs its journal", () => {
  it("stops after a room whose turn opened its journal is left while the room's recovery waits for a slot", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const journalDir = tmpRoot();
    const blockers = Array.from({ length: RECOVERY_SLOTS }, (_, i) => `blocker-${i}`);
    for (const roomId of blockers) {
      await platform.room(roomId);
      await seedJournal(journalDir, roomId, 1);
    }
    await seedJournal(journalDir, ROOM, 0);
    // Every blocker's recovery holds its report's write: all recovery slots stay taken.
    const gate = createDeferred();
    onTestFinished(() => gate.resolve());
    const allEntered = createDeferred();
    let entered = 0;
    await interceptJournalAppends(async (original, self, args) => {
      if (typeof args[0] === "string" && args[0].includes("publication.reported")) {
        entered += 1;
        if (entered === RECOVERY_SLOTS) allEntered.resolve();
        await gate.promise;
      }
      return original.apply(self, args);
    });
    const { runtime, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("ok", ["@owner"]);
    });
    await allEntered.promise;

    // The room joins, its recovery queues for a slot, and a turn there opens its journal.
    const room = await platform.room(ROOM);
    const inbound = await room.say(OWNER, `${MENTION} hi`);
    expect(await room.outcome(inbound)).toBe("processed");
    // The room is left: its journal closes while its recovery still waits.
    void room.remove();
    await events.next((event) => event.type === "room.stopped" && event.roomId === ROOM);
    gate.resolve();
    await events.until(() => reported(events).length === RECOVERY_SLOTS);

    expect(await runtime.stop()).toBe(true);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
  });

  it("stops after a detached turn's decline is admitted while the room's release drains its held reply", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const decided = createDeferred();
    const declining = createDeferred();
    onTestFinished(() => {
      decided.resolve();
      declining.resolve();
    });
    const replied = createDeferred<unknown>();
    const declined = createDeferred<unknown>();
    const { runtime, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      // A decision wait: the turn detaches at once and its work answers later.
      await runUntilReleased(tools, async () => {
        await decided.promise;
        void tools.sendMessage("first", ["@owner"]).then(replied.resolve, replied.resolve);
        await declining.promise;
        await tools.executeToolCall("band_no_reply", { reason: "done" }).then(declined.resolve, declined.resolve);
      }, Promise.resolve(), new NoopLogger(), {}, () => undefined);
    });
    const inbound = await room.say(OWNER, `${MENTION} hi`);
    await room.outcome(inbound);

    // The detached work's reply is in flight when the room is left.
    const held = room.holdMessage((content) => content === "first");
    decided.resolve();
    await held.sending;
    void room.remove();
    await events.next((event) => event.type === "room.stopped" && event.roomId === ROOM);
    // The room's release drains the held reply; the decline is admitted meanwhile,
    // its record entering the journal's write queue ahead of the reply's settlement.
    const declineAppending = createDeferred();
    await interceptJournalAppends(async (original, self, args) => {
      if (typeof args[0] === "string" && args[0].includes('"t":"decline.settled"')) declineAppending.resolve();
      return original.apply(self, args);
    });
    declining.resolve();
    await declineAppending.promise;
    held.release();
    await replied.promise;
    await declined.promise;

    expect(await runtime.stop()).toBe(true);
    // Both landed in the journal the release was closing: the decline while the held reply was still out.
    expect(room.messages.map((posted) => posted.content)).toEqual(["first"]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "decline.settled", "reply.settled"]);
  });

  it("leaves no journal handle open after a left room's late reply", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const opened: RoomJournal[] = [];
    const open = RoomJournal.open.bind(RoomJournal);
    const spy = vi.spyOn(RoomJournal, "open").mockImplementation(async (...args) => {
      const journal = await open(...args);
      opened.push(journal);
      return journal;
    });
    onTestFinished(() => spy.mockRestore());
    const keepWorking = createDeferred();
    onTestFinished(() => keepWorking.resolve());
    const reached = createDeferred();
    const late = createDeferred<unknown>();
    const { events } = await startProcess(platform, tmpRoot(), async ({ tools }) => {
      reached.resolve();
      await keepWorking.promise;
      await tools.sendMessage("late", ["@owner"]).then(late.resolve, late.resolve);
    });
    await room.say(OWNER, `${MENTION} hello`);
    await reached.promise;
    await room.remove();
    await events.next((event) => event.type === "room.stopped");
    keepWorking.resolve();
    await late.promise;
    // The turn fails once the room is gone; its end needs no I/O after that, so its hold has ended by the next macrotask.
    await events.next((event) => event.type === "turn.failed");
    await flushMicrotasks();

    expect(opened.length).toBeGreaterThan(0);
    expect(opened.filter((journal) => !journal.isClosed)).toEqual([]);
  });

  it("stops within its budget while a turn is stuck on Band, and releases the journal", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    // The turn holds the room's journal while Band never answers its claim.
    const claim = room.holdProcessing(inbound);
    onTestFinished(() => claim.release());
    const { runtime } = await startProcess(platform, journalDir, async () => undefined);
    await claim.sending;

    await runtime.stop(KILL);

    const successor = await new TurnJournal(journalDir, AGENT_ID).activate(IDENTITY);
    await successor.close();
  });
});

describe("an unresolved publication with no inbound to ride on", () => {
  it("admits rooms without journals, creating no file and holding no handle for them", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const idleRooms = [1, 2, 3, 4, 5].map((n) => `idle-${n}`);
    for (const id of idleRooms) await platform.room(id);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    const { runtime, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    });
    // Wait until every room's admission has been observed — not a fixed sleep.
    const expected = [ROOM, ...idleRooms];
    await events.until(() => {
      const joined = new Set(events.entries.flatMap((event) => (event.type === "room.joined" ? [event.roomId] : [])));
      return expected.every((roomId) => joined.has(roomId));
    });
    expect(await room.outcome(inbound)).toBe("processed");

    // Opening a room's journal creates its file: the room that replied has one,
    // so a room without one never had a handle opened on it.
    const journalFiles = async (): Promise<string[]> => {
      const agentDir = agentJournalDir(journalDir, AGENT_ID);
      const names = await readdir(agentDir, { recursive: true });
      return names.filter((name) => name.endsWith(JOURNAL_FILE_EXTENSION)).map((name) => path.join(agentDir, name));
    };
    expect(await journalFiles()).toEqual([journalFile(journalDir)]);

    await runtime.stop(KILL);
    expect(await journalFiles()).toEqual([journalFile(journalDir)]);
  });
});
