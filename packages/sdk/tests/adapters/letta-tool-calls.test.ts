import { describe, expect, it, vi } from "vitest";

import { LettaAdapter } from "../../src/adapters/letta/LettaAdapter";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, MISSING_REPLY, reportedFailures } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { turnInput } from "../support/contracts/turnOutcomeContract";
import { FakeLettaClient, approvalResponse, assistantResponse } from "../support/fakes/agents/fakeLettaClient";

/** What Letta receives for one live room message. */
async function contentSentToLetta(content: string, senderName: string | null): Promise<string | undefined> {
  const client = new FakeLettaClient();
  client.responseBatches.push(assistantResponse("Got it"));
  const adapter = new LettaAdapter({ clientFactory: async () => client });
  await adapter.onStarted("Agent", "An agent");

  await adapter.onMessage({ ...makeMessage(content, "room-sender"), senderName }, new FakeTools(), [], null, null, {
    isSessionBootstrap: false,
    roomId: "room-sender",
  });

  const sent = client.messageCreateCalls[0].params.messages?.[0] as { content?: string } | undefined;
  return sent?.content;
}

describe("LettaAdapter", () => {
  it("handles client-side tool execution loop", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      approvalResponse("band_send_event", {
        content: "Thinking...",
        message_type: "thought",
      }),
      assistantResponse("Done!"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Do something", "room-tools"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-tools" },
    );

    // 1: initial user message, 2: tool result sent back
    expect(client.messageCreateCalls).toHaveLength(2);

    const toolResultCall = client.messageCreateCalls[1];
    const toolReturn = toolResultCall.params.messages?.[0] as { type: string; tool_returns: Array<{ status: string; tool_call_id: string; tool_return: string }> };
    expect(toolReturn?.type).toBe("tool_return");
    expect(toolReturn?.tool_returns[0]?.status).toBe("success");
    expect(toolReturn?.tool_returns[0]?.tool_call_id).toBe("tc-1");

    expect(tools.messages).toEqual(["Done!"]);
  });

  it("respects maxToolRounds limit, reporting the turn it cut off before a reply", async () => {
    const client = new FakeLettaClient();
    for (let i = 0; i < 20; i++) {
      client.responseBatches.push(
        approvalResponse("some_tool", { arg: i }, `tc-${i}`),
      );
    }
    client.responseBatches.push(assistantResponse("Final"));

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      maxToolRounds: 3,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await expectTurnFailed(adapter.onEvent(turnInput(tools, makeMessage("Loop", "room-limit"))));

    expect(reportedFailures(tools.events)).toEqual([MISSING_REPLY]);
    const toolCalls = client.messageCreateCalls.filter((c) =>
      c.params.messages?.some((m) => "type" in m && m.type === "tool_return"),
    );
    expect(toolCalls).toHaveLength(3);
  });

  it("executes multiple tool calls in parallel", async () => {
    const executionOrder: string[] = [];
    const client = new FakeLettaClient();
    // Single response with two approval requests
    client.responseBatches.push(
      {
        messages: [
          {
            id: "msg-1",
            message_type: "approval_request_message",
            tool_call: {
              name: "tool_a",
              arguments: JSON.stringify({ key: "a" }),
              tool_call_id: "tc-a",
            },
          },
          {
            id: "msg-2",
            message_type: "approval_request_message",
            tool_call: {
              name: "tool_b",
              arguments: JSON.stringify({ key: "b" }),
              tool_call_id: "tc-b",
            },
          },
        ],
        stop_reason: { stop_reason: "requires_approval" },
      },
      assistantResponse("Both done"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    // Override executeToolCall to track execution and add a delay so we can
    // verify both calls are in-flight concurrently.
    tools.executeToolCall = async (name: string, _args: Record<string, unknown>) => {
      executionOrder.push(`start:${name}`);
      await new Promise((r) => setTimeout(r, 10));
      executionOrder.push(`end:${name}`);
      return { result: name };
    };

    await adapter.onMessage(
      makeMessage("Run both", "room-parallel"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-parallel" },
    );

    // Both tool results should be sent back in a single API call as one ToolReturnCreate
    const toolResultCall = client.messageCreateCalls[1];
    const toolMessages = toolResultCall.params.messages ?? [];
    expect(toolMessages).toHaveLength(1);
    const toolReturn = toolMessages[0] as { type: string; tool_returns: Array<{ tool_call_id: string }> };
    expect(toolReturn.type).toBe("tool_return");
    expect(toolReturn.tool_returns).toHaveLength(2);
    expect(toolReturn.tool_returns[0].tool_call_id).toBe("tc-a");
    expect(toolReturn.tool_returns[1].tool_call_id).toBe("tc-b");

    // Parallel execution: both should start before either finishes
    expect(executionOrder[0]).toBe("start:tool_a");
    expect(executionOrder[1]).toBe("start:tool_b");

    expect(tools.messages).toEqual(["Both done"]);
  });

  it.each([
    { senderName: "Alice", content: "@[[user-id]] hello there", expected: "[Alice]: hello there" },
    { senderName: null, content: "@[[user-id]] hello there", expected: "hello there" },
    { senderName: null, content: "ask @[[a]] and @[[b]] to look", expected: "ask  and  to look" },
    { senderName: null, content: "@[[a@[[b]] nested", expected: "nested" },
    { senderName: null, content: "@[[never closed", expected: "@[[never closed" },
    { senderName: null, content: "@[[]] empty and @[[a]b]] broken", expected: "@[[]] empty and @[[a]b]] broken" },
    { senderName: null, content: "@[[a]x @[[b]] after a broken one", expected: "@[[a]x  after a broken one" },
  ])("sends \"$content\" as \"$expected\" (sender: $senderName)", async ({ senderName, content, expected }) => {
    expect(await contentSentToLetta(content, senderName)).toBe(expected);
  });

  it("sends a message with many unclosed mentions without stalling", { timeout: 1_000 }, async () => {
    const content = "@[[".repeat(100_000);
    // Compared as a boolean: a failed `toBe` would print the whole message.
    expect(await contentSentToLetta(content, null) === content).toBe(true);
  });

  it("returns a structured error and logs warning for malformed tool arguments JSON", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      {
        messages: [
          {
            id: "msg-1",
            message_type: "approval_request_message",
            tool_call: {
              name: "some_tool",
              arguments: "not valid json{{{",
              tool_call_id: "tc-bad",
            },
          },
        ],
        stop_reason: { stop_reason: "requires_approval" },
      },
      assistantResponse("Recovered"),
    );

    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      logger,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Do it", "room-bad-json"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-bad-json" },
    );

    const toolReturn = client.messageCreateCalls[1]?.params.messages?.[0] as { type: string; tool_returns: Array<{ status: string; tool_return: string }> };
    expect(toolReturn?.type).toBe("tool_return");
    expect(toolReturn?.tool_returns[0]?.status).toBe("error");
    expect(toolReturn?.tool_returns[0]?.tool_return).toContain("not valid JSON");
    expect(tools.messages).toEqual(["Recovered"]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("not valid JSON"),
      expect.objectContaining({ json: expect.any(String) }),
    );
  });

  it("logs tool execution failures", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      approvalResponse("failing_tool", { arg: "x" }, "tc-fail"),
      assistantResponse("Recovered from tool error"),
    );

    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      logger,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    tools.executeToolCall = async () => {
      throw new Error("tool crashed");
    };
    await adapter.onMessage(
      makeMessage("Trigger tool", "room-tool-fail"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-tool-fail" },
    );

    expect(logger.warn).toHaveBeenCalledWith(
      "Letta client tool execution failed",
      expect.objectContaining({
        tool: "failing_tool",
        tool_call_id: "tc-fail",
      }),
    );
    expect(tools.messages).toEqual(["Recovered from tool error"]);
  });

  it("refreshes tool schemas on every message", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      assistantResponse("First"),
      assistantResponse("Second"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("A", "room-tools-refresh"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-tools-refresh" },
    );

    // Change the tool schemas between messages
    const originalGetSchemas = tools.getOpenAIToolSchemas.bind(tools);
    let callCount = 0;
    tools.getOpenAIToolSchemas = () => {
      callCount += 1;
      return originalGetSchemas();
    };

    await adapter.onMessage(
      makeMessage("B", "room-tools-refresh"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-tools-refresh" },
    );

    // Tool schemas should have been fetched again on the second message
    expect(callCount).toBe(1);
  });

  it("logs warning when tool args are a JSON array", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      {
        messages: [
          {
            id: "msg-1",
            message_type: "approval_request_message",
            tool_call: {
              name: "some_tool",
              arguments: "[1, 2, 3]",
              tool_call_id: "tc-array",
            },
          },
        ],
        stop_reason: { stop_reason: "requires_approval" },
      },
      assistantResponse("Done"),
    );

    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      logger,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Go", "room-array-args"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-array-args" },
    );

    expect(logger.warn).toHaveBeenCalledWith(
      "Letta tool_call arguments parsed but not an object, wrapping as { raw }",
      expect.objectContaining({ parsed: [1, 2, 3] }),
    );
  });

});
