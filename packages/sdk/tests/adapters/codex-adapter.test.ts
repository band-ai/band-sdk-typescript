import { describe, expect, it } from "vitest";

import { CodexAdapter } from "../../src/adapters/codex";
import { trackTurn } from "../../src/core/turn";
import { HistoryProvider } from "../../src/runtime/types";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, findFailureEvent } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { describeDeliveryContract } from "../support/contracts/deliveryContract";
import { describeTurnOutcomeContract, turnInput, describeCustomToolEffect } from "../support/contracts/turnOutcomeContract";
import { FakeCodexClient, defaultRequestHandler } from "../support/fakes/agents/fakeCodexClient";
import { TURN_COMPLETED, scriptedToolCall, scriptedTurnEvents } from "../support/fakes/agents/codexTurnEvents";
import { ToolSchemaFakeTools } from "../support/fakes/band/toolSchemaFakeTools";

describe("CodexAdapter", () => {
  it("a /model list against a downed app server reports a failure and fails only that turn", async () => {
    // `/model list` is the one local command that reaches Codex, and local
    // commands run before onMessage's failure catch — so a bare rejection here
    // escaped to failRuntime and stopped every room.
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() },
      factory: async () => new FakeCodexClient({
        requestHandler: (method, params) => {
          if (method === "model/list") {
            throw new Error("app server is down");
          }
          return defaultRequestHandler(method, params);
        },
      }),
    });

    const tools = new FakeTools();
    await expectTurnFailed(adapter.onMessage(
      makeMessage("/model list", "room-models"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-models" },
    ));

    expect(tools.messages).toEqual([]);
    expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
      provider: "codex",
      message: "app server is down",
    });
  });

  describeDeliveryContract([{
    path: "final agent message",
    turn: async (tools) => {
      const fakeClient = new FakeCodexClient({
        events: [
          {
            kind: "notification",
            method: "item/completed",
            params: { item: { type: "agentMessage", id: "msg-1", text: "the answer" } },
          },
          {
            kind: "notification",
            method: "turn/completed",
            params: { turn: { id: "turn-1", status: "completed", error: null } },
          },
        ],
      });

      const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => fakeClient });
      await adapter.onMessage(
        makeMessage("question"),
        tools,
        new HistoryProvider([]),
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-delivery" },
      );
    },
  }, {
    path: "local /help command reply",
    turn: async (tools) => {
      // Local commands are answered before the Codex client is ever reached,
      // and outside onMessage's failure catch — so this path had its own way
      // of escaping, and its own way of taking the runtime down.
      const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => new FakeCodexClient() });
      await adapter.onMessage(
        makeMessage("/help"),
        tools,
        new HistoryProvider([]),
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-help" },
      );
    },
  }]);

  describeTurnOutcomeContract([{
    adapter: "CodexAdapter",
    turn: async (script, tools) => {
      const client = new FakeCodexClient({ events: scriptedTurnEvents(script) });
      await new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => client }).onEvent(turnInput(tools));
    },
  }]);

  describeCustomToolEffect("CodexAdapter", async (tool, tools) => {
    const client = new FakeCodexClient({ events: [scriptedToolCall(tool.name, {}), TURN_COMPLETED] });
    await new CodexAdapter({ config: { cwd: tmpRoot() }, customTools: [tool], factory: async () => client }).onEvent(turnInput(tools));
  });

  it("settles a local command's turn without counting its notice as the reply", async () => {
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => new FakeCodexClient() });
    // The tracking `onEvent` wraps a turn's tools in, so the turn can be read after.
    const tools = trackTurn(new FakeTools());

    await adapter.onMessage(makeMessage("/help"), tools, new HistoryProvider([]), null, null, {
      isSessionBootstrap: false,
      roomId: "room-1",
    });

    expect(tools.messages).toEqual([expect.stringContaining("Codex commands")]);
    expect(tools.turn.verdict()).toBe("complete");
    // A notice counted as the reply would suppress the relay of a model's real answer.
    expect(tools.turn.replied).toBe(false);
  });

  it("does not emit empty reasoning placeholders as thought events", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "notification",
          method: "item/completed",
          params: {
            item: {
              type: "reasoning",
              id: "reason-empty",
              summary: [],
              content: [],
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
        emitThoughtEvents: true,
      },
      factory: async () => fakeClient,
    });

    await adapter.onStarted("Codex Agent", "Codex parity adapter");
    await adapter.onMessage(
      makeMessage("think quietly"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-empty-reasoning" },
    );

    expect(tools.events.some((event) => event.messageType === "thought" && event.content === "(reasoning)")).toBe(false);
  });

  it("handles local slash commands without starting a turn", async () => {
    const fakeClient = new FakeCodexClient();
    const adapter = new CodexAdapter({
      config: { cwd: tmpRoot(),
        model: "gpt-5.3-codex",
      },
      factory: async () => fakeClient,
    });

    const tools = new ToolSchemaFakeTools();
    await adapter.onMessage(
      makeMessage("/status"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-cmd" },
    );
    await adapter.onMessage(
      makeMessage("/model list"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-cmd" },
    );
    await adapter.onMessage(
      makeMessage("/model gpt-5.2"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-cmd" },
    );
    await adapter.onMessage(
      makeMessage("/reasoning nope"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-cmd" },
    );

    expect(fakeClient.requestCalls.some((call) => call.method === "turn/start")).toBe(false);
    expect(tools.messages[0]).toContain("Codex status");
    expect(tools.messages[1]).toContain("Available models:");
    expect(tools.messages[2]).toContain("Model override set to");
    expect(tools.messages[3]).toContain("Invalid reasoning effort `nope`");
  });
});
