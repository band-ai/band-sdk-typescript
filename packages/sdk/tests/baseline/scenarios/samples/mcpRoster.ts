/**
 * An agent changes the room roster through its Band tools, and remembers its
 * previous turn while doing it: the flow shared by agents that hold the Band
 * tools themselves (over MCP for the ACP coding agents, as client tools for
 * Letta).
 */
import { expect } from "vitest";

import type { AgentIdentity } from "../../toolkit/agents";
import { assertDeliveryStatus } from "../../toolkit/assertDelivery";
import { assertReplied } from "../../toolkit/assertMessages";
import { DELIVERY_STATUS, observeAgent } from "../../toolkit/observeDelivery";
import { history, MESSAGE_TYPE, observeRoom } from "../../toolkit/observeMessages";
import type { Cast } from "../../toolkit/perAdapter";
import { type Room, Rooms } from "../../toolkit/rooms";
import { uniqueMarker } from "./markers";

export async function addsHelperThroughMcp({ agents: [agent], room, cells: [cell] }: Cast): Promise<void> {
  await using helper = await cell!.provision("helper");
  const first = uniqueMarker("FIRST");
  const mcp = uniqueMarker("MCP");
  const second = uniqueMarker("SECOND");
  const observer = observeRoom(room);
  const delivery = observeAgent(agent!, room);

  const firstTurn = await Rooms.sendMention(room, agent!, `Reply with exactly ${first}.`);
  assertReplied(await observer.untilReplyMatching(agent!, (message) => message.content.includes(first)));
  assertDeliveryStatus(await delivery.untilProcessed(firstTurn), DELIVERY_STATUS.processed);

  const secondTurn = await Rooms.sendMention(
    room,
    agent!,
    `Use the band_add_participant MCP tool to add the available agent named ${helper.name} to this room as a member. ` +
      "This changes the room roster and cannot be done by replying with text. " +
      `After it succeeds, reply in one message with the exact secret word from your previous turn, then ${mcp}, then ${second}.`,
  );
  const reply = await observer.untilReplyMatching(agent!, (message) =>
    [first, mcp, second].every((marker) => message.content.includes(marker)),
  );
  assertReplied(reply);
  assertDeliveryStatus(await delivery.untilProcessed(secondTurn), DELIVERY_STATUS.processed);
  const participants = await Rooms.participantIds(room);
  // The reply alone can't tell a failed add from a skipped one; the agent's tool events can.
  const toolEvents = participants.includes(helper.id) ? [] : await agentToolEvents(room, agent!);
  expect(participants, `the helper joined through band_add_participant; the agent's tool events: ${toolEvents.join(" | ")}`).toContain(
    helper.id,
  );
}

const TOOL_EVENT_TYPES: ReadonlySet<string> = new Set([MESSAGE_TYPE.ToolCall, MESSAGE_TYPE.ToolResult]);

/** The agent's calls and results in order, raw: ACP tool events don't parse as `toolCalls` does. */
async function agentToolEvents(room: Room, agent: AgentIdentity): Promise<string[]> {
  return (await history(room))
    .filter((event) => event.senderId === agent.id && TOOL_EVENT_TYPES.has(event.messageType))
    .map((event) => `${event.messageType}: ${event.content} ${JSON.stringify(event.metadata)}`);
}
