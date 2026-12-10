/**
 * One turn can call two opaque tools, and both calls are stored beside each
 * other. The read follows `untilProcessed`.
 */
import { assertToolFired } from "../../toolkit/assertMessages";
import { toolCalls } from "../../toolkit/observeMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { FORECAST_TOOL, KEY, LOOKUP_TOOL, PLACE, WITH_LOOKUP_AND_FORECAST, lookupAndForecastRequest } from "../samples/lookupTool";
import { takeTurn } from "../samples/turns";

perAdapter(
  scenarioId(CATEGORY.inspection, "toolCalls.multipleToolsInOneTurn"),
  async ({ agent, room }) => {
    await takeTurn(room, agent, lookupAndForecastRequest(KEY.alpha, PLACE));

    const calls = await toolCalls(room, agent);
    assertToolFired(calls, LOOKUP_TOOL.name, { key: KEY.alpha });
    assertToolFired(calls, FORECAST_TOOL.name, { place: PLACE });
  },
  WITH_LOOKUP_AND_FORECAST,
);
