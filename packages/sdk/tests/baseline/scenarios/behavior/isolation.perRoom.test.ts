/**
 * One agent's lookups in two rooms stay in their own room. The two turns run
 * together, and each room is read after `untilProcessed`.
 */
import { expect } from "vitest";

import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms } from "../../toolkit/rooms";
import { keysOf, lookUp } from "../samples/isolation";
import { KEY, WITH_LOOKUP } from "../samples/lookupTool";

perAdapter(
  scenarioId(CATEGORY.behavior, "isolation.perRoom"),
  async ({ agent, room }) => {
    await using second = await Rooms.create();
    await Rooms.addParticipant(second, agent);

    await Promise.all([lookUp(room, agent, KEY.alpha), lookUp(second, agent, KEY.beta)]);

    const [firstKeys, secondKeys] = await Promise.all([keysOf(room, agent), keysOf(second, agent)]);
    expect(firstKeys, "the first room's calls").toEqual(new Set([KEY.alpha]));
    expect(secondKeys, "the second room's calls").toEqual(new Set([KEY.beta]));
  },
  WITH_LOOKUP,
);
