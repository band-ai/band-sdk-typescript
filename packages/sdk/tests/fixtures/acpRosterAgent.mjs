import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";

import { AgentSideConnection, PROTOCOL_VERSION, ndJsonStream } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const { serverName, addTool, helperName, firstReply, secondReply } = JSON.parse(process.argv[2]);

async function addHelper(server) {
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) },
  });
  const client = new Client({ name: "acp-roster-fixture", version: "1.0.0" });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: addTool, arguments: { name: helperName } });
    if (result.isError) throw new Error(`Band MCP rejected ${addTool}`);
  } finally {
    await transport.close();
  }
}

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
new AgentSideConnection((connection) => {
  let session;

  return {
    initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: { mcpCapabilities: { http: true } } }),
    authenticate: async () => ({}),
    newSession: async ({ mcpServers }) => {
      const server = mcpServers.find((entry) => entry.name === serverName && entry.type === "http");
      if (!server) throw new Error("The ACP session received no Band HTTP MCP server");
      session = { id: randomUUID(), server, turns: 0 };
      return { sessionId: session.id };
    },
    prompt: async ({ sessionId }) => {
      if (session?.id !== sessionId || session.turns >= 2) throw new Error("Unexpected ACP prompt");
      const first = session.turns === 0;
      session.turns += 1;
      if (!first) await addHelper(session.server);
      await connection.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: first ? firstReply : secondReply } },
      });
      return { stopReason: "end_turn" };
    },
    cancel: async () => undefined,
  };
}, stream);
