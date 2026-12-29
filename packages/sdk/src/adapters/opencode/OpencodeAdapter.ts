import { suppressToolActivity, trackNativeActivity, type NativeActivity } from "../../runtime/turns/workingState";
import { opencodeMessageId } from "./messageId";
import { AgentFailure, isAuthorizedSender } from "@band-ai/band-sdk-core";
import { SimpleAdapter } from "../../core/simpleAdapter";
import type { MentionInput } from "../../contracts/dtos";
import type { Logger } from "../../core/logger";
import { resolveLogger } from "../../core/logger";
import { rethrowIfRecoverableTurnFailure, type RecoverableTurnError } from "../../core/errors";
import { Deadline } from "../../core/deadline";
import { delayUntilStopped } from "../../core/signals";
import { createDeferred } from "../../core/deferred";
import { renderSystemPrompt } from "../../runtime/prompts";
import type { PlatformMessage } from "../../runtime/types";
import type { CustomToolDef } from "../../runtime/tools/customTools";
import { buildCustomMcpRegistrations } from "../../mcp/customTools";
import {
  createBandMcpBackend,
  type BandMcpBackend,
} from "../../mcp/backends";
import type { McpToolRegistration } from "../../mcp/registrations";
import { MCP_SERVER_NAME } from "../../contracts/toolSchemas";
import { abandon } from "../shared/abandon";
import { senderAllowlist, type DecisionEntry, type DecisionRegistry, type Registration } from "../shared/decisions";
import { replyToSender } from "../shared/replyToSender";
import { roomContextLines } from "../shared/roomContext";
import { runUntilReleased } from "../shared/runUntilReleased";
import { asErrorMessage, asNestedMessage, asOptionalRecord, asString, toDisplayText, truncate } from "../../core/coercion";
import { DeliveryFailedError } from "../../core/deliveryFailedError";
import { relayReply, type TurnTools } from "../../core/turn";
import {
  FAILURE_CODE_TIMEOUT,
  ProviderTurnFailedError,
  agentFailure,
  reportTurnFailure,
  safeSendFailure,
} from "../../core/providerFailure";
import {
  type OpencodeSessionState,
  OpencodeHistoryConverter,
} from "../../converters/opencode";
import {
  HttpOpencodeClient,
  HttpStatusError,
  ManagedOpencodeClient,
  type OpencodeClientLike,
} from "./client";
import { OPENCODE_DECISION_MESSAGES, formatQuestionPrompt } from "./messages";
import {
  ASK_KIND,
  declinedAnswers,
  REJECTED_PERMISSION_FEEDBACK,
  REPLY_WORDS,
  routeReply,
  toPendingPermission,
  toPendingQuestion,
  type OpencodeApprovalReply,
  type PendingPermission,
  type PendingQuestion,
  REPLY_ACTION,
  RoomDecisions,
  type DecisionAction,
  type DecisionKind,
} from "./replies";

/** How long a dropped event stream waits before reconnecting, doubling per failure up to the cap. */
const EVENT_STREAM_RETRY_MS = { initial: 1_000, max: 30_000 } as const;

const OPENCODE_SYSTEM_NOTE = [
  "Responses are relayed back into the Band room by the adapter.",
  "Use the band_ prefixed tools (for example band_send_message) for Band platform actions when available.",
  "When you need approval or clarification, ask clearly and wait for the user's next room message.",
].join("\n");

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

// "completed" came from OpenCode; "cancelled" exits quietly and skips the timeout abort.
type TurnEndOutcome = "completed" | "cancelled";

// Sends the reply to the ask `entry` claimed.
type ReplySender<T> = (entry: DecisionEntry<T>) => Promise<void>;

// What differs between a permission ask and a question ask.
interface AskLifecycle<T> {
  // Set when the configured mode answers without asking the room.
  autoReply: ReplySender<T> | null;
  timeoutMs: number;
  timeoutReply: ReplySender<T>;
  timedOutNotice: string;
  prompt: string;
  // Rejects the ask server-side when its prompt could not be posted.
  rejectAsk: (client: OpencodeClientLike) => Promise<unknown>;
}

/** One turn's state. A turn is still current while `room.turn` is this object. */
class OpencodeTurn {
  /** The turn's native tool parts and the asks it waits on a human for, keyed by part and request id. */
  public readonly native: NativeActivity;
  public constructor(public readonly tools: TurnTools) {
    this.native = trackNativeActivity(tools, new Set());
  }
  /** Prompt message id, so only OpenCode's reply messages parented to it are attributed to this turn. */
  public readonly messageId = opencodeMessageId();
  public readonly activityMessages = new Set<string>();

  public readonly textParts = new Map<string, string>();
  public readonly assistantMessageIds = new Set<string>();
  public readonly assistantPartTypes = new Map<string, string>();
  public readonly reportedToolCalls = new Set<string>();
  public readonly reportedToolResults = new Set<string>();
  public lastErrorMessage: string | null = null;
  // What failed the session: only `session.error`, or an error with no text; one message's error only sets `lastErrorMessage`.
  public sessionError: string | null = null;
  // `watchTurnCompletion` rethrows it, even after the turn backgrounded.
  public failure: RecoverableTurnError | null = null;
  private readonly outcome = createDeferred<TurnEndOutcome>();
  private readonly backgrounded = createDeferred<void>();

  public get ended(): Promise<TurnEndOutcome> {
    return this.outcome.promise;
  }

  /** Resolves once the turn waits on the room, so its request can return. */
  public get released(): Promise<void> {
    return this.backgrounded.promise;
  }

  /** Every way a turn ends comes here, so nothing it opened outlives it into a failure report. */
  public end(outcome: TurnEndOutcome): void {
    this.native.endAll();
    this.outcome.resolve(outcome);
  }

  /** Releases the turn's request while it waits on the room; it is judged when it really ends. */
  public background(): void {
    this.backgrounded.resolve();
  }

  public fail(error: RecoverableTurnError): void {
    this.failure = error;
    this.end("cancelled");
  }
}

/**
 * One OpenCode client and everything started with it, held from the moment
 * the start begins: turns share its `ready`, and shutdown tears down exactly
 * this set, even mid-start.
 */
