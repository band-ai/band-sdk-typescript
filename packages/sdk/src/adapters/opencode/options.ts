import { MCP_SERVER_NAME } from "../../contracts/toolSchemas";
import type { OpencodeHistoryConverter } from "../../converters/opencode";
import type { Logger } from "../../core/logger";
import type { createBandMcpBackend } from "../../mcp/backends";
import type { CustomToolDef } from "../../runtime/tools/customTools";
import type { OpencodeClientLike } from "./client";
import type { OpencodeApprovalReply } from "./replies";

export type OpencodeApprovalMode = "manual" | "auto_accept" | "auto_decline";
export type OpencodeQuestionMode = "manual" | "auto_reject";

export interface OpencodeAdapterConfig {
  baseUrl?: string;
  directory?: string;
  workspace?: string;
  providerId?: string;
  modelId?: string;
  agent?: string;
  variant?: string;
  customSection?: string;
  includeBaseInstructions?: boolean;
  enableTaskEvents?: boolean;
  enableExecutionReporting?: boolean;
  enableMemoryTools?: boolean;
  fallbackSendAgentText?: boolean;
  turnTimeoutMs?: number;
  /**
   * "manual" relays each OpenCode permission ask to the room. Replies are
   * `approve <id>`, `always <id>`, or `reject <id>`, optionally after
   * @mentions. The id may be left out while exactly one approval is pending.
   */
  approvalMode?: OpencodeApprovalMode;
  approvalWaitTimeoutMs?: number;
  approvalTimeoutReply?: OpencodeApprovalReply;
  /**
   * "manual" relays each OpenCode question to the room. Free text answers the
   * oldest pending question, one line per question; `reject [id]` rejects it.
   */
  questionMode?: OpencodeQuestionMode;
  questionWaitTimeoutMs?: number;
  sessionTitlePrefix?: string;
  mcpServerName?: string;
}

export interface OpencodeAdapterOptions {
  config?: OpencodeAdapterConfig;
  customTools?: CustomToolDef[];
  historyConverter?: OpencodeHistoryConverter;
  clientFactory?: (config: Required<OpencodeAdapterConfig>) => OpencodeClientLike;
  mcpBackendFactory?: typeof createBandMcpBackend;
  logger?: Logger;
  /**
   * Sender ids allowed to resolve approvals and questions from the room.
   * Omitted lets anyone resolve; an empty list lets nobody. Hints about how
   * to reply go to anyone.
   */
  decisionAuthorizedSenders?: readonly string[];
}

export function withDefaults(config?: OpencodeAdapterConfig): Required<OpencodeAdapterConfig> {
  return {
    baseUrl: "",
    directory: "",
    workspace: "",
    providerId: "",
    modelId: "",
    agent: "",
    variant: "",
    customSection: "",
    includeBaseInstructions: false,
    enableTaskEvents: true,
    enableExecutionReporting: false,
    enableMemoryTools: false,
    fallbackSendAgentText: true,
    turnTimeoutMs: 300_000,
    approvalMode: "manual",
    approvalWaitTimeoutMs: 300_000,
    approvalTimeoutReply: "reject",
    questionMode: "manual",
    questionWaitTimeoutMs: 300_000,
    sessionTitlePrefix: "Band",
    mcpServerName: MCP_SERVER_NAME,
    ...config,
  };
}
