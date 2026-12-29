import type { InitializeResponse, McpServer } from "@agentclientprotocol/sdk";

import { MCP_SERVER_NAME } from "../../contracts/toolSchemas";
import type { BandMcpBackend } from "../../mcp/backends";

/** The MCP servers a session is offered: the configured ones, then Band's own when it has a backend. */
export function buildSessionMcpServers(configured: readonly McpServer[], backend: BandMcpBackend | null): McpServer[] {
  const mcpServers = [...configured]
  if (!backend) {
    return mcpServers
  }

  if (backend.kind === "http") {
    const url = (backend.server as { url: string | null }).url
    if (!url) {
      throw new Error("Band MCP HTTP backend did not expose a URL")
    }

    mcpServers.push({
      type: "http",
      name: MCP_SERVER_NAME,
      url,
      headers: [{ name: "Authorization", value: `Bearer ${backend.authToken}` }],
    })
    return mcpServers
  }

  if (backend.kind === "sse") {
    const url = (backend.server as { sseUrl: string | null }).sseUrl
    if (!url) {
      throw new Error("Band MCP SSE backend did not expose a URL")
    }

    mcpServers.push({
      type: "sse",
      name: MCP_SERVER_NAME,
      url,
      headers: [{ name: "Authorization", value: `Bearer ${backend.authToken}` }],
    })
    return mcpServers
  }

  return mcpServers
}

/** The transport to serve Band tools over, from what the agent can connect to. */
export function mcpTransport(initializeResult: InitializeResponse): "http" | "sse" {
  const mcpCapabilities = initializeResult.agentCapabilities?.mcpCapabilities
  if (mcpCapabilities?.http) {
    return "http"
  }
  if (mcpCapabilities?.sse) {
    return "sse"
  }
  throw new Error(
    "ACP agent does not advertise MCP transport support: its initialize response has "
    + "mcpCapabilities.http and .sse both false or missing, so Band tools cannot be "
    + "exposed to it over MCP.",
  )
}
