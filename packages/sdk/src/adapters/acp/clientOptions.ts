import type {
  ClientCapabilities,
  McpServer,
  SessionConfigOption,
  SessionConfigSelectOption,
  SessionMode,
} from "@agentclientprotocol/sdk";

import type { AgentEventListener } from "../../contracts/events";
import { ValidationError } from "../../core/errors";
import type { Logger } from "../../core/logger";
import type { McpToolRegistration } from "../../mcp/registrations";
import { assertPermissionTimeoutMs } from "../shared/permissionTimeout";
import type { WorkspaceForRoom } from "../shared/roomWorkspace";
import { assertTurnTimeoutMs } from "../shared/turnTimeout";
import type { ACPConfigSelections as ReconciledACPConfigSelections } from "./sessionConfigReconciliation";
import type { ACPClientConnectionFactory, ACPClientExtensionHandler, ACPPermissionRequest } from "./types";

export const DEFAULT_TURN_TIMEOUT_MS = 60 * 60_000;

export interface ACPModeRequest {
  roomId: string;
  sessionId: string;
  currentModeId: string;
  modes: readonly SessionMode[];
}

export interface ACPModelRequest {
  roomId: string;
  sessionId: string;
  currentModelId: string;
  models: readonly SessionConfigSelectOption[];
}

export interface ACPConfigRequest {
  roomId: string;
  sessionId: string;
  configOptions: readonly SessionConfigOption[];
}

export type ACPConfigSelections = ReconciledACPConfigSelections;

export interface ACPClientAdapterBaseOptions {
  /** Merged into the first-turn system context (character/persona sections for examples). */
  customSection?: string;
  /**
   * Sent as `_meta` on every `session/new`, `session/load` and
   * `session/resume`, for agents that read session settings from it. Its
   * shape is the agent's own: claude-agent-acp, for one, reads
   * `claudeCode.options` as Claude Agent SDK options (`model`, `effort`,
   * `plugins`, `extraArgs`, ...). Unset sends no `_meta`.
   */
  sessionMeta?: Record<string, unknown>;
  cwd?: string;
  env?: Record<string, string>;
  mcpServers?: McpServer[];
  authMethod?: string | null;
  enableMemoryTools?: boolean;
  /** Exposes the room's board and task tools; Band serves them only with the `tasks` capability. */
  enableTaskTools?: boolean;
  enableMcpTools?: boolean;
  additionalMcpTools?: McpToolRegistration[];
  clientCapabilities?: ClientCapabilities;
  // Called once per agent connection, with that room's workspace as `cwd`.
  // Must start a process dedicated to that room: sharing one across rooms
  // undoes the isolation this adapter exists for.
  connectionFactory?: ACPClientConnectionFactory;
  extensionHandler?: ACPClientExtensionHandler;
  // Each room's agent runs in its own folder, `<cwd>/.band-workspaces/<roomId>`.
  // Replaces that layout; must return an absolute path, which the adapter
  // creates and gives to that one room. Cannot be combined with `cwd`.
  workspaceForRoom?: WorkspaceForRoom;
  // Omitted ⇒ every permission request auto-resolves via
  // `choosePermissionOption`, unchanged from today. Set ⇒ each request is
  // handed to this callback instead; its resolved id is used verbatim
  // (including a reject-kind id — that's a real deny, not a cancel).
  // `undefined` means only a genuine non-answer: dismissed, timed out,
  // threw, or resolved to an id absent from this request's own options.
  // `signal` aborts with an `ACPPermissionEndReason`: one of the four
  // `ACPPermissionAbandonReason`s when the request is given up on, or
  // `"settled"` once an answer has been taken. An answer arriving after the
  // abort is discarded.
  resolvePermission?: (request: ACPPermissionRequest, signal: AbortSignal) => Promise<string | undefined>;
  // Only meaningful when `resolvePermission` is set. Defaults to
  // `DEFAULT_PERMISSION_TIMEOUT_MS`.
  permissionTimeoutMs?: number;
  turnTimeoutMs?: number;
  // ACP advertises session modes once a session is (re)established. This
  // callback receives that harness-owned catalog and may select one before
  // the session's first prompt. Omit it to preserve the harness's advertised
  // current mode. Applied via ACP's `session/set_mode`. Unless
  // `requireSessionMode`, it is best-effort: an id the agent doesn't
  // advertise is ignored and a failed switch only logs a warning. One-time
  // per session: an agent that later changes mode
  // on its own (ACP's `current_mode_update`) is neither tracked nor
  // re-asserted. A session's mode is therefore fixed for its lifetime —
  // changing it means tearing the session down and establishing a new one.
  resolveSessionMode?: (request: ACPModeRequest, signal: AbortSignal) => Promise<string | undefined>;
  // Makes the mode binding: the session's first prompt is sent only once the
  // mode `resolveSessionMode` selects is in effect. An agent that offers no
  // modes, a selection that is missing or not offered, and a switch the agent
  // refuses each fail the turn with `AcpSessionConfigError` (option id
  // `"mode"`) instead of leaving the agent in its own default mode. Off by
  // default.
  requireSessionMode?: boolean;
  // ACP advertises all user-selectable session configuration in one live
  // catalog. Return values keyed by config id to apply before the first
  // prompt, in the order the caller supplies them. Each successful
  // `session/set_config_option` response becomes the catalog for the next
  // selection. An invalid, removed, or rejected value fails the turn with a
  // structured configuration error — never silently skipped or defaulted.
  resolveSessionConfig?: (request: ACPConfigRequest, signal: AbortSignal) => Promise<ACPConfigSelections | undefined>;
  // ACP advertises a session's model catalog (when the agent exposes one) as
  // a `configOptions` entry categorized/keyed "model" — not via the SDK's
  // separate, `@experimental`/`unstable_`-prefixed `SessionModelState`/
  // `unstable_setSessionModel` API, which real agents (e.g. claude-agent-acp,
  // pinned to a protocol version past where that API was removed) don't
  // populate. This callback receives that flattened `configOptions` catalog
  // and may select a model before the session's first prompt. Omit it to
  // preserve the harness's advertised current model. Applied via ACP's
  // `session/set_config_option`; ignored if the resolved id isn't
  // advertised. Best-effort and one-time per session: a failed switch only
  // logs a warning, and an agent that later changes its model on its own
  // (ACP's `config_option_update`) is neither tracked nor re-asserted. A
  // session's model is therefore fixed for its lifetime — changing it means
  // tearing the session down and establishing a new one.
  resolveSessionModel?: (request: ACPModelRequest, signal: AbortSignal) => Promise<string | undefined>;
  logger?: Logger;
}

