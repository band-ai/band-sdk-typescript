import type { ACPClientConnectionFactory } from "../../../src/adapters/acp/types";
import type { ACPClientAdapter } from "../../../src/adapters/acp";
import { createAcpPromptCaptureHarness } from "./acpPromptCapture";
import { FakeTools } from "../../support/fakes/band/fakeTools";
import { makeMessage } from "../../support/utils/messages";

export async function firstAcpSystemPrompt(
  buildAdapter: (connectionFactory: ACPClientConnectionFactory) => ACPClientAdapter,
  roomId = "room-acp-example",
): Promise<string> {
  const harness = createAcpPromptCaptureHarness();
  const adapter = buildAdapter(harness.connectionFactory);

  await adapter.onStarted("Example Agent", "ACP example");
  await adapter.onMessage(
    makeMessage("hello", roomId),
    new FakeTools(),
    { roomToSession: {} },
    null,
    null,
    { isSessionBootstrap: true, roomId },
  );

  return harness.promptTexts[0] ?? "";
}
