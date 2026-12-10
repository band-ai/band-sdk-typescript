/**
 * The platform refuses `organization` scope, rather than answering an empty
 * 200 or minting an unreadable row, when the agent's owner belongs to no
 * organization. Every identity this baseline provisions is such an agent.
 * These need no model: they are the platform's own answer.
 */
import { Band } from "@band-ai/rest-client";
import { describe, expect, it } from "vitest";

import { MEMORY_LIST_SCOPE, MEMORY_SEGMENT, MEMORY_STORE_SCOPE, ORGANIZATION_SCOPE_REJECTED_CODE } from "../../../../src/contracts/memory";
import { Agents } from "../../toolkit/agents";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { uniqueMarker } from "../samples/markers";
import { NOTE, ORGANIZATION_ID_FIELD, rejection } from "../samples/memory";

const memory = (name: string) => scenarioId(CATEGORY.inspection, `memory.${name}`);

describe(memory("organizationScopeRejectedOnList"), () => {
  it("rejects a read that asks for organization scope, with the platform's error code", async () => {
    await using agent = await Agents.provision(memory("organizationScopeRejectedOnList"), "org-list");

    const error = await agent.rest.listMemories({ scope: MEMORY_LIST_SCOPE.organization }).catch((caught: unknown) => caught);

    expect(rejection(error).error.code).toBe(ORGANIZATION_SCOPE_REJECTED_CODE);
  });
});

describe(memory("organizationScopeRejectedOnStore"), () => {
  it("rejects a store with organization scope, naming the missing organization", async () => {
    await using agent = await Agents.provision(memory("organizationScopeRejectedOnStore"), "org-store");

    const error = await agent.rest
      .storeMemory({
        content: uniqueMarker("orgreject"),
        ...NOTE,
        scope: MEMORY_STORE_SCOPE.organization,
        segment: MEMORY_SEGMENT.user,
        thought: "probing the organization-scope guard",
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Band.UnprocessableEntityError);
    expect(rejection(error).error.details).toHaveProperty(ORGANIZATION_ID_FIELD);
  });
});
