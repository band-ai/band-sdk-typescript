import { describe, expect, it } from "vitest";

import { CodexAdapter } from "../../src/adapters/codex";
import { BASE_INSTRUCTIONS } from "../../src/runtime/prompts";
import { HistoryProvider } from "../../src/runtime/types";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { FakeCodexClient } from "../support/fakes/agents/fakeCodexClient";
import { ToolSchemaFakeTools } from "../support/fakes/band/toolSchemaFakeTools";

describe("CodexAdapter", () => {
  it("renders default Band prompt and appends customSection when no full override is set", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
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
        customSection: "Linear policy: always post_thought before complete_session.",
      },
      factory: async () => fakeClient,
    });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await adapter.onMessage(
      makeMessage("check"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-custom-section" },
    );

    const threadStart = fakeClient.requestCalls.find((call) => call.method === "thread/start");
    const developerInstructions = typeof threadStart?.params.developerInstructions === "string"
      ? threadStart.params.developerInstructions
      : "";

    expect(developerInstructions).toContain("Linear policy: always post_thought before complete_session.");
    expect(developerInstructions).toContain(BASE_INSTRUCTIONS.trim());
  });

  it("sends the default band clientInfo name and title on initialize", async () => {
    const fakeClient = new FakeCodexClient({
      events: [{ kind: "notification", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed", error: null } } }],
    });
    const adapter = new CodexAdapter({
      config: {
        model: "gpt-5.3-codex",
        cwd: tmpRoot(),
      },
      factory: async () => fakeClient,
    });

    await adapter.onStarted("Codex Agent", "Codex parity adapter");
    await adapter.onMessage(makeMessage("hi"), new ToolSchemaFakeTools(), new HistoryProvider([]), null, null, { isSessionBootstrap: true, roomId: "room-1" });

    const initializeCall = fakeClient.requestCalls.find((call) => call.method === "initialize");
    expect(initializeCall).toBeDefined();
    const clientInfo = initializeCall?.params.clientInfo as { name: string; title: string };
    expect(clientInfo.name).toBe("band_codex_adapter");
    expect(clientInfo.title).toBe("Band Codex Adapter");
  });

  it("lets the caller override clientInfo name and title via config", async () => {
    const fakeClient = new FakeCodexClient({
      events: [{ kind: "notification", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed", error: null } } }],
    });
    const adapter = new CodexAdapter({
      config: {
        model: "gpt-5.3-codex",
        cwd: tmpRoot(),
        clientName: "custom_codex_adapter",
        clientTitle: "Custom Codex Adapter",
      },
      factory: async () => fakeClient,
    });

    await adapter.onStarted("Codex Agent", "Codex parity adapter");
    await adapter.onMessage(makeMessage("hi"), new ToolSchemaFakeTools(), new HistoryProvider([]), null, null, { isSessionBootstrap: true, roomId: "room-1" });

    const initializeCall = fakeClient.requestCalls.find((call) => call.method === "initialize");
    expect(initializeCall).toBeDefined();
    const clientInfo = initializeCall?.params.clientInfo as { name: string; title: string };
    expect(clientInfo.name).toBe("custom_codex_adapter");
    expect(clientInfo.title).toBe("Custom Codex Adapter");
  });

  it("appends memory guidance to a raw systemPrompt when memory tools are enabled", async () => {
    const rawPrompt = "Coordinate room work and use tools.";
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "notification",
          method: "turn/completed",
          params: { turn: { id: "turn-1", status: "completed", error: null } },
        },
      ],
    });
    const adapter = new CodexAdapter({
      includeMemoryTools: true,
      config: {
        model: "gpt-5.3-codex",
        cwd: tmpRoot(),
        approvalPolicy: "never",
        sandboxMode: "workspace-write",
        systemPrompt: rawPrompt,
      },
      factory: async () => fakeClient,
    });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");
    await adapter.onMessage(
      makeMessage("remember this"),
      new FakeTools(),
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-memory-guidance" },
    );

    const instructions = fakeClient.requestCalls.find((call) => call.method === "thread/start")?.params.developerInstructions;
    expect(instructions).toContain(rawPrompt);
    expect(instructions).toContain("## Memory Tools");
  });
});
