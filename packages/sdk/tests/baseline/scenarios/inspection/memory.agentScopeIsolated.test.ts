/**
 * An agent's private memory is its own alone; only the identity filter keeps
 * it so. The reader never takes a turn: with no turn it has no calls, by
 * construction. The read follows `untilProcessed`.
 */
import { expect } from "vitest";

import { assertToolFired } from "../../toolkit/assertMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import { MEMORY_TOOL, WITH_MEMORY, memoryCalls, memoryLike, privateWith, storeRequest, storedMemories } from "../samples/memory";
import { takeTurn } from "../samples/turns";

perAdapter(
  scenarioId(CATEGORY.inspection, "memory.agentScopeIsolated"),
  async ({ agent, room, cell }) => {
    const marker = uniqueMarker("xagent");
    await takeTurn(room, agent, storeRequest(marker));

    assertToolFired(await memoryCalls(room, agent), MEMORY_TOOL.store, { content: marker });
    expect(await storedMemories(agent, privateWith(marker))).toContainEqual(memoryLike(marker));

    await using reader = await cell.provision("reader");
    expect(await storedMemories(reader, privateWith(marker)), "another agent's view of the writer's private memory").toEqual([]);
  },
  WITH_MEMORY,
);
