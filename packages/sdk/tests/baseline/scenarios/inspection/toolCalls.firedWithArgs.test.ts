/**
 * A stored tool call carries the tool's name and the arguments the request
 * named. The request drives an opaque tool, so a call is the only way to
 * answer. The read follows `untilProcessed`.
 */
import { assertToolFired } from "../../toolkit/assertMessages";
import { toolCalls } from "../../toolkit/observeMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { KEY, LOOKUP_TOOL, WITH_LOOKUP, lookupRequest } from "../samples/lookupTool";
import { takeTurn } from "../samples/turns";

perAdapter(
  scenarioId(CATEGORY.inspection, "toolCalls.firedWithArgs"),
  async ({ agent, room }) => {
    await takeTurn(room, agent, lookupRequest(KEY.alpha));

    assertToolFired(await toolCalls(room, agent), LOOKUP_TOOL.name, { key: KEY.alpha });
  },
  WITH_LOOKUP,
);
