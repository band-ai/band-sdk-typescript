/**
 * What a Claude CLI turn records about its tool calls, and how it answers the
 * CLI's permission requests when the host's answer is unusable or never comes.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it } from "vitest";

import { ClaudeCliAdapter, type ClaudeCliAdapterOptions } from "../../src/adapters/claude-cli";
import { createDeferred } from "../../src/core/deferred";
import type { createBandMcpBackend } from "../../src/mcp/backends";
import { controlSuccess, fakeClaudeProcesses, initResponse, type FakeClaude } from "../support/fakes/agents/fakeClaudeCli";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { turnInput } from "../support/contracts/turnOutcomeContract";
import { expectTurnFailed, findFailureEvent } from "../support/utils/failures";
import { tmpRoot } from "../support/utils/tempWorkspace";

const SESSION = "SESSION-1";
const PERMISSION_TOOL = "band_permission_decision";

const systemInit = { type: "system", subtype: "init", session_id: SESSION, tools: ["Bash"], mcp_servers: [], capabilities: [] };
const assistant = (...content: Array<Record<string, unknown>>) => ({
  type: "assistant",
  message: { role: "assistant", content },
  parent_tool_use_id: null,
  session_id: SESSION,
});
const toolUse = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id, name, input });
const toolResult = (id: string, content: unknown) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
  parent_tool_use_id: null,
  session_id: SESSION,
});
const closing = [
  assistant({ type: "text", text: "done" }),
  { type: "result", subtype: "success", is_error: false, num_turns: 1, terminal_reason: "completed", result: "done", session_id: SESSION, errors: [], permission_denials: [] },
];

/** Answers every control request the adapter sends, as a real CLI does. */
function answerControlRequests(peer: FakeClaude): void {
  const answered = new Set<string>();
  const next = (): void => {
    void peer.waitFor((frame) => frame.type === "control_request" && !answered.has(String(frame.request_id))).then((request) => {
      const id = String(request.request_id);
      answered.add(id);
      const subtype = (request.request as { subtype?: string } | undefined)?.subtype;
      peer.send(subtype === "initialize" ? initResponse(id) : controlSuccess(id));
      next();
    });
  };
  next();
}

/** Runs one turn against a CLI that plays `script` once it has the prompt; resolves with what the room was sent. */
async function turn(script: (peer: FakeClaude) => Promise<void> | void, options: Partial<ClaudeCliAdapterOptions> = {}): Promise<FakeTools> {
  const scripted = createDeferred<Promise<void>>();
  const { spawnProcess } = fakeClaudeProcesses((peer) => {
    answerControlRequests(peer);
    scripted.resolve(peer.waitFor((frame) => frame.type === "user").then(() => script(peer)));
  });
  const claude = new ClaudeCliAdapter({ cwd: tmpRoot(), spawnProcess, ...options });
  const tools = new FakeTools();
  await claude.onStarted("Agent", "desc");
  try {
    // A script that fails ends the test with its own error, not a turn left waiting.
    await Promise.all([claude.onEvent(turnInput(tools)), scripted.promise]);
  } finally {
    await claude.stop();
  }
  return tools;
}

/** Asks the turn's permission callback the way the CLI does: over its Band server, with its token. */
async function askPermission(peer: FakeClaude, args: Record<string, unknown>): Promise<{ isError: boolean; decision: Record<string, unknown> }> {
  const config = JSON.parse(peer.options.command[peer.options.command.indexOf("--mcp-config") + 1]!) as {
    mcpServers: { band: { url: string; headers: Record<string, string> } };
  };
  const { url, headers } = config.mcpServers.band;
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
  const client = new Client({ name: "claude-cli-test", version: "1.0.0" });
  await client.connect(transport);
  try {
    const answer = await client.callTool({ name: PERMISSION_TOOL, arguments: args });
    const [block] = answer.content as Array<{ text: string }>;
    return { isError: answer.isError === true, decision: JSON.parse(block!.text) as Record<string, unknown> };
  } finally {
    await transport.close();
  }
}

