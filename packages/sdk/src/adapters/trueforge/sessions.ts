import { setTimeout as delay } from "node:timers/promises";

import type { TrueForge, TrueForgeApi } from "@truefoundry/trueforge-sdk";

import { NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../contracts/toolSchemas";
import { parseToolPayload } from "../../converters/shared";
import { Deadline } from "../../core/deadline";
import { BandSdkError, HTTP_TOO_MANY_REQUESTS, RuntimeStateError, statusCodeOf } from "../../core/errors";
import type { Logger } from "../../core/logger";
import type { PlatformMessage } from "../../runtime/types";
import type { BandTurn } from "./turn";
import { isRefusal, SINGLE_ATTEMPT } from "./requests";
import { TurnEvents } from "./turnEvents";
import { bandTurnOf } from "./turnInput";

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
    const calls = toolCallsIn(await this.storedEvents(turn));
    const argumentsOf = (tool: string) => calls.filter((call) => serverToolName(call) === tool).map((call) => call.function.arguments);
    const contents = [closingText(turn), ...argumentsOf(SEND_MESSAGE_TOOL_NAME).map(sentContent)].filter(Boolean);
    return { contents, declined: argumentsOf(NO_REPLY_TOOL_NAME).length > 0 };
  }

  /** What a paused turn waits for a person to do, in words, from its stored events. Empty when they do not say. */
  public async pendingRequests(turn: Turn): Promise<string[]> {
    try {
      const events = await this.storedEvents(turn);
      const resumedAt = events.map((event) => event.type === "turn.update" && event.state.status === "running").lastIndexOf(true);
      const toolNames = new Map(toolCallsIn(events).map((call) => [call.id, call.function.name]));
      return events.slice(resumedAt + 1).flatMap((event) => requestsIn(event, toolNames));
    } catch (error) {
      this.logger.warn("trueforge_adapter.pending_requests_unread", { sessionId: turn.sessionId, turnId: turn.id, error });
      return [];
    }
  }

  /** Whether TrueForge failed `turn` while setting it up, such as when it could not reach a connector; then nothing happened yet. */
  public async failedToStart(turn: Turn): Promise<boolean> {
    if (turn.state.status !== "error") return false;
    return (await this.storedEvents(turn)).every(({ type }) => type === "turn.created" || type === "turn.done");
  }

  /** Starts `turn`; a creation whose response was lost is looked up, never sent again. */
  public async start(session: Session, turn: BandTurn, content: string, connector: string): Promise<Turn> {
    try {
      const request = { ...SINGLE_ATTEMPT, headers: turn.requestHeaders(connector) };
      return (await this.client.sessions.createTurn(session.id, { input: [{ type: "user.message", content }] }, request)).data;
    } catch (error) {
      if (isRefusal(error)) throw error;
      const { own } = await this.findTurns(session, turn.message);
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
        follower.noteProgress();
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

  private async storedEvents(turn: Turn): Promise<TrueForgeApi.SessionEvent[]> {
    const events: TrueForgeApi.SessionEvent[] = [];
    for await (const event of await this.client.sessions.listTurnEvents(turn.sessionId, turn.id)) events.push(event);
    return events;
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

function toolCallsIn(events: readonly TrueForgeApi.SessionEvent[]): TrueForgeApi.ToolCall[] {
  return events.flatMap((event) => event.type === "model.message" ? event.toolCalls ?? [] : []);
}

/** A tool's name as its server gave it; the model may know it by another. */
function serverToolName({ toolInfo, function: { name } }: TrueForgeApi.ToolCall): string {
  return toolInfo.type === "mcp" ? toolInfo.name : name;
}

/** What a send call posts. Arguments that are not a JSON object hold nothing, as such a call never ran. */
function sentContent(toolArguments: string): string {
  const content = parseToolPayload(toolArguments)?.content;
  return typeof content === "string" ? content.trim() : "";
}

/** What `event` asks a person to do, in words. */
function requestsIn(event: TrueForgeApi.SessionEvent, toolNames: ReadonlyMap<string, string>): string[] {
  switch (event.type) {
    case "tool.approval_required":
      return event.toolCalls.map(({ id }) => `approval of ${toolNames.get(id) ?? "a tool call"}`);
    case "tool.response_required":
      return ["an answer to its question"];
    case "mcp.auth_required":
      return event.mcpServers.map(({ name }) => `a sign-in to ${name}`);
    default:
      return [];
  }
}
