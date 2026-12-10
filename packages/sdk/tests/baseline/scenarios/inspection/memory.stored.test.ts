/**
 * A store call lands in the agent's own private memories. The scope is checked
 * where it lands: an omitted one defaults to agent. The read follows
 * `untilProcessed`.
 */
import { expect } from "vitest";

import { assertToolFired } from "../../toolkit/assertMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import { MEMORY_TOOL, NOTE, WITH_MEMORY, memoryCalls, memoryLike, privateWith, storeRequest, storedMemories } from "../samples/memory";
import { takeTurn } from "../samples/turns";

perAdapter(
  scenarioId(CATEGORY.inspection, "memory.stored"),
  async ({ agent, room }) => {
    const marker = uniqueMarker("mem");
    await takeTurn(room, agent, storeRequest(marker));

    // The scope is checked where it lands: an omitted one defaults to agent, as the API documents.
    assertToolFired(await memoryCalls(room, agent), MEMORY_TOOL.store, { content: marker, system: NOTE.system, type: NOTE.type });
    expect(await storedMemories(agent, privateWith(marker))).toContainEqual(memoryLike(marker, NOTE));
  },
  WITH_MEMORY,
);
