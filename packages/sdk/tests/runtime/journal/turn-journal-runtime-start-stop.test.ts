import { writeFile } from "node:fs/promises";
import path from "node:path";


import { describe, expect, it, onTestFinished, vi } from "vitest";

import { GenericAdapter } from "../../../src/adapters/GenericAdapter";
import { createDeferred } from "../../../src/core/deferred";
import { RuntimeStateError, ValidationError } from "../../../src/core/errors";
import { PlatformRuntime } from "../../../src/runtime";
import { TurnJournal } from "../../../src/runtime/journal/TurnJournal";
import { RoomJournal } from "../../../src/runtime/journal/RoomJournal";
import { JournalOwnershipError } from "../../../src/runtime/journal/ownership";
import { AGENT_API_KEY, AGENT_ID, BandPlatform, person } from "../../support/fakes/band/bandPlatform";
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { IDENTITY } from "../../support/utils/turnJournalSupport";
import { KILL, MENTION, OWNER, ROOM, journalRecords, startProcess, type Handler } from "../../support/utils/turnJournalRuntime";

describe("a start that cannot or will not journal", () => {
  it("fails start when journalDir is not a usable directory, and a successor start runs without a manual stop", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const file = path.join(tmpRoot(), "journal");
    await writeFile(file, "not a directory");

    await expect(startProcess(platform, file, async () => undefined)).rejects.toBeInstanceOf(ValidationError);

    // The failed start released nothing it did not take: a new start on a usable directory runs.
    const journalDir = tmpRoot();
    const { handled } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    });

    expect(await room.outcome(await room.say(OWNER, `${MENTION} hello`))).toBe("processed");
    expect(handled).toHaveLength(1);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
  });

  it("refuses a custom adapter's journal without its attested platform identity, naming the setting", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    await platform.room(ROOM);
    await expect(startProcess(platform, tmpRoot(), async () => undefined, { withIdentity: false })).rejects.toThrow(
      expect.objectContaining({ message: expect.stringContaining("sessionConfig.journalPlatformIdentity") }),
    );
  });

  it("refuses an identity that cannot stand as a platform's canonical one", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    await platform.room(ROOM);
    await expect(
      startProcess(platform, tmpRoot(), async () => undefined, { sessionConfig: { journalPlatformIdentity: "https://user:pass@example.com" } }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("stops cleanly when a room's journal fails to close", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const answers: Handler = async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    };
    const { runtime } = await startProcess(platform, tmpRoot(), answers);
    expect(await room.outcome(await room.say(OWNER, `${MENTION} hello`))).toBe("processed");
    // Really closes, then reports a failure, so no handle outlives the test.
    const realClose = RoomJournal.prototype.close;
    const close = vi.spyOn(RoomJournal.prototype, "close").mockImplementationOnce(async function (this: RoomJournal) {
      await realClose.call(this);
      throw new Error("EIO: i/o error, close");
    });
    onTestFinished(() => close.mockRestore());

    expect(await runtime.stop()).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(platform.link.transport.isConnected()).toBe(false);
    // The journal's ownership was released: the next start takes it and answers.
    await runtime.start(new GenericAdapter(answers));
    expect(await room.outcome(await room.say(OWNER, `${MENTION} again`))).toBe("processed");
  });
});

