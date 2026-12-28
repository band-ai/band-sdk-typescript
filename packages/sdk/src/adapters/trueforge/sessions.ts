import { setTimeout as delay } from "node:timers/promises";

import type { TrueForge, TrueForgeApi } from "@truefoundry/trueforge-sdk";

import { NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../contracts/toolSchemas";
import { parseToolPayload } from "../../converters/shared";
import { Deadline } from "../../core/deadline";
import {
  BandSdkError,
  HTTP_BAD_REQUEST,
  HTTP_REQUEST_TIMEOUT,
  HTTP_SERVER_ERROR,
  HTTP_TOO_MANY_REQUESTS,
  RuntimeStateError,
  statusCodeOf,
} from "../../core/errors";
import type { Logger } from "../../core/logger";
import type { PlatformMessage } from "../../runtime/types";
import type { BandTurn } from "./turn";
import { bandTurnOf } from "./turnInput";

/** Turn creation and cancellation act, so a lost response is looked into rather than sent again. */
const SINGLE_ATTEMPT = { maxRetries: 0 } as const;
/** How long a silent stream is trusted before the stored turn is read and the stream reopened. */
const STREAM_SILENCE_MS = 30_000;
const STREAM_RETRY_MS = 250;
const CANCEL_POLL_MS = 500;
/** How far Band's and TrueForge's clocks may disagree when a message's turn is looked up. */
const CLOCK_SKEW_MS = 5 * 60_000;

type Session = TrueForgeApi.Session;
type Turn = TrueForgeApi.Turn;
export type OpenStatus = Extract<Turn["state"]["status"], "running" | "paused">;

export interface TurnLimits {
  /** No new event for this long ends a running turn. */
  idleTimeoutMs: number;
  /** No answer for this long ends a paused turn. */
  pauseTimeoutMs: number;
  cancelTimeoutMs: number;
}

/** What a wait on a turn ended with: its final state, or the state it sat in when time ran out. */
export type WatchResult = { ended: Turn } | { timedOut: OpenStatus };

export function isOpen(turn: Turn): turn is Turn & { state: { status: OpenStatus } } {
  return turn.state.status === "running" || turn.state.status === "paused";
}

/** Every reply a turn tried to post: through Band's tools, and the closing text the adapter relays. */
export interface ReplyAttempts {
  contents: string[];
  declined: boolean;
}

/** What an ended turn said last, which is its reply unless it sent one itself. */
export function closingText({ state }: Turn): string {
  const content = state.status === "done" ? state.output?.content : null;
  if (typeof content === "string") return content.trim();
  return (content ?? []).map((part) => ("text" in part ? part.text : "")).join("").trim();
}

/** One saved agent's sessions, one per Band room, and the turns Band runs in them. */
export class TrueForgeSessions {
  public constructor(
    private readonly client: TrueForge,
    private readonly agent: { name: string; bandAgentId: string },
    private readonly limits: TurnLimits,
    private readonly logger: Logger,
  ) {}

  /** The room's session, created only when TrueForge confirms it has none. */
  public async open(roomId: string): Promise<Session> {
    const metadata = { band_agent_id: this.agent.bandAgentId, band_room_id: roomId };
    const matches: Session[] = [];
    for await (const session of await this.client.sessions.list({ createdByMe: true, metadata })) {
      const isOurs = Object.entries(metadata).every(([key, value]) => session.metadata[key] === value);
      if (isOurs && session.agent.type === "reference" && session.agent.name === this.agent.name) matches.push(session);
    }
    if (matches.length > 1) {
      throw new RuntimeStateError(
        `TrueForge has ${matches.length} sessions for this agent and room, so none is used (${matches.map(({ id }) => id).join(", ")}). Delete all but one.`,
      );
    }
    return matches[0] ?? (await this.client.sessions.create({ agent: { name: this.agent.name }, metadata }, SINGLE_ATTEMPT)).data;
  }

  /** The session's latest turn, and the newest one that answers `message`. */
  public async findTurns(session: Session, message: PlatformMessage): Promise<{ latest: Turn | null; own: Turn | null }> {
    const latestId = await this.latestTurnId(session.id);
    const latest = latestId === undefined ? null : await this.read(session.id, latestId);
    // A turn is created after the message it answers, so older ones need no look.
    const since = message.createdAt.getTime() - CLOCK_SKEW_MS;
    let turn = latest;
    while (turn && bandTurnOf(turn)?.messageId !== message.id) {
      const isOlder = Date.parse(turn.createdAt) < since;
      turn = isOlder || turn.previousTurnId === null ? null : await this.read(session.id, turn.previousTurnId);
    }
    return { latest, own: turn };
  }

  /** The replies `turn` tried to post, from its stored events. */
  public async replyAttempts(turn: Turn): Promise<ReplyAttempts> {
    const closing = closingText(turn);
    const attempts: ReplyAttempts = { contents: closing ? [closing] : [], declined: false };
    for await (const event of await this.client.sessions.listTurnEvents(turn.sessionId, turn.id)) {
      if (event.type !== "model.message") continue;
      for (const call of event.toolCalls ?? []) {
        // The model's name for a tool may differ from the one its server gave it.
        const name = call.toolInfo.type === "mcp" ? call.toolInfo.name : call.function.name;
        if (name === NO_REPLY_TOOL_NAME) attempts.declined = true;
        if (name === SEND_MESSAGE_TOOL_NAME) attempts.contents.push(...sentContent(call.function.arguments));
      }
    }
    return attempts;
  }

  /** What a paused turn waits for a person to do, in words, from its stored events. Empty when they do not say. */
  public async pendingRequests(turn: Turn): Promise<string[]> {
    const toolNames = new Map<string, string>();
    let pending: string[] = [];
    try {
      for await (const event of await this.client.sessions.listTurnEvents(turn.sessionId, turn.id)) {
        if (event.type === "model.message") event.toolCalls?.forEach((call) => toolNames.set(call.id, call.function.name));
        if (event.type === "tool.approval_required") pending.push(...event.toolCalls.map(({ id }) => `approval of ${toolNames.get(id) ?? "a tool call"}`));
        if (event.type === "tool.response_required") pending.push("an answer to its question");
        if (event.type === "mcp.auth_required") pending.push(...event.mcpServers.map(({ name }) => `a sign-in to ${name}`));
        if (event.type === "turn.update" && event.state.status === "running") pending = [];
      }
    } catch (error) {
      this.logger.warn("trueforge_adapter.pending_requests_unread", { sessionId: turn.sessionId, turnId: turn.id, error });
    }
    return pending;
  }

  /** Whether TrueForge failed `turn` while setting it up, such as when it could not reach a connector; then nothing happened yet. */
  public async failedToStart(turn: Turn): Promise<boolean> {
    if (turn.state.status !== "error") return false;
    for await (const event of await this.client.sessions.listTurnEvents(turn.sessionId, turn.id)) {
      if (event.type !== "turn.created" && event.type !== "turn.done") return false;
    }
    return true;
  }

  /** Starts `turn`; a creation whose response was lost is looked up, never sent again. */
  public async start(session: Session, turn: BandTurn, message: PlatformMessage, content: string, connector: string): Promise<Turn> {
    try {
      const request = { ...SINGLE_ATTEMPT, headers: turn.requestHeaders(connector) };
      return (await this.client.sessions.createTurn(session.id, { input: [{ type: "user.message", content }] }, request)).data;
    } catch (error) {
      if (isRefusal(error)) throw error;
      const { own } = await this.findTurns(session, message);
      if (own && bandTurnOf(own)?.key === turn.key) return own;
      throw new BandSdkError("TrueForge did not confirm the turn was created, and it may still start. It was not sent again.", error);
    }
  }

  /**
   * Waits for a turn to end, on its events and, whenever they stop, on its
   * stored state. Only new events and a change of state extend the wait.
   */
  public async watch(turn: Turn, signal: AbortSignal, onStatus: (status: OpenStatus) => Promise<void>): Promise<WatchResult> {
    const follower = new TurnEvents(this.client, turn, this.logger);
    let status: OpenStatus = "running";
    const remaining = () => follower.progressedAt + (status === "paused" ? this.limits.pauseTimeoutMs : this.limits.idleTimeoutMs) - Date.now();
    for (;;) {
      signal.throwIfAborted();
      const stored = await this.tryRead(turn);
      if (stored && !isOpen(stored)) return { ended: stored };
      if (stored && stored.state.status !== status) {
        status = stored.state.status;
        follower.progressedAt = Date.now();
        await onStatus(status);
      }
      if (remaining() <= 0) return { timedOut: status };
      await follower.untilStateChange(remaining, signal);
    }
  }

  /**
   * Cancels `turn` and confirms it from its stored state, since TrueForge
   * answers before a turn has ended and its stream may never say so. Cancel
   * acts on the session's latest turn, so it is sent only while that is this
   * one, still `onlyWhile`. Null when the end cannot be confirmed in time;
   * a turn still open is one that moved on from `onlyWhile`.
   */
  public async cancel(turn: Turn, onlyWhile?: OpenStatus): Promise<Turn | null> {
    using deadline = new Deadline(this.limits.cancelTimeoutMs);
    let gaveUp = false;
    try {
      return await Promise.race([this.cancelAndConfirm(turn, onlyWhile, () => gaveUp), deadline.expired.then(() => null)]);
    } finally {
      gaveUp = true;
    }
  }

  private async cancelAndConfirm(turn: Turn, onlyWhile: OpenStatus | undefined, gaveUp: () => boolean): Promise<Turn | null> {
    let isSent = false;
    while (!gaveUp()) {
      const stored = await this.tryRead(turn);
      if (stored && (!isOpen(stored) || (!isSent && onlyWhile !== undefined && stored.state.status !== onlyWhile))) return stored;
      if (stored && !isSent) isSent = await this.sendCancel(turn);
      await delay(CANCEL_POLL_MS);
    }
    return null;
  }

  /** Whether the cancel is settled: sent once, or not needed as a newer turn already replaced this one. */
  private async sendCancel(turn: Turn): Promise<boolean> {
    let latestId: string | undefined;
    try {
      latestId = await this.latestTurnId(turn.sessionId);
    } catch (error) {
      this.logger.warn("trueforge_adapter.cancel_check_failed", { sessionId: turn.sessionId, turnId: turn.id, error });
      return false;
    }
    if (latestId !== turn.id) return true;
    await this.client.sessions.cancel(turn.sessionId, {}, SINGLE_ATTEMPT).catch((error: unknown) => {
      this.logger.warn("trueforge_adapter.cancel_unconfirmed", { sessionId: turn.sessionId, turnId: turn.id, error });
    });
    return true;
  }

  private async latestTurnId(sessionId: string): Promise<string | undefined> {
    return (await this.client.sessions.get(sessionId)).data.lastTurnDetails?.id;
  }

  private async read(sessionId: string, turnId: string): Promise<Turn> {
    return (await this.client.sessions.getTurn(sessionId, turnId)).data;
  }

  /** The stored turn, or null when TrueForge could not be asked; a refusal still throws. */
  private async tryRead(turn: Turn): Promise<Turn | null> {
    try {
      return await this.read(turn.sessionId, turn.id);
    } catch (error) {
      if (isRefusal(error) && statusCodeOf(error) !== HTTP_TOO_MANY_REQUESTS) throw error;
      this.logger.warn("trueforge_adapter.turn_read_failed", { sessionId: turn.sessionId, turnId: turn.id, error });
      return null;
    }
  }
}

/** One turn's event stream, reopened where it stopped however often it drops. */
class TurnEvents {
  public progressedAt = Date.now();
  private resumeFrom: string | undefined;
  /** How many events of each id were taken in: a message and all its deltas share one. */
  private readonly seen = new Map<string, number>();

  public constructor(private readonly client: TrueForge, private readonly turn: Turn, private readonly logger: Logger) {}

  /** Reads events until one changes the turn's state, or the stream drops, falls silent, or `remaining` runs out. */
  public async untilStateChange(remaining: () => number, signal: AbortSignal): Promise<void> {
    const request = new AbortController();
    try {
      const stream = await this.client.sessions.subscribeToTurn(
        this.turn.sessionId,
        this.turn.id,
        // Not "after" it: that would leave out the rest of a message still being written.
        this.resumeFrom === undefined ? {} : { fromEventId: this.resumeFrom },
        { ...SINGLE_ATTEMPT, abortSignal: AbortSignal.any([signal, request.signal]) },
      );
      const events = stream[Symbol.asyncIterator]();
      const replayed = new Map<string, number>();
      for (;;) {
        using silence = new Deadline(Math.min(STREAM_SILENCE_MS, Math.max(remaining(), 0)));
        const reading = events.next();
        reading.catch(() => undefined);
        const next = await Promise.race([reading, silence.expired]);
        if (!next) return;
        if (next.done) break;
        if (this.accept(next.value, replayed)) return;
      }
    } catch (error) {
      signal.throwIfAborted();
      // The place in the stream is gone: the next one starts over, and `accept` skips what was seen.
      if (isRefusal(error)) this.resumeFrom = undefined;
      this.logger.debug("trueforge_adapter.stream_dropped", { sessionId: this.turn.sessionId, turnId: this.turn.id, error });
    } finally {
      request.abort();
    }
    await delay(Math.min(STREAM_RETRY_MS, Math.max(remaining(), 0)), undefined, { signal }).catch(() => undefined);
  }

  /** Takes one event in; true when it is new and says the turn's state changed. `replayed` counts this stream's events by id. */
  private accept(event: TrueForgeApi.TurnStreamingEvent, replayed: Map<string, number>): boolean {
    this.resumeFrom = event.id;
    const count = (replayed.get(event.id) ?? 0) + 1;
    replayed.set(event.id, count);
    if (count <= (this.seen.get(event.id) ?? 0)) return false;
    this.seen.set(event.id, count);
    this.progressedAt = Date.now();
    return event.type === "turn.update" || event.type === "turn.done";
  }
}

/** What a send call posts. Arguments that are not a JSON object hold nothing, as such a call never ran. */
function sentContent(toolArguments: string): string[] {
  const content = parseToolPayload(toolArguments)?.content;
  return typeof content === "string" && content.trim() ? [content.trim()] : [];
}

/** Whether TrueForge answered and refused, so the request had no effect; a server error, a timeout or silence says nothing. */
function isRefusal(error: unknown): boolean {
  const status = statusCodeOf(error);
  return status !== undefined && status >= HTTP_BAD_REQUEST && status < HTTP_SERVER_ERROR && status !== HTTP_REQUEST_TIMEOUT;
}
