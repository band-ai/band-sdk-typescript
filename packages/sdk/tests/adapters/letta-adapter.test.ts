import { describe, expect, it } from "vitest";

import { LettaAdapter } from "../../src/adapters/letta/LettaAdapter";
import type {
  LettaResponse,
} from "../../src/adapters/letta/LettaAdapter";
import { LettaHistoryConverter } from "../../src/adapters/letta/types";
import { NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { makeMessage } from "../support/utils/messages";
import { describeDeliveryContract } from "../support/contracts/deliveryContract";
import { CLOSING_TEXT, describeTurnOutcomeContract, turnInput, type TurnScript, NO_REPLY_ARGS, TOOL_REPLY_ARGS, ACT_TOOL, ACT_ARGS } from "../support/contracts/turnOutcomeContract";
import { END_TURN, FakeLettaClient, approvalResponse, assistantResponse, reasoningResponse } from "../support/fakes/agents/fakeLettaClient";

/** Letta's responses for one contract turn; each tool call is a client-side approval the adapter runs. */
const CONTRACT_RESPONSES: Record<TurnScript, LettaResponse[]> = {
  decline: [approvalResponse(NO_REPLY_TOOL_NAME, NO_REPLY_ARGS), assistantResponse(CLOSING_TEXT)],
  toolReply: [approvalResponse(SEND_MESSAGE_TOOL_NAME, TOOL_REPLY_ARGS), assistantResponse(CLOSING_TEXT)],
  act: [approvalResponse(ACT_TOOL, ACT_ARGS), END_TURN],
  finalText: [assistantResponse(CLOSING_TEXT)],
  nothing: [END_TURN],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("LettaAdapter", () => {
  describeTurnOutcomeContract([{
    adapter: "LettaAdapter",
    turn: async (script, tools) => {
      const client = new FakeLettaClient();
      client.responseBatches.push(...CONTRACT_RESPONSES[script]);
      const adapter = new LettaAdapter({ clientFactory: async () => client });
      await adapter.onStarted("Agent", "An agent");
      await adapter.onEvent(turnInput(tools));
    },
  }]);

  it("creates a per-room agent and forwards the assistant response", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(assistantResponse("Hello from Letta!"));

    const adapter = new LettaAdapter({
      model: "openai/gpt-4o",
      clientFactory: async () => client,
    });

    await adapter.onStarted("Letta Bridge", "Bridge to Letta");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-1"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    );

    expect(client.agentCreateCount).toBe(1);
    expect(client.messageCreateCalls).toHaveLength(1);
    expect(client.messageCreateCalls[0].agentId).toBe("letta-agent-1");
    expect(tools.messages).toEqual(["Hello from Letta!"]);
  });

  describeDeliveryContract([{
    path: "assistant reply",
    turn: async (tools) => {
      const client = new FakeLettaClient();
      client.responseBatches.push(assistantResponse("Hello from Letta!"));

      const adapter = new LettaAdapter({
        model: "openai/gpt-4o",
        clientFactory: async () => client,
      });
      await adapter.onStarted("Letta Bridge", "Bridge to Letta");

      await adapter.onMessage(makeMessage("Hi", "room-1"), tools, [], null, null, {
        isSessionBootstrap: false,
        roomId: "room-1",
      });
    },
  }]);

  it("emits reasoning messages as thought events", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      reasoningResponse("Let me think about this...", "Here's my answer"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      emitReasoningEvents: true,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Question", "room-reason"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-reason" },
    );

    expect(tools.messages).toEqual(["Here's my answer"]);
    const thoughtEvents = tools.events.filter((e) => e.messageType === "thought");
    expect(thoughtEvents).toHaveLength(1);
    expect(thoughtEvents[0].content).toBe("Let me think about this...");
  });

  it("does not emit reasoning events when disabled", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      reasoningResponse("Secret thoughts", "Public answer"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      emitReasoningEvents: false,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Question", "room-no-reason"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-no-reason" },
    );

    expect(tools.messages).toEqual(["Public answer"]);
    expect(tools.events.filter((e) => e.messageType === "thought")).toHaveLength(0);
  });

  it("includes participants and contacts in user message", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(assistantResponse("Got it"));

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hello", "room-ctx"),
      tools,
      [],
      "Alice joined the room",
      "Bob is online",
      { isSessionBootstrap: false, roomId: "room-ctx" },
    );

    const sentMsg = client.messageCreateCalls[0].params.messages?.[0] as { content?: string } | undefined;
    const sentContent = sentMsg?.content ?? "";
    expect(sentContent).toContain("[System Update]: Alice joined the room");
    expect(sentContent).toContain("[System Update]: Bob is online");
    expect(sentContent).toContain("Hello");
  });

  it("extracts assistant text from array content format", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push({
      messages: [
        {
          id: "msg-1",
          message_type: "assistant_message",
          content: [{ text: "Hello " }, { text: "world!" }],
        },
      ],
      stop_reason: { stop_reason: "end_turn" },
    });

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-array-content"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-array-content" },
    );

    expect(tools.messages).toEqual(["Hello world!"]);
  });

  it("clamps maxToolRounds and responseTimeoutSeconds to at least 1", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(assistantResponse("Clamped"));

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      maxToolRounds: -5,
      responseTimeoutSeconds: 0,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-clamp"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-clamp" },
    );

    expect(tools.messages).toHaveLength(1);
    expect(tools.messages[0]).toBe("Clamped");
  });

});

