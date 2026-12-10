/**
 * A cold restart drains work queued while offline and leaves previously
 * processed messages with one delivery cycle.
 */
import { describe, expect, it } from "vitest";

import { specs } from "../../toolkit/adapters";
import { Agents } from "../../toolkit/agents";
import { assertDeliveryStatus } from "../../toolkit/assertDelivery";
import { DELIVERY_STATUS, observeAgent } from "../../toolkit/observeDelivery";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms, type SentMessage } from "../../toolkit/rooms";
import {
  assertRunnable,
  REHYDRATION_EXTENDED_WAIT_MS,
  REHYDRATION_SCENARIO_TIMEOUT_MS,
  SESSION_BACKED_ADAPTERS,
} from "../samples/rehydration";

const SCENARIO = scenarioId(CATEGORY.platform, "rehydrationIdempotency");
const COMPLETED_CYCLE = [DELIVERY_STATUS.processing, DELIVERY_STATUS.processed];
const REQUESTS_BEFORE_RESTART = [
  "Please greet me briefly.",
  "Please name a fruit.",
  "Please name a color.",
];

describe(SCENARIO, () => {
  for (const spec of specs({ exclude: SESSION_BACKED_ADAPTERS })) {
    it(spec.id, async () => {
      assertRunnable(spec);
      await using cell = await Agents.cell(spec, "Answer each request with a short reply.");
      await using identity = await cell.provision();
      await using room = await Rooms.create();
      await Rooms.addParticipant(room, identity);

      const delivery = observeAgent(identity, room);
      const completed: SentMessage[] = [];
      {
        await using _run1 = await cell.runAs(identity);
        for (const request of REQUESTS_BEFORE_RESTART) {
          const message = await Rooms.sendMention(room, identity, request);
          assertDeliveryStatus(await delivery.untilProcessed(message), DELIVERY_STATUS.processed, `before restart: ${message.id}`);
          completed.push(message);
        }
        for (const message of completed) {
          expect(delivery.history(message), `message ${message.id} before restart`).toEqual(COMPLETED_CYCLE);
        }
      }

      const offline = await Rooms.sendMention(room, identity, "Please name a season.");
      await using _run2 = await cell.runAs(identity);
      assertDeliveryStatus(
        await delivery.untilProcessed(offline, REHYDRATION_EXTENDED_WAIT_MS),
        DELIVERY_STATUS.processed,
        `queued while offline: ${offline.id}`,
      );

      // The boot drain processes older queued messages before the offline request.
      for (const message of completed) {
        expect(delivery.history(message), `message ${message.id} after restart`).toEqual(COMPLETED_CYCLE);
      }
    }, REHYDRATION_SCENARIO_TIMEOUT_MS);
  }
});
