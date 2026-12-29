import { describe, expect, it, onTestFinished } from "vitest";

import { GenericAdapter } from "../../../src/adapters/GenericAdapter";
import { createDeferred } from "../../../src/core/deferred";
import { PlatformRuntime } from "../../../src/runtime";
import { AGENT_API_KEY, AGENT_ID, BandPlatform, person } from "../../support/fakes/band/bandPlatform";
import { makeLoggerSpy } from "../../support/utils/loggerSpy";
import { tmpRoot } from "../../support/utils/tempWorkspace";
import { IDENTITY, diskFull, interceptJournalAppends, recordTypes, roomFile } from "../../support/utils/turnJournalSupport";

const OWNER = "owner";
const ROOM = "room-1";
const MENTION = `@[[${AGENT_ID}]]`;

describe("a turn cut short after its room's journal stopped admitting records", () => {
  it("still consumes an interrupted turn's message, without asking the journal for the turn's end", async () => {
    const platform = BandPlatform.host([person(OWNER)]);
    const room = await platform.room(ROOM);
    const journalDir = tmpRoot();
    // Band takes the reply, but the disk refuses its settlement: the journal owes
    // an outcome it could not write, and admits no record after it.
    await interceptJournalAppends((original, self, args) =>
      typeof args[0] === "string" && args[0].includes("reply.settled") ? Promise.reject(diskFull()) : original.apply(self, args));
    const logger = makeLoggerSpy();
    const runtime = new PlatformRuntime({
      logger,
      agentId: AGENT_ID,
      apiKey: AGENT_API_KEY,
      linkOptions: platform.link,
      agentConfig: { autoSubscribeExistingRooms: true },
      sessionConfig: { journalDir, journalPlatformIdentity: IDENTITY },
    });
    onTestFinished(async () => {
      if (runtime.state.status === "running") await runtime.stop(0);
    });
    const released = createDeferred();
    onTestFinished(() => released.resolve());
    const replied = createDeferred();
    await runtime.start(new GenericAdapter(async ({ tools }) => {
      await tools.sendMessage("partial", ["@owner"]).catch(() => undefined);
      replied.resolve();
      await released.promise;
    }));
    const inbound = await room.say(OWNER, `${MENTION} hello`);
    await replied.promise;

    platform.control("interrupt", ROOM);

    // The interrupt consumes the message as it would without a journal: the mark is
    // what settles it, and the journal that lost a write is not asked for the turn's end.
    expect(await room.outcome(inbound)).toBe("processed");
    expect(room.messages).toHaveLength(1);
    expect(await recordTypes(roomFile(journalDir, IDENTITY, AGENT_ID, ROOM))).toEqual(["reply.intent"]);
    // Not asked, rather than asked and refused: a refused end would be logged as a failed write.
    expect(logger.warn).not.toHaveBeenCalledWith("Failed to record a turn's end in the turn journal", expect.anything());
    expect(runtime.state.status).toBe("running");
  });
});
