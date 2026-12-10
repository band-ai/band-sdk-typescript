/**
 * Superseding or archiving a stored memory keeps the record and changes its
 * status. `status=all` lists it either way, and it is no longer active. The
 * read follows `untilProcessed`.
 */
import { expect } from "vitest";

import { MEMORY_STATUS } from "../../../../src/contracts/memory";
import { assertToolFired } from "../../toolkit/assertMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import {
  MEMORY_TOOL,
  WITH_MEMORY,
  memoryCalls,
  memoryLike,
  privateWith,
  storeThenArchiveRequest,
  storeThenSupersedeRequest,
  storedMemories,
} from "../samples/memory";
import { takeTurn } from "../samples/turns";

const memory = (name: string) => scenarioId(CATEGORY.inspection, `memory.${name}`);

const LIFECYCLE = [
  { name: "supersede", request: storeThenSupersedeRequest, tool: MEMORY_TOOL.supersede, status: MEMORY_STATUS.superseded },
  { name: "archive", request: storeThenArchiveRequest, tool: MEMORY_TOOL.archive, status: MEMORY_STATUS.archived },
] as const;

for (const { name, request, tool, status } of LIFECYCLE) {
  perAdapter(
    memory(name),
    async ({ agent, room }) => {
      const marker = uniqueMarker(name);
      await takeTurn(room, agent, request(marker));

      const calls = await memoryCalls(room, agent);
      assertToolFired(calls, MEMORY_TOOL.store, { content: marker });
      assertToolFired(calls, tool);
      // `status=all`, so the record is listed whatever became of it.
      const stored = await storedMemories(agent, { ...privateWith(marker), status: MEMORY_STATUS.all });
      expect(stored, `the record, ${status}`).toContainEqual(memoryLike(marker, { status }));
      expect(stored, "an active record").not.toContainEqual(memoryLike(marker, { status: MEMORY_STATUS.active }));
    },
    WITH_MEMORY,
  );
}
