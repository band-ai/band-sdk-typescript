import type { ModelReasoningEffort, WebSearchMode } from "@openai/codex-sdk";
import type { AgentFailure } from "@band-ai/band-sdk-core";

import { SimpleAdapter } from "../../core/simpleAdapter";
import { withNativeActivity, type NativeActivity } from "../../runtime/workingState";
import {
  isStructuredToolFailure,
  isToolExecutorError,
  toLegacyToolExecutorErrorMessage,
} from "../../contracts/protocols";
import type { MentionInput } from "../../contracts/dtos";
import type { Logger } from "../../core/logger";
import type { WorkspaceForRoom } from "../shared/roomWorkspace";
import { resolveLogger } from "../../core/logger";
import { rethrowIfRecoverableTurnFailure } from "../../core/errors";
import type { HistoryProvider, PlatformMessage } from "../../runtime/types";
import { renderSystemPrompt, withMemoryGuidance } from "../../runtime/prompts";
import { SEND_MESSAGE_TOOL_NAME, SEND_EVENT_TOOL_NAME } from "../../contracts/toolSchemas";
import { relayReply, type TurnTools } from "../../core/turn";
import { abandon } from "../shared/abandon";
import { withTimeout } from "../shared/withTimeout";
import { systemUpdateParts } from "../shared/conversationPrompt";
import {
  CustomToolExecutionError,
  CustomToolValidationError,
  type CustomToolDef,
  buildCustomToolIndex,
  customToolToOpenAISchema,
  executeCustomTool,
  findCustomToolInIndex,
} from "../../runtime/tools/customTools";
import { asErrorMessage, asNonEmptyString, asOptionalRecord, asRecord, asString, toWireString } from "../../core/coercion";
import { FAILURE_CODE_TIMEOUT, ProviderTurnFailedError, agentFailure, reportTurnFailure, safeSendFailure } from "../../core/providerFailure";
import { deliverNotice } from "../../core/deliveryFailedError";
import { takeLast } from "../shared/history";
import { findLatestTaskMetadata } from "../../converters/shared";
import {
  CodexAppServerStdioClient,
  CodexJsonRpcError,
  type CodexClientLike,
  type CodexRpcEvent,
} from "./appServerClient";
import type {
  CodexApprovalPolicy,
  CodexReasoningSummary,
  CodexSandboxMode,
  CommandExecutionItem,
  ContextCompactionItem,
  FileChangeItem,
  ImageViewItem,
  McpToolCallItem,
  ModelListResponse,
  PlanItem,
  ReasoningItem,
  ReviewModeItem,
  ThreadItem,
  ThreadResumeResponse,
  ThreadStartResponse,
  TurnErrorInfo,
  TurnInterruptParams,
  TurnStartParams,
  TurnStartResponse,
  TurnStatus,
  WebSearchItem,
} from "./appServerProtocol";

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

type ToolLikeItem =
  | CommandExecutionItem
  | FileChangeItem
  | McpToolCallItem
  | WebSearchItem
  | ImageViewItem
  | { type: "collabAgentToolCall"; tool: string; prompt: string | null; agents?: unknown; result?: unknown };

type ThoughtLikeItem =
  | ReasoningItem
  | PlanItem
  | ContextCompactionItem
  | ReviewModeItem;

const SILENT_REPORTING_TOOLS = new Set([
  SEND_MESSAGE_TOOL_NAME,
  SEND_EVENT_TOOL_NAME,
]);

const ROOM_STOPPED_ERROR = "Codex room engine is stopped";

class CodexTurnTimeoutError extends Error {
  public constructor() {
    super("Turn timed out");
    this.name = "CodexTurnTimeoutError";
  }
}

/** One room's Codex engine: the adapter's options, bound to that room's workspace. */
export interface CodexRoomAgentOptions extends CodexAdapterOptions {
  roomId: string;
  config: CodexAdapterConfig & { cwd: string };
}

export class CodexRoomAgent extends SimpleAdapter<HistoryProvider, TurnTools> {
  protected readonly provider = "codex";
  private readonly roomId: string;
  private readonly cwd: string;

  private readonly baseConfig: CodexAdapterConfig;
  private readonly roomConfigOverrides = new Map<string, Partial<CodexAdapterConfig>>();
  private readonly customTools: CustomToolDef[];
  private readonly customToolIndex: Map<string, CustomToolDef>;
  private readonly includeMemoryTools: boolean;
  private readonly factoryOverride?: CodexFactory;
  private readonly logger: Logger;
  private readonly debugEnabled: boolean;
  private client: CodexClientLike | null = null;
  private clientPromise: Promise<CodexClientLike> | null = null;
  private lastInitFailure = 0;
  // Set once the room retires, so a turn still in flight cannot start, or
  // keep, an app-server nobody will stop.
  private stopped = false;
  private readonly roomThreadIds = new Map<string, string>();
  private readonly roomThreadInitPromises = new Map<string, Promise<string>>();
  private readonly needsHistoryInjection = new Set<string>();
  private systemPrompt: string | null = null;

  public constructor(options: CodexRoomAgentOptions) {
    super();
    this.roomId = options.roomId;
    this.cwd = options.config.cwd;
    this.baseConfig = {
      approvalPolicy: "never",
      sandboxMode: "workspace-write",
      networkAccessEnabled: false,
      webSearchMode: "disabled",
      maxHistoryMessages: 50,
      enableLocalCommands: true,
      includeBaseInstructions: true,
      experimentalApi: true,
      fallbackSendAgentText: true,
      clientName: "band_codex_adapter",
      clientTitle: "Band Codex Adapter",
      clientVersion: "0.1.0",
      turnTimeoutMs: 180_000,
      ...options.config,
    };
    this.customTools = options.customTools ?? [];
    this.customToolIndex = buildCustomToolIndex(this.customTools);
    this.includeMemoryTools = options.includeMemoryTools ?? false;
    this.factoryOverride = options.factory;
    this.logger = resolveLogger(options.logger);
    this.debugEnabled = options.config.debug ?? false;
  }

  public override async onStarted(agentName: string, agentDescription: string): Promise<void> {
    await super.onStarted(agentName, agentDescription);
    this.ensureSystemPrompt();
  }

