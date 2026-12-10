/**
 * Memory-tool calls stay out of the room's general tool-call view. They show
 * up only when that view is asked to include memory. The read follows
 * `untilProcessed`.
 */
import { expect } from "vitest";

import { MEMORY_TOOL_NAMES } from "../../../../src/contracts/toolSchemas";
import { assertToolFired } from "../../toolkit/assertMessages";
import { toolCalls } from "../../toolkit/observeMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import { MEMORY_TOOL, WITH_MEMORY, memoryCalls, storeRequest } from "../samples/memory";
import { takeTurn } from "../samples/turns";

perAdapter(
  scenarioId(CATEGORY.inspection, "memory.excludedFromGeneralToolView"),
  async ({ agent, room }) => {
    const marker = uniqueMarker("mem");
    await takeTurn(room, agent, storeRequest(marker));

    const [general, withMemory, memories] = await Promise.all([
      toolCalls(room, agent),
      toolCalls(room, agent, { includeMemory: true }),
      memoryCalls(room, agent),
    ]);
    expect(general.filter((call) => MEMORY_TOOL_NAMES.has(call.name)), "memory calls in the general view").toEqual([]);
    assertToolFired(withMemory, MEMORY_TOOL.store);
    assertToolFired(memories, MEMORY_TOOL.store, { content: marker });
  },
  WITH_MEMORY,
);
