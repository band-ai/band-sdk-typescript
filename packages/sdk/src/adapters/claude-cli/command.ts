import type { McpServer } from "@agentclientprotocol/sdk";

import { ValidationError } from "../../core/errors";
import type { BandMcpBackend } from "../../mcp/backends";
import type { ClaudeCliAdapterOptions } from "./options";
import { encodeMcpConfig } from "./protocol";

export const DEFAULT_CLAUDE_CLI_COMMAND = ["claude"] as const;

/**
 * The callback tool the CLI asks when a tool use needs approval. It is served on
 * Band's own MCP server but is never part of Band's tool catalog, and the CLI
 * keeps it from the model; only the CLI calls it.
 */
export const CLAUDE_PERMISSION_TOOL = "band_permission_decision";

/**
 * They list, prompt, or send files to the OS user's other Claude Code sessions;
 * a Band agent talks only through Band tools. `ToolSearch` is excluded so the
 * Band tools are offered directly instead of behind a search round trip.
 */
export const DENIED_CLAUDE_CLI_TOOLS = ["ListAgents", "SendMessage", "SendFile", "ToolSearch"] as const;

/** Flags the transport owns; a host-supplied argument cannot replace them. */
export const RESERVED_CLAUDE_FLAGS = [
  "--print",
  "--input-format",
  "--output-format",
  "--verbose",
  "--strict-mcp-config",
  "--mcp-config",
  "--permission-prompts",
  "--permission-prompt-tool",
  "--setting-sources",
  "--resume",
  "--session-id",
  "--no-session-persistence",
  "--disallowedTools",
  "--allowedTools",
  "--model",
  "--effort",
  "--permission-mode",
  "--plugin-dir",
  "--bare",
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--tools",
] as const;

/** Loading no settings source is how a Band agent is kept out of the host's own Claude Code setup. */
const NO_SETTING_SOURCES = "";

/** What one room's process is launched with, beyond the transport's own flags. */
export interface ClaudeLaunch {
  command: readonly string[];
  /** The room's session to resume, or null to start one. */
  sessionId: string | null;
  model?: string;
  effort?: ClaudeCliAdapterOptions["effort"];
  permissionMode?: Exclude<ClaudeCliAdapterOptions["permissionMode"], "manual">;
  pluginDirs: readonly string[];
  allowedTools: readonly string[];
}

/** The CLI's argv: the transport flags, then the session's policy, then the host's. */
export function claudeCommand(
  launch: ClaudeLaunch,
  bandUrl: string,
  backend: BandMcpBackend,
  authorizedServers: readonly McpServer[],
): string[] {
  const config = encodeMcpConfig(
    { type: "http", url: bandUrl, headers: { Authorization: `Bearer ${backend.authToken ?? ""}` } },
    authorizedServers,
  );
  const args = [
    ...launch.command,
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    // Nothing but what this adapter passes is loaded: no host MCP servers.
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify(config),
    "--permission-prompts",
    "host",
    "--permission-prompt-tool",
    `mcp__band__${CLAUDE_PERMISSION_TOOL}`,
    // No user, project or local settings, commands, plugins or hooks.
    "--setting-sources",
    NO_SETTING_SOURCES,
  ];
  if (launch.sessionId) {
    args.push("--resume", launch.sessionId);
  }
  if (launch.model) {
    args.push("--model", launch.model);
  }
  if (launch.effort) {
    args.push("--effort", launch.effort);
  }
  if (launch.permissionMode) {
    args.push("--permission-mode", launch.permissionMode);
  }
  for (const dir of launch.pluginDirs) {
    args.push("--plugin-dir", dir);
  }
  // Band's own tools are pre-approved from the list the backend registered, so
  // they run without a prompt and the permission callback sees only native tools
  // and other servers'. The host's list is appended, never a substitute.
  const approved = [...backend.allowedTools, ...launch.allowedTools];
  if (approved.length > 0) {
    args.push("--allowedTools", ...approved);
  }
  args.push("--disallowedTools", ...DENIED_CLAUDE_CLI_TOOLS);
  return args;
}

/** Where the CLI reaches Band's tools; a backend without an address cannot serve a turn. */
export function backendUrl(backend: BandMcpBackend): string {
  const server = backend.server as { url?: string | null };
  const url = typeof server?.url === "string" ? server.url : null;
  if (!url) {
    throw new ValidationError("the Band MCP backend did not expose a URL");
  }
  return url;
}

/** Rejects a host argument that would override a flag the transport owns. */
export function validateClaudeArgs(extra: readonly string[] = []): string[] {
  for (const arg of extra) {
    const flag = arg.split("=", 1)[0] ?? arg;
    if ((RESERVED_CLAUDE_FLAGS as readonly string[]).includes(flag)) {
      throw new ValidationError(`"${flag}" is reserved by the Claude CLI adapter and cannot be passed as a custom argument`);
    }
  }
  return [...extra];
}
