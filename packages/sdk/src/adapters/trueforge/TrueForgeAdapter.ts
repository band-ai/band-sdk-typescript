import { setTimeout as delay } from "node:timers/promises";

import type { AgentFailure } from "@band-ai/band-sdk-core";
import type { TrueForge, TrueForgeApi } from "@truefoundry/trueforge-sdk";

import { asErrorMessage } from "../../core/coercion";
import { RuntimeStateError, UnsupportedFeatureError, ValidationError, rethrowIfRecoverableTurnFailure } from "../../core/errors";
import { resolveLogger, type Logger } from "../../core/logger";
import { agentFailure, FAILURE_CODE_TIMEOUT, reportTurnFailure } from "../../core/providerFailure";
import { SimpleAdapter } from "../../core/simpleAdapter";
import { relayReply, type TurnTools } from "../../core/turn";
import { MCP_SERVER_NAME } from "../../contracts/toolSchemas";
import { predictStoredContent, type SentMention } from "../../client/rest/messageDelivery";
import { createBandMcpBackend, type BandMcpBackend } from "../../mcp/backends";
import { resolveMentions } from "../../runtime/formatters";
import type { HistoryProvider, PlatformMessage } from "../../runtime/types";
import { trackNativeActivity } from "../../runtime/workingState";
import { LazyAsyncValue } from "../shared/lazyAsyncValue";
import { replyToSender } from "../shared/replyToSender";
import { assertWithinSetTimeoutBound } from "../shared/withTimeout";
import { closingText, isOpen, TrueForgeSessions, type OpenStatus, type ReplyAttempts, type TurnLimits } from "./sessions";
import { BandTurn, claimTurn } from "./turn";
import { bandTurnOf, renderTurnInput, replayLines } from "./turnInput";

/** Above TrueForge's own 120-second limit on one MCP request, so a slow tool never looks like a stalled turn. */
const DEFAULT_IDLE_TIMEOUT_MS = 150_000;
const DEFAULT_PAUSE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 30_000;
/** A connector is briefly unreachable while this agent's own restart settles, so a turn that failed to start gets a few seconds. */
const START_ATTEMPTS = 5;
const START_RETRY_MS = 1_000;
const MS_PER_MINUTE = 60_000;
const NOTICE_PREFIX = "[TrueForge]";
const FAILURE_CODE_UNCONFIRMED = "unconfirmed";

export interface TrueForgeAdapterOptions {
  /** TrueForge's API, such as its Kubernetes Service. */
  baseUrl: string;
  /** The saved TrueForge agent to run. */
  agent: string;
  /** This Band agent's id, which its TrueForge sessions are found by. */
  bandAgentId: string;
  /** The login token of the user who owns the sessions. A function is asked on every request, so it can renew the token. */
  token?: string | (() => string | Promise<string>);
  /** The Band tools' MCP endpoint, registered in TrueForge as a connector. */
  mcp: TrueForgeMcpOptions;
  /** Offer the room's task board; needs Band's `tasks` capability. */
  enableTaskTools?: boolean;
  /** How long a running turn may go without a new event before it is cancelled. Keep it above TrueForge's `MCP_REQUEST_TIMEOUT_MS`. Default 150 seconds. */
  idleTimeoutMs?: number;
  /** How long a paused turn waits for its approval or answer before it is cancelled. Default 30 minutes. */
  pauseTimeoutMs?: number;
  /** How long a cancelled turn may take to be confirmed. Default 30 seconds. */
  cancelTimeoutMs?: number;
  logger?: Logger;
}

export interface TrueForgeMcpOptions {
  /** The connector's name in TrueForge. Default `band`. */
  connector?: string;
  /** The bearer token the connector sends. */
  authToken: string;
  /** Address to listen on. Default loopback. */
  host?: string;
  /** Port to listen on. Default a free one. */
  port?: number;
}

/**
 * Runs a saved TrueForge agent in Band rooms. TrueForge owns the agent's
 * execution, memory and approvals; each room has one TrueForge session, and
 * the agent reaches Band through this adapter's MCP endpoint, which serves
 * only the turn Band is waiting on.
 */
export class TrueForgeAdapter extends SimpleAdapter<HistoryProvider, TurnTools> {
  protected readonly provider = "trueforge";

