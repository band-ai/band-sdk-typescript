
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createDeferred } from "../../../src/core/deferred";
import { relayReply } from "../../../src/core/turn";
import { createBandSdkMcpServer } from "../../../src/mcp/sdk";
import { TurnJournal } from "../../../src/runtime/journal/TurnJournal";
import { RoomJournal } from "../../../src/runtime/journal/RoomJournal";
import { DeliveryUnknownError } from "../../../src/core/deliveryFailedError";
import { AGENT_ID, BandPlatform, person } from "../../support/fakes/band/bandPlatform";
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { IDENTITY, flushMicrotasks, openRoom } from "../../support/utils/turnJournalSupport";
import { KILL, MENTION, OWNER, ROOM, failJournalAppends, journalRecords, posted, reported, seedRoomRecords, serviceUnavailable, startProcess, type Handler, answers } from "../../support/utils/turnJournalRuntime";

describe("a turn's parallel replies", () => {
  type Reply = (tools: Parameters<Handler>[0]["tools"], content: string) => Promise<unknown>;
  const doors: Array<[string, Reply, object]> = [
    ["a direct reply", (tools, content) => tools.sendMessage(content, ["@owner"]).catch((error: unknown) => error), { cause: { kind: "fenced" } }],
    ["the model's tool call", (tools, content) => tools.executeToolCall("band_send_message", { content, mentions: ["@owner"] }), { details: { kind: "fenced" } }],
  ];

  it.each(doors)("holds %s made while the turn's earlier reply is in flight, and refuses it once that delivery is unknown", async (_door, reply, fenced) => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    // The platform holds the first reply's post, then answers it with 503: it may hold the reply, and cannot say.
    const first = room.holdMessage((content) => content === "first", { error: serviceUnavailable() });

    let second: unknown;
    await startProcess(platform, tmpRoot(), async ({ tools }) => {
      const firstReply = reply(tools, "first");
      await first.sending;
      // A parallel reply, made while the first one's outcome is still open.
      const parallel = reply(tools, "second");
      first.release();
      await firstReply;
      second = await parallel;
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await platform.rest.settled.next((settled) => settled.messageId === inbound);

    expect(second).toMatchObject(fenced);
    expect(posted(platform)).toEqual(["first"]);
  });
});

describe("an unresolved publication through a restart", () => {
  it("recovers a durably settled reply's message without calls, and reports the one whose delivery stands unknown", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const a = room.postBeforeConnect(OWNER, `${MENTION} hello A`);
    const b = room.postBeforeConnect(OWNER, `${MENTION} hello B`);
    // The platform answers B's post with 503: it may hold the reply, and cannot say.
    room.holdMessage((content) => content === "answer B", { error: serviceUnavailable() }).release();

    let relayed = true;
    let replacement: unknown;
    const first = await startProcess(platform, journalDir, async ({ tools, message }) => {
      const isB = message.content.includes("B");
      await tools.sendMessage(isB ? "answer B" : "answer A", ["@owner"]).catch(() => undefined);
      if (isB) {
        // Neither a second reply nor the closing text may go out beside the unknown reply.
        replacement = await tools.sendMessage("answer B, again", ["@owner"]).catch((error: unknown) => error);
        relayed = await relayReply(tools, "closing text", ["@owner"]);
      }
    });
    await platform.rest.settled.next((settled) => settled.messageId === a && settled.outcome === "processed");
    await platform.rest.settled.next((settled) => settled.messageId === b && settled.outcome === "failed");
    expect(replacement).toMatchObject({ cause: { kind: "fenced" } });
    expect(relayed).toBe(false);
    // B's unknown reply is fenced: the platform took answer A and answer B's attempt, nothing else.
    expect(posted(platform)).toEqual(["answer A", "answer B"]);
    expect(room.failureLabels(b)).toEqual([expect.stringContaining("delivery is unknown")]);
    await first.runtime.stop(KILL);
    expect(await journalRecords(journalDir)).toEqual([
      "reply.intent", "reply.settled", "turn.done", // A: settled, its turn ended, its mark landed.
      "reply.intent", "reply.unknown", // B: delivery unknown, its turn failed.
    ]);
    // An uncertain delivery's record leaves the writer admitting: only a lost owed write poisons.
    const afterUnknown = await new TurnJournal(journalDir, AGENT_ID).activate(IDENTITY);
    expect((await openRoom(afterUnknown, ROOM)).accepting).toBe(true);
    await afterUnknown.close();

    const second = await startProcess(platform, journalDir, async ({ tools }) => {
      // Settle the re-run on purpose: do not rely on missing-reply giveUp for processed.
      await tools.executeToolCall("band_no_reply", { reason: "already reported as unknown" });
    });
    const postedBeforeRestart = posted(platform).length;

    // A: settled before the process died — Band holds its processed mark, nothing is redelivered.
    expect(room.outcomes(a)).toEqual(["processed"]);
    // B: its turn failed without ending durably — it runs again, posts nothing, reports the
    // unknown publication on reopen, and settles deliberately with band_no_reply.
    await platform.rest.settled.next((settled) => settled.messageId === b && settled.outcome === "processed");

    expect(second.handled).toEqual([b]);
    expect(posted(platform)).toHaveLength(postedBeforeRestart);
    expect(reported(second.events)).toEqual([{ type: "delivery.unrecorded", roomId: ROOM, messageId: b }]);
    expect(await journalRecords(journalDir)).toEqual([
      "reply.intent", "reply.settled", "turn.done",
      "reply.intent", "reply.unknown", "publication.reported",
      "decline.settled", "turn.done",
    ]);
  });
});

