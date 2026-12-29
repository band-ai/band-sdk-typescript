import { vi } from "vitest";

import type { BandACPClient } from "../../../../src/adapters/acp/client";

/** The client the adapter handed its connection factory. */
export function requireAcpClient(client: BandACPClient | null): BandACPClient {
  if (!client) {
    throw new Error("ACP connection factory did not receive a client")
  }
  return client
}

/**
 * What an adapter's `connectionFactory` returns, answering with the given spies instead of an agent.
 * `extraRpcSpies` adds or replaces RPCs, such as `setSessionMode`.
 */
export function buildMockConnection(spies: {
  agentCapabilities?: Record<string, unknown>;
  loadSession: () => Promise<Record<string, unknown>>;
  newSession: () => Promise<Record<string, unknown>>;
  prompt: (params: { sessionId: string }) => Promise<{ stopReason: string }>;
  extraRpcSpies?: Record<string, unknown>;
}) {
  const controller = new AbortController()
  return {
    connection: {
      signal: controller.signal,
      closed: new Promise<void>(() => undefined),
      initialize: vi.fn(async () => ({
        protocolVersion: 1,
        agentCapabilities: spies.agentCapabilities ?? { loadSession: true },
      })),
      authenticate: vi.fn(async () => ({})),
      loadSession: spies.loadSession,
      resumeSession: vi.fn(),
      newSession: spies.newSession,
      prompt: spies.prompt,
      ...spies.extraRpcSpies,
    } as never,
    stop: async () => {
      controller.abort()
    },
  }
}
