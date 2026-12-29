import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { CustomToolDef } from "../../src/runtime/tools/customTools";

import {
  ClaudeSDKAdapter,
  type ClaudeSDKAdapterOptions,
  type ClaudeSDKQueryParams,
  type ClaudeSDKQuery,
} from "../../src/adapters/claude-sdk/ClaudeSDKAdapter";
import { HistoryProvider } from "../../src/runtime/types";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { makeMessage } from "../support/utils/messages";
import { describeDeliveryContract } from "../support/contracts/deliveryContract";
import { MCP_SERVER_NAME, NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { CLOSING_TEXT, describeCustomToolEffect, describeTurnOutcomeContract, turnInput, type TurnScript, NO_REPLY_ARGS, TOOL_REPLY_ARGS, ACT_TOOL, ACT_ARGS } from "../support/contracts/turnOutcomeContract";
import { closing, streamFrom, success } from "../support/fakes/agents/claudeSdkStream";
import { SENDER, callBandTool } from "../support/utils/claudeSdkTurn";

describe("ClaudeSDKAdapter", () => {
  it("uses the stable query API and resumes by session id", async () => {
    const calls: ClaudeSDKQueryParams[] = [];
    let turn = 0;

    const queryFn: ClaudeSDKQuery = ({ prompt, options }) => {
      calls.push({ prompt, options });
      turn += 1;

      if (turn === 1) {
        return streamFrom([
          {
            type: "assistant",
            session_id: "session-1",
            message: {
              content: [{ type: "text", text: "first response" }],
            },
          } as never,
          {
            type: "result",
            subtype: "success",
            result: "first response",
            session_id: "session-1",
          } as never,
        ]) as never;
      }

      return streamFrom([
        {
          type: "assistant",
          session_id: "session-1",
          message: {
            content: [{ type: "text", text: "second response" }],
          },
        } as never,
        {
          type: "result",
          subtype: "success",
          result: "second response",
          session_id: "session-1",
        } as never,
      ]) as never;
    };

    const adapter = new ClaudeSDKAdapter({
      queryFn,
      model: "claude-sonnet-4-6",
      permissionMode: "acceptEdits",
    });
    await adapter.onStarted("Parity Agent", "Parity test agent");

    const tools = new FakeTools();
    const bootstrapHistory = new HistoryProvider([
      {
        sender_name: "Alice",
        sender_type: "User",
        content: "historic context",
      },
    ]);

    await adapter.onMessage(
      makeMessage("hello"),
      tools,
      bootstrapHistory,
      "Participants changed",
      "Contacts updated",
      { isSessionBootstrap: true, roomId: "room-1" },
    );
    await adapter.onMessage(
      makeMessage("follow up"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    );

    expect(tools.messages).toEqual(["first response", "second response"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.options?.model).toBe("claude-sonnet-4-6");
    expect(calls[0]?.options?.permissionMode).toBe("acceptEdits");
    expect(calls[0]?.options?.systemPrompt).toBeTypeOf("string");
    expect(calls[0]?.options?.mcpServers).toBeTruthy();
    expect(Object.keys(calls[0]?.options?.mcpServers ?? {})).toEqual([MCP_SERVER_NAME]);
    expect(Array.isArray(calls[0]?.options?.allowedTools)).toBe(true);
    expect(calls[0]?.prompt).toContain("[Previous conversation context]");
    expect(calls[0]?.prompt).toContain("[System]: Participants changed");
    expect(calls[0]?.prompt).toContain("[System]: Contacts updated");
    expect(calls[0]?.prompt).toContain("room_id=\"room-1\"");
    expect(calls[1]?.options?.resume).toBe("session-1");
  });

  describe("isolation from the host's Claude Code", () => {
    /** The options the adapter's first query was started with. */
    async function firstQueryOptions(options: ClaudeSDKAdapterOptions = {}): Promise<ClaudeSDKQueryParams["options"]> {
      let captured: ClaudeSDKQueryParams["options"];
      const queryFn: ClaudeSDKQuery = ({ options: queryOptions }) => {
        captured = queryOptions;
        return streamFrom([]);
      };
      const adapter = new ClaudeSDKAdapter({ ...options, queryFn });
      await adapter.onStarted("Isolated Agent", "Isolation test agent");
      await adapter.onMessage(makeMessage("hello"), new FakeTools(), new HistoryProvider([]), null, null, {
        isSessionBootstrap: false,
        roomId: "room-1",
      });
      return captured;
    }

    it("loads no host settings, denies cross-session tools and tool search, refuses inbound peers, and disables claude.ai connectors by default", async () => {
      const options = await firstQueryOptions();

      expect(options?.settingSources).toEqual([]);
      // Spelled out, not the adapter's constants: the contract must fail if a constant loses an entry.
      expect(options?.disallowedTools).toEqual(["ListAgents", "SendMessage", "SendFile", "ToolSearch"]);
      expect(options?.settings).toMatchObject({ crossSessionInbound: "refuse", disableClaudeAiConnectors: true });
    });

    it("forwards the caller's settingSources unchanged", async () => {
      const options = await firstQueryOptions({ settingSources: ["user"] });

      expect(options?.settingSources).toEqual(["user"]);
    });
  });

  it.each([false, true])("exposes board tools on the query bridge only when enableTaskTools is set (enabled=%s)", async (enableTaskTools) => {
    let allowedTools: string[] | undefined;
    const adapter = new ClaudeSDKAdapter({
      enableTaskTools,
      queryFn: ({ options }) => {
        allowedTools = options?.allowedTools as string[] | undefined;
        return streamFrom([]);
      },
    });
    await adapter.onStarted("Agent", "description");
    await adapter.onMessage(makeMessage("hello"), new FakeTools(), new HistoryProvider([]), null, null, {
      isSessionBootstrap: false,
      roomId: "room-1",
    });
    const board = ["mcp__band__band_get_board", "mcp__band__band_set_board"];
    if (enableTaskTools) expect(allowedTools).toEqual(expect.arrayContaining(board));
    else expect(board.filter((name) => allowedTools?.includes(name))).toEqual([]);
  });

  it("reports tool summary events when execution reporting is enabled", async () => {
    const queryFn: ClaudeSDKQuery = () =>
      streamFrom([
        {
          type: "tool_use_summary",
          summary: "Used band_send_message",
          preceding_tool_use_ids: ["tool-1"],
          session_id: "session-2",
        } as never,
        {
          type: "assistant",
          session_id: "session-2",
          message: {
            content: [{ type: "text", text: "done" }],
          },
        } as never,
      ]) as never;

    const adapter = new ClaudeSDKAdapter({
      queryFn,
      enableExecutionReporting: true,
    });
    await adapter.onStarted("Parity Agent", "Parity test agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("run a tool"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-2" },
    );

    expect(tools.messages).toEqual(["done"]);
    const toolCallEvents = tools.events.filter((event) => event.messageType === "tool_call");
    expect(toolCallEvents).toHaveLength(1);
    const payload = JSON.parse(toolCallEvents[0]?.content ?? "{}");
    expect(payload.type).toBe("tool_use_summary");
    expect(payload.summary).toBe("Used band_send_message");
  });

  describe("a turn's Band tool calls through the MCP bridge", () => {
    /** What Claude does in one contract turn, its tool calls landing through the MCP bridge. */
    async function* contractTurn(script: TurnScript, options: ClaudeSDKQueryParams["options"]): AsyncGenerator<never> {
      switch (script) {
        case "decline":
          await callBandTool(options, NO_REPLY_TOOL_NAME, NO_REPLY_ARGS);
          yield* closing(CLOSING_TEXT);
          return;
        case "toolReply":
          await callBandTool(options, SEND_MESSAGE_TOOL_NAME, TOOL_REPLY_ARGS);
          yield* closing(CLOSING_TEXT);
          return;
        case "act":
          await callBandTool(options, ACT_TOOL, ACT_ARGS);
          yield success("") as never;
          return;
        case "finalText":
          yield* closing(CLOSING_TEXT);
          return;
        case "nothing":
          yield success("") as never;
          return;
      }
    }

    describeTurnOutcomeContract([{
      adapter: "ClaudeSDKAdapter",
      turn: async (script, tools) => {
        const adapter = new ClaudeSDKAdapter({ queryFn: ({ options }) => contractTurn(script, options) });
        await adapter.onStarted("Parity Agent", "Parity test agent");
        await adapter.onEvent(turnInput(tools, SENDER));
      },
    }]);

    describeCustomToolEffect("ClaudeSDKAdapter (real MCP)", async (def, tools) => {
      const adapter = new ClaudeSDKAdapter({
        customTools: [def],
        queryFn: async function* ({ options }) {
          await callBandTool(options, def.name);
          yield success("") as never;
        },
      });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await adapter.onEvent(turnInput(tools, SENDER));
    });
  });

  describeDeliveryContract([{
    path: "final assistant text",
    turn: async (tools) => {
      const queryFn: ClaudeSDKQuery = () =>
        streamFrom([
          {
            type: "assistant",
            session_id: "session-delivery",
            message: {
              content: [{ type: "text", text: "final answer" }],
            },
          } as never,
        ]) as never;

      const adapter = new ClaudeSDKAdapter({ queryFn });
      await adapter.onStarted("Parity Agent", "Parity test agent");

      await adapter.onMessage(
        makeMessage("hello", "room-delivery"),
        tools,
        new HistoryProvider([]),
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-delivery" },
      );
    },
  }]);
});

describe("Claude portable configuration", () => {
  const def: CustomToolDef = { name: "portable", schema: z.object({}), handler: vi.fn(), effect: "act" };
  it.each([
    [{ ...def, name: " " }],
    [def, { ...def, name: " portable " }],
    [{ ...def, effect: "bad" } as unknown as CustomToolDef],
    [{ ...def, schema: z.object({ room_id: z.string() }) }],
  ])("rejects invalid definitions before execution", (...customTools) => {
    expect(() => new ClaudeSDKAdapter({ customTools })).toThrow();
    expect(def.handler).not.toHaveBeenCalled();
  });
  it("rejects portable tools with disabled MCP, but preserves empty/native-only options", () => {
    expect(() => new ClaudeSDKAdapter({ customTools: [def], enableMcpTools: false })).toThrow(/enableMcpTools/);
    expect(() => new ClaudeSDKAdapter({ customTools: [], enableMcpTools: false })).not.toThrow();
  });
  it.each(["band_send_message", "native"])("rejects portable collision with active %s", async (name) => {
    const queryFn = vi.fn();
    const adapter = new ClaudeSDKAdapter({ customTools: [{ ...def, name }], queryFn, additionalMcpTools: [{
      name: "native", description: "native tool", inputSchema: { type: "object", properties: {}, required: [] }, execute: async () => ({ content: [] }),
    }] });
    await expect(adapter.onStarted("Agent", "description")).rejects.toThrow(/conflicts/);
    expect(queryFn).not.toHaveBeenCalled();
  });
});
