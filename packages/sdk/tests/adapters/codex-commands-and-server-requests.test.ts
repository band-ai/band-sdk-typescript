import { describe, expect, it } from "vitest";

import { CodexAdapter, type CodexAdapterConfig } from "../../src/adapters/codex";
import { HistoryProvider } from "../../src/runtime/types";
import { ScriptedCodexClient, THREAD, TURN_COMPLETED, serverRequest, toolCall } from "../support/fakes/agents/scriptedCodexClient";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, findFailureEvent } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";

const ROOM = "room-1";

function adapterOn(client: ScriptedCodexClient, config: CodexAdapterConfig = {}): CodexAdapter {
  return new CodexAdapter({ config: { cwd: tmpRoot(), ...config }, factory: async () => client });
}

async function say(adapter: CodexAdapter, tools: FakeTools, content: string, history: HistoryProvider = new HistoryProvider([])): Promise<void> {
  await adapter.onMessage(makeMessage(content), tools, history, null, null, { isSessionBootstrap: false, roomId: ROOM });
}

describe("Codex local commands", () => {
  it("shows the room's model and reasoning effort when a command names no value", async () => {
    const client = new ScriptedCodexClient();
    const adapter = adapterOn(client, { model: "gpt-5.3-codex" });
    const tools = new FakeTools();

    await say(adapter, tools, "/model");
    await say(adapter, tools, "/reasoning");

    expect(tools.messages).toEqual([
      "Current model: `gpt-5.3-codex`. Use `/model list` or `/model <id>`.",
      "Current reasoning effort: `default`. Use `/reasoning low|medium|high|xhigh`.",
    ]);
    expect(client.params("turn/start")).toBeUndefined();
  });

  it("starts the room's later turns with the model and effort its commands chose", async () => {
    const client = new ScriptedCodexClient([TURN_COMPLETED]);
    const adapter = adapterOn(client, { model: "gpt-5.3-codex" });
    const tools = new FakeTools();

    await say(adapter, tools, "/model gpt-5.2");
    await say(adapter, tools, "/reasoning HIGH");
    await say(adapter, tools, "/status");
    await say(adapter, tools, "go");

    expect(tools.messages).toEqual([
      "Model override set to `gpt-5.2` for subsequent turns.",
      "Reasoning effort set to `high` for subsequent turns.",
      [
        "Codex status:",
        "- selected_model: gpt-5.2",
        `- room_id: ${ROOM}`,
        "- thread_id: not mapped",
        "- approval_policy: never",
        "- sandbox_mode: workspace-write",
        "- reasoning_effort: high",
      ].join("\n"),
    ]);
    expect(client.params("turn/start")).toMatchObject({ model: "gpt-5.2", effort: "high" });
    // The thread was started with the override too, not the configured model.
    expect(client.params("thread/start")).toMatchObject({ model: "gpt-5.2" });
  });

  it("names the room's thread in /status once a turn has mapped one", async () => {
    const adapter = adapterOn(new ScriptedCodexClient([TURN_COMPLETED]));
    const tools = new FakeTools();

    await say(adapter, tools, "go");
    await say(adapter, tools, "/status");

    expect(tools.messages.at(-1)).toContain(`- thread_id: ${THREAD}`);
  });

  it("reads /status's thread from the room's history before any turn has run", async () => {
    const adapter = adapterOn(new ScriptedCodexClient());
    const tools = new FakeTools();

    await say(adapter, tools, "/status", new HistoryProvider([
      { message_type: "task", metadata: { codex_thread_id: "thread-earlier" } },
    ]));

    expect(tools.messages.at(-1)).toContain("- thread_id: thread-earlier");
  });

  it.each([
    ["a list Codex did not shape as one", { models: [] }, "Received an invalid model list from Codex."],
    ["only hidden models", { data: [{ id: "internal", displayName: "Internal", description: "", hidden: true, isDefault: false }] }, "No visible models returned by Codex."],
  ])("answers /model list with a notice for %s", async (_case, modelList, notice) => {
    const adapter = adapterOn(new ScriptedCodexClient([], modelList));
    const tools = new FakeTools();

    await say(adapter, tools, "/model list");

    expect(tools.messages).toEqual([notice]);
  });

  it("finds a command behind a leading mention", async () => {
    const client = new ScriptedCodexClient();
    const tools = new FakeTools();

    await say(adapterOn(client), tools, "@codex /help");

    expect(tools.messages).toEqual([expect.stringContaining("Codex commands")]);
    expect(client.params("turn/start")).toBeUndefined();
  });

  it.each([
    ["a slash word that is no command", "/deploy now", {}],
    ["a lone slash", "/", {}],
    ["a command while local commands are off", "/help", { enableLocalCommands: false }],
  ])("gives the model %s", async (_case, content, config) => {
    const client = new ScriptedCodexClient([TURN_COMPLETED]);
    const tools = new FakeTools();

    await say(adapterOn(client, config), tools, content);

    expect(client.params("turn/start")?.input).toEqual([{ type: "text", text: `[User]: ${content}` }]);
    expect(tools.messages).toEqual([]);
  });
});