describe("a reply whose delivery cannot stand", () => {
  it("stands a settled-but-unrecordable reply as unknown when the disk will not take the settlement, and the room stops admitting replies", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    // Band takes the post, but the disk will not take the settlement that records the yes.
    await failJournalAppends((line) => line.includes("reply.settled"));
    await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]).catch(() => undefined);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);

    // The transport took the reply; the record that says so cannot stand. The reply stands
    // unknown — reported, not resent. The disk that refused the settlement is no longer
    // trusted, so the unknown's own record cannot stand beneath it either: the
    // uncertainty stands on the intent, and the writer that lost the write it owes
    // stops admitting. A second reply in the room is refused without a second post.
    expect(await room.outcome(inbound)).toBe("failed");
    expect(room.messages).toHaveLength(1);
    expect(room.failureLabels(inbound)).toEqual([expect.stringContaining("delivery is unknown")]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent"]);

    const again = await room.say(OWNER, `${MENTION} again`);
    expect(await room.outcome(again)).toBe("failed");
    expect(room.messages).toHaveLength(1);
  });

  it("stands no reply unknown when only the mentions' participants lookup failed, and nothing was posted", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const sent = createDeferred<unknown>();
    await startProcess(platform, journalDir, async ({ tools }) => {
      platform.rest.participantHolds.hold(() => true, { error: serviceUnavailable() }).release();
      // "@newcomer" is not in the cached roster: resolving it fetches the participants, and Band answers 503.
      await tools.sendMessage("hi", ["@newcomer"]).then(sent.resolve, sent.resolve);
    });
    await room.say(OWNER, `${MENTION} hi`);
    const error = await sent.promise;

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DeliveryUnknownError);
    expect(posted(platform)).toEqual([]);
    expect(await journalRecords(journalDir)).not.toContain("reply.intent");
  });

  it("keeps the delivery-unknown classification across a registered MCP call, sanitized", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    // The platform answers the post with 503: it may hold the reply, and cannot say.
    room.holdMessage((content) => content === "may be held", { error: serviceUnavailable() }).release();

    const seen: string[] = [];
    await startProcess(platform, journalDir, async ({ tools }) => {
      // As the Claude SDK and ACP adapters reply: a registered client on the in-process Band MCP server.
      const bridge = createBandSdkMcpServer({ enableMemoryTools: false, getToolsForRoom: () => tools });
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
      await bridge.serverConfig.instance.connect(serverTransport);
      const client = new Client({ name: "unknown-delivery-test", version: "1.0.0" });
      await client.connect(clientTransport);
      try {
        const result = await client.callTool({ name: "band_send_message", arguments: { room_id: ROOM, content: "may be held", mentions: ["@owner"] } });
        // A registered call keeps the classification: the result is the stable sanitized
        // `delivery_unknown` discriminator with no-resend guidance — no adapter text,
        // no status, no cause.
        expect(result.isError).toBe(true);
        const block = (result.content as Array<{ type: string; text: string }>)[0];
        const text = block.text;
        seen.push(text);
        expect(JSON.parse(text)).toEqual({ kind: DeliveryUnknownError.KIND, detail: "The post's delivery is unknown: Band may already hold it. Do not resend it." });
      } finally {
        await client.close();
      }
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await platform.rest.settled.next((settled) => settled.messageId === inbound);

    expect(posted(platform)).toEqual(["may be held"]);
    expect(seen).toEqual([JSON.stringify({ kind: DeliveryUnknownError.KIND, detail: "The post's delivery is unknown: Band may already hold it. Do not resend it." })]);
    expect(room.failureLabels(inbound)).toEqual([expect.stringContaining("delivery is unknown")]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.unknown"]);
  });

  it("fences relayReply after executeToolCall resolves delivery_unknown", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    room.holdMessage((content) => content === "may be held", { error: serviceUnavailable() }).release();

    let relayed = true;
    await startProcess(platform, journalDir, async ({ tools }) => {
      // Model/MCP path: executeToolCall resolves a ToolExecutorError delivery_unknown
      // (does not throw). The journal wrapper must still fence closing text.
      const result = await tools.executeToolCall("band_send_message", {
        content: "may be held",
        mentions: ["@owner"],
      });
      expect(result).toMatchObject({ details: { kind: DeliveryUnknownError.KIND } });
      relayed = await relayReply(tools, "closing text", ["@owner"]);
    });
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await platform.rest.settled.next((settled) => settled.messageId === inbound);

    expect(relayed).toBe(false);
    expect(posted(platform)).toEqual(["may be held"]);
    expect(room.failureLabels(inbound)).toEqual([expect.stringContaining("delivery is unknown")]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.unknown"]);
  });
});