  public async onMessage(
    message: PlatformMessage,
    tools: TurnTools,
    history: HistoryProvider,
    participantsMessage: string | null,
    contactsMessage: string | null,
    context: { isSessionBootstrap: boolean; roomId: string },
  ): Promise<void> {
    this.debug("codex_adapter.on_message.start", {
      roomId: context.roomId,
      isSessionBootstrap: context.isSessionBootstrap,
      metadataSessionId: message.metadata?.linear_session_id ?? null,
      metadataIssueId: message.metadata?.linear_issue_id ?? null,
    });
    this.ensureSystemPrompt();

    const config = this.getConfig(context.roomId);
    if (config.enableLocalCommands) {
      const command = extractLocalCommand(message.content);
      if (command) {
        const handled = await this.handleLocalCommand({
          tools,
          message,
          roomId: context.roomId,
          history,
          command: command.command,
          args: command.args,
        });
        if (handled) {
          tools.turn.settle();
          return;
        }
      }
    }

    const { client, threadId } = await this.ensureClientAndThread(context, tools, history, message, config);
    this.debug("codex_adapter.thread.ready", {
      roomId: context.roomId,
      threadId,
    });

    const input = this.buildTurnInput({
      message,
      participantsMessage,
      contactsMessage,
      history,
      roomId: context.roomId,
      maxHistoryMessages: config.maxHistoryMessages ?? 50,
    });

    const turnParams: TurnStartParams = {
      threadId,
      input,
      model: config.model ?? null,
      approvalPolicy: config.approvalPolicy ?? null,
      cwd: config.cwd ?? null,
      effort: config.reasoningEffort ?? null,
      summary: config.reasoningSummary ?? null,
    };
    const toolNames = this.buildDynamicTools(tools).map((tool) => tool.name);

    this.debug("codex_adapter.turn.start", {
      roomId: context.roomId,
      threadId,
      toolNames,
    });
    const turnStarted = await this.startTurn(client, turnParams, tools, context.roomId);
    this.debug("codex_adapter.turn.started", {
      roomId: context.roomId,
      threadId,
      turnId: turnStarted.turn.id,
    });

    const turnId = turnStarted.turn.id;
    const { finalText, turnStatus, turnError, reportedFailureInLoop } = await withNativeActivity(
      tools,
      new Set(),
      (native) => this.runEventLoop(client, threadId, turnId, tools, config, context.roomId, native),
    );

    await this.emitTurnOutcome({
      tools,
      message,
      roomId: context.roomId,
      threadId,
      turnId,
      turnStatus,
      turnError,
      finalText,
      reportedFailureInLoop,
      fallbackSendAgentText: config.fallbackSendAgentText ?? true,
    });
    this.debug("codex_adapter.turn.completed", {
      roomId: context.roomId,
      threadId,
      turnId,
      turnStatus,
      turnError,
    });
  }

  private async ensureClientAndThread(
    context: { isSessionBootstrap: boolean; roomId: string },
    tools: TurnTools,
    history: HistoryProvider,
    message: PlatformMessage,
    config: CodexAdapterConfig,
  ): Promise<{ client: CodexClientLike; threadId: string }> {
    let client: CodexClientLike | null = null;
    try {
      this.debug("codex_adapter.client.ensure.start", { roomId: context.roomId });
      client = await this.ensureClient();
      this.debug("codex_adapter.client.ensure.done", { roomId: context.roomId });
      const threadId = await this.getOrCreateThread(
        client,
        context.roomId,
        tools,
        history,
        context.isSessionBootstrap,
        message.metadata?.linear_reset_room_session !== true,
        config,
      );
      return { client, threadId };
    } catch (error) {
      await this.evictOnTransportFailure(error, client);
      return reportTurnFailure(tools, agentFailure(this.provider, asErrorMessage(error)), this.logger, { roomId: context.roomId });
    }
  }

  // A provider call like any other, and deliberately not folded into
  // ensureClientAndThread's catch: a bad model id or revoked auth reaching
  // the queue as a bare error must fail only this turn, not stop every room.
  private async startTurn(
    client: CodexClientLike,
    turnParams: TurnStartParams,
    tools: TurnTools,
    roomId: string,
  ): Promise<TurnStartResponse> {
    const logContext = { roomId, threadId: turnParams.threadId };
    let turnStarted: TurnStartResponse | null;
    try {
      turnStarted = parseTurnStartResponse(await client.request<unknown>(
        "turn/start",
        toRpcParams(turnParams),
      ));
    } catch (error) {
      await this.evictOnTransportFailure(error, client);
      return reportTurnFailure(tools, agentFailure(this.provider, asErrorMessage(error)), this.logger, logContext);
    }
    if (!turnStarted) {
      return reportTurnFailure(tools, agentFailure(this.provider, "Codex returned an invalid turn/start payload."), this.logger, logContext);
    }
    return turnStarted;
  }