interface Connection {
  readonly client: OpencodeClientLike;
  /** Settles to null when the backend failed to start. */
  readonly backend: Promise<BandMcpBackend | null>;
  /** Resolves once Band's tools are registered, or failed to be. */
  readonly ready: Promise<OpencodeClientLike>;
  readonly events: Promise<void>;
  /** Aborted when shutdown begins. */
  readonly closing: AbortController;
}

interface RoomState {
  roomId: string;
  sessionId: string | null;
  // The tools of the room's latest started turn; MCP calls resolve them, so a busy or control message must not replace them.
  tools: TurnTools;
  turn: OpencodeTurn | null;
  // Held while a message sets up its turn, across the awaits before it claims `turn`, so a second message waits as busy.
  starting: { cancelled: boolean } | null;
  // The latest turn's requester; every room message mentions them, since the platform drops one that mentions nobody.
  requesterMentions: MentionInput;
  decisions: RoomDecisions;
  persistedSessionId: string | null;
  // Set when a turn times out: its session's abort is fired-and-forgotten
  // (see `abandon`), so the session may still be settling server-side. The
  // next turn in this room must not resume it — `ensureSession` consumes
  // this to force a brand-new session instead of restoring the old one.
  forceFreshSession: boolean;
}

interface OpencodeAdapterOptions {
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

function withDefaults(config?: OpencodeAdapterConfig): Required<OpencodeAdapterConfig> {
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

export class OpencodeAdapter extends SimpleAdapter<OpencodeSessionState, TurnTools> {
  protected readonly provider = "opencode";

  private readonly config: Required<OpencodeAdapterConfig>;
  private readonly customToolRegistrations: McpToolRegistration[];
  private readonly clientFactory: (config: Required<OpencodeAdapterConfig>) => OpencodeClientLike;
  private readonly mcpBackendFactory: typeof createBandMcpBackend;
  private readonly logger: Logger;
  private readonly authorizedSenders: ReadonlySet<string> | null;
  private readonly rooms = new Map<string, RoomState>();
  private readonly roomBySession = new Map<string, string>();
  private connection: Connection | null = null;
  private systemPrompt = "";

  public constructor(options: OpencodeAdapterOptions = {}) {
    super({
      historyConverter: options.historyConverter ?? new OpencodeHistoryConverter(),
    });
    this.config = withDefaults(options.config);
    this.customToolRegistrations = buildCustomMcpRegistrations(options.customTools ?? [], (roomId) => this.toolsForRoom(roomId));
    this.clientFactory = options.clientFactory ?? ((config) => (
      config.baseUrl
        ? new HttpOpencodeClient({
          baseUrl: config.baseUrl,
          directory: config.directory || undefined,
          workspace: config.workspace || undefined,
          timeoutMs: config.turnTimeoutMs,
        })
        : new ManagedOpencodeClient({
          directory: config.directory || undefined,
          workspace: config.workspace || undefined,
        })
    ));
    this.mcpBackendFactory = options.mcpBackendFactory ?? createBandMcpBackend;
    this.logger = resolveLogger(options.logger);
    this.authorizedSenders = senderAllowlist(options.decisionAuthorizedSenders);
  }

  public override async onStarted(agentName: string, agentDescription: string): Promise<void> {
    await super.onStarted(agentName, agentDescription);
    const systemPrompt = renderSystemPrompt({
      agentName,
      agentDescription,
      customSection: this.config.customSection,
      includeBaseInstructions: this.config.includeBaseInstructions,
      capabilities: { memory: this.config.enableMemoryTools },
    }).trim();
    this.systemPrompt = `${systemPrompt}\n\n${OPENCODE_SYSTEM_NOTE}`.trim();
  }

  public async onRuntimeStop(): Promise<void> {
    await this.shutdownClient();
  }

  public async onMessage(
    message: PlatformMessage,
    tools: TurnTools,
    history: OpencodeSessionState,
    participantsMessage: string | null,
    contactsMessage: string | null,
    context: { isSessionBootstrap: boolean; roomId: string },
  ): Promise<void> {
    const roomState = this.roomStateFor(context.roomId, tools);

    try {
      if (await this.handleControlMessage(roomState, message, tools)) {
        tools.turn.settle();
        return;
      }
    } catch (error) {
      rethrowIfRecoverableTurnFailure(error);
      await reportTurnFailure(
        tools,
        this.toAgentFailure(error),
        this.logger,
        { roomId: roomState.roomId, sessionId: roomState.sessionId },
      );
      return;
    }

    if (roomState.turn || roomState.starting) {
      await tools.sendEvent(OPENCODE_DECISION_MESSAGES.turnInProgress(), "error");
      tools.turn.settle();
      return;
    }

    const starting = { cancelled: false };
    roomState.starting = starting;
    try {
      let setup: { client: OpencodeClientLike; sessionId: string; needsHistoryReplay: boolean };
      try {
        const client = await this.ensureClientStarted();
        if (starting.cancelled) {
          tools.turn.settle();
          return;
        }
        const { sessionId, created, needsHistoryReplay } = await this.ensureSession(roomState, client, history);
        if (!starting.cancelled && this.config.enableTaskEvents && (roomState.persistedSessionId !== sessionId || context.isSessionBootstrap)) {
          await this.emitSessionTaskEvent(roomState, tools, sessionId, created ? "created" : "resumed");
        }
        setup = { client, sessionId, needsHistoryReplay };
      } finally {
        // Released with no await before `startTurn` claims `turn`.
        roomState.starting = null;
      }

      if (starting.cancelled) {
        this.abortAndAbandonSession(roomState);
        tools.turn.settle();
        return;
      }

      const { client, sessionId, needsHistoryReplay } = setup;
      await this.startTurn(roomState, tools, client, sessionId, message, participantsMessage, contactsMessage, history, needsHistoryReplay, context.roomId);
    } catch (error) {
      rethrowIfRecoverableTurnFailure(error);

      this.logger.error("OpenCode adapter request failed", {
        error,
        roomId: context.roomId,
      });
      // Reports and throws, like every other adapter: returning here would
      // mark this message processed even though the turn — startup, session
      // establishment, or the prompt itself — never actually completed.
      return reportTurnFailure(tools, this.toAgentFailure(error), this.logger, { roomId: context.roomId });
    }
  }

  private async startTurn(
    roomState: RoomState,
    tools: TurnTools,
    client: OpencodeClientLike,
    sessionId: string,
    message: PlatformMessage,
    participantsMessage: string | null,
    contactsMessage: string | null,
    history: OpencodeSessionState,
    needsHistoryReplay: boolean,
    roomId: string,
  ): Promise<void> {
    // Bound together, with no await between: the room's MCP calls resolve to
    // these tools, so they must be the tools of the turn `roomState.turn` holds.
    const turn = new OpencodeTurn(tools);
    roomState.turn = turn;
    roomState.tools = tools;
    roomState.requesterMentions = [{ id: message.senderId }];
    try {
      await client.promptAsync(sessionId, {
        messageID: turn.messageId,
        parts: this.buildPromptParts(message, participantsMessage, contactsMessage, {
          replayMessages: needsHistoryReplay ? history.replayMessages : null,
        }),
        system: this.buildTurnSystem(roomId, message),
        model: this.buildModelPayload(),
        agent: this.config.agent || undefined,
        variant: this.config.variant || undefined,
      });
    } catch (error) {
      // cancelTurn may have settled and cleared this turn while promptAsync was
      // still in flight; a late reject must not become reportTurnFailure.
      if (roomState.turn !== turn) {
        return;
      }
      this.clearTurnState(roomState);
      throw error;
    }
    // Only now has a forced-fresh replacement's history replay actually been
    // submitted — see `ensureSession`'s comment on why clearing the flag
    // can't happen there, before this call was known to succeed.
    // Cancellation clears the current turn and keeps its session abandoned.
    if (roomState.turn === turn) roomState.forceFreshSession = false;

    await runUntilReleased(turn.tools, (complete) => this.watchTurnCompletion(roomState, turn, complete), turn.released, this.logger, { roomId: roomState.roomId }, (error) => {
      this.logger.error("OpenCode turn failed after the request returned", { error, roomId });
    });
  }

  public async cancelTurn(roomId: string): Promise<boolean> {
    const roomState = this.rooms.get(roomId);
    if (!roomState) return false;
    if (roomState.starting) {
      roomState.starting.cancelled = true;
      return true;
    }
    if (!roomState.turn) return false;
    const { permissions: cancelledPermissions, questions: cancelledQuestions } = this.dropDecisions(roomState, "turn_cancelled");
    const client = this.connection?.client;
    if (client) {
      for (const entry of cancelledPermissions) {
        this.rejectInBackground(roomState, () => client.replyPermission(entry.payload.sessionId, entry.token, {
          response: REPLY_WORDS.reject, message: REJECTED_PERMISSION_FEEDBACK,
        }));
      }
      for (const entry of cancelledQuestions) {
        this.rejectInBackground(roomState, () => client.replyQuestion(entry.token, { answers: declinedAnswers(entry.payload.questions) }));
      }
    }
    this.abortAndAbandonSession(roomState);
    roomState.turn.tools.turn.settle();
    this.clearTurnState(roomState);
    return true;
  }

  public async onCleanup(roomId: string): Promise<void> {
    const roomState = this.rooms.get(roomId);
    if (!roomState) {
      return;
    }

    this.rooms.delete(roomId);
    if (roomState.sessionId) {
      this.roomBySession.delete(roomState.sessionId);
    }
    this.clearTurnState(roomState);

    if (this.rooms.size === 0) {
      await this.shutdownClient();
    }
  }

  private roomStateFor(roomId: string, tools: TurnTools): RoomState {
    const existing = this.rooms.get(roomId);
    if (existing) {
      return existing;
    }

    const created: RoomState = {
      roomId,
      sessionId: null,
      tools,
      turn: null,
      requesterMentions: [],
      decisions: new RoomDecisions(this.logger),
      persistedSessionId: null,
      forceFreshSession: false,
      starting: null,
    };
    this.rooms.set(roomId, created);
    return created;
  }

  private ensureClientStarted(): Promise<OpencodeClientLike> {
    return (this.connection ??= this.connect()).ready;
  }

  // Not async: a throwing clientFactory throws before anything is held, so the next turn retries.
  private connect(): Connection {
    const client = this.clientFactory(this.config);
    const backend = this.startMcpBackend();
    const closing = new AbortController();
    return {
      client,
      backend,
      ready: this.registerMcpBackend(client, backend).then(() => client),
      events: this.runEventLoop(client, closing.signal),
      closing,
    };
  }

  // Replies and rejects only run for a live room's asks, and a live room keeps the client up.
  private requireClient(): OpencodeClientLike {
    if (!this.connection) {
      throw new Error("OpenCode client is not initialized.");
    }
    return this.connection.client;
  }

  private toolsForRoom(roomId: string): TurnTools | undefined {
    return this.rooms.get(roomId)?.tools;
  }

  private startMcpBackend(): Promise<BandMcpBackend | null> {
    return this.mcpBackendFactory({
      execute: suppressToolActivity,
      kind: "http",
      enableMemoryTools: this.config.enableMemoryTools,
      getToolsForRoom: (roomId) => this.toolsForRoom(roomId),
      additionalTools: this.customToolRegistrations.length > 0 ? this.customToolRegistrations : undefined,
    }).catch((error: unknown) => {
      this.logger.warn("Failed to start OpenCode MCP backend", { error });
      return null;
    });
  }

  private async registerMcpBackend(client: OpencodeClientLike, backend: Promise<BandMcpBackend | null>): Promise<void> {
    const started = await backend;
    if (!started) {
      return;
    }
    const { url } = started.server as { url?: string | null };
    if (!url) {
      this.logger.warn("OpenCode MCP backend has no URL.");
      return;
    }
    try {
      await client.registerMcpServer({
        name: this.config.mcpServerName,
        url,
        headers: started.authToken ? { Authorization: `Bearer ${started.authToken}` } : undefined,
      });
    } catch (error) {
      this.logger.warn("Failed to register OpenCode MCP backend", { error });
    }
  }

  private async shutdownClient(): Promise<void> {
    const connection = this.connection;
    this.connection = null;
    if (!connection) {
      return;
    }
    connection.closing.abort();
    // The client closes first, so a backend still starting can't register through it; that backend is stopped once it listens.
    try {
      await this.closeClient(connection.client);
    } finally {
      await (await connection.backend)?.stop();
    }
    await connection.events;
  }

  private async closeClient(client: OpencodeClientLike): Promise<void> {
    try {
      await client.deregisterMcpServer(this.config.mcpServerName);
    } catch {}
    await client.close();
  }

  // Bound to one client: a closed client's stream ends without throwing, and must not move on to its successor.
  private async runEventLoop(client: OpencodeClientLike, closing: AbortSignal): Promise<void> {
    let retryDelayMs: number = EVENT_STREAM_RETRY_MS.initial;
    while (!closing.aborted) {
      try {
        for await (const event of client.iterEvents()) {
          retryDelayMs = EVENT_STREAM_RETRY_MS.initial;
          await this.handleEvent(event);
        }
      } catch (error) {
        if (closing.aborted) {
          return;
        }
        this.logger.warn("OpenCode event stream failed", { error, retryDelayMs });
        await delayUntilStopped(retryDelayMs, closing);
        retryDelayMs = Math.min(retryDelayMs * 2, EVENT_STREAM_RETRY_MS.max);
      }
    }
  }

  private async handleEvent(event: Record<string, unknown>): Promise<void> {
    const eventType = String(event.type ?? "");
    const properties = asOptionalRecord(event.properties) ?? {};
    const roomState = this.roomStateForEvent(eventType, properties);
    if (!roomState) {
      return;
    }

    if (eventType === "permission.asked") {
      await this.handlePermissionAsked(roomState, properties);
      return;
    }

    if (eventType === "question.asked") {
      await this.handleQuestionAsked(roomState, properties);
      return;
    }

    if (eventType === "permission.replied") {
      this.settledOnOpencode(roomState, roomState.decisions.permissions, properties);
      return;
    }

    if (eventType === "question.replied" || eventType === "question.rejected") {
      this.settledOnOpencode(roomState, roomState.decisions.questions, properties);
      return;
    }

    // The rest only updates a live turn.
    const turn = roomState.turn;
    if (!turn) {
      return;
    }

    if (eventType === "message.updated") {
      const info = asOptionalRecord(properties.info) ?? {};
      const messageId = typeof info.id === "string" ? info.id : null;
      if (info.role === "assistant" && messageId) {
        turn.assistantMessageIds.add(messageId);
        if (info.parentID === turn.messageId) turn.activityMessages.add(messageId);
      }
      const error = info.error;
      if (info.role === "assistant" && error) {
        turn.lastErrorMessage = this.formatOpenCodeError(error);
      }
      return;
    }

    if (eventType === "message.part.updated") {
      const part = asOptionalRecord(properties.part);
      if (part) {
        await this.handlePartUpdate(roomState, turn, part);
      }
      return;
    }

    if (eventType === "message.part.delta") {
      this.handlePartDelta(turn, properties);
      return;
    }

    if (eventType === "session.error") {
      turn.lastErrorMessage = this.formatOpenCodeError(properties.error);
      turn.sessionError = turn.lastErrorMessage;
      turn.end("completed");
      return;
    }

    if (eventType === "session.idle") {
      const hasText = [...turn.textParts.values()].some((value) => value.trim().length > 0);
      if (turn.lastErrorMessage && !hasText) {
        turn.sessionError = turn.lastErrorMessage;
      }
      turn.end("completed");
    }
  }

  private roomStateForEvent(eventType: string, properties: Record<string, unknown>): RoomState | null {
    const sessionId = this.extractSessionId(eventType, properties);
    if (!sessionId) {
      return null;
    }

    const roomId = this.roomBySession.get(sessionId);
    return roomId ? this.rooms.get(roomId) ?? null : null;
  }

  private extractSessionId(eventType: string, properties: Record<string, unknown>): string | null {
    if (typeof properties.sessionID === "string" && properties.sessionID.length > 0) {
      return properties.sessionID;
    }

    if (eventType === "message.updated") {
      const info = asOptionalRecord(properties.info);
      return typeof info?.sessionID === "string" ? info.sessionID : null;
    }

    if (eventType === "message.part.updated") {
      const part = asOptionalRecord(properties.part);
      return typeof part?.sessionID === "string" ? part.sessionID : null;
    }

    return null;
  }

  private async handlePartUpdate(roomState: RoomState, turn: OpencodeTurn, part: Record<string, unknown>): Promise<void> {
    const partType = String(part.type ?? "");
    const partId = typeof part.id === "string" ? part.id : null;
    const messageId = typeof part.messageID === "string" ? part.messageID : null;
    if (!partId) {
      return;
    }

    if (partType === "text") {
      if (messageId && turn.assistantMessageIds.has(messageId)) {
        turn.assistantPartTypes.set(partId, "text");
        turn.textParts.set(partId, String(part.text ?? ""));
      }
      return;
    }

    if (partType === "reasoning") {
      if (messageId && turn.assistantMessageIds.has(messageId)) {
        turn.assistantPartTypes.set(partId, "reasoning");
      }
      return;
    }

    if (partType !== "tool") {
      return;
    }

    const state = asOptionalRecord(part.state) ?? {};
    const toolName = typeof part.tool === "string" ? part.tool : "unknown";
    const callId = typeof part.callID === "string" && part.callID.length > 0 ? part.callID : partId;
    const status = String(state.status ?? "");
    const isActive = status === "pending" || status === "running";
    const isTerminal = status === "completed" || status === "error";

    if (messageId && turn.activityMessages.has(messageId)) {
      if (isActive) turn.native.tool(partId, toolName);
      else if (isTerminal) turn.native.end(partId);
    }
    if (!this.config.enableExecutionReporting) return;

    if (isActive && !turn.reportedToolCalls.has(callId)) {
      turn.reportedToolCalls.add(callId);
      await this.reportToolCall(roomState, toolName, state, callId);
      return;
    }

    if (isTerminal) {
      if (!turn.reportedToolCalls.has(callId)) {
        turn.reportedToolCalls.add(callId);
        await this.reportToolCall(roomState, toolName, state, callId);
      }
      if (!turn.reportedToolResults.has(callId)) {
        turn.reportedToolResults.add(callId);
        await this.reportToolResult(roomState, state, callId);
      }
    }
  }

  private handlePartDelta(turn: OpencodeTurn, properties: Record<string, unknown>): void {
    if (properties.field !== "text") {
      return;
    }

    const partId = typeof properties.partID === "string" ? properties.partID : null;
    const messageId = typeof properties.messageID === "string" ? properties.messageID : null;
    if (!partId || !messageId || !turn.assistantMessageIds.has(messageId)) {
      return;
    }
    if (turn.assistantPartTypes.get(partId) !== "text") {
      return;
    }

    const deltaText = String(properties.delta ?? "");
    turn.textParts.set(partId, `${turn.textParts.get(partId) ?? ""}${deltaText}`);
  }

  private async handlePermissionAsked(roomState: RoomState, properties: Record<string, unknown>): Promise<void> {
    const pending = toPendingPermission(properties);
    if (!pending) {
      return;
    }
    const { requestId, sessionId } = pending;
    const replyWith = (reply: OpencodeApprovalReply): ReplySender<PendingPermission> =>
      (entry) => this.sendPermissionReply(roomState, entry, reply);
    const { approvalMode, approvalTimeoutReply } = this.config;
    await this.openAsk(roomState, roomState.decisions.permissions, roomState.decisions.registerPermission(pending), {
      autoReply: approvalMode === "manual" ? null : replyWith(approvalMode === "auto_accept" ? REPLY_WORDS.approve : REPLY_WORDS.reject),
      timeoutMs: this.config.approvalWaitTimeoutMs,
      timeoutReply: replyWith(approvalTimeoutReply),
      timedOutNotice: OPENCODE_DECISION_MESSAGES.approvalTimedOut(requestId, approvalTimeoutReply),
      prompt: OPENCODE_DECISION_MESSAGES.approvalRequested(pending),
      rejectAsk: (client) => client.replyPermission(sessionId, requestId, { response: REPLY_WORDS.reject }),
    });
  }

  private async handleQuestionAsked(roomState: RoomState, properties: Record<string, unknown>): Promise<void> {
    const pending = toPendingQuestion(properties);
    if (!pending) {
      return;
    }
    const { requestId, questions } = pending;
    const rejectAsk = (client: OpencodeClientLike) => client.rejectQuestion(requestId);
    if (questions.length === 0) {
      // Nothing to answer, so nobody would: decline it rather than leave OpenCode blocked on it.
      this.logger.warn("opencode_adapter.empty_question_declined", { roomId: roomState.roomId, requestId });
      this.rejectInBackground(roomState, () => this.requireClient().replyQuestion(requestId, { answers: declinedAnswers(questions) }));
      return;
    }
    const reject: ReplySender<PendingQuestion> = (entry) => this.sendQuestionDecline(roomState, entry);
    await this.openAsk(roomState, roomState.decisions.questions, roomState.decisions.registerQuestion(pending), {
      autoReply: this.config.questionMode === "auto_reject" ? reject : null,
      timeoutMs: this.config.questionWaitTimeoutMs,
      timeoutReply: reject,
      timedOutNotice: OPENCODE_DECISION_MESSAGES.questionTimedOut(requestId),
      prompt: formatQuestionPrompt(questions, requestId),
      rejectAsk,
    });
  }

  // OpenCode settled an ask the room never claimed: another client answered it, or a reply to another
  // ask settled it too. A claimed ask ends with its own reply, so its wait covers that reply's I/O.
  private settledOnOpencode<T>(roomState: RoomState, registry: DecisionRegistry<T>, properties: Record<string, unknown>): void {
    const entry = registry.unclaimed().find(({ token }) => token === properties.requestID);
    if (entry && registry.withdraw(entry)) roomState.turn?.native.endWait(entry.token);
  }

  // One ask's lifecycle, whatever its kind: register it, then reply automatically or relay it to the room.
  // `registration` is null for a redelivery whose reply is already in flight.
  private async openAsk<T>(
    roomState: RoomState,
    registry: DecisionRegistry<T>,
    registration: Registration<T> | null,
    ask: AskLifecycle<T>,
  ): Promise<void> {
    if (!registration) {
      return;
    }
    const { entry } = registration;

    if (ask.autoReply) {
      await this.replyInBackground(roomState, registry.tryClaim(entry.token)!, ask.autoReply);
      return;
    }
    roomState.turn?.native.wait(entry.token);
    registry.startTimeout(entry, ask.timeoutMs, async (expired) => {
      if (await this.replyInBackground(roomState, expired, ask.timeoutReply)) {
        await roomState.tools.sendEvent(ask.timedOutNotice, "error");
      }
    });
    await this.postAsk(roomState, registry, entry, ask.prompt, ask.rejectAsk);
  }

  // Best-effort: the session is being given up on, so nothing waits on this rejection.
  private rejectInBackground(roomState: RoomState, reject: () => Promise<unknown>): void {
    abandon(reject, (error) => {
      this.logger.warn("opencode_adapter.interaction_rejection_failed", { roomId: roomState.roomId, error });
    });
  }

  // Posts a manual ask to the room and backgrounds the turn while it waits.
  private async postAsk<T>(
    roomState: RoomState,
    registry: DecisionRegistry<T>,
    entry: DecisionEntry<T>,
    prompt: string,
    rejectAsk: (client: OpencodeClientLike) => Promise<unknown>,
  ): Promise<void> {
    const turn = roomState.turn;
    try {
      // A notice: the turn's answer after the decision must still be relayed.
      await roomState.tools.sendNotice(prompt, roomState.requesterMentions);
    } catch (error) {
      // A reply that claimed the ask meanwhile owns it, and so does whatever replaced or removed it.
      if (roomState.turn !== turn || !registry.withdraw(entry)) {
        return;
      }
      this.logger.warn("opencode_adapter.ask_prompt_delivery_failed", {
        roomId: roomState.roomId,
        requestId: entry.token,
        error,
      });
      this.failInteraction(roomState, turn, new DeliveryFailedError(error), () => rejectAsk(this.requireClient()));
      return;
    }
    if (roomState.turn === turn && registry.has(entry.token)) {
      turn?.background();
    }
  }

  /** Whether `message` answers or names one of the room's asks; routing claims nothing. */
  public isControlMessage(message: PlatformMessage, roomId: string): boolean {
    const roomState = this.rooms.get(roomId);
    return roomState !== undefined && routeReply(message.content, roomState.decisions).kind !== REPLY_ACTION.pass;
  }

  // Replies through the control message's own `tools`, never the turn it decides.
  private async handleControlMessage(roomState: RoomState, message: PlatformMessage, tools: TurnTools): Promise<boolean> {
    const action = routeReply(message.content, roomState.decisions);
    switch (action.kind) {
      case REPLY_ACTION.pass:
        return false;
      case REPLY_ACTION.notice:
        await replyToSender(tools, action.text, message.senderId);
        return true;
      default:
        await this.applyDecisionReply(roomState, action, message.senderId, tools);
        return true;
    }
  }

  private async applyDecisionReply(roomState: RoomState, action: DecisionAction, senderId: string, tools: TurnTools): Promise<void> {
    if (!isAuthorizedSender(this.authorizedSenders, senderId)) {
      await replyToSender(tools, OPENCODE_DECISION_MESSAGES.notAuthorized(), senderId);
      return;
    }
    await replyToSender(tools, await this.resolveDecision(roomState, action), senderId);
  }

  // Sends the reply an action resolves to and returns the notice to post: what was done, or that another path already owns the ask.
  private async resolveDecision(roomState: RoomState, action: DecisionAction): Promise<string> {
    const { permissions, questions } = roomState.decisions;
    switch (action.kind) {
      case REPLY_ACTION.permission:
        return claimAndSend(permissions, ASK_KIND.permission, action.id, OPENCODE_DECISION_MESSAGES.approvalHandled(action.id, action.reply),
          (entry) => this.sendPermissionReply(roomState, entry, action.reply));
      case REPLY_ACTION.rejectQuestion:
        return claimAndSend(questions, ASK_KIND.question, action.id, OPENCODE_DECISION_MESSAGES.questionRejected(action.id),
          (entry) => this.sendQuestionDecline(roomState, entry));
      case REPLY_ACTION.answerQuestion:
        return claimAndSend(questions, ASK_KIND.question, action.id, OPENCODE_DECISION_MESSAGES.questionAnswered(action.id),
          (entry) => this.sendQuestionReply(roomState, entry, action.answers));
    }
  }

  private async sendPermissionReply(
    roomState: RoomState,
    entry: DecisionEntry<PendingPermission>,
    reply: OpencodeApprovalReply,
  ): Promise<void> {
    await this.sendClaimedReply(roomState, roomState.decisions.permissions, entry, (client) =>
      client.replyPermission(entry.payload.sessionId, entry.token, {
        response: reply,
        ...(reply === REPLY_WORDS.reject ? { message: REJECTED_PERMISSION_FEEDBACK } : {}),
      }),
    );
  }

  private async sendQuestionReply(
    roomState: RoomState,
    entry: DecisionEntry<PendingQuestion>,
    answers: string[][],
  ): Promise<void> {
    await this.sendClaimedReply(roomState, roomState.decisions.questions, entry,
      (client) => client.replyQuestion(entry.token, { answers }));
  }

  private async sendQuestionDecline(roomState: RoomState, entry: DecisionEntry<PendingQuestion>): Promise<void> {
    await this.sendQuestionReply(roomState, entry, declinedAnswers(entry.payload.questions));
  }

  // The caller has claimed the ask. A failure while its turn is still current
  // fails and reports that turn, throwing the reported error; any other failure is rethrown as is.
  private async sendClaimedReply<T>(
    roomState: RoomState,
    registry: DecisionRegistry<T>,
    entry: DecisionEntry<T>,
    send: (client: OpencodeClientLike) => Promise<unknown>,
  ): Promise<void> {
    const turn = roomState.turn;
    try {
      await send(this.requireClient());
    } catch (error) {
      if (roomState.turn !== turn) {
        throw error;
      }
      throw await this.failTurnOnReply(roomState, turn, error);
    } finally {
      // A failed reply leaves the ask unanswerable, so it must not linger claimed.
      registry.forget(entry);
      turn?.native.endWait(entry.token);
    }
  }

  private async failTurnOnReply(roomState: RoomState, turn: OpencodeTurn | null, error: unknown): Promise<ProviderTurnFailedError> {
    const turnError = new ProviderTurnFailedError(this.toAgentFailure(error), error);
    this.failInteraction(roomState, turn, turnError);
    await safeSendFailure(roomState.tools, turnError.failure, this.logger, { roomId: roomState.roomId, sessionId: roomState.sessionId });
    return turnError;
  }

  // For replies no room message is waiting on (auto modes, expiries): a throw
  // here would reach the SSE loop and reconnect it. True when the reply went through.
  private async replyInBackground<T>(
    roomState: RoomState,
    entry: DecisionEntry<T>,
    send: ReplySender<T>,
  ): Promise<boolean> {
    try {
      await send(entry);
      return true;
    } catch (error) {
      // A failure that failed the turn has already been reported.
      if (!(error instanceof ProviderTurnFailedError)) {
        this.logger.warn("opencode_adapter.stale_reply_failed", { roomId: roomState.roomId, error });
      }
      return false;
    }
  }

  // Drops every ask still pending in the room; the session it came from is going away.
  // Returns the cancelled entries so a caller that must still reject them on OpenCode can.
  private dropDecisions(roomState: RoomState, reason: string): {
    permissions: DecisionEntry<PendingPermission>[];
    questions: DecisionEntry<PendingQuestion>[];
  } {
    const { permissions, questions } = roomState.decisions;
    const cancelledPermissions = permissions.cancelAll();
    const cancelledQuestions = questions.cancelAll();
    for (const { token } of [...cancelledPermissions, ...cancelledQuestions]) {
      this.logger.info("opencode_adapter.decision_dropped", { roomId: roomState.roomId, requestId: token, reason });
    }
    return { permissions: cancelledPermissions, questions: cancelledQuestions };
  }

  private async ensureSession(
    roomState: RoomState,
    client: OpencodeClientLike,
    history: OpencodeSessionState,
  ): Promise<{ sessionId: string; created: boolean; needsHistoryReplay: boolean }> {
    // A timed-out turn's abort is fire-and-forget (see handleTurnTimeout) —
    // this room's session may still be settling server-side, so this turn
    // must not resume it, however history or in-memory state would otherwise
    // resolve it. Not cleared here: `startTurn` only clears it once this
    // turn's `promptAsync` actually submits the history replay it forces
    // below — if that submission itself fails, the *next* turn must still
    // force a fresh session and replay history, not silently resume the
    // history-less session just created.
    const forceFreshSession = roomState.forceFreshSession;
    const priorSessionId = roomState.sessionId ?? history.sessionId;
    const restoredSessionId = forceFreshSession ? null : priorSessionId;
    let created = false;
    // True whenever the session this turn ends up with is not the one the
    // room's prior conversation actually lived in — a missing restore target
    // and a forced-fresh replacement are both "OpenCode has no memory of this
    // room's history," so both need it replayed the same way.
    let needsHistoryReplay = false;
    let session: Record<string, unknown>;

    if (restoredSessionId) {
      try {
        session = await client.getSession(restoredSessionId);
      } catch (error) {
        if (!(error instanceof HttpStatusError) || error.status !== 404) {
          throw error;
        }
        session = await client.createSession({ title: this.buildSessionTitle(roomState.roomId) });
        created = true;
        needsHistoryReplay = true;
      }
    } else {
      session = await client.createSession({ title: this.buildSessionTitle(roomState.roomId) });
      created = true;
      needsHistoryReplay = forceFreshSession && Boolean(priorSessionId);
    }

    const sessionId = asString(session.id);
    if (!sessionId) {
      throw new Error("OpenCode returned a session without an id.");
    }
    if (roomState.sessionId && roomState.sessionId !== sessionId) {
      this.roomBySession.delete(roomState.sessionId);
    }
    roomState.sessionId = sessionId;
    this.roomBySession.set(sessionId, roomState.roomId);
    return { sessionId, created, needsHistoryReplay };
  }

  private async watchTurnCompletion(roomState: RoomState, turn: OpencodeTurn, complete: () => Promise<void>): Promise<void> {
    try {
      using watchdog = new Deadline(this.config.turnTimeoutMs);
      const outcome = await Promise.race([turn.ended, watchdog.expired.then(() => "timed_out" as const)]);
      if (outcome === "cancelled") {
        // A failed interaction ended the turn; room cleanup leaves this null.
        if (turn.failure) {
          throw turn.failure;
        }
        return;
      }
      if (outcome === "timed_out") {
        await this.handleTurnTimeout(roomState);
        return;
      }
      if (turn.sessionError !== null) {
        // OpenCode's own session.error ends the turn the same way
        // session.idle does (see the event handler), so this is only
        // reachable here, not via the timeout branch below — handle it as
        // its own terminal failure rather than falling into the success path.
        await this.handleSessionError(roomState, turn, turn.sessionError);
        return;
      }
      await this.flushTurnText(roomState, turn);
      await complete();
    } finally {
      this.clearTurnState(roomState, turn);
    }
  }

  private async handleTurnTimeout(roomState: RoomState): Promise<void> {
    this.abortAndAbandonSession(roomState);
    const failure = agentFailure(this.provider, "OpenCode timed out before completing the turn.", FAILURE_CODE_TIMEOUT);
    await this.reportTerminalFailure(roomState, failure);
  }

  // Best-effort aborts the room's current session server-side (see `abandon`)
  // and unroutes it (see `abandonSession`) so a turn this room has given up
  // on — a timeout, or a failed interactive-prompt delivery — can't leave a
  // late event attaching to the room's next, unrelated turn. Also marks the
  // room to open a fresh session next time, since the abort above is
  // fire-and-forget and this session may still be settling server-side.
  private abortAndAbandonSession(roomState: RoomState): void {
    const client = this.connection?.client;
    const abandonedSessionId = roomState.sessionId;
    if (!client || !abandonedSessionId) {
      return;
    }
    roomState.forceFreshSession = true;
    abandon(
      () => client.abortSession(abandonedSessionId),
      (abortError) => {
        this.logger.warn("opencode_adapter.turn_abort_failed", {
          roomId: roomState.roomId,
          sessionId: abandonedSessionId,
          error: abortError,
        });
      },
    );
    this.abandonSession(abandonedSessionId);
  }

  // Unroutes a session this room has given up on (a turn timeout, or a
  // failed interactive-prompt delivery) so a late event the still-settling
  // turn emits afterward — `roomStateForEvent` resolves purely off
  // `roomBySession`, with no notion of "this room moved on" of its own — is
  // dropped instead of attaching to the room's current, unrelated state.
  // Left to `ensureSession`'s own cleanup, this wouldn't happen until the
  // room's *next* turn, which can be arbitrarily later than this point.
  private abandonSession(sessionId: string): void {
    this.roomBySession.delete(sessionId);
  }

  private async handleSessionError(roomState: RoomState, turn: OpencodeTurn, message: string): Promise<void> {
    // OpenCode's session.error is a terminal provider failure exactly like
    // turnTimeoutMs expiring: flush whatever text the turn produced first
    // (same as a clean completion would), then fail the turn, regardless of
    // any partial text.
    await this.flushTurnText(roomState, turn);
    const failure = agentFailure(this.provider, message);
    await this.reportTerminalFailure(roomState, failure);
  }

  private async reportTerminalFailure(roomState: RoomState, failure: AgentFailure): Promise<never> {
    roomState.turn?.native.endAll();
    // Best-effort: failing to report the failure must not leave the room's turn wait released forever.
    await safeSendFailure(roomState.tools, failure, this.logger, { roomId: roomState.roomId });
    // Thrown, not returned: PlatformRuntime marks a message failed only when
    // onMessage throws. Matches every other terminal provider failure in this
    // adapter (see ProviderTurnFailedError).
    throw new ProviderTurnFailedError(failure);
  }

  private failInteraction(
    roomState: RoomState,
    turn: OpencodeTurn | null,
    turnError: RecoverableTurnError,
    rejectInteraction?: () => Promise<unknown>,
  ): void {
    // The aborted provider turn can still emit an idle/error event after one
    // of its interactions failed. The room's next turn must own a new session
    // so that late events remain attributable to the abandoned turn.
    this.abortAndAbandonSession(roomState);
    if (rejectInteraction) {
      this.rejectInBackground(roomState, rejectInteraction);
    }
    // The aborted session can answer none of the room's other asks either.
    this.dropDecisions(roomState, "interaction_failed");
    // `watchTurnCompletion` rethrows it, without its timeout branch.
    turn?.fail(turnError);
  }

  // Ends `turn` if it is still the room's; by default whatever turn the room holds.
  private clearTurnState(roomState: RoomState, turn = roomState.turn): void {
    if (roomState.turn !== turn) {
      return;
    }
    this.dropDecisions(roomState, "turn_ended");
    // Settles a still-running `watchTurnCompletion` quietly; a no-op once it has settled.
    turn?.end("cancelled");
    roomState.turn = null;
  }

  private async emitSessionTaskEvent(roomState: RoomState, tools: TurnTools, sessionId: string, status: "created" | "resumed"): Promise<void> {
    const createdAt = new Date().toISOString();
    await tools.sendEvent(
      `OpenCode session ${status}: \`${sessionId}\``,
      "task",
      {
        opencode_session_id: sessionId,
        opencode_room_id: roomState.roomId,
        opencode_created_at: createdAt,
      },
    );
    roomState.persistedSessionId = sessionId;
  }

  private async flushTurnText(roomState: RoomState, turn: OpencodeTurn): Promise<void> {
    if (!this.config.fallbackSendAgentText) {
      return;
    }

    const text = [...turn.textParts.values()]
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
      .join("\n");

    await relayReply(turn.tools, text, roomState.requesterMentions);
  }

  private async reportToolCall(
    roomState: RoomState,
    toolName: string,
    state: Record<string, unknown>,
    callId: string,
  ): Promise<void> {
    try {
      await roomState.tools.sendEvent(
        JSON.stringify({
          name: toolName,
          args: asOptionalRecord(state.input) ?? {},
          tool_call_id: callId,
        }),
        "tool_call",
      );
    } catch (error) {
      this.logger.warn("Failed to report OpenCode tool call", { error, callId });
    }
  }

  private async reportToolResult(
    roomState: RoomState,
    state: Record<string, unknown>,
    callId: string,
  ): Promise<void> {
    const output = state.status === "error"
      ? { error: state.error ?? "OpenCode tool failed" }
      : state.output ?? "";
    try {
      await roomState.tools.sendEvent(
        JSON.stringify({
          output,
          tool_call_id: callId,
        }),
        "tool_result",
      );
    } catch (error) {
      this.logger.warn("Failed to report OpenCode tool result", { error, callId });
    }
  }

  private buildSessionTitle(roomId: string): string {
    return `${this.config.sessionTitlePrefix}: ${this.agentName || "Agent"} / ${roomId}`;
  }

  private buildModelPayload(): Record<string, string> | undefined {
    if (!this.config.providerId || !this.config.modelId) {
      return undefined;
    }
    return {
      providerID: this.config.providerId,
      modelID: this.config.modelId,
    };
  }

  /** The static system prompt plus this turn's room context, without which the Band MCP tools cannot be called. */
  private buildTurnSystem(roomId: string, message: PlatformMessage): string {
    return [
      this.systemPrompt,
      "",
      "## Room Context",
      ...roomContextLines(roomId, message),
      "",
      "When a tool takes room_id, pass the Current room_id above.",
    ].join("\n");
  }

  private buildPromptParts(
    message: PlatformMessage,
    participantsMessage: string | null,
    contactsMessage: string | null,
    options?: { replayMessages?: string[] | null },
  ): Array<Record<string, unknown>> {
    const lines: string[] = [];
    if (options?.replayMessages && options.replayMessages.length > 0) {
      lines.push("Previous OpenCode session state was missing. Recovered room history:");
      lines.push(...options.replayMessages);
    }
    if (participantsMessage) {
      lines.push(`[System]: ${participantsMessage}`);
    }
    if (contactsMessage) {
      lines.push(`[System]: ${contactsMessage}`);
    }
    lines.push(`[${message.senderName ?? "Unknown"}]: ${message.content}`);
    return [{ type: "text", text: lines.join("\n") }];
  }

  private toAgentFailure(error: unknown): AgentFailure {
    if (error instanceof HttpStatusError) {
      // `error.body` is an untyped provider payload; toDisplayText already
      // handles the string-passthrough/safe-JSON.stringify-with-fallback
      // shape this needs, and never throws on a cycle or a BigInt.
      const body = typeof error.body === "string" ? error.body : toDisplayText(error.body);
      const message = `OpenCode request failed (${error.status}): ${body}`;
      return agentFailure(this.provider, message, String(error.status), error.body);
    }
    return agentFailure(this.provider, `OpenCode failed while processing the message: ${asErrorMessage(error)}`);
  }

  private formatOpenCodeError(error: unknown): string {
    const payload = asOptionalRecord(error);
    if (!payload) {
      return "OpenCode reported an unknown error.";
    }
    const name = typeof payload.name === "string" ? payload.name : "OpenCodeError";
    const message = asNestedMessage(payload.data);
    return message ? `${name}: ${truncate(message)}` : `${name}: OpenCode reported an error.`;
  }
}

/** Sends `id`'s reply and returns `notice`; when someone else already claimed it, the sender is told it is no longer pending. */
async function claimAndSend<T>(
  registry: DecisionRegistry<T>,
  kind: DecisionKind,
  id: string,
  notice: string,
  send: (entry: DecisionEntry<T>) => Promise<void>,
): Promise<string> {
  const entry = registry.tryClaim(id);
  if (!entry) {
    return OPENCODE_DECISION_MESSAGES.noLongerPending(kind, id);
  }
  await send(entry);
  return notice;
}
