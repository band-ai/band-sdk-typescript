import { describe, expect, it } from "vitest";
import { z } from "zod";

import { BandPlatform, person } from "../support/fakes/band/bandPlatform";

import { CodexAdapter } from "../../src/adapters/codex";
import { SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { HistoryProvider } from "../../src/runtime/types";
import { makeMessage } from "../support/utils/messages";
import { roomWorkspacePath, tmpRoot } from "../support/utils/tempWorkspace";
import { FakeCodexClient } from "../support/fakes/agents/fakeCodexClient";
import { TURN_COMPLETED } from "../support/fakes/agents/codexTurnEvents";
import { ToolSchemaFakeTools } from "../support/fakes/band/toolSchemaFakeTools";

describe("CodexAdapter", () => {
  it("registers platform and custom tools and executes them through the app-server", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "request",
          id: 1,
          method: "item/tool/call",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            callId: "call-platform",
            tool: "band_send_message",
            arguments: {
              content: "hello",
              mentions: ["@user"],
            },
          },
        },
        {
          kind: "request",
          id: 2,
          method: "item/tool/call",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            callId: "call-custom",
            tool: "post_action",
            arguments: {
              text: "working",
            },
          },
        },
        {
          kind: "notification",
          method: "item/completed",
          params: {
            item: {
              type: "reasoning",
              id: "reason-1",
              summary: ["thinking"],
              content: [],
            },
          },
        },
        {
          kind: "notification",
          method: "item/completed",
          params: {
            item: {
              type: "commandExecution",
              id: "cmd-1",
              command: "echo ok",
              cwd: "/tmp",
              aggregatedOutput: "ok",
              exitCode: 0,
              status: "completed",
            },
          },
        },
        {
          kind: "notification",
          method: "turn/completed",
          params: {
            turn: {
              id: "turn-1",
              status: "completed",
              error: null,
            },
          },
        },
      ],
    });

    const root = tmpRoot();
    const adapter = new CodexAdapter({
      config: {
        model: "gpt-5.3-codex",
        cwd: root,
        approvalPolicy: "never",
        sandboxMode: "workspace-write",
        reasoningEffort: "medium",
        enableExecutionReporting: true,
        emitThoughtEvents: true,
        systemPrompt: "Coordinate room work and use tools.",
      },
      customTools: [
        {
          name: "post_action",
          description: "Post a progress action.",
          schema: z.object({
            text: z.string(),
          }),
          handler: async (args) => `action:${String(args.text ?? "")}`,
        },
      ],
      factory: async () => fakeClient,
    });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await adapter.onMessage(
      makeMessage("diagnose and fix"),
      tools,
      new HistoryProvider([
        { sender_name: "Alice", sender_type: "User", content: "historical message", message_type: "text" },
      ]),
      "Participants changed",
      "Contacts updated",
      { isSessionBootstrap: true, roomId: "room-1" },
    );

    const threadStart = fakeClient.requestCalls.find((call) => call.method === "thread/start");
    expect(threadStart).toBeDefined();
    expect(threadStart?.params).toMatchObject({
      model: "gpt-5.3-codex",
      cwd: roomWorkspacePath(root, "room-1"),
      approvalPolicy: "never",
      sandbox: "workspace-write",
      developerInstructions: expect.stringContaining("Coordinate room work and use tools."),
      dynamicTools: expect.arrayContaining([
        expect.objectContaining({ name: "band_send_message" }),
        expect.objectContaining({ name: "post_action" }),
      ]),
    });

    const turnStart = fakeClient.requestCalls.find((call) => call.method === "turn/start");
    expect(turnStart?.params.input).toEqual([
      {
        type: "text",
        text: "[Conversation History]\nThe following is the conversation history from a previous session. Use it to maintain continuity.\n[Alice]: historical message",
      },
      { type: "text", text: "[System]: Participants changed" },
      { type: "text", text: "[System]: Contacts updated" },
      { type: "text", text: "[User]: diagnose and fix" },
    ]);

    expect(tools.toolCalls).toEqual([
      {
        name: "band_send_message",
        args: {
          content: "hello",
          mentions: ["@user"],
        },
      },
    ]);
    expect(fakeClient.responses).toEqual([
      {
        id: 1,
        result: {
          contentItems: [{ type: "inputText", text: "{\"ok\":true,\"tool\":\"band_send_message\"}" }],
          success: true,
        },
      },
      {
        id: 2,
        result: {
          contentItems: [{ type: "inputText", text: "action:working" }],
          success: true,
        },
      },
    ]);
    expect(tools.messages).toEqual([]);
    expect(tools.events.some((event) => event.messageType === "thought" && event.content === "thinking")).toBe(true);
    expect(tools.events.some((event) => event.messageType === "tool_call" && event.content.includes("\"name\":\"exec\""))).toBe(true);
    expect(tools.events.some((event) => event.messageType === "task" && event.metadata?.codex_thread_id === "thread-1")).toBe(true);
  });

  it.each([
    { threadId: "obsolete-thread", turnId: "turn-1" },
    { threadId: "thread-1", turnId: "obsolete-turn" },
  ])("refuses server requests outside the active native operation ($threadId/$turnId)", async (identity) => {
    const executed: string[] = [];
    const client = new FakeCodexClient({
      events: [
        {
          kind: "request", id: 101, method: "item/tool/call",
          params: { ...identity, callId: "obsolete-reply", tool: SEND_MESSAGE_TOOL_NAME,
            arguments: { content: "obsolete reply", mentions: ["owner"] } },
        },
        {
          kind: "request", id: 102, method: "item/tool/call",
          params: { ...identity, callId: "obsolete-custom", tool: "record_action", arguments: { text: "obsolete" } },
        },
        {
          kind: "request", id: 103, method: "item/tool/call",
          params: { threadId: "thread-1", turnId: "turn-1", callId: "current-custom",
            tool: "record_action", arguments: { text: "current" } },
        },
        {
          kind: "request", id: 104, method: "item/tool/call",
          params: { threadId: "thread-1", turnId: "turn-1", callId: "current-reply", tool: SEND_MESSAGE_TOOL_NAME,
            arguments: { content: "current reply", mentions: ["owner"] } },
        },
        TURN_COMPLETED,
      ],
    });
    const adapter = new CodexAdapter({
      factory: async () => client,
      config: { cwd: tmpRoot(), enableExecutionReporting: true },
      customTools: [{
        name: "record_action", description: "Record an action", schema: z.object({ text: z.string() }),
        handler: async (args) => { executed.push(String(args.text)); return "recorded"; },
      }],
    });
    await using session = await BandPlatform.join(adapter, [person("owner")]);
    expect(await session.room.outcome(await session.room.say("owner", "act"))).toBe("processed");
    expect(session.room.messages.map(({ content }) => content)).toEqual(["current reply"]);
    expect(executed).toEqual(["current"]);
    expect(client.responses.find(({ id }) => id === 101)).toMatchObject({ error: { code: -32602 } });
    expect(client.responses.find(({ id }) => id === 102)).toMatchObject({ error: { code: -32602 } });
    const reports = [...session.room.events("tool_call"), ...session.room.events("tool_result")];
    expect(reports.map(({ content }) => JSON.parse(content).tool_call_id)).toEqual(["current-custom", "current-custom"]);
  });

  it("keeps the active turn when refusing a stale server request fails to reply", async () => {
    class FailingRefuseClient extends FakeCodexClient {
      public override async respondError(): Promise<void> {
        throw new Error("stdin write failed while refusing stale request");
      }
    }
    const client = new FailingRefuseClient({
      events: [
        {
          kind: "request", id: 101, method: "item/tool/call",
          params: {
            threadId: "thread-1", turnId: "obsolete-turn", callId: "obsolete-reply",
            tool: SEND_MESSAGE_TOOL_NAME, arguments: { content: "stale", mentions: ["owner"] },
          },
        },
        {
          kind: "notification", method: "item/completed",
          params: { item: { type: "agentMessage", id: "msg-1", text: "current reply" } },
        },
        TURN_COMPLETED,
      ],
    });
    const adapter = new CodexAdapter({
      factory: async () => client,
      config: { cwd: tmpRoot(), enableExecutionReporting: true },
    });
    await using session = await BandPlatform.join(adapter, [person("owner")]);
    expect(await session.room.outcome(await session.room.say("owner", "act"))).toBe("processed");
    expect(session.room.messages.map(({ content }) => content)).toEqual(["current reply"]);
  });

  it("rejects malformed item/tool/call payloads", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "request",
          id: 1,
          method: "item/tool/call",
          params: {
            // Active-turn identity so the stale-request guard does not fire;
            // callId is omitted so parseDynamicToolCallParams fails.
            threadId: "thread-1",
            turnId: "turn-1",
            tool: "band_send_message",
            arguments: {
              content: "hello",
            },
          },
        },
        {
          kind: "notification",
          method: "turn/completed",
          params: {
            turn: {
              id: "turn-1",
              status: "completed",
              error: null,
            },
          },
        },
      ],
    });

    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() },
      factory: async () => fakeClient,
    });

    await adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-invalid-tool-call" },
    );

    expect(tools.toolCalls).toEqual([]);
    expect(fakeClient.responses.find(({ id }) => id === 1)).toMatchObject({
      error: {
        code: -32602,
        message: "Invalid params for item/tool/call",
      },
    });
  });

  it("reports custom tool failures with structured output while returning compatible text to Codex", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "request",
          id: 1,
          method: "item/tool/call",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            callId: "call-custom-fail",
            tool: "post_action",
            arguments: {
              text: "boom",
            },
          },
        },
        {
          kind: "notification",
          method: "turn/completed",
          params: {
            turn: {
              id: "turn-1",
              status: "completed",
              error: null,
            },
          },
        },
      ],
    });

    const adapter = new CodexAdapter({
      config: { cwd: tmpRoot(),
        enableExecutionReporting: true,
      },
      customTools: [
        {
          name: "post_action",
          description: "Post an action.",
          schema: z.object({
            text: z.string(),
          }),
          handler: async () => {
            throw new Error("custom boom");
          },
        },
      ],
      factory: async () => fakeClient,
    });

    await adapter.onMessage(
      makeMessage("run custom"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-custom-failure" },
    );

    expect(fakeClient.responses).toContainEqual({
      id: 1,
      result: {
        contentItems: [{ type: "inputText", text: "Error: Custom tool post_action failed: custom boom" }],
        success: false,
      },
    });

    const toolResultEvent = tools.events.find((event) => event.messageType === "tool_result");
    expect(toolResultEvent).toBeDefined();
    if (!toolResultEvent) {
      throw new Error("Expected a tool_result event");
    }

    const payload = JSON.parse(toolResultEvent.content) as {
      name: string;
      output: {
        ok: false;
        errorType: string;
        toolName: string;
        message: string;
      };
      tool_call_id: string;
    };
    expect(payload.name).toBe("post_action");
    expect(payload.tool_call_id).toBe("call-custom-fail");
    expect(payload.output).toMatchObject({
      ok: false,
      toolName: "post_action",
      message: "Custom tool post_action failed: custom boom",
    });
    expect(["CustomToolExecutionError", "CustomToolUnknownError"]).toContain(payload.output.errorType);
  });
});
