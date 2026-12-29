/**
 * What a Band room is shown of the work Codex does in a turn: each native tool
 * Codex runs as a tool call and its result, and each thought as a thought event.
 */
import { describe, expect, it } from "vitest";

import { CodexAdapter, type CodexAdapterConfig } from "../../src/adapters/codex";
import { codexCompleting, type CodexItem } from "../support/fakes/agents/scriptedCodex";
import { BandPlatform, person, type Posted } from "../support/fakes/band/bandPlatform";
import { tmpRoot } from "../support/utils/tempWorkspace";

// The adapter's own record of the room's Codex thread, not something Codex did.
const SESSION_RECORD = "task";

/** An event's type, and the tool it names or the text it carries. */
function describeEvent({ messageType, content }: Posted): string {
  const names = messageType === "tool_call" || messageType === "tool_result";
  return `${messageType} ${names ? (JSON.parse(content) as { name: string }).name : content}`;
}

/** Runs one turn in which Codex completes `items`, and returns the events the room was shown. */
async function roomShown(items: readonly CodexItem[], config: Partial<CodexAdapterConfig> = {}) {
  const adapter = new CodexAdapter({
    factory: async () => codexCompleting(items),
    config: { cwd: tmpRoot(), enableExecutionReporting: true, emitThoughtEvents: true, ...config },
  });
  await using session = await BandPlatform.join(adapter, [person("owner")]);
  expect(await session.room.outcome(await session.room.say("owner", "do the work"))).toBe("processed");
  expect(session.room.messages.map(({ content }) => content)).toEqual(["Done."]);
  const parsed = (messageType: string) => session.room.events(messageType).map(({ content }) => JSON.parse(content) as unknown);
  return {
    calls: parsed("tool_call"),
    results: parsed("tool_result"),
    thoughts: session.room.events("thought").map(({ content }) => content),
    /** What the room was shown of the turn, in order: each event's type, and the tool or text it carries. */
    sequence: session.room.posted.filter(({ messageType }) => messageType !== SESSION_RECORD).map(describeEvent),
  };
}