  private readonly options: TrueForgeAdapterOptions;
  private readonly connector: string;
  private readonly limits: TurnLimits;
  private readonly logger: Logger;
  private readonly sessions: LazyAsyncValue<TrueForgeSessions>;
  /** The turn Band waits on in each room. */
  private readonly turns = new Map<string, BandTurn>();
  /** The message whose turn was last cut short in each room, which Band serves again on play. */
  private readonly cutMessages = new Map<string, string>();
  /** Kept from the moment it starts, so a stop during start-up still closes it. */
  private backend: Promise<BandMcpBackend> | null = null;

  public constructor(options: TrueForgeAdapterOptions) {
    super();
    for (const [name, value] of Object.entries({ baseUrl: options.baseUrl, agent: options.agent, bandAgentId: options.bandAgentId, "mcp.authToken": options.mcp?.authToken })) {
      if (!value?.trim()) throw new ValidationError(`TrueForgeAdapter needs a ${name}`);
    }
    this.options = options;
    this.connector = options.mcp.connector ?? MCP_SERVER_NAME;
    this.limits = {
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      pauseTimeoutMs: options.pauseTimeoutMs ?? DEFAULT_PAUSE_TIMEOUT_MS,
      cancelTimeoutMs: options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS,
    };
    for (const [name, value] of Object.entries(this.limits) as [keyof TurnLimits, number][]) {
      if (!(value > 0)) throw new ValidationError(`${name} must be a positive number, got ${value}`);
      assertWithinSetTimeoutBound(`${name} is too large, got ${value}`, value);
    }
    this.logger = resolveLogger(options.logger);
    this.sessions = new LazyAsyncValue({ load: async () => new TrueForgeSessions(await this.createClient(), { name: options.agent, bandAgentId: options.bandAgentId }, this.limits, this.logger) });
  }

  public override async onStarted(agentName: string, agentDescription: string): Promise<void> {
    const backend = this.startBackend();
    this.backend = backend;
    await super.onStarted(agentName, agentDescription);
    await backend;
  }

  private async startBackend(): Promise<BandMcpBackend> {
    // First, so a missing SDK or bad option fails the start before anything listens.
    await this.sessions.get();
    const { authToken, host, port } = this.options.mcp;
    return createBandMcpBackend({
      kind: "http",
      enableMemoryTools: false,
      enableTaskTools: this.options.enableTaskTools,
      // Every connection resolves to a turn, which brings its own tools.
      getToolsForRoom: () => undefined,
      logger: this.logger,
      http: { authToken, host, port, resolveConnection: (headers) => claimTurn(this.turns.values(), headers) },
    });
  }

  public async onRuntimeStop(): Promise<void> {
    for (const turn of this.turns.values()) turn.cut("detached");
    const backend = this.backend;
    this.backend = null;
    // A backend that failed to start has nothing to stop; the start reported it.
    const started = await backend?.catch(() => null);
    await started?.stop();
  }

  /** Stops waiting on the room's turn. It is left to TrueForge, so a restarted agent can pick it up again. */
  public override async onCleanup(roomId: string): Promise<void> {
    this.turns.get(roomId)?.cut("detached");
  }

  public async cancelTurn(roomId: string): Promise<boolean> {
    const turn = this.turns.get(roomId);
    if (!turn) return false;
    this.cutMessages.set(roomId, turn.messageId);
    turn.cut("cancelled");
    return true;
  }

  public async onMessage(
    message: PlatformMessage,
    tools: TurnTools,
    history: HistoryProvider,
    participantsMessage: string | null,
    contactsMessage: string | null,
    { roomId }: { isSessionBootstrap: boolean; roomId: string },
  ): Promise<void> {
    const turn = new BandTurn(roomId, message.id, tools);
    this.turns.set(roomId, turn);
    try {
      await this.runTurn(turn, message, tools, history, participantsMessage, contactsMessage);
    } catch (error) {
      if (turn.signal.reason === "cancelled") {
        tools.turn.settle();
        return;
      }
      if (turn.signal.reason === "detached") {
        throw new RuntimeStateError("Band stopped waiting on the TrueForge turn, which may still be running");
      }
      rethrowIfRecoverableTurnFailure(error);
      return reportTurnFailure(tools, this.failure(asErrorMessage(error)), this.logger, { roomId, sessionId: turn.sessionId });
    } finally {
      turn.revoke();
      if (this.turns.get(roomId) === turn) this.turns.delete(roomId);
    }
  }

