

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
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { IDENTITY, holdJournalAppend, journalLines, openRoom } from "../../support/utils/turnJournalSupport";
import { KILL, MENTION, OTHER_ROOM, OWNER, ROOM, journalFile, answers, journalRecords, startProcess } from "../../support/utils/turnJournalRuntime";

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

describe("the turn journal across a restart", () => {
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
