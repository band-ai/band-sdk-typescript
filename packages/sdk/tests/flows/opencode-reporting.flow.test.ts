/**
 * What an OpenCode turn sends and reports beyond its answer: the room updates
 * in its prompt, the tool records it posts, and Band's tools registration.
 */
import { describe, expect, it } from "vitest";

import { OpencodeAdapter, type OpencodeAdapterConfig } from "../../src/adapters/opencode";
import type { createBandMcpBackend } from "../../src/mcp/backends";
import { FakeOpencodeServer } from "../support/fakes/agents/fakeOpencodeServer";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { makeLoggerSpy } from "../support/utils/loggerSpy";
import { makeMessage } from "../support/utils/messages";

const ROOM = "room-1";
const NO_HISTORY = { sessionId: null, roomId: null, createdAt: null, replayMessages: [] };

type AdapterOptions = NonNullable<ConstructorParameters<typeof OpencodeAdapter>[0]>;

async function startedAdapter(server: FakeOpencodeServer, config: OpencodeAdapterConfig = {}, options: Omit<AdapterOptions, "config"> = {}) {
  const adapter = new OpencodeAdapter({ config: { baseUrl: server.url, enableTaskEvents: false, ...config }, ...options });
  await adapter.onStarted("Agent", "An agent");
  return Object.assign(adapter, { [Symbol.asyncDispose]: () => adapter.onRuntimeStop() });
}

function turn(adapter: OpencodeAdapter, tools: FakeTools, updates: { participants?: string; contacts?: string } = {}): Promise<void> {
  return adapter.onMessage(makeMessage("Run the tests"), tools, NO_HISTORY, updates.participants ?? null, updates.contacts ?? null, {
    isSessionBootstrap: false,
    roomId: ROOM,
  });
}

describe("OpenCode turn reporting", () => {
  it("puts the room's participant and contact updates ahead of the message in the prompt", async () => {
    await using server = await FakeOpencodeServer.start();
    await using adapter = await startedAdapter(server);
    server.onPrompt((prompt) => prompt.answer("Done."));

    await turn(adapter, new FakeTools(), { participants: "Alice joined.", contacts: "Bob is a new contact." });

    const [prompt] = server.requestsTo("POST", /\/prompt_async$/);
    expect(prompt!.body.parts).toEqual([
      { type: "text", text: "[System]: Alice joined.\n[System]: Bob is a new contact.\n[User]: Run the tests" },
    ]);
  });

  it("still relays the answer when a tool's call and result cannot be reported", async () => {
    await using server = await FakeOpencodeServer.start();
    const logger = makeLoggerSpy();
    await using adapter = await startedAdapter(server, { enableExecutionReporting: true }, { logger });
    server.onPrompt((prompt) => {
      const messageId = prompt.reply("12 tests pass.");
      prompt.emit("message.part.updated", {
        part: { id: "prt_tool", messageID: messageId, sessionID: prompt.sessionId, type: "tool", tool: "bash", callID: "call_1", state: { status: "completed", output: "ok" } },
      });
      prompt.idle();
    });
    const tools = new FakeTools({ failOn: ["sendEvent"] });

    await turn(adapter, tools);

    expect(tools.messages).toEqual(["12 tests pass."]);
    expect(logger.warn.mock.calls.map(([message]) => message)).toEqual([
      "Failed to report OpenCode tool call",
      "Failed to report OpenCode tool result",
    ]);
  });

  it("answers without Band's tools when their server has no address to register", async () => {
    await using server = await FakeOpencodeServer.start();
    let stopped = false;
    const mcpBackendFactory = (async () => ({
      kind: "http",
      server: {},
      allowedTools: [],
      stop: async () => { stopped = true; },
    })) as unknown as typeof createBandMcpBackend;
    await using adapter = await startedAdapter(server, {}, { mcpBackendFactory });
    server.onPrompt((prompt) => prompt.answer("Done."));
    const tools = new FakeTools();

    await turn(adapter, tools);
    await adapter.onRuntimeStop();

    expect(tools.messages).toEqual(["Done."]);
    expect(server.mcpRegistrations()).toEqual([]);
    expect(stopped).toBe(true);
  });
});