  private async runEventLoop(
    client: CodexClientLike,
    threadId: string,
    turnId: string,
    tools: TurnTools,
    config: CodexAdapterConfig,
    roomId: string,
    native: NativeActivity,
  ): Promise<{
    finalText: string;
    turnStatus: TurnStatus;
    turnError: string;
    reportedFailureInLoop: boolean;
  }> {
    let finalText = "";
    let turnStatus: TurnStatus = "failed";
    let turnError = "";
    let reportedFailureInLoop = false;

    while (true) {
      let event: CodexRpcEvent;
      try {
        // Adapter-owned timeout around an unbounded recv: failAll()/pipe death
        // reject the waiter with the real transport error, which must not be
        // classified as a turn timeout.
        event = await withTimeout(
          client.recvEvent(),
          config.turnTimeoutMs ?? Infinity,
          () => new CodexTurnTimeoutError(),
        );
      } catch (error) {
        rethrowIfRecoverableTurnFailure(error);
        if (error instanceof CodexTurnTimeoutError) {
          if (turnId) {
            // A server wedged enough to blow the turn timeout can leave this
            // interrupt request pending too, and awaiting it would block the
            // very cleanup and failure report this timeout exists to produce.
            // See `abandon`.
            abandon(
              () => {
                const interrupt: TurnInterruptParams = { threadId, turnId };
                // Bounded so a peer that never answers doesn't leak this
                // request's entry in the client's pending-request map for the
                // rest of the connection's lifetime — see `request`'s timeoutMs.
                return client.request("turn/interrupt", toRpcParams(interrupt), config.turnTimeoutMs);
              },
              (interruptError) => {
                this.logger.warn("codex_adapter.turn_interrupt_failed", {
                  threadId,
                  turnId,
                  error: interruptError,
                });
              },
            );
            // Untagged FIFO items cannot be attributed after abandonment, so a
            // later turn/start on this same client can have its deltas discarded
            // by a drain still waiting for the old `turn/completed`. Evict the
            // identity-matched client instead: the next turn mints a fresh
            // process and thread (history is reinjected via needsHistoryInjection).
            this.abandonClient(client);
          }
          turnStatus = "interrupted";
          turnError = "Turn timed out";
          break;
        }
        this.abandonClient(client);
        native.endAll();
        return reportTurnFailure(
          tools,
          agentFailure(this.provider, asErrorMessage(error)),
          this.logger,
          { roomId, threadId, turnId },
        );
      }

      if (event.kind === "request") {
        try {
          await this.handleServerRequest({
            client,
            tools,
            roomId,
            threadId,
            turnId,
            event,
            enableExecutionReporting: config.enableExecutionReporting ?? false,
          });
        } catch (error) {
          rethrowIfRecoverableTurnFailure(error);
          await this.evictOnTransportFailure(error, client);
          native.endAll();
          return reportTurnFailure(
            tools,
            agentFailure(this.provider, asErrorMessage(error)),
            this.logger,
            { roomId, threadId, turnId },
          );
        }
        continue;
      }

      if (event.method === "transport/closed") {
        turnStatus = "failed";
        turnError = "Codex transport closed unexpectedly";
        this.abandonClient(client);
        break;
      }

      const params = asOptionalRecord(event.params) ?? {};

      if (event.method === "item/started") {
        const item = parseThreadItem(params.item);
        if (item && typeof item.id === "string") {
          if (isToolLikeItem(item)) native.tool(item.id, toolItemName(item));
          else if (item.type === "contextCompaction") native.memory(item.id);
        }
        continue;
      }

      if (event.method === "error") {
        const error = asOptionalRecord(params.error) ?? {};
        const errorMessage = asNonEmptyString(error.message) ?? "Unknown Codex error";
        if (params.willRetry === true) {
          this.logger.warn("codex_adapter.retryable_error", { error: errorMessage, roomId });
        } else {
          native.endAll();
          await safeSendFailure(
            tools,
            agentFailure(this.provider, errorMessage, asString(error.code), error),
            this.logger,
            { roomId },
          );
          reportedFailureInLoop = true;
        }
        continue;
      }

      if (event.method === "item/agentMessage/delta") {
        const delta = asNonEmptyString(params.delta);
        if (delta) {
          finalText += delta;
        }
        continue;
      }

      if (event.method === "item/completed") {
        const item = parseThreadItem(params.item);
        if (!item) {
          continue;
        }
        if (typeof item.id === "string") native.end(item.id);

        if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
          finalText = item.text;
          continue;
        }

        await this.emitItemCompletedEvents(tools, item, {
          roomId,
          threadId,
          turnId,
          enableExecutionReporting: config.enableExecutionReporting ?? false,
          emitThoughtEvents: config.emitThoughtEvents ?? false,
        });
        continue;
      }

      if (event.method === "turn/completed") {
        const turn = parseTurnRef(params.turn);
        if (!turn) {
          this.logger.warn("codex_adapter.invalid_turn_completed_payload", {
            roomId,
            threadId,
            turnId,
          });
          continue;
        }
        const eventTurnId = asNonEmptyString(turn.id);
        if (eventTurnId && eventTurnId !== turnId) {
          continue;
        }

        turnStatus = turn.status;
        turnError = this.extractTurnError(turn.error);
        break;
      }
    }

