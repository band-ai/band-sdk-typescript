import type { LettaAdapter } from "../../../src/adapters/letta/LettaAdapter";
import type { FakeTools } from "../../support/fakes/band/fakeTools";
import { makeMessage } from "../../support/utils/messages";
import { turnInput } from "../../support/contracts/turnOutcomeContract";

export async function runLettaExampleRoomTurn(
  adapter: LettaAdapter,
  tools: FakeTools,
  roomId = "room-letta",
): Promise<void> {
  await adapter.onStarted("Example Agent", "Letta example");
  await adapter.onEvent({ ...turnInput(tools, makeMessage("hello", roomId)), isSessionBootstrap: false });
}
