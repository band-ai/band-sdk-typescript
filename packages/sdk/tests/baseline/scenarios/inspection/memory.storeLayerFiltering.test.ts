/**
 * Two notes stored under one marker, one per memory tier, come back together
 * and still filter apart by system and type. The read follows `untilProcessed`.
 */
import { expect } from "vitest";

import { MEMORY_SYSTEM, MEMORY_TYPE } from "../../../../src/contracts/memory";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import { WITH_MEMORY, memoryLike, privateWith, storeTwoTiersRequest, storedMemories } from "../samples/memory";
import { takeTurn } from "../samples/turns";

perAdapter(
  scenarioId(CATEGORY.inspection, "memory.storeLayerFiltering"),
  async ({ agent, room }) => {
    const marker = uniqueMarker("multi");
    await takeTurn(room, agent, storeTwoTiersRequest(marker));

    const stored = await storedMemories(agent, privateWith(marker));
    expect(stored.length, "memories under the marker").toBeGreaterThanOrEqual(2);
    const inTier = (system: string) => stored.filter((record) => record.system === system);
    expect(inTier(MEMORY_SYSTEM.long_term)).toContainEqual(memoryLike(marker, { type: MEMORY_TYPE.semantic }));
    expect(inTier(MEMORY_SYSTEM.working)).toContainEqual(memoryLike(marker, { type: MEMORY_TYPE.episodic }));
  },
  WITH_MEMORY,
);
