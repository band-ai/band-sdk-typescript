import { describe, expect, it } from "vitest";

import { GenericAdapter } from "../../../../src/adapters/GenericAdapter";
import { LIVE_EVENT_TIMEOUT_MS } from "../../../integration/support/liveHarness";
import { Agents } from "../../toolkit/agents";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms } from "../../toolkit/rooms";

const SCENARIO = scenarioId(CATEGORY.platform, "rehydrationIdempotency");
const BACKLOG_POLL_INTERVAL_MS = 500;

function recordTurns() {
  const handled: string[] = [];
  const adapter = new GenericAdapter(async ({ message, tools }) => {
    handled.push(message.id);
    tools.turn.settle();
  });
  return { adapter, handled };
}

describe(SCENARIO, () => {
  it("drains offline messages without executing completed turns again", async () => {
    await using identity = await Agents.provision(SCENARIO, "agent");
    await using room = await Rooms.create();
    await Rooms.addParticipant(room, identity);

    const nextMessageId = async () => (await identity.rest.getNextMessage({ chatId: room.id }))?.id ?? null;
    // An empty platform backlog is the completion barrier for the messages each run handled.
    const untilDrained = (message: string) => expect.poll(nextMessageId, {
      message,
      interval: BACKLOG_POLL_INTERVAL_MS,
      timeout: LIVE_EVENT_TIMEOUT_MS,
    }).toBeNull();

    const first = recordTurns();
    const completed = [
      await Rooms.sendMention(room, identity, "First turn"),
      await Rooms.sendMention(room, identity, "Second turn"),
    ];
    expect(await nextMessageId()).toBe(completed[0].id);
    {
      await using _running = await Agents.runAs(identity, first.adapter);
      await untilDrained("initial backlog should be empty before shutdown");
    }
    expect(first.handled).toEqual(completed.map(({ id }) => id));

    const restarted = recordTurns();
    const offline = await Rooms.sendMention(room, identity, "Queued during shutdown");
    expect(await nextMessageId()).toBe(offline.id);
    {
      await using _running = await Agents.runAs(identity, restarted.adapter);
      await untilDrained("offline message should leave the backlog after restart");
    }
    expect(restarted.handled).toEqual([offline.id]);
  });
});
