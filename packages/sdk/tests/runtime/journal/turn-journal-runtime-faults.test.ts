import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";


import { describe, expect, it } from "vitest";

import type { PreprocessorContext } from "../../../src/contracts/protocols";
import type { PlatformEvent } from "../../../src/platform/events";
import { DefaultPreprocessor } from "../../../src/runtime";
import { AGENT_ID, BandPlatform, person } from "../../support/fakes/band/bandPlatform";
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { IDENTITY, roomFile } from "../../support/utils/turnJournalSupport";
import { MENTION, OTHER_ROOM, OWNER, ROOM, failJournalAppends, journalFile, journalRecords, reported, seedRoomRecords, startProcess } from "../../support/utils/turnJournalRuntime";

describe("a turn journal that fails", () => {
  it("refuses a reply whose room's journal will not open, before its adapter runs, and serves it once the journal opens", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const other = await platform.room(OTHER_ROOM);
    const journalDir = tmpRoot();
    // The room's journal path is taken by a directory: its authority cannot be opened,
    // and the room's turn fails before its adapter runs.
    await mkdir(journalFile(journalDir), { recursive: true });
    const { runtime, handled } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    });

    const blocked = await room.say(OWNER, `${MENTION} one`);
    // The room's authority stands it cannot open: the turn fails on it, its adapter
    // never runs, and nothing posts unjournaled.
    expect(await room.outcome(blocked)).toBe("failed");
    expect(room.messages).toEqual([]);
    // The runtime keeps serving: another room whose journal opens runs as usual.
    const fine = await other.say(OWNER, `${MENTION} hello`);
    expect(await other.outcome(fine)).toBe("processed");
    await rm(journalFile(journalDir), { recursive: true });
    const journaled = await room.say(OWNER, `${MENTION} two`);
    expect(await room.outcome(journaled)).toBe("processed");

    expect(handled).toEqual([fine, journaled]);
    expect(runtime.state.status).toBe("running");
    expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
  });

  it("fails the turn and posts nothing when the disk will not take the reply's intent", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    await failJournalAppends((line) => line.includes('"t":"reply.intent"'));
    const { runtime } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    });

    const inbound = await room.say(OWNER, `${MENTION} hello`);
    expect(await room.outcome(inbound)).toBe("failed");
    expect(room.messages).toEqual([]);
    expect(await journalRecords(journalDir)).toEqual([]);
    expect(runtime.state.status).toBe("running");
  });

  it("fails the turn before its adapter runs when the configured journal will not open", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    // The room's journal stands, but its header is not one this version can trust.
    const file = roomFile(journalDir, IDENTITY, AGENT_ID, ROOM);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "not a journal\n", "utf8");
    const { handled } = await startProcess(platform, journalDir, async () => {
      throw new Error("the adapter must not run");
    });

    const inbound = await room.say(OWNER, `${MENTION} hello`);
    // The turn fails on the journal it cannot open: the adapter never runs, so
    // nothing is delivered unjournaled.
    expect(await room.outcome(inbound)).toBe("failed");
    expect(handled).toEqual([]);
    // Band learns the kind of failure, never the local journal path it names.
    expect(room.failureLabels(inbound)).toEqual([
      "The room's turn journal will not open (corrupt), so the turn failed rather than answer unjournaled",
    ]);
  });

  it("gives a blocked first turn's preparation back, so the room's next dispatch still bootstraps the session", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    // The room's journal path is taken by a directory: the first turn fails before
    // its adapter runs, and would leave the session unbootstrapped were that
    // turn's preparation not given back.
    await mkdir(journalFile(journalDir), { recursive: true });
    const bootstraps: boolean[] = [];
    await startProcess(platform, journalDir, async (args) => {
      bootstraps.push(args.isSessionBootstrap);
      await args.tools.sendMessage("answered", ["@owner"]);
    });

    const blocked = await room.say(OWNER, `${MENTION} one`);
    expect(await room.outcome(blocked)).toBe("failed");
    expect(bootstraps).toEqual([]);
    // The operator unblocks the room's journal; the room's next turn is the
    // session's first turn.
    await rm(journalFile(journalDir), { recursive: true });
    const served = await room.say(OWNER, `${MENTION} two`);
    expect(await room.outcome(served)).toBe("processed");
    // The preparation the blocked turn consumed was returned: the first real
    // dispatch hydrates the session, instead of running as an ordinary turn.
    expect(bootstraps).toEqual([true]);
  });

  it("runs each turn on the tools the host's preprocessor composed, and a reply through them settles under the turn, with and without the journal", async () => {
    for (const journalDir of [tmpRoot(), undefined]) {
      const platform = BandPlatform.host([person(OWNER)]);
      const room = await platform.room(ROOM);
      const seen: string[] = [];
      const preprocessor = new class extends DefaultPreprocessor {
        public async process(context: PreprocessorContext, event: PlatformEvent, agentId: string) {
          const input = await super.process(context, event, agentId);
          if (input === null) return null;
          const base = input.tools;
          input.tools = {
            ...base,
            sendMessage: (content: string, mentions?: Parameters<typeof base.sendMessage>[1]) => {
              seen.push(content);
              return base.sendMessage(`host: ${content}`, mentions);
            },
          };
          return input;
        }
      };
      const { handled } = await startProcess(platform, journalDir, async (args) => {
        await args.tools.sendMessage("answered", ["@owner"]);
      }, { preprocessor });

      const inbound = await room.say(OWNER, `${MENTION} hello`);
      expect(await room.outcome(inbound)).toBe("processed");
      expect(handled).toEqual([inbound]);
      // The host's composition is what ran: its transformation stands in the
      // room, and a reply made through it settles under the turn it answers —
      // with the journal, durably; without one, as the runtime always has.
      expect(seen).toEqual(["answered"]);
      expect(room.messages.map((posted) => posted.content)).toEqual(["host: answered"]);
      if (journalDir !== undefined) {
        expect(await journalRecords(journalDir)).toEqual(["reply.intent", "reply.settled", "turn.done"]);
      }
    }
  });

  it("refuses a reply whose room's journal will not take its repeat report", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    const inbound = room.postBeforeConnect(OWNER, `${MENTION} hello`);
    await seedRoomRecords(journalDir, ROOM, (room) => room.beginReply(inbound));
    await failJournalAppends((line) => line.includes('"publication.reported"'));

    const { handled, events } = await startProcess(platform, journalDir, async ({ tools }) => {
      await tools.sendMessage("answered", ["@owner"]);
    });

    // The unresolved intent is still reported: the operator hears about it whether or
    // not the report's record lands. But the disk that refused that record is no
    // longer trusted, so the reply is refused rather than delivered unrecorded.
    expect(await room.outcome(inbound)).toBe("failed");
    expect(handled).toEqual([inbound]);
    expect(room.messages).toEqual([]);
    expect(reported(events)).toEqual([{ type: "delivery.unrecorded", roomId: ROOM, messageId: inbound }]);
    expect(await journalRecords(journalDir)).toEqual(["reply.intent"]);
  });
});
