import type { McpServer } from "@agentclientprotocol/sdk";

import type { AgentEventListener } from "../../contracts/events";
import type { Logger } from "../../core/logger";
import type { createBandMcpBackend } from "../../mcp/backends";
import type { McpToolRegistration } from "../../mcp/registrations";
import type { WorkspaceForRoom } from "../shared/roomWorkspace";
import type { ClaudeCliStartConfig, ClaudeProcessFactory } from "./client";
import type { ClaudePermissionDecision, ClaudePermissionRequest } from "./protocol";

/** What the adapter asks the host to decide, in the shape the CLI reported. */
export interface ClaudePermissionPrompt extends ClaudePermissionRequest {
  roomId: string;
  sessionId: string;
}

/**
 * Hands over the servers the person authorized at the moment each turn's CLI
 * process starts, rather than once at construction.
 *
 * Called once per generation, before the spawn, and bounded by the adapter's own
 * deadline (see `AUTHORIZED_SERVERS_TIMEOUT_MS`): a host that is slow, failing or
 * gone costs that turn its extra servers and never costs it the start. When the
 * resolver rejects or its bound expires, the adapter logs at warn and the turn
 * runs with Band's own server alone. The static array form of `extraMcpServers`
 * needs neither the call nor the bound, and behaves exactly as before.
 */
export type ClaudeAuthorizedServersResolver = (
  signal: AbortSignal,
) => Promise<readonly McpServer[]>;

/**
 * Why a permission request's `signal` aborted: given up on (`timeout`, the room
 * or adapter stopping, the process failing, the turn cancelled), answered
 * (`settled`), or ended without a usable answer (`no-answer`).
 */
export type ClaudePermissionEndReason =
  | "timeout"
  | "room-closed"
  | "adapter-stopped"
  | "connection-lost"
  | "turn-cancelled"
  | "settled"
  | "no-answer";

/** What one turn spent, taken from the CLI's latest-turn fields only. */
export interface ClaudeTurnUsage {
  available: boolean;
  /** Per-model usage the CLI attributed to the turn that just ended. */
  byModel: Record<string, unknown> | null;
  /** Why usage is unavailable, when it is: never a zero dressed up as a number. */
  reason: string | null;
}

export interface ClaudeCliAdapterOptions {
  /** Defaults to `claude` on PATH. Must be the installed Claude Code CLI. */
  command?: string | string[];
  cwd?: string;
  /** Replaces the default `<cwd>/.band-workspaces/<roomId>` layout. Cannot combine with `cwd`. */
  workspaceForRoom?: WorkspaceForRoom;
  /** Added to this process's environment for the CLI process. */
  env?: Record<string, string>;
  /** Merged into the first turn's system context. */
  customSection?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /**
   * The CLI's own permission mode. `manual` is accepted and mapped to `default`.
   * `auto` uses Claude Code's permission policy and routes its approval prompts
   * through Band. The CLI must confirm an explicit mode during startup.
   */
  permissionMode?: "default" | "acceptEdits" | "plan" | "dontAsk" | "manual" | "auto";
  /** Directories or archives the CLI loads as plugins for this session. */
  pluginDirs?: string[];
  /** Tools the CLI may use without asking, in the CLI's own rule syntax. */
  allowedTools?: string[];
  /** More tools the model may call, run in this process with the room's tools. */
  additionalTools?: McpToolRegistration[];
  enableMemoryTools?: boolean;
  /** Exposes the room's board and task tools; Band serves them only with the `tasks` capability. */
  enableTaskTools?: boolean;
  /**
   * Set to ask the host about each tool use, native or MCP. Unset, every request
   * is declined: a Band agent never approves its own tool calls by default.
   * `signal` aborts with a {@link ClaudePermissionEndReason}, and an answer
   * arriving after that is discarded.
   */
  resolvePermission?: (prompt: ClaudePermissionPrompt, signal: AbortSignal) => Promise<ClaudePermissionDecision | undefined>;
  /** Only meaningful with `resolvePermission`. Defaults to five minutes. */
  permissionTimeoutMs?: number;
  /** Defaults to an hour; on expiry the turn fails and its process is retired. */
  turnTimeoutMs?: number;
  /** Overrides the CLI version floor, for a host that pins its own CLI. */
  minimumVersion?: string;
  /**
   * MCP servers the person authorized, in order, using ACP's own shape. Band's
   * server is always appended last under its own name and cannot be shadowed, so
   * an entry named like it is dropped. Their tools are never pre-approved: they
   * go through the permission callback like any other tool.
   */
  extraMcpServers?: readonly McpServer[] | ClaudeAuthorizedServersResolver;
  logger?: Logger;
  /** Starts the CLI process; must start one dedicated to this room's turn. */
  spawnProcess?: ClaudeProcessFactory;
  /** Builds the room's Band MCP backend; replaced in tests that need no network. */
  mcpBackendFactory?: typeof createBandMcpBackend;
  /** Overrides the handshake floor and timeouts in tests that drive a fake process. */
  startConfig?: ClaudeCliStartConfig;
}

/** What one room's engine is built from: the adapter's options, bound to that room. */
export interface ClaudeRoomAgentOptions extends Omit<ClaudeCliAdapterOptions, "command" | "cwd" | "workspaceForRoom"> {
  command: string[];
  /** The room's claimed workspace; its process runs here. */
  cwd: string;
  roomId: string;
  /** Where the room reports local events; nothing sent here is posted. */
  observer?: AgentEventListener;
}
