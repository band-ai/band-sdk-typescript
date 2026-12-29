import type { InitializeResponse } from "@agentclientprotocol/sdk";
import { describe, expect, it, onTestFinished } from "vitest";

import { buildSessionMcpServers, mcpTransport } from "../../src/adapters/acp/sessionMcpServers";
import { createBandMcpBackend } from "../../src/mcp/backends";
import { FakeAgentTools } from "../../src/testing";

const CONFIGURED = { name: "docs", command: "docs-mcp", args: [], env: [] };

function initialized(mcpCapabilities?: { http?: boolean; sse?: boolean }): InitializeResponse {
  return { protocolVersion: 1, agentCapabilities: { mcpCapabilities } };
}

describe("the MCP servers an ACP session is offered", () => {
  it.each(["http", "sse"] as const)("adds Band's own over %s, after the configured ones", async (kind) => {
    const backend = await createBandMcpBackend({ kind, enableMemoryTools: false, getToolsForRoom: () => new FakeAgentTools() });
    onTestFinished(() => backend.stop());

    expect(buildSessionMcpServers([CONFIGURED], backend)).toEqual([
      CONFIGURED,
      {
        type: kind,
        name: "band",
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\//),
        headers: [{ name: "Authorization", value: `Bearer ${backend.authToken}` }],
      },
    ]);
  });

  it("is only the configured ones without a backend", () => {
    expect(buildSessionMcpServers([CONFIGURED], null)).toEqual([CONFIGURED]);
  });

  it("prefers http, falls back to sse, and refuses an agent that offers neither", () => {
    expect(mcpTransport(initialized({ http: true, sse: true }))).toBe("http");
    expect(mcpTransport(initialized({ sse: true }))).toBe("sse");
    expect(() => mcpTransport(initialized())).toThrow("does not advertise MCP transport support");
  });
});
