/**
 * The reply and the tool call are separate reads. The code is the tool's
 * secret, so the reply can only carry it after the call. Reply text is read
 * only after `untilReply`; the call is read only after `untilProcessed`.
 */
import { assertDeliveryStatus } from "../../toolkit/assertDelivery";
import { assertReplyContains, assertToolFired } from "../../toolkit/assertMessages";
import { DELIVERY_STATUS, observeAgent } from "../../toolkit/observeDelivery";
import { observeRoom, toolCalls } from "../../toolkit/observeMessages";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms } from "../../toolkit/rooms";
import { KEY, LOOKUP_TOOL, WITH_LOOKUP, codeFor, lookupRequest } from "../samples/lookupTool";

perAdapter(
  scenarioId(CATEGORY.inspection, "toolCalls.replyAndToolCalls"),
  async ({ agent, room }) => {
    const sent = await Rooms.sendMention(room, agent, lookupRequest(KEY.beta));

    // The code is the tool's secret, so the reply can only carry it after the call.
    assertReplyContains(await observeRoom(room).untilReply(agent), codeFor(KEY.beta));
    assertDeliveryStatus(await observeAgent(agent, room).untilProcessed(sent), DELIVERY_STATUS.processed);

    assertToolFired(await toolCalls(room, agent), LOOKUP_TOOL.name, { key: KEY.beta });
  },
  WITH_LOOKUP,
);