  private async runTurn(
    turn: BandTurn,
    message: PlatformMessage,
    tools: TurnTools,
    history: HistoryProvider,
    participantsMessage: string | null,
    contactsMessage: string | null,
  ): Promise<void> {
    const sessions = await this.sessions.get();
    const session = await sessions.open(turn.roomId);
    turn.sessionId = session.id;
    const { latest, own } = await sessions.findTurns(session, message);
    turn.signal.throwIfAborted();

    const wasCut = this.cutMessages.get(turn.roomId) === message.id;
    this.cutMessages.delete(turn.roomId);
    if (own && (!wasCut || own.state.status === "done")) {
      turn.key = bandTurnOf(own)?.key ?? turn.key;
      const ended = await this.finish(sessions, turn, own, message, tools);
      if (!(await sessions.failedToStart(ended))) return this.answerRecovered(sessions, ended, message, tools);
      turn.renewKey();
    }

    if (latest && isOpen(latest)) await this.endAbandoned(sessions, latest);
    const input = {
      message,
      participantsMessage,
      contactsMessage,
      replay: latest === null ? replayLines(history, message, this.options.bandAgentId) : [],
      isRetry: wasCut && own !== null,
    };
    for (let attempt = 1; ; attempt += 1) {
      turn.signal.throwIfAborted();
      const started = await sessions.start(session, turn, message, renderTurnInput({ ...input, key: turn.key }), this.connector);
      const ended = await this.finish(sessions, turn, started, message, tools);
      if (attempt === START_ATTEMPTS || !(await sessions.failedToStart(ended))) return this.answer(ended, message, tools, false);
      this.logger.warn("trueforge_adapter.start_failed", { roomId: turn.roomId, sessionId: ended.sessionId, turnId: ended.id, attempt });
      await delay(START_RETRY_MS, undefined, { signal: turn.signal });
      turn.renewKey();
    }
  }

  /** Answers with a turn an earlier run of this agent started, unless that run already did. */
  private async answerRecovered(sessions: TrueForgeSessions, ended: TrueForgeApi.Turn, message: PlatformMessage, tools: TurnTools): Promise<void> {
    if (await this.isAnswered(await sessions.replyAttempts(ended), message, tools)) {
      tools.turn.settle();
      return;
    }
    return this.answer(ended, message, tools, true);
  }

  /** Waits for a turn to end, cancelling one that runs out of time or that Band cut short. */
  private async finish(sessions: TrueForgeSessions, turn: BandTurn, started: TrueForgeApi.Turn, message: PlatformMessage, tools: TurnTools): Promise<TrueForgeApi.Turn> {
    const native = trackNativeActivity(tools, new Set());
    const onStatus = async (status: OpenStatus): Promise<void> => {
      if (status === "running") return native.endWait(started.id);
      native.wait(started.id);
      await this.announcePause(await sessions.pendingRequests(started), started, message, tools);
    };
    try {
      for (;;) {
        const result = await sessions.watch(started, turn.signal, onStatus);
        if ("ended" in result) return result.ended;
        const final = await sessions.cancel(started, result.timedOut);
        if (final && isOpen(final)) continue;
        // It may have finished just before the cancel; then its answer stands.
        if (final?.state.status === "done") return final;
        turn.revoke("timed out");
        return await reportTurnFailure(tools, this.timeoutFailure(result.timedOut, final !== null), this.logger, { roomId: turn.roomId, sessionId: started.sessionId, turnId: started.id });
      }
    } catch (error) {
      if (turn.signal.reason === "cancelled" && !(await sessions.cancel(started))) {
        this.logger.warn("trueforge_adapter.cancel_unconfirmed", { roomId: turn.roomId, sessionId: started.sessionId, turnId: started.id });
      }
      throw error;
    } finally {
      native.endAll();
    }
  }

  /** Relays what an ended turn said, or fails the message the way the turn failed. */
  private async answer(ended: TrueForgeApi.Turn, message: PlatformMessage, tools: TurnTools, isRecovered: boolean): Promise<void> {
    const { state } = ended;
    if (state.status !== "done") {
      const reason = state.status === "error" ? state.message : `it was cancelled${state.status === "cancelled" ? ` (${state.reason})` : ""}`;
      const advice = isRecovered ? " It was not run again, since it may already have acted. Send a new message to continue." : "";
      return reportTurnFailure(tools, this.failure(`The TrueForge turn failed: ${reason}${advice}`), this.logger, { sessionId: ended.sessionId, turnId: ended.id });
    }
    const text = closingText(ended);
    // A turn recovered with nothing to say may have acted before this agent was watching.
    if (isRecovered && !text) tools.turn.settle();
    await relayReply(tools, text, [{ id: message.senderId }]);
  }