describe("what a Band room is shown of a Codex turn", () => {
  const tools: Array<[string, CodexItem, { name: string; args: Record<string, unknown>; output: string }]> = [
    ["a command with its output and exit code",
      { type: "commandExecution", id: "item-1", command: "pnpm test", cwd: "/repo", aggregatedOutput: "3 passed", exitCode: 0, status: "completed" },
      { name: "exec", args: { command: "pnpm test", cwd: "/repo" }, output: "3 passed\nexit_code=0" }],
    ["a silent command by its exit code",
      { type: "commandExecution", id: "item-1", command: "false", cwd: "/repo", aggregatedOutput: "", exitCode: 1, status: "failed" },
      { name: "exec", args: { command: "false", cwd: "/repo" }, output: "exit_code=1" }],
    ["a command that never exited by its status",
      { type: "commandExecution", id: "item-1", command: "sleep 99", cwd: "/repo", aggregatedOutput: null, exitCode: null, status: "declined" },
      { name: "exec", args: { command: "sleep 99", cwd: "/repo" }, output: "declined" }],
    ["a file edit with the files it changed",
      { type: "fileChange", id: "item-1", changes: [{ path: "src/a.ts", kind: "update" }, { path: "src/b.ts", kind: "add" }], status: "declined" },
      { name: "file_edit", args: { files: ["src/a.ts", "src/b.ts"] }, output: "declined" }],
    ["an MCP tool call with its result",
      { type: "mcpToolCall", id: "item-1", server: "github", tool: "list_issues", arguments: { repo: "band" }, result: { count: 2 }, error: null },
      { name: "mcp:github/list_issues", args: { repo: "band" }, output: "{\"count\":2}" }],
    ["an MCP tool call by its result when it also reports an error",
      { type: "mcpToolCall", id: "item-1", server: "github", tool: "list_issues", arguments: { repo: "band" }, result: { count: 1 }, error: { message: "partial" } },
      { name: "mcp:github/list_issues", args: { repo: "band" }, output: "{\"count\":1}" }],
    ["a failed MCP tool call with its error",
      { type: "mcpToolCall", id: "item-1", server: "github", tool: "list_issues", arguments: { repo: "band" }, result: null, error: { message: "rate limited" } },
      { name: "mcp:github/list_issues", args: { repo: "band" }, output: "{\"message\":\"rate limited\"}" }],
    ["an MCP tool call with neither arguments nor a result",
      { type: "mcpToolCall", id: "item-1", server: "clock", tool: "now", arguments: null, result: null, error: null },
      { name: "mcp:clock/now", args: {}, output: "completed" }],
    ["a web search with what it did",
      { type: "webSearch", id: "item-1", query: "acp protocol", action: { type: "search" } },
      { name: "web_search", args: { query: "acp protocol" }, output: "{\"type\":\"search\"}" }],
    ["a web search that reports no action",
      { type: "webSearch", id: "item-1", query: "acp protocol", action: null },
      { name: "web_search", args: { query: "acp protocol" }, output: "completed" }],
    ["an image it looked at",
      { type: "imageView", id: "item-1", path: "/repo/shot.png" },
      { name: "view_image", args: { path: "/repo/shot.png" }, output: "viewed" }],
    ["work it handed to other agents",
      { type: "collabAgentToolCall", id: "item-1", tool: "spawn", prompt: "review the diff", agents: ["a1"], result: { status: "ok" } },
      { name: "collab:spawn", args: { prompt: "review the diff", agents: ["a1"] }, output: "{\"status\":\"ok\"}" }],
    ["a collaboration step with no prompt or result",
      { type: "collabAgentToolCall", id: "item-1", tool: "wait", prompt: null },
      { name: "collab:wait", args: {}, output: "completed" }],
  ];

  it.each(tools)("shows %s", async (_label, item, shown) => {
    const room = await roomShown([item]);

    expect(room.calls).toEqual([{ name: shown.name, args: shown.args, tool_call_id: "item-1" }]);
    expect(room.results).toEqual([{ name: shown.name, output: shown.output, tool_call_id: "item-1" }]);
    expect(room.thoughts).toEqual([]);
  });

  const thoughts: Array<[string, CodexItem, string[]]> = [
    ["reasoning by its summary", { type: "reasoning", id: "item-1", summary: [" check the tests ", "", "then fix"], content: ["raw trace"] }, ["check the tests\nthen fix"]],
    ["reasoning with no summary by its content", { type: "reasoning", id: "item-1", summary: [" "], content: [" first ", "second"] }, ["first\nsecond"]],
    ["nothing for empty reasoning", { type: "reasoning", id: "item-1", summary: [], content: [""] }, []],
    ["a plan", { type: "plan", id: "item-1", text: "1. read 2. fix" }, ["1. read 2. fix"]],
    ["a placeholder for a plan with no text", { type: "plan", id: "item-1", text: "" }, ["(plan)"]],
    ["that the context was compacted", { type: "contextCompaction", id: "item-1" }, ["Context compaction performed"]],
    ["a review's text", { type: "enteredReviewMode", id: "item-1", review: "current changes", text: "Reviewing the diff" }, ["Reviewing the diff"]],
    ["what a review covers when it has no text", { type: "exitedReviewMode", id: "item-1", review: "current changes" }, ["current changes"]],
  ];

  it.each(thoughts)("shows %s", async (_label, item, shown) => {
    const room = await roomShown([item]);

    expect(room.thoughts).toEqual(shown);
    expect(room.calls).toEqual([]);
    expect(room.results).toEqual([]);
  });

  it("shows tools and thoughts in the order Codex did them, and nothing for an item it does not know", async () => {
    const room = await roomShown([
      { type: "plan", id: "plan-1", text: "run the tests" },
      { type: "commandExecution", id: "cmd-1", command: "pnpm test", cwd: "/repo", aggregatedOutput: "ok", exitCode: 0, status: "completed" },
      { type: "futureItem", id: "new-1", text: "from a newer Codex" },
      { type: "imageView", id: "img-1", path: "/repo/shot.png" },
    ]);

    expect(room.sequence).toEqual([
      "thought run the tests",
      "tool_call exec",
      "tool_result exec",
      "tool_call view_image",
      "tool_result view_image",
      "text Done.",
    ]);
  });

  it("shows only what the host turned on", async () => {
    const items: CodexItem[] = [
      { type: "plan", id: "plan-1", text: "run the tests" },
      { type: "imageView", id: "img-1", path: "/repo/shot.png" },
    ];

    const toolsOnly = await roomShown(items, { emitThoughtEvents: false });
    const thoughtsOnly = await roomShown(items, { enableExecutionReporting: false });

    const image = { name: "view_image", tool_call_id: "img-1" };
    expect(toolsOnly.thoughts).toEqual([]);
    expect(toolsOnly.calls).toEqual([{ ...image, args: { path: "/repo/shot.png" } }]);
    expect(toolsOnly.results).toEqual([{ ...image, output: "viewed" }]);
    expect(thoughtsOnly.thoughts).toEqual(["run the tests"]);
    expect(thoughtsOnly.calls).toEqual([]);
    expect(thoughtsOnly.results).toEqual([]);
  });
});
