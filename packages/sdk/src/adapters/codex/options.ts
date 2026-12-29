import type { ModelReasoningEffort, WebSearchMode } from "@openai/codex-sdk";

import type { Logger } from "../../core/logger";
import type { CustomToolDef } from "../../runtime/tools/customTools";
import type { WorkspaceForRoom } from "../shared/roomWorkspace";
import type { CodexClientLike } from "./appServerClient";
import type { CodexApprovalPolicy, CodexReasoningSummary, CodexSandboxMode } from "./appServerProtocol";

export type {
  CodexApprovalPolicy,
  CodexReasoningSummary,
  CodexSandboxMode,
} from "./appServerProtocol";

export const CODEX_WEB_SEARCH_MODES = ["disabled", "cached", "live"] as const satisfies readonly WebSearchMode[];
export type CodexWebSearchMode = (typeof CODEX_WEB_SEARCH_MODES)[number];
export const CODEX_REASONING_SUMMARIES = ["auto", "concise", "detailed", "none"] as const satisfies readonly CodexReasoningSummary[];
export const CODEX_REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const satisfies readonly Exclude<ModelReasoningEffort, "minimal">[];
export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORTS)[number];

export interface CodexAdapterConfig {
  model?: string;
  /** Root for each room's workspace, `<cwd>/.band-workspaces/<roomId>`. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Replaces the per-room workspace layout; must return an absolute path. Cannot be combined with `cwd`. */
  workspaceForRoom?: WorkspaceForRoom;
  approvalPolicy?: CodexApprovalPolicy;
  sandboxMode?: CodexSandboxMode;
  reasoningEffort?: CodexReasoningEffort;
  reasoningSummary?: CodexReasoningSummary;
  networkAccessEnabled?: boolean;
  webSearchMode?: CodexWebSearchMode;
  skipGitRepoCheck?: boolean;
  enableExecutionReporting?: boolean;
  emitThoughtEvents?: boolean;
  maxHistoryMessages?: number;
  enableLocalCommands?: boolean;
  includeBaseInstructions?: boolean;
  debug?: boolean;
  customSection?: string;
  /**
   * Full system prompt override.
   * When set, this bypasses the default Band prompt template + customSection.
   */
  systemPrompt?: string;
  experimentalApi?: boolean;
  fallbackSendAgentText?: boolean;
  clientName?: string;
  clientTitle?: string;
  clientVersion?: string;
  turnTimeoutMs?: number;
  codexCommand?: readonly string[];
  codexEnv?: Record<string, string>;
}

/** Called once per room; must return a client dedicated to that room, running in `cwd`. */
export type CodexFactory = (context: { roomId: string; cwd: string }) => Promise<CodexClientLike>;

export interface CodexAdapterOptions {
  config?: CodexAdapterConfig;
  customTools?: CustomToolDef[];
  includeMemoryTools?: boolean;
  factory?: CodexFactory;
  logger?: Logger;
}