// ---------------------------------------------------------------------------
// LettaHistoryConverter
// ---------------------------------------------------------------------------

describe("LettaHistoryConverter", () => {
  const converter = new LettaHistoryConverter();

  it("converts basic user and assistant messages", () => {
    const own = new LettaHistoryConverter();
    own.setAgentName("Bot");
    const result = own.convert([
      { content: "Hello", role: "user", sender_name: "Alice", sender_type: "User" },
      { content: "Hi!", role: "assistant", sender_name: "Bot", sender_type: "Agent" },
    ]);

    expect(result).toEqual([
      { role: "user", content: "[Alice]: Hello", sender: "Alice", senderType: "User" },
      { role: "assistant", content: "Hi!", sender: "Bot", senderType: "Agent" },
    ]);
  });

  it("skips non-text message types", () => {
    const result = converter.convert([
      { content: "Hello", role: "user", message_type: "text", sender_name: "A" },
      { content: "event-data", role: "user", message_type: "event", sender_name: "A" },
      { content: "system-info", role: "user", message_type: "system", sender_name: "A" },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].content).toBe("[A]: Hello");
  });

  it("defaults message_type to text when missing", () => {
    const result = converter.convert([
      { content: "No type", role: "user", sender_name: "A" },
    ]);

    expect(result).toHaveLength(1);
  });

  it("skips entries with empty or missing content", () => {
    const result = converter.convert([
      { content: "", role: "user", sender_name: "A" },
      { content: null, role: "user", sender_name: "A" },
      { role: "user", sender_name: "A" },
      { content: "  ", role: "user", sender_name: "A" },
    ]);

    expect(result).toHaveLength(0);
  });

  it("accepts camelCase field names (senderName, senderType)", () => {
    const result = converter.convert([
      { content: "Hello", role: "user", senderName: "Alice", senderType: "User" },
    ]);

    expect(result[0].sender).toBe("Alice");
    expect(result[0].senderType).toBe("User");
  });

  it("prefers snake_case over camelCase field names", () => {
    const result = converter.convert([
      {
        content: "Hello",
        role: "user",
        sender_name: "Snake",
        senderName: "Camel",
        sender_type: "SnakeType",
        senderType: "CamelType",
      },
    ]);

    expect(result[0].sender).toBe("Snake");
    expect(result[0].senderType).toBe("SnakeType");
  });

  it("defaults role to user when missing", () => {
    const result = converter.convert([
      { content: "No role", sender_name: "A" },
    ]);

    expect(result[0].role).toBe("user");
  });

  it("defaults sender to empty string and senderType to User", () => {
    const result = converter.convert([
      { content: "Hello", role: "user" },
    ]);

    expect(result[0].sender).toBe("");
    expect(result[0].senderType).toBe("User");
  });

  it("user messages without a sender omit the prefix bracket", () => {
    const result = converter.convert([
      { content: "Hello", role: "user" },
    ]);

    expect(result[0].content).toBe("Hello");
  });
});