describe("Codex server requests", () => {
  it("declines command and file-change approvals, and refuses a request it does not know", async () => {
    const client = new ScriptedCodexClient([
      serverRequest(1, "item/commandExecution/requestApproval"),
      serverRequest(2, "item/fileChange/requestApproval"),
      serverRequest(3, "item/unknown/request"),
      TURN_COMPLETED,
    ]);

    await say(adapterOn(client), new FakeTools(), "go");

    expect(client.replies).toEqual([
      { id: 1, result: { decision: "decline" } },
      { id: 2, result: { decision: "decline" } },
      { id: 3, error: { code: -32601, message: "Unhandled server request: item/unknown/request" } },
    ]);
  });

  it("answers Codex with a failed tool result when a Band tool throws, and the turn goes on", async () => {
    const client = new ScriptedCodexClient([toolCall(1, "band_lookup_peers"), TURN_COMPLETED]);
    const tools = new FakeTools({ failOn: ["executeToolCall"] });

    await say(adapterOn(client, { enableExecutionReporting: true }), tools, "go");

    const output = {
      ok: false,
      errorType: "ToolExecutionUnhandledError",
      message: "FakeTools configured failure for executeToolCall",
      toolName: "band_lookup_peers",
    };
    expect(client.replies).toEqual([
      { id: 1, result: { contentItems: [{ type: "inputText", text: `Error: ${output.message}` }], success: false } },
    ]);
    const reports = tools.events.filter(({ messageType }) => messageType !== "task");
    expect(reports.map(({ messageType, content }) => [messageType, JSON.parse(content)])).toEqual([
      ["tool_call", { name: "band_lookup_peers", args: { q: "x" }, tool_call_id: "call-1" }],
      ["tool_result", { name: "band_lookup_peers", output, tool_call_id: "call-1" }],
    ]);
  });

  it("still answers the tool call when its execution report cannot be posted", async () => {
    const client = new ScriptedCodexClient([toolCall(1, "band_lookup_peers"), TURN_COMPLETED]);
    const tools = new FakeTools({ failOn: ["sendEvent"] });

    await say(adapterOn(client, { enableExecutionReporting: true }), tools, "go");

    expect(client.replies).toEqual([
      { id: 1, result: { contentItems: [{ type: "inputText", text: JSON.stringify({ ok: true }) }], success: true } },
    ]);
  });
});

describe("Codex thread start", () => {
  it("passes the git check, web search and sandbox network settings as thread config", async () => {
    const client = new ScriptedCodexClient([TURN_COMPLETED]);

    await say(adapterOn(client, { skipGitRepoCheck: true, webSearchMode: "live", networkAccessEnabled: true }), new FakeTools(), "go");

    expect(client.params("thread/start")?.config).toEqual({
      skip_git_repo_check: true,
      web_search: "live",
      sandbox_workspace_write: { network_access: true },
    });
  });

  it("leaves messages without text out of the history it replays", async () => {
    const client = new ScriptedCodexClient([TURN_COMPLETED]);
    const history = new HistoryProvider([
      { id: "h1", sender_name: "Alice", content: "Earlier", message_type: "text", created_at: "2026-03-01T00:00:00Z" },
      { id: "h2", sender_name: "Alice", content: "", message_type: "text", created_at: "2026-03-01T00:00:01Z" },
      { id: "h3", sender_type: "Agent", content: "A thought", message_type: "thought", created_at: "2026-03-01T00:00:02Z" },
    ]);

    await adapterOn(client).onMessage(makeMessage("go"), new FakeTools(), history, null, null, { isSessionBootstrap: true, roomId: ROOM });

    expect(client.params("turn/start")?.input).toEqual([
      {
        type: "text",
        text: "[Conversation History]\nThe following is the conversation history from a previous session. Use it to maintain continuity.\n[Alice]: Earlier",
      },
      { type: "text", text: "[User]: go" },
    ]);
  });

  it("fails the turn when the configured app-server command is empty", async () => {
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot(), codexCommand: [] } });
    const tools = new FakeTools();

    await expectTurnFailed(say(adapter, tools, "go"));

    expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
      provider: "codex",
      message: "Codex app-server command is empty",
    });
  });
});
