/**
 * A store that names subject scope and the subject's id is kept under that
 * subject, not as a private agent memory. The read follows `untilProcessed`.
 */
import { expect } from "vitest";

import { MEMORY_LIST_SCOPE, MEMORY_STORE_SCOPE } from "../../../../src/contracts/memory";
import { assertToolFired } from "../../toolkit/assertMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import { MEMORY_TOOL, WITH_MEMORY, memoryCalls, memoryLike, storeSubjectRequest, storedMemories } from "../samples/memory";
import { takeTurn } from "../samples/turns";

perAdapter(
  scenarioId(CATEGORY.inspection, "memory.subjectScope"),
  async ({ agent, room }) => {
    const marker = uniqueMarker("subjmem");
    await takeTurn(room, agent, storeSubjectRequest(marker, agent.id));

    const about = { scope: MEMORY_STORE_SCOPE.subject, subject_id: agent.id };
    assertToolFired(await memoryCalls(room, agent), MEMORY_TOOL.store, { content: marker, ...about });
    const stored = await storedMemories(agent, { scope: MEMORY_LIST_SCOPE.subject, subject_id: agent.id, content_query: marker });
    expect(stored).toContainEqual(memoryLike(marker, about));
  },
  WITH_MEMORY,
);
