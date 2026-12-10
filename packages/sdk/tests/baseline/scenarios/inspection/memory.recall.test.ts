/**
 * Recalling a stored memory is a store, then a list, then a get, and the
 * record is still in the agent's private memories. The read follows
 * `untilProcessed`.
 */
import { expect } from "vitest";

import { assertToolFired } from "../../toolkit/assertMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import { MEMORY_TOOL, WITH_MEMORY, memoryCalls, memoryLike, privateWith, storeListGetRequest, storedMemories } from "../samples/memory";
import { takeTurn } from "../samples/turns";

perAdapter(
  scenarioId(CATEGORY.inspection, "memory.recall"),
  async ({ agent, room }) => {
    const marker = uniqueMarker("recall");
    await takeTurn(room, agent, storeListGetRequest(marker));

    const calls = await memoryCalls(room, agent);
    assertToolFired(calls, MEMORY_TOOL.store, { content: marker });
    assertToolFired(calls, MEMORY_TOOL.list);
    assertToolFired(calls, MEMORY_TOOL.get);
    expect(await storedMemories(agent, privateWith(marker))).toContainEqual(memoryLike(marker));
  },
  WITH_MEMORY,
);
