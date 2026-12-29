import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, onTestFinished } from "vitest";
import { z } from "zod";

import type { CustomToolDef } from "../../../src/runtime/tools/customTools";
import type { TurnTools } from "../../../src/core/turn";
import type { ClaudeSDKAdapter, ClaudeSDKQueryParams } from "../../../src/adapters/claude-sdk/ClaudeSDKAdapter";
import { HistoryProvider } from "../../../src/runtime/types";
import { MCP_SERVER_NAME } from "../../../src/contracts/toolSchemas";
import { makeMessage } from "./messages";

/** What the MCP client throws once the query-owned server is closed. */
export const TRANSPORT_CLOSED = /Not connected|Connection closed/;

export const ROOM_ID = "room-send";
export const SENDER = makeMessage("hello", ROOM_ID);

const connections = new Map<McpSdkServerConfigWithInstance["instance"], Promise<Client>>();

/** Claude Code's one connection to an adapter's Band MCP server, opened on first use and closed with the test. */
export function connectionTo(server: McpSdkServerConfigWithInstance): Promise<Client> {
  const open = connections.get(server.instance) ?? (async () => {
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverTransport);
    const client = new Client({ name: "claude-code-stand-in", version: "1.0.0" });
    await client.connect(clientTransport);
    onTestFinished(async () => {
      connections.delete(server.instance);
      await client.close();
    });
    return client;
  })();
  connections.set(server.instance, open);
  return open;
}

export async function callMcpTool(options: ClaudeSDKQueryParams["options"], name: string, args: Record<string, unknown>) {
  const client = await connectionTo(options?.mcpServers?.[MCP_SERVER_NAME] as McpSdkServerConfigWithInstance);
  return client.callTool({ name, arguments: args });
}

export type McpResult = Awaited<ReturnType<typeof callMcpTool>>;

export function startMessage(adapter: ClaudeSDKAdapter, tools: TurnTools, roomId = ROOM_ID) {
  return adapter.onMessage(makeMessage("hello", roomId), tools, new HistoryProvider([]), null, null, { roomId, isSessionBootstrap: false });
}

export const portable = (overrides: Partial<CustomToolDef> = {}): CustomToolDef => ({
  name: "write_marker", schema: z.object({}), handler: () => ({ ok: true }), effect: "act", ...overrides,
});

/** Calls a Band tool on the MCP server the adapter started the query with, as Claude Code would. */
export async function callBandTool(options: ClaudeSDKQueryParams["options"], name: string, args: Record<string, unknown> = {}): Promise<void> {
  const result = await callMcpTool(options, name, { room_id: ROOM_ID, ...args });
  expect(result.isError, `${name} failed`).toBeUndefined();
}
