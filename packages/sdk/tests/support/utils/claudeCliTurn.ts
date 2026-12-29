import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect } from "vitest";

import type { AgentEvent } from "../../../src/contracts/events";
import { createDeferred } from "../../../src/core/deferred";
import { Agent } from "../../../src/agent/Agent";
import { ClaudeCliAdapter } from "../../../src/adapters/claude-cli";
import type { ClaudeCliAdapterOptions } from "../../../src/adapters/claude-cli";
import { BandLink } from "../../../src/platform/BandLink";
import { AGENT_API_KEY, AGENT_ID, BandPlatform, person } from "../fakes/band/bandPlatform";
import { controlSuccess, fakeClaudeProcesses, initResponse, type FakeClaude } from "../fakes/agents/fakeClaudeCli";
import { tmpRoot } from "../utils/tempWorkspace";

export const ROOM = "room-1";
export const OTHER_ROOM = "room-2";
export const PERMISSION_TOOL = "band_permission_decision";

/** A process that answers `initialize` as soon as it is asked, like a real CLI. */
export function rig(onSpawn?: (peer: FakeClaude) => void) {
  return fakeClaudeProcesses((peer) => {
    // A real CLI answers every control request the host sends: initialize, and the
    // interrupt a cancellation waits on. A fake that answers only the handshake
    // leaves the adapter waiting out its ACK timeout for a reply no one will write.
    const answered = new Set<string>();
    const answerNextRequest = (): void => {
      void peer.waitFor((frame) => frame.type === "control_request" && !answered.has(String(frame.request_id))).then((request) => {
        const requestId = String(request.request_id);
        answered.add(requestId);
        const subtype = (request.request as { subtype?: string } | undefined)?.subtype;
        // A real CLI names the mode it actually runs under in its initialize
        // answer; the fake reports what the command asked for, so the adapter's
        // echo guard sees a CLI that honoured the request.
        const requested = argPair(peer.options.command, "--permission-mode") ?? "default";
        peer.send(subtype === "initialize" ? initResponse(requestId, "2.1.319", requested) : controlSuccess(requestId));
        answerNextRequest();
      });
    };
    answerNextRequest();
    onSpawn?.(peer);
  });
}

/** Resolves when the runtime reports this room's turn finished, one way or another. */
export function turnSettled(agent: Agent): Promise<AgentEvent> {
  const seen = createDeferred<AgentEvent>();
  const stop = agent.observe((event) => {
    if (event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.stopped") {
      seen.resolve(event);
      stop();
    }
  });
  return seen.promise;
}

/** Waits until the CLI has been handed this turn's user envelope. */
export function waitForPrompt(peer: FakeClaude): Promise<void> {
  return peer.waitFor((frame) => frame.type === "user").then(() => undefined);
}

export function adapter(rigged: ReturnType<typeof rig>, options: Partial<ClaudeCliAdapterOptions> = {}): ClaudeCliAdapter {
  return new ClaudeCliAdapter({ cwd: tmpRoot(), spawnProcess: rigged.spawnProcess, ...options });
}

export async function started(claude: ClaudeCliAdapter, admit: (roomId: string) => boolean = () => true) {
  const platform = BandPlatform.host([person("owner")]);
  const room = await platform.room(ROOM);
  await platform.room(OTHER_ROOM);
  const agent = Agent.create({
    adapter: claude,
    agentId: AGENT_ID,
    apiKey: AGENT_API_KEY,
    link: new BandLink({ agentId: AGENT_ID, apiKey: AGENT_API_KEY, ...platform.link }),
    roomFilter: (candidate) => admit(String(candidate.id)),
  });
  const events: AgentEvent[] = [];
  agent.observe((event) => {
    events.push(event);
  });
  await agent.start();
  return { agent, platform, room, events };
}

/** The `--mcp-config` document one process was launched with. */
export function mcpConfig(peer: FakeClaude): { mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }> } {
  const index = peer.options.command.indexOf("--mcp-config");
  expect(index, "the CLI was launched with an --mcp-config").toBeGreaterThan(-1);
  return JSON.parse(peer.options.command[index + 1]!) as {
    mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }>;
  };
}

/** The values passed to one list flag, up to the next flag. */
export function approvedTools(peer: FakeClaude, flag = "--allowedTools"): string[] {
  const index = peer.options.command.indexOf(flag);
  if (index === -1) {
    return [];
  }
  const values: string[] = [];
  for (const argument of peer.options.command.slice(index + 1)) {
    if (argument.startsWith("--")) break;
    values.push(argument);
  }
  return values;
}

export function argPair(command: string[], flag: string): string | undefined {
  const index = command.indexOf(flag);
  return index === -1 ? undefined : command[index + 1];
}

/** Reaches one generation's Band server the way the CLI would: over loopback, with its token. */
export async function connectBand(peer: FakeClaude): Promise<{ client: Client; close(): Promise<void> }> {
  const band = mcpConfig(peer).mcpServers.band;
  expect(band?.type).toBe("http");
  const transport = new StreamableHTTPClientTransport(new URL(band.url!), { requestInit: { headers: band.headers } });
  const client = new Client({ name: "claude-cli-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, close: async () => transport.close() };
}

export async function callBand(peer: FakeClaude, name: string, args: Record<string, unknown>) {
  const { client, close } = await connectBand(peer);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await close();
  }
}

/**
 * A call to a generation's Band server, bounded: a generation that has been
 * closed is refused by its transport dying as much as by its tools answering
 * "this turn is closed", and a test must not wait on either.
 */
export async function tryCallBand(peer: FakeClaude, name: string, args: Record<string, unknown>, budgetMs = 3_000) {
  const attempt = callBand(peer, name, args).then(
    (result) => ({ refused: false as const, result }),
    () => ({ refused: true as const, result: undefined }),
  );
  const budget = new Promise<"late">((resolve) => setTimeout(() => resolve("late"), budgetMs));
  const outcome = await Promise.race([attempt, budget]);
  return outcome === "late" ? { refused: true as const, result: undefined } : outcome;
}
