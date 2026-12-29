import { describe, expect, it, vi } from "vitest";

describe("root import boundary", () => {
  it("loads the root SDK entrypoint without importing optional ACP, Claude SDK or TrueForge peers", async () => {
    vi.resetModules();
    vi.doMock("@agentclientprotocol/sdk", () => {
      throw new Error("ACP SDK should not be imported by @band-ai/sdk");
    });
    vi.doMock("@anthropic-ai/claude-agent-sdk", () => {
      throw new Error(
        "Claude Agent SDK should not be imported by @band-ai/sdk",
      );
    });
    vi.doMock("@truefoundry/trueforge-sdk", () => {
      throw new Error("TrueForge SDK should not be imported by @band-ai/sdk");
    });

    const sdk = await import("../../src/index");

    expect(typeof sdk.Agent).toBe("function");
    expect(typeof sdk.BandLink).toBe("function");
    expect(typeof sdk.WebSocketDisconnectError).toBe("function");
    expect(typeof sdk.AgentRuntime).toBe("function");
    expect(typeof sdk.GenericAdapter).toBe("function");
    expect(typeof sdk.ClaudeSDKAdapter).toBe("function");
    expect(typeof sdk.OmpACPAdapter).toBe("function");
    expect(typeof sdk.ACPClientAdapter).toBe("function");
    expect(typeof sdk.CopilotACPAdapter).toBe("function");
    expect(typeof sdk.CursorACPAdapter).toBe("function");
    expect(typeof sdk.TrueForgeAdapter).toBe("function");
  });

  it("exposes websocket disconnect errors from the core entrypoint", async () => {
    const core = await import("../../src/core");

    expect(typeof core.WebSocketDisconnectError).toBe("function");
  });

  it("does not export SubscriptionManager or SubscriptionTracker from the public entrypoint", async () => {
    const sdk = (await import("../../src/index")) as Record<string, unknown>;

    expect(sdk.SubscriptionManager).toBeUndefined();
    expect(sdk.SubscriptionTracker).toBeUndefined();
  });
});
