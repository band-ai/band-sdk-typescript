
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createDeferred } from "../../../src/core/deferred";
import { relayReply } from "../../../src/core/turn";
import { createBandSdkMcpServer } from "../../../src/mcp/sdk";
import { RECOVERY_SLOTS } from "../../../src/runtime/PlatformRuntime";
import { RoomJournal } from "../../../src/runtime/journal/RoomJournal";
import { BandPlatform, person } from "../../support/fakes/band/bandPlatform";
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { KILL, MENTION, OWNER, ROOM, journalRecords, reported, seedJournal, seedRoomRecords, startProcess, type Handler } from "../../support/utils/turnJournalRuntime";

/** Each reply path, and the journal records its turn leaves. */
const replyPaths: Array<[string, Handler, string[]]> = [
  ["band_send_message", async ({ tools }) => {
    await tools.executeToolCall("band_send_message", { content: "answered", mentions: ["@owner"] });
  }, ["reply.intent", "reply.settled", "turn.done"]],
  ["sendMessage", async ({ tools }) => {
    await tools.sendMessage("answered", ["@owner"]);
  }, ["reply.intent", "reply.settled", "turn.done"]],
  ["the relayed closing text", async ({ tools }) => {
    await relayReply(tools, "answered", ["@owner"]);
  }, ["reply.intent", "reply.settled", "turn.done"]],
  ["band_no_reply", async ({ tools }) => {
    await tools.executeToolCall("band_no_reply", { reason: "nothing to add" });
  }, ["decline.settled", "turn.done"]],
  ["the in-process Band MCP server", async ({ tools }) => {
    // As the Claude SDK and ACP adapters reply: a Band MCP server resolving the room to the turn's tools.
    const bridge = createBandSdkMcpServer({ enableMemoryTools: false, getToolsForRoom: () => tools });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await bridge.serverConfig.instance.connect(serverTransport);
    const client = new Client({ name: "turn-journal-test", version: "1.0.0" });
    await client.connect(clientTransport);
    try {
      await client.callTool({ name: "band_send_message", arguments: { room_id: ROOM, content: "answered", mentions: ["@owner"] } });
    } finally {
      await client.close();
    }
  }, ["reply.intent", "reply.settled", "turn.done"]],
];

