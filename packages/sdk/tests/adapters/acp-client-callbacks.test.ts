import type { Client } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";

import { ACPClientAdapter, type ACPClientAdapterOptions } from "../../src/adapters/acp";
import { buildMockConnection } from "../support/fakes/agents/mockAcpConnection";
import { runAcpTurn } from "../support/utils/acpTurn";
import { tmpRoot } from "../support/utils/tempWorkspace";

const MODES = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
const MODEL_OPTION = {
  id: "model", name: "Model", category: "model", type: "select", currentValue: "opus", options: [{ value: "opus", name: "Opus" }],
};

/** One turn against an agent that offers modes and models, and asks for a permission. */
async function runTurnWith(options: Partial<ACPClientAdapterOptions>): Promise<void> {
  const adapter = new ACPClientAdapter({
    cwd: tmpRoot(),
    command: ["acp-agent"],
    enableMcpTools: false,
    connectionFactory: async (client: Client) => buildMockConnection({
      newSession: async () => ({ sessionId: "session-1", modes: MODES, configOptions: [MODEL_OPTION] }),
      prompt: async () => {
        await client.requestPermission({
          sessionId: "session-1",
          toolCall: { toolCallId: "call-1", title: "Edit file" },
          options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
        });
        return { stopReason: "end_turn" };
      },
    } as never),
    ...options,
  } as never);
  await runAcpTurn(adapter);
}

describe("ACPClientAdapter callbacks", () => {
  // Otherwise a method passed unbound would read and write the SDK's own state.
  it.each(["resolvePermission", "resolveSessionMode", "resolveSessionModel", "resolveSessionConfig"])(
    "calls %s without an SDK object as `this`",
    async (name) => {
      const receivers: unknown[] = [];
      await runTurnWith({ [name](this: unknown) { receivers.push(this); return undefined; } });
      expect(receivers).toEqual([undefined]);
    },
  );
});