describe("the turn journal against a failed start and a stale generation", () => {
  it("lets a start fail over ownership a stale generation took, without closing the successor's journal", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const answers: Handler = async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    };
    const { runtime } = await startProcess(platform, journalDir, answers);
    expect(await room.outcome(await room.say(OWNER, `${MENTION} one`))).toBe("processed");
    expect(await runtime.stop()).toBe(true);

    // A new start takes the journal's ownership, and its activation is held there.
    const originalActivate = TurnJournal.prototype.activate;
    const activateHeld = createDeferred();
    const ownershipTaken = createDeferred();
    const held = vi.spyOn(TurnJournal.prototype, "activate").mockImplementationOnce(async function (this: TurnJournal, ...args: [identity: string]) {
      const generation = await originalActivate.apply(this, args);
      ownershipTaken.resolve();
      await activateHeld.promise;
      return generation;
    });
    onTestFinished(() => held.mockRestore());

    const superseded = runtime.start(new GenericAdapter(answers)).catch((error: unknown) => error);
    await ownershipTaken.promise;
    // The stop takes over while the start's activation holds the ownership: it
    // does not release the journal while that activation still holds it.
    const stopping = runtime.stop();
    await expect(new TurnJournal(journalDir, AGENT_ID).activate(IDENTITY)).rejects.toBeInstanceOf(JournalOwnershipError);
    // Until it is released, the stop is still stopping: a start now is refused,
    // rather than contending for the ownership the activation still holds.
    expect(runtime.state.status).toBe("stopping");
    await expect(runtime.start(new GenericAdapter(answers))).rejects.toBeInstanceOf(RuntimeStateError);
    activateHeld.resolve();
    expect(await stopping).toBe(true);

    // The successor start takes the same journal root and agent without contending for it.
    await runtime.start(new GenericAdapter(answers));
    expect(await superseded).toMatchObject({ message: expect.stringContaining("superseded") });
    expect(await room.outcome(await room.say(OWNER, `${MENTION} two`))).toBe("processed");
    expect(await journalRecords(journalDir)).toEqual([
      "reply.intent", "reply.settled", "turn.done",
      "reply.intent", "reply.settled", "turn.done",
    ]);
  });

  it("keeps ownership held through a stop that timed out on the rooms, until the last publication stands on disk", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    // Resource-sensitive proof: every post the drain makes must stand on the platform's
    // live resources. A post that completed only after the link went down would have
    // failed on a real platform, so its connectivity at completion is the ordering claim.
    const postConnectivity: boolean[] = [];
    const originalPost = platform.rest.createChatMessage.bind(platform.rest);
    const postSpy = vi.spyOn(platform.rest, "createChatMessage").mockImplementation(async (roomId, message, options) => {
      const result = await originalPost(roomId, message, options);
      postConnectivity.push(platform.link.transport.isConnected());
      return result;
    });
    onTestFinished(() => postSpy.mockRestore());
    const adapterConnectivity: boolean[] = [];
    const { runtime, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("late", ["@owner"]);
      // The adapter's own continuation after the receipt runs while the platform still stands.
      adapterConnectivity.push(platform.link.transport.isConnected());
    });
    // The reply's post stands in flight; its acknowledgement and record are the drain's.
    const hold = platform.rest.messageHolds.hold((roomId, content) => content === "late");
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await hold.sending;

    const stopping = runtime.stop(50);
    // Past the stop's room budget: the held post keeps the turn busy, so the room
    // stop times out and emits room.stopped while ownership still drains.
    await events.next((event) => event.type === "room.stopped" && event.roomId === ROOM);
    expect(runtime.state.status).toBe("stopping");
    await expect(runtime.start(new GenericAdapter(async () => undefined))).rejects.toBeInstanceOf(RuntimeStateError);
    await expect(new TurnJournal(journalDir, AGENT_ID).activate(IDENTITY)).rejects.toBeInstanceOf(JournalOwnershipError);

    hold.release();
    expect(await stopping).toBe(false);
    expect(runtime.state.status).toBe("stopped");
    // The drained post and the adapter's after-receipt work both completed on the live
    // platform: the drain finished its publications before the link went down.
    expect(postConnectivity).toEqual([true]);
    expect(adapterConnectivity).toEqual([true]);
    expect(platform.link.transport.isConnected()).toBe(false);
    // The settlement stands on disk before the ownership released, and the ownership is free now.
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled"]);
    // Its message's mark was cut short with the rooms: it stays left on the platform, and its reply's outcome stands on disk.
    expect(platform.rest.settled.entries.filter((settled) => settled.messageId === inbound)).toEqual([]);
    const after = await new TurnJournal(journalDir, AGENT_ID).activate(IDENTITY);
    await after.close();
  });
});

/** A start whose adapter hangs in `onStarted` until released, so a stop can supersede it mid-startup. */
class HangingStartAdapter extends GenericAdapter {
  public readonly entered = createDeferred<void>();
  public constructor(private readonly hang: Promise<void>) {
    super(async () => undefined);
  }
  public override onStarted(_agentName: string, _agentDescription: string): Promise<void> {
    this.entered.resolve();
    return this.hang;
  }
}

describe("a superseded start's journal cleanup", () => {
  it("releases its own generation when it gives up, never a successor's", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const runtime = new PlatformRuntime({
      agentId: AGENT_ID,
      apiKey: AGENT_API_KEY,
      linkOptions: platform.link,
      agentConfig: { autoSubscribeExistingRooms: true },
      sessionConfig: { journalDir, journalPlatformIdentity: IDENTITY },
    });
    onTestFinished(async () => {
      if (runtime.state.status === "running" || runtime.state.status === "starting") {
        await runtime.stop(KILL);
      }
    });

    // The first start activates the journal's ownership, then hangs in its startup.
    const hung = createDeferred<void>();
    const adapterA = new HangingStartAdapter(hung.promise);
    const startA = runtime.start(adapterA);
    await adapterA.entered.promise;
    // The stop supersedes it and completes — releasing A's generation — while A is
    // still owed to its hang.
    await runtime.stop(KILL);
    // A successor start takes the ownership and runs.
    await runtime.start(new GenericAdapter(async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    }));
    // A's startup settles late, and its superseded start gives up with its cleanup.
    hung.resolve();
    await startA.catch(() => undefined);

    expect(runtime.state.status).toBe("running");
    // B owns the journal its start activated: its reply settles under it, and the
    // records stand. A late cleanup that released B's generation would have left
    // the reply unjournaled.
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    expect(await room.outcome(inbound)).toBe("processed");
    expect(room.messages.map((posted) => posted.content)).toEqual(["answered"]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
    await runtime.stop(KILL);
  });
});
