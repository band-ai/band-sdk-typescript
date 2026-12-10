/**
 * Neither the scope nor the subject is spelled out: the agent gets them from
 * the memory guidance in its prompt, and resolves the user's own id itself.
 */
import { expect } from "vitest";

import { MEMORY_LIST_SCOPE, MEMORY_STORE_SCOPE } from "../../../../src/contracts/memory";
import { assertDeliveryStatus } from "../../toolkit/assertDelivery";
import { assertToolFired } from "../../toolkit/assertMessages";
import { liveRun } from "../../toolkit/liveRun";
import { DELIVERY_STATUS, observeAgent } from "../../toolkit/observeDelivery";
import { perAdapter } from "../../toolkit/perAdapter";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms } from "../../toolkit/rooms";
import { scenarioEvidence } from "../../toolkit/scenarioEvidence";
import { uniqueMarker } from "../samples/markers";
import { MEMORY_TOOL, WITH_MEMORY_SECRETARY, inferredSubjectRequest, memoryLike, storedMemories } from "../samples/memory";

perAdapter(
  scenarioId(CATEGORY.inspection, "memory.subjectScopeInferred"),
  async ({ agent, room }) => {
    const evidence = scenarioEvidence(room, agent);
    await evidence.run(async () => {
      const marker = uniqueMarker("subjinfer");
      const { env } = await liveRun();
      const userId = (await env.userClient.humanApiProfile.getMyProfile()).data.id;
      const sent = await Rooms.sendMention(room, agent, inferredSubjectRequest(marker));
      const delivery = await observeAgent(agent, room).untilProcessed(sent);
      evidence.record({ marker, userId, sent, delivery });
      const { calls } = await evidence.read();
      const about = { scope: MEMORY_STORE_SCOPE.subject, subject_id: userId };
      const stored = await storedMemories(agent, { scope: MEMORY_LIST_SCOPE.subject, subject_id: userId, content_query: marker });
      evidence.record({ marker, userId, sent, delivery, stored });
      assertDeliveryStatus(delivery, DELIVERY_STATUS.processed);
      assertToolFired(calls, MEMORY_TOOL.store, { content: marker, ...about });
      expect(stored).toContainEqual(memoryLike(marker, about));
    });
  },
  WITH_MEMORY_SECRETARY,
);