  /** Whether an earlier run of this agent already posted one of `attempts` in the room, or the turn declined to reply. */
  private async isAnswered({ contents, declined }: ReplyAttempts, message: PlatformMessage, tools: TurnTools): Promise<boolean> {
    if (declined) return true;
    if (contents.length === 0) return false;
    if (!tools.readRoomHistory) throw new UnsupportedFeatureError("The room's history can't be read, so an earlier reply can't be ruled out");
    const isLater = ({ createdAt }: PlatformMessage) => createdAt.getTime() >= message.createdAt.getTime();
    const isAttempt = (entry: PlatformMessage) =>
      entry.senderId === this.options.bandAgentId && entry.messageType === "text" && contents.some((attempt) => isStoredAs(attempt, entry));
    let cursor: string | undefined;
    for (;;) {
      const page = await tools.readRoomHistory(cursor === undefined ? {} : { cursor });
      // The turn's own message is pinned to the top of every page.
      const posted = page.messages.filter(({ id }) => id !== message.id);
      if (posted.some((entry) => isLater(entry) && isAttempt(entry))) return true;
      if (page.nextCursor === null || !posted.every(isLater)) return false;
      cursor = page.nextCursor;
    }
  }

  /** Ends a turn no message waits on any more. TrueForge would cancel it unseen when the next one starts. */
  private async endAbandoned(sessions: TrueForgeSessions, latest: TrueForgeApi.Turn): Promise<void> {
    if (!bandTurnOf(latest)) {
      throw new RuntimeStateError(`TrueForge session ${latest.sessionId} is running a turn Band did not start. Keep these sessions for Band, or wait until it ends.`);
    }
    if (!(await sessions.cancel(latest))) {
      throw new RuntimeStateError(`An earlier turn in TrueForge session ${latest.sessionId} could not be confirmed as ended, so no new one was started.`);
    }
  }

  private async announcePause(waitingFor: readonly string[], turn: TrueForgeApi.Turn, message: PlatformMessage, tools: TurnTools): Promise<void> {
    const need = waitingFor.length > 0 ? waitingFor.join(", ") : "an approval or an answer";
    const minutes = Math.ceil(this.limits.pauseTimeoutMs / MS_PER_MINUTE);
    const notice = `${NOTICE_PREFIX} Paused, waiting for ${need}. Only the user who owns session ${turn.sessionId} can respond, in TrueForge. The turn is cancelled if nobody does within ${minutes} min.`;
    // The turn goes on without the notice: whoever owns the session still sees the request in TrueForge.
    await replyToSender(tools, notice, message.senderId).catch((error: unknown) => {
      this.logger.warn("trueforge_adapter.pause_notice_failed", { roomId: message.roomId, turnId: turn.id, error });
    });
  }

  private timeoutFailure(waited: OpenStatus, isConfirmed: boolean): AgentFailure {
    const cause = waited === "paused" ? "Nobody answered the TrueForge turn's request in time" : "The TrueForge turn stopped making progress";
    return isConfirmed
      ? this.failure(`${cause}, so it was cancelled. A tool it had already called may still have taken effect.`, FAILURE_CODE_TIMEOUT)
      : this.failure(`${cause}, and its cancellation could not be confirmed. It may still be running, but it can no longer use Band's tools.`, FAILURE_CODE_UNCONFIRMED);
  }

  private failure(message: string, code?: string): AgentFailure {
    return agentFailure(this.provider, message, code);
  }

  private async createClient(): Promise<TrueForge> {
    const { TrueForge } = await import("@truefoundry/trueforge-sdk").catch((error: unknown) => {
      throw new UnsupportedFeatureError(`TrueForgeAdapter requires optional dependency @truefoundry/trueforge-sdk. Install it with "pnpm add @truefoundry/trueforge-sdk". (${asErrorMessage(error)})`);
    });
    return new TrueForge({ baseUrl: this.options.baseUrl, token: this.options.token });
  }
}

/** Whether `stored` is the post `sent` as a room's history shows it: Band rewrites its mentions, or puts them in front. */
function isStoredAs(sent: string, { content, metadata }: PlatformMessage): boolean {
  const mentions = (Array.isArray(metadata.mentions) ? metadata.mentions : []) as SentMention[];
  const stored = predictStoredContent(sent, mentions);
  return [stored, resolveMentions(stored, metadata)].some((form) => form.trim() === content.trim());
}