export interface ACPClientStdioOptions extends ACPClientAdapterBaseOptions {
  command: string | string[];
}

export type ACPClientAdapterOptions = ACPClientStdioOptions;

/** What one room's engine is built from: the adapter's options, bound to that room. */
export interface ACPRoomAgentOptions extends Omit<ACPClientStdioOptions, "command" | "cwd" | "workspaceForRoom"> {
  command: string[];
  /** The room's claimed workspace; the agent process and every session run here. */
  cwd: string;
  roomId: string;
  provider: string;
  /** Where the room reports local events; nothing sent here is posted. Must not throw. */
  observer: AgentEventListener;
}

/**
 * Rejects options no room could run with, so a bad config fails when the
 * adapter is built rather than on some room's first turn. Returns the command
 * as an argv array.
 */
export function validateACPClientOptions(options: ACPClientAdapterOptions): string[] {
  const command = Array.isArray(options.command) ? [...options.command] : [options.command]
  if (command.length === 0 || typeof command[0] !== "string" || command[0].trim().length === 0) {
    throw new ValidationError("ACPClientAdapter requires a command")
  }

  // Only read by `resolvePermission`, `resolveSessionMode`,
  // `resolveSessionModel` and `resolveSessionConfig`, so a caller using none
  // of them is never rejected over it.
  if (options.resolvePermission || options.resolveSessionMode || options.resolveSessionModel || options.resolveSessionConfig) {
    assertPermissionTimeoutMs(options.permissionTimeoutMs)
  }

  if (options.requireSessionMode && !options.resolveSessionMode) {
    throw new ValidationError("ACPClientAdapter requireSessionMode needs resolveSessionMode to select the mode")
  }

  assertTurnTimeoutMs(options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS)
  return command
}
