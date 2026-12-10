/**
 * A room's stored tool calls, read per sender, hold only that sender's calls.
 * Each request drives an opaque lookup with a distinct key, so a leak shows as
 * a key where it doesn't belong. The read follows `untilProcessed`.
 */
import { expect } from "vitest";

import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms } from "../../toolkit/rooms";
import { keysOf, lookUp } from "../samples/isolation";
import { KEY, WITH_LOOKUP } from "../samples/lookupTool";

perAdapter(
  scenarioId(CATEGORY.behavior, "isolation.perSender"),
  async ({ agent, room, cell }) => {
    await using other = await cell.running("other");
    await Rooms.addParticipant(room, other.identity);

    await lookUp(room, agent, KEY.alpha);
    await lookUp(room, other.identity, KEY.beta);

    const [agentKeys, otherKeys] = await Promise.all([keysOf(room, agent), keysOf(room, other.identity)]);
    expect(agentKeys, "the first agent's calls").toEqual(new Set([KEY.alpha]));
    expect(otherKeys, "the other agent's calls").toEqual(new Set([KEY.beta]));
  },
  WITH_LOOKUP,
);
