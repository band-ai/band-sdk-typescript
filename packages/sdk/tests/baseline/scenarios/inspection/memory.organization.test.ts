/**
 * `organization` scope follows the organization of the agent's owner. With
 * one, a memory is stored into it and read back from it. With none, the
 * platform refuses, rather than answering an empty 200 or minting an
 * unreadable row. Which of the two the run's owner is belongs to the
 * environment, so each scenario reads it rather than assuming it.
 * These need no model: they are the platform's own answer.
 */
import { describe, expect, it } from "vitest";

import type { StoreMemoryArgs } from "../../../../src/contracts/dtos";
import {
  MEMORY_LIST_SCOPE,
  MEMORY_SEGMENT,
  MEMORY_STORE_SCOPE,
  MEMORY_SYSTEM,
  MEMORY_TYPE,
  ORGANIZATION_SCOPE_REJECTED_CODE,
} from "../../../../src/contracts/memory";
import { Agents } from "../../toolkit/agents";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import { memoryLike, ORGANIZATION_ID_FIELD, ownerOrganization, rejected, storedMemories, storeUntilDone } from "../samples/memory";

const memory = (name: string) => scenarioId(CATEGORY.inspection, `memory.${name}`);

/** A note for the whole organization, carrying `marker`. */
function sharedNote(marker: string): StoreMemoryArgs {
  return {
    content: marker,
    system: MEMORY_SYSTEM.long_term,
    type: MEMORY_TYPE.semantic,
    segment: MEMORY_SEGMENT.user,
    scope: MEMORY_STORE_SCOPE.organization,
    thought: "probing organization scope",
  };
}

describe(memory("organizationScopeOnList"), () => {
  it("reads the owner's organization, or is refused with the platform's error code when there is none", async () => {
    await using agent = await Agents.provision(memory("organizationScopeOnList"), "org-list");
    const organization = await ownerOrganization();
    const shared = { scope: MEMORY_LIST_SCOPE.organization } as const;

    if (!organization) {
      expect((await rejected(agent.rest.listMemories(shared))).error.code).toBe(ORGANIZATION_SCOPE_REJECTED_CODE);
      return;
    }
    const marker = uniqueMarker("orglist");
    await using _note = await storeUntilDone(agent, sharedNote(marker));
    expect(await storedMemories(agent, { ...shared, content_query: marker })).toEqual([memoryLike(marker, shared)]);
  });
});

describe(memory("organizationScopeOnStore"), () => {
  it("stores into the owner's organization, or is refused naming the missing one", async () => {
    await using agent = await Agents.provision(memory("organizationScopeOnStore"), "org-store");
    const organization = await ownerOrganization();
    const note = sharedNote(uniqueMarker("orgstore"));

    if (!organization) {
      expect((await rejected(agent.rest.storeMemory(note))).error.details).toHaveProperty(ORGANIZATION_ID_FIELD);
      return;
    }
    await using stored = await storeUntilDone(agent, note);
    expect(stored).toMatchObject({ scope: note.scope, [ORGANIZATION_ID_FIELD]: organization.id });
  });
});