describe("Claude CLI tool records", () => {
  it("withholds credentials from the tool input and output it posts to the room", async () => {
    const tools = await turn((peer) => {
      peer.send(
        systemInit,
        assistant(toolUse("toolu-1", "Bash", {
          command: "deploy now --password=hunter2",
          env: { API_KEY: "sk-live", REGION: "eu" },
          retries: 2,
          headers: [{ password: "hunter2" }, "token=xyz"],
        })),
        toolResult("toolu-1", "finished; token=xyz"),
        ...closing,
      );
    });

    expect(tools.events.map(({ content, messageType, metadata }) => ({ content, messageType, metadata }))).toEqual([
      {
        content: "Bash",
        messageType: "tool_call",
        metadata: {
          tool_call_id: "toolu-1",
          status: "in_progress",
          raw_input: {
            command: "deploy now --password=[REDACTED]",
            env: { API_KEY: "[REDACTED]", REGION: "eu" },
            retries: 2,
            headers: [{ password: "[REDACTED]" }, "token=[REDACTED]"],
          },
        },
      },
      { content: "finished; token=[REDACTED]", messageType: "tool_result", metadata: { tool_call_id: "toolu-1", status: "completed" } },
    ]);
    expect(tools.messages).toEqual(["done"]);
  });

  it("joins a tool result's text blocks, marks an image, blanks an unknown block and skips a result that is neither", async () => {
    const tools = await turn((peer) => {
      peer.send(
        systemInit,
        assistant(toolUse("toolu-1", "Read"), toolUse("toolu-2", "Read")),
        toolResult("toolu-1", [{ type: "text", text: "first" }, { type: "image", source: {} }, { type: "audio" }, { type: "text", text: "last" }]),
        toolResult("toolu-2", { unexpected: true }),
        ...closing,
      );
    });

    expect(tools.events.filter(({ messageType }) => messageType === "tool_result").map(({ content }) => content)).toEqual([
      "first\n[image]\n\nlast",
    ]);
  });

  it("records a tool use once when the CLI repeats it, and no result for a call it never saw", async () => {
    const tools = await turn((peer) => {
      peer.send(
        systemInit,
        assistant(toolUse("toolu-1", "Bash")),
        assistant(toolUse("toolu-1", "Bash")),
        toolResult("toolu-unknown", "stray"),
        toolResult("toolu-1", "ok"),
        ...closing,
      );
    });

    expect(tools.events.map(({ messageType, content }) => [messageType, content])).toEqual([
      ["tool_call", "Bash"],
      ["tool_result", "ok"],
    ]);
  });
});

describe("Claude CLI permission requests", () => {
  it("denies the request when the host's handler throws", async () => {
    const answer = createDeferred<Awaited<ReturnType<typeof askPermission>>>();
    await turn(async (peer) => {
      peer.send(systemInit, assistant(toolUse("toolu-1", "Bash")));
      answer.resolve(await askPermission(peer, { tool_name: "Bash", input: {}, tool_use_id: "toolu-1" }));
      peer.send(...closing);
    }, { resolvePermission: async () => { throw new Error("the approval service is down"); } });

    expect(await answer.promise).toEqual({
      isError: false,
      decision: { behavior: "deny", message: "The permission request was answered with nothing usable." },
    });
  });

  it("releases a host still deciding, and denies the request, when the turn is cancelled", async () => {
    const asked = createDeferred<AbortSignal>();
    const answer = createDeferred<ReturnType<typeof askPermission>>();
    const { spawnProcess } = fakeClaudeProcesses((peer) => {
      answerControlRequests(peer);
      answer.resolve(peer.waitFor((frame) => frame.type === "user").then(async () => {
        peer.send(systemInit, assistant(toolUse("toolu-1", "Bash")));
        const denied = await askPermission(peer, { tool_name: "Bash", input: {}, tool_use_id: "toolu-1" });
        peer.send({ ...closing[1], subtype: "error_during_execution", is_error: true });
        return denied;
      }));
    });
    const claude = new ClaudeCliAdapter({
      cwd: tmpRoot(),
      spawnProcess,
      resolvePermission: (_prompt, signal) => new Promise(() => asked.resolve(signal)),
    });
    const tools = new FakeTools();
    const input = turnInput(tools);
    await claude.onStarted("Agent", "desc");
    try {
      const running = claude.onEvent(input);
      const signal = await asked.promise;

      expect(await claude.cancelTurn(input.roomId)).toBe(true);

      expect(signal.reason).toBe("turn-cancelled");
      expect(await answer.promise).toEqual({
        isError: false,
        decision: { behavior: "deny", message: "This turn no longer waits for that decision." },
      });
      await running;
      expect(tools.messages).toEqual([]);
    } finally {
      await claude.stop();
    }
  });
});

describe("Claude CLI start", () => {
  it("fails the turn when Band's tools server has no address to give the CLI", async () => {
    let stopped = false;
    const mcpBackendFactory = (async () => ({
      kind: "http",
      server: {},
      allowedTools: [],
      stop: async () => { stopped = true; },
    })) as unknown as typeof createBandMcpBackend;
    const { spawnProcess, processes } = fakeClaudeProcesses();
    const claude = new ClaudeCliAdapter({ cwd: tmpRoot(), spawnProcess, mcpBackendFactory });
    const tools = new FakeTools();
    await claude.onStarted("Agent", "desc");

    await expectTurnFailed(claude.onEvent(turnInput(tools)));
    await claude.stop();

    expect(findFailureEvent(tools)?.content).toContain("the Band MCP backend did not expose a URL");
    expect(processes).toEqual([]);
    expect(stopped).toBe(true);
  });

  it("releases a host still choosing its authorized servers when the adapter stops", async () => {
    const asked = createDeferred<AbortSignal>();
    const { spawnProcess } = fakeClaudeProcesses(answerControlRequests);
    const claude = new ClaudeCliAdapter({
      cwd: tmpRoot(),
      spawnProcess,
      extraMcpServers: (signal) => new Promise((resolve) => {
        signal.addEventListener("abort", () => resolve([]), { once: true });
        asked.resolve(signal);
      }),
    });
    await claude.onStarted("Agent", "desc");
    const running = claude.onEvent(turnInput(new FakeTools())).catch(() => undefined);

    const signal = await asked.promise;
    await claude.stop();
    await running;

    expect(signal.reason).toBe("stopped");
  });
});