    return { finalText, turnStatus, turnError, reportedFailureInLoop };
  }

  public override async onCleanup(roomId: string): Promise<void> {
    this.roomThreadIds.delete(roomId);
    this.roomThreadInitPromises.delete(roomId);
    this.roomConfigOverrides.delete(roomId);
    this.needsHistoryInjection.delete(roomId);
  }

  public async onRuntimeStop(): Promise<void> {
    this.stopped = true;
    await this.resetClient();
  }

  private getConfig(roomId: string): CodexAdapterConfig {
    const overrides = this.roomConfigOverrides.get(roomId);
    return overrides ? { ...this.baseConfig, ...overrides } : this.baseConfig;
  }

  private ensureSystemPrompt(): void {
    if (this.systemPrompt !== null) {
      return;
    }

    const systemPromptOverride = this.baseConfig.systemPrompt?.trim() ?? "";
    if (systemPromptOverride.length > 0) {
      this.systemPrompt = withMemoryGuidance(systemPromptOverride, this.includeMemoryTools);
      return;
    }

    const customSection = this.baseConfig.customSection?.trim() ?? "";
    const prompt = withMemoryGuidance(
      renderSystemPrompt({
        agentName: this.agentName,
        agentDescription: this.agentDescription,
        customSection,
        includeBaseInstructions: this.baseConfig.includeBaseInstructions ?? true,
      }).trim(),
      this.includeMemoryTools,
    );

    this.systemPrompt = prompt.length > 0 ? prompt : null;
  }

  private async ensureClient(): Promise<CodexClientLike> {
    if (this.stopped) {
      throw new Error(ROOM_STOPPED_ERROR);
    }
    if (this.client) {
      return this.client;
    }

    if (this.clientPromise) {
      return await this.clientPromise;
    }

    const cooldownMs = 2_000;
    const elapsed = Date.now() - this.lastInitFailure;
    if (this.lastInitFailure > 0 && elapsed < cooldownMs) {
      throw new Error(
        `Codex client init failed recently (${elapsed}ms ago). Retrying after ${cooldownMs}ms cooldown.`,
      );
    }

    this.clientPromise = (async (): Promise<CodexClientLike> => {
      try {
        const factory = this.factoryOverride ?? loadCodexFactory(this.baseConfig, this.logger);
        const client = await factory({ roomId: this.roomId, cwd: this.cwd });
        await client.connect();
        await client.initialize({
          clientInfo: {
            name: this.baseConfig.clientName ?? "band_codex_adapter",
            title: this.baseConfig.clientTitle ?? "Band Codex Adapter",
            version: this.baseConfig.clientVersion ?? "0.1.0",
          },
          capabilities: {
            experimentalApi: this.baseConfig.experimentalApi ?? true,
          },
        });
        // Stopped mid-start: the reset already ran, so close this one here.
        if (this.stopped) {
          await client.close();
          throw new Error(ROOM_STOPPED_ERROR);
        }
        this.client = client;
        return client;
      } catch (error) {
        this.lastInitFailure = Date.now();
        this.client = null;
        this.logger.error("Codex client initialization failed", {
          error,
        });
        throw error;
      } finally {
        this.clientPromise = null;
      }
    })();

    return await this.clientPromise;
  }

  private takeClientForReset(expectedClient?: CodexClientLike): CodexClientLike | null {
    const client = this.client;
    if (expectedClient && client !== expectedClient) {
      return null;
    }

    this.client = null;
    this.clientPromise = null;
    for (const roomId of [
      ...this.roomThreadIds.keys(),
      ...this.roomThreadInitPromises.keys(),
    ]) {
      this.needsHistoryInjection.add(roomId);
    }
    this.roomThreadIds.clear();
    this.roomThreadInitPromises.clear();
    return client;
  }

  // Runtime stop still awaits process exit. Failure/timeout paths must not:
  // production `close()` waits up to 1.5s before SIGKILL, so a wedged child
  // would hold the failure report and retry hostage.
  private async resetClient(expectedClient?: CodexClientLike): Promise<void> {
    const client = this.takeClientForReset(expectedClient);
    if (!client) {
      return;
    }
    try {
      await client.close();
    } catch (error) {
      this.logger.warn("codex_adapter.client_close_failed", {
        error,
      });
    }
  }

  private abandonClient(expectedClient?: CodexClientLike): void {
    const client = this.takeClientForReset(expectedClient);
    if (!client) {
      return;
    }
    abandon(
      () => client.close(),
      (error) => {
        this.logger.warn("codex_adapter.client_close_failed", { error });
      },
    );
  }

  // `CodexJsonRpcError` is a real answer from a live app-server — only this
  // specific request was rejected (bad model id, revoked auth, ...), so the
  // client is still healthy and every other room's turn can keep using it.
  // Anything else — the transport closing mid-request, a write failing on a
  // dead pipe, `request`'s own timeout — means this client can no longer be
  // trusted for any future call, and must not be handed to the next turn by
  // `ensureClient()`. `runEventLoop`'s own `transport/closed` handling only
  // catches this once a turn reaches the event loop at all; a closure that
  // instead rejects `getOrCreateThread`'s or `startTurn`'s RPC first (before
  // any turn gets that far) would otherwise never evict the closed client.
  private async evictOnTransportFailure(
    error: unknown,
    failedClient: CodexClientLike | null,
  ): Promise<void> {
    if (failedClient && !(error instanceof CodexJsonRpcError)) {
      this.abandonClient(failedClient);
    }
  }

  private debug(message: string, context: Record<string, unknown>): void {
    if (!this.debugEnabled) {
      return;
    }
    this.logger.info(message, context);
  }

  private async getOrCreateThread(
    client: CodexClientLike,
    roomId: string,
    tools: TurnTools,
    history: HistoryProvider,
    isSessionBootstrap: boolean,
    allowHistoryThreadResume: boolean,
    config: CodexAdapterConfig,
  ): Promise<string> {
    const existing = this.roomThreadIds.get(roomId);
    if (existing) {
      return existing;
    }

    const pending = this.roomThreadInitPromises.get(roomId);
    if (pending) {
      return await pending;
    }

    const initPromise = (async (): Promise<string> => {
      const resumeThreadId = isSessionBootstrap && allowHistoryThreadResume
        ? extractThreadIdFromHistory(history.raw)
        : null;

      if (resumeThreadId) {
        try {
          const resumed = parseThreadResponse(await client.request<unknown>(
            "thread/resume",
            toRpcParams(this.buildThreadResumeParams(resumeThreadId, config)),
          ));
          if (!resumed) {
            throw new Error("Codex returned an invalid thread/resume payload");
          }
          const threadId = resumed.thread.id;
          this.assertCurrentClient(client);
          this.roomThreadIds.set(roomId, threadId);
          await this.sendThreadMappingEvent(tools, roomId, threadId, "resumed");
          this.assertCurrentClient(client);
          return threadId;
        } catch (error) {
          if (this.client !== client) {
            throw error;
          }
          this.logger.warn("codex_adapter.thread_resume_failed", {
            roomId,
            threadId: resumeThreadId,
            error,
          });
          this.needsHistoryInjection.add(roomId);
        }
      }

      if (isSessionBootstrap && allowHistoryThreadResume && !resumeThreadId) {
        this.needsHistoryInjection.add(roomId);
      }

      const started = parseThreadResponse(await client.request<unknown>(
        "thread/start",
        toRpcParams(this.buildThreadStartParams(tools, config)),
      ));
      if (!started) {
        throw new Error("Codex returned an invalid thread/start payload");
      }
      const threadId = started.thread.id;
      this.assertCurrentClient(client);
      this.roomThreadIds.set(roomId, threadId);
      await this.sendThreadMappingEvent(tools, roomId, threadId, "mapped");
      this.assertCurrentClient(client);
      return threadId;
    })();

    this.roomThreadInitPromises.set(roomId, initPromise);
    try {
      return await initPromise;
    } finally {
      if (this.roomThreadInitPromises.get(roomId) === initPromise) {
        this.roomThreadInitPromises.delete(roomId);
      }
    }
  }

  private assertCurrentClient(client: CodexClientLike): void {
    if (this.client !== client) {
      throw new Error("Codex client was replaced during thread initialization.");
    }
  }

  private buildThreadStartParams(
    tools: TurnTools,
    config: CodexAdapterConfig,
  ) {
    return {
      model: config.model ?? null,
      cwd: config.cwd ?? null,
      approvalPolicy: config.approvalPolicy ?? null,
      sandbox: config.sandboxMode ?? null,
      config: this.buildThreadConfigOverrides(config),
      developerInstructions: this.systemPrompt,
      dynamicTools: this.buildDynamicTools(tools),
      experimentalRawEvents: false,
      persistExtendedHistory: true,
    };
  }

  private buildThreadResumeParams(
    threadId: string,
    config: CodexAdapterConfig,
  ) {
    return {
      threadId,
      model: config.model ?? null,
      cwd: config.cwd ?? null,
      approvalPolicy: config.approvalPolicy ?? null,
      sandbox: config.sandboxMode ?? null,
      config: this.buildThreadConfigOverrides(config),
      developerInstructions: this.systemPrompt,
      persistExtendedHistory: true,
    };
  }

  private buildThreadConfigOverrides(config: CodexAdapterConfig): Record<string, unknown> | null {
    const overrides: Record<string, unknown> = {};

    if (config.skipGitRepoCheck !== undefined) {
      overrides.skip_git_repo_check = config.skipGitRepoCheck;
    }

    if (config.webSearchMode) {
      overrides.web_search = config.webSearchMode;
    }

    if (config.networkAccessEnabled !== undefined && config.sandboxMode === "workspace-write") {
      overrides.sandbox_workspace_write = {
        network_access: config.networkAccessEnabled,
      };
    }

    return Object.keys(overrides).length > 0 ? overrides : null;
  }

  private buildDynamicTools(tools: TurnTools): Array<{ name: string; description: string; inputSchema: unknown }> {
    const specs: Array<{ name: string; description: string; inputSchema: unknown }> = [];
    const seen = new Set<string>();
    const schemas = [
      ...tools.getOpenAIToolSchemas({ includeMemory: this.includeMemoryTools }),
      ...this.customTools.map((tool) => customToolToOpenAISchema(tool)),
    ];

    for (const schema of schemas) {
      const record = asRecord(schema);
      const functionSchema = asRecord(record.function);
      const name = asNonEmptyString(functionSchema.name);
      if (!name || seen.has(name)) {
        continue;
      }

      specs.push({
        name,
        description: asNonEmptyString(functionSchema.description) ?? "",
        inputSchema: functionSchema.parameters ?? {
          type: "object",
          properties: {},
        },
      });
      seen.add(name);
    }

    return specs;
  }

  private buildTurnInput(input: {
    message: PlatformMessage;
    participantsMessage: string | null;
    contactsMessage: string | null;
    history: HistoryProvider;
    roomId: string;
    maxHistoryMessages: number;
  }): Array<{ type: "text"; text: string }> {
    const items: Array<{ type: "text"; text: string }> = [];

    if (this.needsHistoryInjection.has(input.roomId)) {
      this.needsHistoryInjection.delete(input.roomId);
      const context = this.formatHistoryContext(input.history.raw, input.maxHistoryMessages);
      if (context) {
        items.push({ type: "text", text: context });
      }
    }

    for (const part of systemUpdateParts(input.participantsMessage, input.contactsMessage)) {
      items.push({ type: "text", text: part });
    }

    items.push({
      type: "text",
      text: `[${input.message.senderName ?? input.message.senderType}]: ${input.message.content}`,
    });

    return items;
  }

  private formatHistoryContext(
    raw: Array<Record<string, unknown>>,
    maxHistoryMessages: number,
  ): string | null {
    const lines: string[] = [];
    for (const entry of raw) {
      const messageType = String(entry.message_type ?? "");
      if (!["text", "message"].includes(messageType)) {
        continue;
      }

      const content = asNonEmptyString(entry.content);
      if (!content) {
        continue;
      }

      const sender = asNonEmptyString(entry.sender_name)
        ?? asNonEmptyString(entry.sender_type)
        ?? "Unknown";
      lines.push(`[${sender}]: ${content}`);
    }

    if (lines.length === 0) {
      return null;
    }

    const truncated = takeLast(lines, maxHistoryMessages);
    return [
      "[Conversation History]",
      "The following is the conversation history from a previous session. Use it to maintain continuity.",
      ...truncated,
    ].join("\n");
  }

  private async sendThreadMappingEvent(
    tools: TurnTools,
    roomId: string,
    threadId: string,
    status: "mapped" | "resumed",
  ): Promise<void> {
    await this.safeSendEvent(
      tools,
      `Codex thread status: ${status}`,
      "task",
      {
        codex_room_id: roomId,
        codex_thread_id: threadId,
        codex_created_at: new Date().toISOString(),
        codex_status: status,
      },
    );
  }

  private async handleServerRequest(input: {
    client: CodexClientLike;
    tools: TurnTools;
    roomId: string;
    threadId: string;
    turnId: string;
    event: CodexRpcEvent & { kind: "request" };
    enableExecutionReporting: boolean;
  }): Promise<void> {
    const { client, tools, event } = input;
    const requestParams = asOptionalRecord(event.params);
    if (requestParams?.threadId !== input.threadId || requestParams?.turnId !== input.turnId) {
      // Best-effort: a failed refuse must not take down the active turn via the
      // runEventLoop request catch (reportTurnFailure) — the stale call is already skipped.
      try {
        await client.respondError(event.id, -32602, "Server request does not belong to the active turn");
      } catch (error) {
        this.logger.warn("codex_adapter.stale_server_request_reply_failed", {
          roomId: input.roomId,
          threadId: input.threadId,
          turnId: input.turnId,
          requestThreadId: requestParams?.threadId,
          requestTurnId: requestParams?.turnId,
          requestId: event.id,
          error,
        });
      }
      return;
    }

    if (event.method === "item/tool/call") {
      const params = parseDynamicToolCallParams(event.params);
      if (!params) {
        await client.respondError(event.id, -32602, "Invalid params for item/tool/call");
        return;
      }
      const toolName = params.tool;
      const callId = params.callId;
      const arguments_ = params.arguments;
      const shouldReport = input.enableExecutionReporting && !SILENT_REPORTING_TOOLS.has(toolName);

      if (shouldReport) {
        await this.safeSendEvent(tools, JSON.stringify({
          name: toolName,
          args: arguments_,
          tool_call_id: callId,
        }), "tool_call");
      }

      try {
        const customTool = findCustomToolInIndex(this.customToolIndex, toolName);
        let output: unknown;
        if (customTool) {
          try {
            output = await executeCustomTool(customTool, arguments_, tools.turn, tools);
          } catch (error) {
            output = normalizeCustomToolError(toolName, error);
          }
        } else {
          output = await tools.executeToolCall(toolName, arguments_);
        }

        const isError = isCodexToolOutputError(output);
        const responseText = renderCodexToolOutput(output);

        await client.respond(event.id, {
          contentItems: [
            {
              type: "inputText",
              text: responseText,
            },
          ],
          success: !isError,
        });

        if (shouldReport) {
          await this.safeSendEvent(tools, JSON.stringify({
            name: toolName,
            output,
            tool_call_id: callId,
          }), "tool_result");
        }

        return;
      } catch (error) {
        const output = {
          ok: false,
          errorType: "ToolExecutionUnhandledError",
          message: asErrorMessage(error),
          toolName,
        };
        const errorText = renderCodexToolOutput(output);
        await client.respond(event.id, {
          contentItems: [
            {
              type: "inputText",
              text: errorText,
            },
          ],
          success: false,
        });

        if (shouldReport) {
          await this.safeSendEvent(tools, JSON.stringify({
            name: toolName,
            output,
            tool_call_id: callId,
          }), "tool_result");
        }

        return;
      }
    }

    if (event.method === "item/commandExecution/requestApproval") {
      await client.respond(event.id, { decision: "decline" });
      return;
    }

    if (event.method === "item/fileChange/requestApproval") {
      await client.respond(event.id, { decision: "decline" });
      return;
    }

    await client.respondError(event.id, -32601, `Unhandled server request: ${event.method}`);
  }

  private async emitItemCompletedEvents(
    tools: TurnTools,
    item: ThreadItem,
    options: {
      roomId: string;
      threadId: string;
      turnId: string;
      enableExecutionReporting: boolean;
      emitThoughtEvents: boolean;
    },
  ): Promise<void> {
    const metadata = {
      codex_room_id: options.roomId,
      codex_thread_id: options.threadId,
      codex_turn_id: options.turnId,
    };

    if (options.enableExecutionReporting && isToolLikeItem(item)) {
      const [name, args, output] = this.extractToolItem(item);
      await this.safeSendEvent(tools, JSON.stringify({
        name,
        args,
        tool_call_id: item.id ?? null,
      }), "tool_call", metadata);
      await this.safeSendEvent(tools, JSON.stringify({
        name,
        output,
        tool_call_id: item.id ?? null,
      }), "tool_result", metadata);
      return;
    }

    if (options.emitThoughtEvents && isThoughtLikeItem(item)) {
      const thoughtText = this.extractThoughtText(item);
      if (thoughtText) {
        await this.safeSendEvent(tools, thoughtText, "thought", metadata);
      }
    }
  }

  private extractToolItem(item: ToolLikeItem): [string, Record<string, unknown>, string] {
    const name = toolItemName(item);
    if (item.type === "commandExecution") {
      const args = {
        command: item.command,
        cwd: item.cwd,
      };
      const outputParts: string[] = [];
      if (item.aggregatedOutput) {
        outputParts.push(item.aggregatedOutput);
      }
      if (item.exitCode !== null) {
        outputParts.push(`exit_code=${item.exitCode}`);
      }
      return [name, args, outputParts.join("\n") || item.status];
    }

    if (item.type === "fileChange") {
      return [
        name,
        { files: item.changes.map((change) => change.path) },
        item.status,
      ];
    }

    if (item.type === "mcpToolCall") {
      const args = asOptionalRecord(item.arguments) ?? {};
      const output = item.result ?? item.error ?? "completed";
      return [name, args, toWireString(output)];
    }

    if (item.type === "webSearch") {
      return [name, { query: item.query }, toWireString(item.action ?? "completed")];
    }

    if (item.type === "imageView") {
      return [name, { path: item.path }, "viewed"];
    }

    return [
      name,
      {
        ...(item.prompt ? { prompt: item.prompt } : {}),
        ...(item.agents ? { agents: item.agents } : {}),
      },
      toWireString(item.result ?? "completed"),
    ];
  }

  private extractThoughtText(item: ThoughtLikeItem): string | null {
    if (item.type === "reasoning") {
      const summary = item.summary
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
        .join("\n");
      if (summary) {
        return summary;
      }

      const content = item.content
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
        .join("\n");
      return content || null;
    }

    if (item.type === "plan") {
      return item.text || "(plan)";
    }

    if (item.type === "contextCompaction") {
      return "Context compaction performed";
    }

    return item.text ?? item.review ?? `Review mode: ${item.type}`;
  }

  private async emitTurnOutcome(input: {
    tools: TurnTools;
    message: PlatformMessage;
    roomId: string;
    threadId: string;
    turnId: string;
    turnStatus: TurnStatus;
    turnError: string;
    finalText: string;
    reportedFailureInLoop: boolean;
    fallbackSendAgentText: boolean;
  }): Promise<void> {
    const mention = this.currentMention(input.message);

    if (input.turnStatus === "completed") {
      if (input.fallbackSendAgentText) {
        await relayReply(input.tools, input.finalText.trim(), mention);
      }
      return;
    }

    // These two paths are the only ones in any adapter that told the requester
    // their turn had failed *in the message stream, with a mention*. Mentions
    // ride on messages alone — the event endpoint accepts none — so the reply
    // stays exactly as it was and the structured failure is posted alongside
    // it, rather than in place of it. `safeSendFailure` cannot throw, so the
    // machine-readable record lands even when the reply after it does not.
    if (input.turnStatus === "interrupted") {
      const interrupted = "I stopped before completing this request.";
      const failure = agentFailure(this.provider, input.turnError || interrupted, FAILURE_CODE_TIMEOUT);
      return this.reportAndDeliverTurnFailure(input.tools, failure, input.roomId, interrupted, mention, input.reportedFailureInLoop);
    }

    const errorText = input.turnError
      ? `I couldn't complete this request (${input.turnStatus}): ${input.turnError}`
      : `I couldn't complete this request (${input.turnStatus}).`;
    const failure = agentFailure(this.provider, errorText, input.turnStatus);
    return this.reportAndDeliverTurnFailure(input.tools, failure, input.roomId, errorText, mention, input.reportedFailureInLoop);
  }

  // Shared by every non-"completed" branch of `emitTurnOutcome`: report the
  // failure (unless a mid-loop `error` event already reported this same
  // incident), reply with the mentioned, human-readable text alongside it —
  // `safeSendFailure` cannot throw, so the machine-readable record lands even
  // when the reply after it does not — then throw so PlatformRuntime marks
  // the turn failed instead of "processed".
  private async reportAndDeliverTurnFailure(
    tools: TurnTools,
    failure: AgentFailure,
    roomId: string,
    replyText: string,
    mention: MentionInput,
    reportedFailureInLoop: boolean,
  ): Promise<never> {
    const failureReport = reportedFailureInLoop
      ? Promise.resolve()
      : safeSendFailure(tools, failure, this.logger, { roomId });
    await Promise.all([failureReport, deliverNotice(tools, replyText, mention)]);
    throw new ProviderTurnFailedError(failure);
  }

  private extractTurnError(error: TurnErrorInfo | null | undefined): string {
    if (!error) {
      return "";
    }

    if (typeof error.additionalDetails === "string" && error.additionalDetails.trim()) {
      return `${error.message}: ${error.additionalDetails}`;
    }

    return error.message;
  }

  private currentMention(message: PlatformMessage): MentionInput {
    return [{ id: message.senderId, handle: message.senderName ?? undefined }];
  }

  private async handleLocalCommand(input: {
    tools: TurnTools;
    message: PlatformMessage;
    history: HistoryProvider;
    roomId: string;
    command: string;
    args: string;
  }): Promise<boolean> {
    const mention = this.currentMention(input.message);

    switch (input.command) {
      case "help":
        await this.handleHelpCommand(input.tools, mention);
        return true;
      case "status":
        await this.handleStatusCommand(input.tools, input.roomId, input.history, mention);
        return true;
      case "model":
      case "models":
        await this.handleModelCommand(input.tools, input.roomId, input.args, mention);
        return true;
      case "reasoning":
        await this.handleReasoningCommand(input.tools, input.roomId, input.args, mention);
        return true;
      default:
        return false;
    }
  }

  private async handleHelpCommand(tools: TurnTools, mention: MentionInput): Promise<void> {
    await deliverNotice(
      tools,
      "Codex commands: `/status`, `/model`, `/models`, `/model list`, `/models list`, `/model <id>`, `/reasoning [low|medium|high|xhigh]`, `/help`.",
      mention,
    );
  }

  private async handleStatusCommand(
    tools: TurnTools,
    roomId: string,
    history: HistoryProvider,
    mention: MentionInput,
  ): Promise<void> {
    const roomConfig = this.getConfig(roomId);
    const mappedThreadId = this.roomThreadIds.get(roomId) ?? extractThreadIdFromHistory(history.raw);
    await deliverNotice(
      tools,
      [
        "Codex status:",
        `- selected_model: ${roomConfig.model ?? "default"}`,
        `- room_id: ${roomId}`,
        `- thread_id: ${mappedThreadId ?? "not mapped"}`,
        `- approval_policy: ${String(roomConfig.approvalPolicy ?? "never")}`,
        `- sandbox_mode: ${roomConfig.sandboxMode ?? "workspace-write"}`,
        `- reasoning_effort: ${roomConfig.reasoningEffort ?? "default"}`,
      ].join("\n"),
      mention,
    );
  }

  private async handleModelCommand(
    tools: TurnTools,
    roomId: string,
    args: string,
    mention: MentionInput,
  ): Promise<void> {
    const arg = args.trim();
    if (!arg) {
      const roomConfig = this.getConfig(roomId);
      await deliverNotice(
        tools,
        `Current model: \`${roomConfig.model ?? "default"}\`. Use \`/model list\` or \`/model <id>\`.`,
        mention,
      );
      return;
    }

    if (arg === "list" || arg === "ls") {
      await this.handleModelListCommand(tools, roomId, mention);
      return;
    }

    const overrides = this.roomConfigOverrides.get(roomId) ?? {};
    overrides.model = arg;
    this.roomConfigOverrides.set(roomId, overrides);
    await deliverNotice(
      tools,
      `Model override set to \`${arg}\` for subsequent turns.`,
      mention,
    );
  }

  // The one local command that reaches Codex, and local commands run before
  // onMessage's failure catch — so it reports its own, or a `/model list`
  // against a downed app server stops every room.
  private async handleModelListCommand(tools: TurnTools, roomId: string, mention: MentionInput): Promise<void> {
    let response: unknown;
    let client: CodexClientLike | null = null;
    try {
      client = await this.ensureClient();
      response = await client.request<unknown>("model/list", {});
    } catch (error) {
      await this.evictOnTransportFailure(error, client);
      return reportTurnFailure(tools, agentFailure(this.provider, asErrorMessage(error)), this.logger, { roomId });
    }
    const result = parseModelListResponse(response);
    if (!result) {
      await deliverNotice(tools, "Received an invalid model list from Codex.", mention);
      return;
    }
    const visible = result.data.filter((entry) => !entry.hidden);
    if (visible.length === 0) {
      await deliverNotice(tools, "No visible models returned by Codex.", mention);
      return;
    }

    await deliverNotice(
      tools,
      [
        "Available models:",
        ...visible.map((entry) => `- \`${entry.id}\`${entry.isDefault ? " (default)" : ""}`),
      ].join("\n"),
      mention,
    );
  }

  private async handleReasoningCommand(
    tools: TurnTools,
    roomId: string,
    args: string,
    mention: MentionInput,
  ): Promise<void> {
    const effort = args.trim().toLowerCase();
    if (!effort) {
      const roomConfig = this.getConfig(roomId);
      await deliverNotice(
        tools,
        `Current reasoning effort: \`${roomConfig.reasoningEffort ?? "default"}\`. Use \`/reasoning ${CODEX_REASONING_EFFORTS.join("|")}\`.`,
        mention,
      );
      return;
    }

    if (!(CODEX_REASONING_EFFORTS as readonly string[]).includes(effort)) {
      await deliverNotice(
        tools,
        `Invalid reasoning effort \`${effort}\`. Valid values: ${CODEX_REASONING_EFFORTS.join(", ")}.`,
        mention,
      );
      return;
    }

    const overrides = this.roomConfigOverrides.get(roomId) ?? {};
    overrides.reasoningEffort = effort as CodexReasoningEffort;
    this.roomConfigOverrides.set(roomId, overrides);
    await deliverNotice(
      tools,
      `Reasoning effort set to \`${effort}\` for subsequent turns.`,
      mention,
    );
  }

  private async safeSendEvent(
    tools: TurnTools,
    content: string,
    messageType: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await tools.sendEvent(content, messageType, metadata);
    } catch (error) {
      this.logger.warn("codex_adapter.event_emit_failed", {
        messageType,
        content,
        metadata,
        error,
      });
    }
  }

}

