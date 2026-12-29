import type { AgentFailure } from "@band-ai/band-sdk-core";

import { SimpleAdapter } from "../../core/simpleAdapter";
import { withNativeActivity, type NativeActivity } from "../../runtime/workingState";
import type { MentionInput } from "../../contracts/dtos";
import type { Logger } from "../../core/logger";
import { resolveLogger } from "../../core/logger";
import { rethrowIfRecoverableTurnFailure } from "../../core/errors";
import type { HistoryProvider, PlatformMessage } from "../../runtime/types";
import { renderSystemPrompt, withMemoryGuidance } from "../../runtime/prompts";
import { relayReply, type TurnTools } from "../../core/turn";
import { abandon } from "../shared/abandon";
import { withTimeout } from "../shared/withTimeout";
import { type CustomToolDef, buildCustomToolIndex } from "../../runtime/tools/customTools";
import { asErrorMessage, asNonEmptyString, asOptionalRecord, asString } from "../../core/coercion";
import { FAILURE_CODE_TIMEOUT, ProviderTurnFailedError, agentFailure, reportTurnFailure, safeSendFailure } from "../../core/providerFailure";
import { deliverNotice } from "../../core/deliveryFailedError";
import {
  CodexAppServerStdioClient,
  CodexJsonRpcError,
  type CodexClientLike,
  type CodexRpcEvent,
} from "./appServerClient";
import {
  extractTurnError,
  parseModelListResponse,
  parseThreadItem,
  parseThreadResponse,
  parseTurnRef,
  parseTurnStartResponse,
  toRpcParams,
} from "./appServerParsers";
import type {
  TurnInterruptParams,
  TurnStartParams,
  TurnStartResponse,
  TurnStatus,
} from "./appServerProtocol";
import { extractLocalCommand } from "./localCommands";
import {
  CODEX_REASONING_EFFORTS,
  type CodexAdapterConfig,
  type CodexAdapterOptions,
  type CodexFactory,
  type CodexReasoningEffort,
} from "./options";
import { emitItemCompletedEvents, safeSendEvent } from "./roomEvents";
import { handleServerRequest } from "./serverRequests";
import { dynamicToolSpecs, extractThreadIdFromHistory, threadResumeParams, threadStartParams, type DynamicToolSpecs } from "./thread";
import { isToolLikeItem, toolItemName } from "./threadItems";
import { buildTurnInput, historyBefore } from "./turnInput";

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
  // The runtime hands over the room's earlier history only on the bootstrap
  // turn, so it is kept until a turn delivers it, and for a replacement thread.
  private readonly bootstrapHistory = new Map<string, HistoryProvider["raw"]>();
  // The thread an earlier session left in that history, until a resume is tried.
  private readonly resumableThreadIds = new Map<string, string>();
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
    this.captureSessionStart(message, history, context);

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

    const { client, threadId } = await this.ensureClientAndThread(context.roomId, tools, config);
    this.debug("codex_adapter.thread.ready", {
      roomId: context.roomId,
      threadId,
    });

    const input = buildTurnInput({
      message,
      participantsMessage,
      contactsMessage,
      earlierHistory: this.needsHistoryInjection.has(context.roomId)
        ? historyBefore(message, history, this.bootstrapHistory.get(context.roomId) ?? [])
        : null,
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
    const toolNames = this.dynamicTools(tools).map((tool) => tool.name);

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

  // Runs before anything that can end the bootstrap turn early, such as a
  // local command or a client that fails to start.
  private captureSessionStart(
    message: PlatformMessage,
    history: HistoryProvider,
    { isSessionBootstrap, roomId }: { isSessionBootstrap: boolean; roomId: string },
  ): void {
    if (message.metadata?.linear_reset_room_session === true) {
      this.forgetSessionStart(roomId);
      return;
    }
    if (!isSessionBootstrap) {
      return;
    }

    this.bootstrapHistory.set(roomId, history.raw);
    if (this.roomThreadIds.has(roomId)) {
      return;
    }
    this.needsHistoryInjection.add(roomId);
    const threadId = extractThreadIdFromHistory(history.raw);
    if (threadId) {
      this.resumableThreadIds.set(roomId, threadId);
    }
  }

  private forgetSessionStart(roomId: string): void {
    this.needsHistoryInjection.delete(roomId);
    this.bootstrapHistory.delete(roomId);
    this.resumableThreadIds.delete(roomId);
  }

  private async ensureClientAndThread(
    roomId: string,
    tools: TurnTools,
    config: CodexAdapterConfig,
  ): Promise<{ client: CodexClientLike; threadId: string }> {
    let client: CodexClientLike | null = null;
    try {
      this.debug("codex_adapter.client.ensure.start", { roomId });
      client = await this.ensureClient();
      this.debug("codex_adapter.client.ensure.done", { roomId });
      const threadId = await this.getOrCreateThread(
        client,
        roomId,
        tools,
        config,
      );
      return { client, threadId };
    } catch (error) {
      await this.evictOnTransportFailure(error, client);
      return reportTurnFailure(tools, agentFailure(this.provider, asErrorMessage(error)), this.logger, { roomId });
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
      // Any answer but an error means Codex took the input, history included.
      this.needsHistoryInjection.delete(roomId);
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
          await handleServerRequest({
            client,
            tools,
            roomId,
            threadId,
            turnId,
            event,
            enableExecutionReporting: config.enableExecutionReporting ?? false,
            customToolIndex: this.customToolIndex,
            logger: this.logger,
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

        await emitItemCompletedEvents(tools, this.logger, item, {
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
        turnError = extractTurnError(turn.error);
        break;
      }
    }

    return { finalText, turnStatus, turnError, reportedFailureInLoop };
  }

  public override async onCleanup(roomId: string): Promise<void> {
    this.roomThreadIds.delete(roomId);
    this.roomThreadInitPromises.delete(roomId);
    this.roomConfigOverrides.delete(roomId);
    this.forgetSessionStart(roomId);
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
      const resumeThreadId = this.resumableThreadIds.get(roomId);
      if (resumeThreadId) {
        this.resumableThreadIds.delete(roomId);
        try {
          const resumed = parseThreadResponse(await client.request<unknown>(
            "thread/resume",
            toRpcParams(threadResumeParams(resumeThreadId, config, this.systemPrompt)),
          ));
          if (!resumed) {
            throw new Error("Codex returned an invalid thread/resume payload");
          }
          const threadId = resumed.thread.id;
          this.assertCurrentClient(client);
          this.roomThreadIds.set(roomId, threadId);
          this.needsHistoryInjection.delete(roomId);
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
        }
      }

      const started = parseThreadResponse(await client.request<unknown>(
        "thread/start",
        toRpcParams(threadStartParams(config, this.systemPrompt, this.dynamicTools(tools))),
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

  private dynamicTools(tools: TurnTools): DynamicToolSpecs[] {
    return dynamicToolSpecs(tools, this.customTools, this.includeMemoryTools);
  }

  private assertCurrentClient(client: CodexClientLike): void {
    if (this.client !== client) {
      throw new Error("Codex client was replaced during thread initialization.");
    }
  }

  private async sendThreadMappingEvent(
    tools: TurnTools,
    roomId: string,
    threadId: string,
    status: "mapped" | "resumed",
  ): Promise<void> {
    await safeSendEvent(
      tools,
      this.logger,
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

