/**
 * A turn's lookup calls are told apart from an earlier turn's. The room keeps
 * both, and the second turn's calls are the ones whose ids the first turn
 * didn't have. Each read follows `untilProcessed`.
 */
import { expect } from "vitest";

import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { keySet, lookUp } from "../samples/isolation";
import { KEY, WITH_LOOKUP, lookupCalls } from "../samples/lookupTool";

perAdapter(
  scenarioId(CATEGORY.behavior, "isolation.perTurn"),
  async ({ agent, room }) => {
    await lookUp(room, agent, KEY.alpha);
    const earlier = new Set((await lookupCalls(room, agent)).map((call) => call.id));

    await lookUp(room, agent, KEY.beta);
    const calls = await lookupCalls(room, agent);

    expect(keySet(calls), "the room holds both turns' calls").toEqual(new Set([KEY.alpha, KEY.beta]));
    expect(
      keySet(calls.filter((call) => !earlier.has(call.id))),
      "the second turn's calls, told apart from the first's",
    ).toEqual(new Set([KEY.beta]));
  },
  WITH_LOOKUP,
);