function isToolLikeItem(item: ThreadItem): item is ToolLikeItem {
  return [
    "commandExecution",
    "fileChange",
    "mcpToolCall",
    "webSearch",
    "imageView",
    "collabAgentToolCall",
  ].includes(item.type);
}

/** The activity name of a tool item; it needs only the item's identity, so it is valid before the item completes. */
function toolItemName(item: ToolLikeItem): string {
  switch (item.type) {
    case "commandExecution": return "exec";
    case "fileChange": return "file_edit";
    case "mcpToolCall": return `mcp:${item.server}/${item.tool}`;
    case "webSearch": return "web_search";
    case "imageView": return "view_image";
    default: return `collab:${item.tool}`;
  }
}

function isThoughtLikeItem(item: ThreadItem): item is ThoughtLikeItem {
  return [
    "reasoning",
    "plan",
    "contextCompaction",
    "enteredReviewMode",
    "exitedReviewMode",
  ].includes(item.type);
}

function extractLocalCommand(
  content: string,
): { command: string; args: string } | null {
  const tokens = content.trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return null;
  }

  const commands = new Set([
    "help",
    "status",
    "model",
    "models",
    "reasoning",
  ]);

  const searchLimit = Math.min(tokens.length, 5);
  for (let index = 0; index < searchLimit; index += 1) {
    const token = tokens[index];
    if (!token?.startsWith("/") || token.length === 1) {
      continue;
    }

    const command = token.slice(1).toLowerCase();
    if (!commands.has(command)) {
      continue;
    }

    return {
      command,
      args: tokens.slice(index + 1).join(" ").trim(),
    };
  }

  return null;
}