/** A handler that posts `first`, then works until its process is killed. */
function repliesThenHangs(first: string) {
  const posted = createDeferred();
  const handler: Handler = async ({ tools }) => {
    await tools.sendMessage(first, ["@owner"]);
    posted.resolve();
    await new Promise<never>(() => undefined);
  };
  return { handler, posted: posted.promise };
}
describe("the turn journal across a restart", () => {
  it.each(replyPaths)("does not answer a message again whose turn replied through %s and ended before a restart beat its processed mark", async (_path, answer, recorded) => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    // The process dies after its turn ended, before Band hears the message was processed.
    const mark = platform.rest.processedHolds.hold((messageId) => messageId === inbound);
    const first = await startProcess(platform, journalDir, answer);
    await mark.sending;
    await first.runtime.stop(KILL);
    const postedBefore = room.posted.length;
    expect(await journalRecords(journalDir)).toEqual(recorded);

    const second = await startProcess(platform, journalDir, answer);

    expect(await room.outcome(inbound)).toBe("processed");
    expect(second.handled).toEqual([]);
    expect(room.posted).toHaveLength(postedBefore);
    expect(reported(second.events)).toEqual([]);
  });

  it("records the turn's end after all its replies and before the message is marked processed", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.executeToolCall("band_send_message", { content: "first", mentions: ["@owner"] });
      await tools.sendMessage("second", ["@owner"]);
    });
    const mark = room.holdNextProcessed();

    const inbound = await room.say(OWNER, `${MENTION} two answers please`);
    await mark.sending;

    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "reply.intent", "reply.settled", "turn.done"]);
    mark.release();
    expect(await room.outcome(inbound)).toBe("processed");
    expect(room.messages.map((posted) => posted.content)).toEqual(["first", "second"]);
  });

  it("settles a killed midway turn's message from its settled reply, without running its adapter again", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} two answers please`);
    const killed = repliesThenHangs("first");
    const first = await startProcess(platform, journalDir, killed.handler);
    await killed.posted;
    await first.runtime.stop(KILL);
    // The posted reply is settled durably: it stands, and it settles the message. The
    // turn's end is not recorded, but the settlement is what a restart suppresses on.
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled"]);

    const second = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("first", ["@owner"]);
      await tools.sendMessage("second", ["@owner"]);
    });

    expect(await room.outcome(inbound)).toBe("processed");
    // The first settled reply marks the inbound answered: the adapter is not run again,
    // and it posts nothing — no repeat of "first", no "second".
    expect(second.handled).toEqual([]);
    expect(room.messages.map((posted) => posted.content)).toEqual(["first"]);
    expect(reported(second.events)).toEqual([]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled"]);
  });

  it("dispatches nothing for a message whose turn ended before a restart, and still bootstraps the next turn", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    await seedRoomRecords(journalDir, ROOM, (room) => room.turnDone(inbound));

    const bootstraps: boolean[] = [];
    const { handled } = await startProcess(platform, journalDir, async ({ tools, isSessionBootstrap }) => {
      bootstraps.push(isSessionBootstrap);
      await tools.sendMessage("answered", ["@owner"]);
    });

    expect(await room.outcome(inbound)).toBe("processed");
    expect(handled).toEqual([]);
    // The skipped message did not use up the session's first turn: the next one still bootstraps it.
    const next = await room.say(OWNER, `${MENTION} again`);
    expect(await room.outcome(next)).toBe("processed");
    expect(bootstraps).toEqual([true]);
  });

  it("records an interrupted turn's end before its message is consumed", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const released = createDeferred();
    onTestFinished(() => released.resolve());
    const { events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("partial", ["@owner"]);
      await released.promise;
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await room.until(() => room.messages.length === 1);
    const mark = room.holdNextProcessed();

    platform.control("interrupt", ROOM);
    await mark.sending;

    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
    mark.release();
    expect(await room.outcome(inbound)).toBe("processed");
    await events.next((event) => event.type === "turn.stopped");
  });

  it("records the end of a turn interrupted before it started, before its message is consumed", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    const claim = room.holdProcessing(inbound);
    const { handled } = await startProcess(platform, journalDir, async () => undefined);
    await claim.sending;

    platform.control("interrupt", ROOM);
    const mark = room.holdNextProcessed();
    claim.release();
    await mark.sending;

    expect(await journalRecords(journalDir)).toEqual(["turn.done"]);
    mark.release();
    expect(await room.outcome(inbound)).toBe("processed");
    expect(handled).toEqual([]);
  });

  it("records no reply for a send refused before its post, by validation or by a mention the room lacks", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    await startProcess(platform, journalDir, async (args) => {
      // Empty mentions fail the call's validation before any publication begins.
      await args.tools.executeToolCall("band_send_message", { content: "unaddressed", mentions: [] });
      // A mention the room lacks fails its resolution, before any publication begins.
      await args.tools.sendMessage("unaddressed", ["@nobody"]).catch(() => undefined);
      await args.tools.sendMessage("answered", ["@owner"]);
    });

    expect(await room.outcome(await room.say(OWNER, `${MENTION} hello`))).toBe("processed");

    expect(room.messages.map((posted) => posted.content)).toEqual(["answered"]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
  });

});

describe("the turn journal when Band serves a message again", () => {
  it("settles a failed turn's message from its settled reply after a restart, without running its adapter again", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    const first = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("partial", ["@owner"]);
      throw new Error("the model call failed");
    });
    expect(await room.outcome(inbound)).toBe("failed");
    await first.runtime.stop(KILL);
    // The turn failed, but its reply stands settled — that settles the message on a restart.
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled"]);

    const second = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    });
    // The re-serve settles from the settled reply: claimed and marked processed without a turn.
    await platform.rest.settled.next((settled) => settled.messageId === inbound && settled.outcome === "processed");

    expect(room.outcomes(inbound)).toEqual(["failed", "processed"]);
    expect(second.handled).toEqual([]);
    expect(room.messages.map((posted) => posted.content)).toEqual(["partial"]);
    expect(reported(second.events)).toEqual([]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled"]);
  });

  it("settles a stopped turn's message on play from its settled reply, and posts the stopped room's late reply nowhere", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const released = createDeferred();
    onTestFinished(() => released.resolve());
    const journalDir = tmpRoot();
    const refused = createDeferred<unknown>();
    const { events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("partial", ["@owner"]);
      await released.promise;
      // Cut short: the room is stopped when the post goes out, so the platform refuses it.
      await tools.sendMessage("late", ["@owner"]).then(refused.resolve, refused.resolve);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await room.until(() => room.messages.length === 1);

    platform.control("stop", ROOM);
    await events.next((event) => event.type === "turn.stopped");
    released.resolve();
    const error = await refused.promise;
    expect(error).toBeInstanceOf(Error);
    platform.control("play", ROOM);

    // The stopped turn's reply stands settled: on play the message is settled from it —
    // the adapter is not run again. The stop mode forgets the message without recording
    // its end, and the late reply was posted to a stopped room with no journal to record
    // it: the platform refused it, so it stands nowhere.
    expect(await room.outcome(inbound)).toBe("processed");
    expect(room.messages.map((posted) => posted.content)).toEqual(["partial"]);
    expect(reported(events)).toEqual([]);
    expect(await journalRecords(journalDir)).toEqual([
      "reply.intent", "reply.settled",
    ]);
  });
});

describe("the recovery resource budget", () => {
  it("opens a bounded number of journals at once while it recovers hundreds of standing rooms, and closes each", async () => {
    const ROOMS = 300;
    const platform = BandPlatform.host([person(OWNER)]);
    const journalDir = tmpRoot();
    // Each room's journal stands with one reply that never settled: start's recovery opens and announces it.
    const roomIds = Array.from({ length: ROOMS }, (_, i) => `room-${i}`);
    for (const roomId of roomIds) {
      await platform.room(roomId);
      await seedJournal(journalDir, roomId, 1);
    }
    let opening = 0;
    let peak = 0;
    const opened: RoomJournal[] = [];
    const open = RoomJournal.open.bind(RoomJournal);
    const spy = vi.spyOn(RoomJournal, "open").mockImplementation(async (file, options) => {
      opening += 1;
      peak = Math.max(peak, opening);
      try {
        const journal = await open(file, options);
        opened.push(journal);
        return journal;
      } finally {
        opening -= 1;
      }
    });
    onTestFinished(() => spy.mockRestore());

    const { runtime, events } = await startProcess(platform, journalDir, async () => undefined);
    await events.until(() => reported(events).length === ROOMS);
    expect(await runtime.stop()).toBe(true);

    // Every standing room was recovered, at most a handful of journals opening at once
    // (the start's recovery slots), never one per room; and none was left open.
    expect(opened).toHaveLength(ROOMS);
    expect(peak).toBeLessThanOrEqual(RECOVERY_SLOTS);
    expect(opened.filter((journal) => !journal.isClosed)).toEqual([]);
  }, 120_000);
});