describe("an unresolved publication with no inbound to ride on", () => {
  it("reports a room's unresolved publications when the room is admitted, without any inbound", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    await platform.room(ROOM);
    const journalDir = tmpRoot();
    // An earlier process posted a reply and died mid-settlement: the reply stands unknown on disk.
    await seedRoomRecords(journalDir, ROOM, async (room) => {
      const publicationId = await room.beginReply("m-old");
      await room.markUnknown("m-old", publicationId);
    });

    const { events } = await startProcess(platform, journalDir, async () => undefined);
    // No message is ever served to the room: the report rides on the room's admission.
    await events.next((event) => event.type === "delivery.unrecorded");
    expect(reported(events)).toEqual([{ type: "delivery.unrecorded", roomId: ROOM, messageId: "m-old" }]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.unknown", "publication.reported"]);
  });

  it("still announces unresolved publications when force-release races the admit-time announce", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    await seedRoomRecords(journalDir, ROOM, async (journal) => {
      const publicationId = await journal.beginReply("m-race");
      await journal.markUnknown("m-race", publicationId);
    });

    // Hold the admit-time recovery while the room is left: the force release
    // must wait for it rather than close the handle under it.
    const entered = createDeferred();
    const hold = createDeferred();
    let recovered: Promise<unknown> | undefined;
    const recover = RoomJournal.prototype.recoverUnresolved;
    const spy = vi.spyOn(RoomJournal.prototype, "recoverUnresolved").mockImplementation(function (this: RoomJournal) {
      recovered = (async () => {
        entered.resolve();
        await hold.promise;
        return recover.call(this);
      })();
      return recovered as ReturnType<RoomJournal["recoverUnresolved"]>;
    });
    onTestFinished(() => spy.mockRestore());

    const { events } = await startProcess(platform, journalDir, async () => undefined);
    await entered.promise;

    const removed = room.remove();
    await events.next((event) => event.type === "room.stopped" && event.roomId === ROOM);
    // The force release needs no I/O to reach the room's close: once the
    // microtasks run out it has closed the handle, or it is waiting on the recovery.
    await flushMicrotasks();
    hold.resolve();
    expect(await recovered).toEqual([expect.objectContaining({ messageId: "m-race" })]);
    await removed;
    await events.next((event) => event.type === "delivery.unrecorded");
    expect(reported(events)).toEqual([{ type: "delivery.unrecorded", roomId: ROOM, messageId: "m-race" }]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.unknown", "publication.reported"]);
  });
});

describe("what the turn journal records and reports", () => {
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
});