function extractThreadIdFromHistory(
  raw: Array<Record<string, unknown>>,
): string | null {
  const metadata = findLatestTaskMetadata(
    raw,
    (entry) => typeof entry.codex_thread_id === "string" && entry.codex_thread_id.length > 0,
  );
  const threadId = metadata?.codex_thread_id;
  return typeof threadId === "string" && threadId.length > 0 ? threadId : null;
}

function loadCodexFactory(
  config: CodexAdapterConfig,
  logger: Logger,
): CodexFactory {
  return async ({ cwd }) => {
    if (config.codexCommand && config.codexCommand.length === 0) {
      throw new Error("Codex app-server command is empty");
    }

    return new CodexAppServerStdioClient({
      command: config.codexCommand,
      cwd,
      env: config.codexEnv,
      logger,
    });
  };
}

const TURN_STATUS_VALUES = new Set<TurnStatus>([
  "completed",
  "interrupted",
  "failed",
  "inProgress",
]);

function isCodexToolOutputError(value: unknown): boolean {
  return isToolExecutorError(value) || isStructuredToolFailure(value);
}

function renderCodexToolOutput(value: unknown): string {
  if (isToolExecutorError(value)) {
    return toLegacyToolExecutorErrorMessage(value) ?? value.message;
  }

  if (isStructuredToolFailure(value)) {
    return `Error: ${value.message}`;
  }

  return toWireString(value);
}

function normalizeCustomToolError(
  toolName: string,
  error: unknown,
): {
  ok: false;
  errorType: string;
  message: string;
  toolName: string;
} {
  if (error instanceof CustomToolValidationError || error instanceof CustomToolExecutionError) {
    return {
      ok: false,
      errorType: error.name,
      message: error.message,
      toolName: error.toolName,
    };
  }

  return {
    ok: false,
    errorType: "CustomToolUnknownError",
    message: asErrorMessage(error),
    toolName,
  };
}

function toRpcParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Codex RPC params must be an object");
  }
  return value as Record<string, unknown>;
}

function parseDynamicToolCallParams(
  value: unknown,
): {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
} | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const threadId = asNonEmptyString(record.threadId);
  const turnId = asNonEmptyString(record.turnId);
  const callId = asNonEmptyString(record.callId);
  const tool = asNonEmptyString(record.tool);
  if (!threadId || !turnId || !callId || !tool) {
    return null;
  }

  return {
    threadId,
    turnId,
    callId,
    tool,
    arguments: asOptionalRecord(record.arguments) ?? {},
  };
}

function parseThreadItem(value: unknown): ThreadItem | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const type = asNonEmptyString(record.type);
  if (!type) {
    return null;
  }
  const id = asNonEmptyString(record.id);
  return {
    ...record,
    type,
    ...(id ? { id } : {}),
  };
}

function parseTurnErrorInfo(value: unknown): TurnErrorInfo | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === "string") {
    const message = value.trim();
    if (!message) {
      return null;
    }
    return { message, additionalDetails: null };
  }

  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const message = asNonEmptyString(record.message);
  if (!message) {
    return null;
  }

  return {
    message,
    additionalDetails: asNonEmptyString(record.additionalDetails) ?? null,
  };
}

function parseTurnStatus(value: unknown): TurnStatus | null {
  if (typeof value !== "string") {
    return null;
  }
  return TURN_STATUS_VALUES.has(value as TurnStatus)
    ? (value as TurnStatus)
    : null;
}

function parseTurnRef(value: unknown): {
  id: string;
  status: TurnStatus;
  error: TurnErrorInfo | null;
} | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const id = asNonEmptyString(record.id);
  const status = parseTurnStatus(record.status);
  if (!id || !status) {
    return null;
  }

  return {
    id,
    status,
    error: parseTurnErrorInfo(record.error),
  };
}

function parseTurnStartResponse(value: unknown): TurnStartResponse | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const turn = parseTurnRef(record.turn);
  if (!turn) {
    return null;
  }
  return { turn };
}

function parseThreadResponse(value: unknown): ThreadStartResponse | ThreadResumeResponse | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const thread = asOptionalRecord(record.thread);
  if (!thread) {
    return null;
  }
  const threadId = asNonEmptyString(thread.id);
  const model = asNonEmptyString(record.model);
  if (!threadId || !model) {
    return null;
  }

  return {
    thread: { id: threadId },
    model,
  };
}

function parseModelListResponse(value: unknown): ModelListResponse | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  if (!Array.isArray(record.data)) {
    return null;
  }

  const data = record.data
    .map((entry) => {
      const item = asOptionalRecord(entry);
      if (!item) {
        return null;
      }
      const id = asNonEmptyString(item.id);
      if (!id) {
        return null;
      }
      return {
        id,
        displayName: asNonEmptyString(item.displayName) ?? id,
        description: asNonEmptyString(item.description) ?? "",
        hidden: item.hidden === true,
        isDefault: item.isDefault === true,
      };
    })
    .filter((entry): entry is ModelListResponse["data"][number] => entry !== null);

  return { data };
}
