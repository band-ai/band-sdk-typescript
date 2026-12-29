import { evaluateAdapterResult, isSelfEcho } from "@band-ai/band-sdk-core";
import type { MessageDelivery } from "../../client/rest/messageDelivery";
import type { AgentEventListener, TurnStopMode } from "../../contracts/events";
import { isSyntheticTurn, type AdapterToolsProtocol, type FrameworkAdapter, type FrameworkAdapterInput, type PlatformMessageLike, type Preprocessor } from "../../contracts/protocols";
import { turnFailureLabel } from "../../core/coercion";
import { RecoverableTurnError } from "../../core/errors";
import type { Logger } from "../../core/logger";
import { overrideTools } from "../../core/overrideTools";
import { untilStopped } from "../../core/signals";
import { scopeTurnTools } from "../../core/turnScope";
import type { BandLink } from "../../platform/BandLink";
import { messageIdOf, type PlatformEvent } from "../../platform/events";
import { toPlatformMessage } from "../formatters";
import { announceUnresolvedPublications } from "../journal/announceUnresolved";
import { JournalFileError } from "../journal/errors";
import { journalingTools } from "../journal/journalTools";
import type { RoomJournal } from "../journal/RoomJournal";
import { bestEffort, GenerationClosedError, type JournalGeneration, type RoomHold } from "../journal/TurnJournal";
import { stopModeOf } from "../rooms/Execution";
import type { ExecutionContext } from "../rooms/ExecutionContext";
import { deliveringMessages } from "./messageDelivery";
import { revokedOnStop } from "./turnRevocation";
import { bindWorkingCycle } from "./workingState";

/** A turn's claim and acknowledgements: a failed mark is logged, never the turn's failure. */
const TURN_MARK = { bestEffort: true } as const;

/**
 * A turn's message as settling sees it: Band holds and settles it (`settles`),
 * or the runtime made it itself (`synthetic`) and only the room holds it.
 */
interface TurnMessage {
  id: string;
  settles: boolean;
  synthetic: boolean;
}

export interface TurnRunnerOptions {
  agentId: string;
  link: BandLink;
  adapter: FrameworkAdapter;
  preprocessor: Preprocessor<PlatformEvent>;
  emit: AgentEventListener;
  logger: Logger;
  /** The journal generation of the start now in flight, if it journals; read per use, since a stop closes it. */
  generation: () => JournalGeneration | undefined;
  /** The contact hub's room once it exists; its turns report no working state. */
  contactHubRoomId: () => string | undefined;
}

/** Runs one room event as a turn of the adapter, and settles the turn's message on Band and in the journal. */
export class TurnRunner {
  private readonly agentId: string;
  private readonly link: BandLink;
  private readonly adapter: FrameworkAdapter;
  private readonly preprocessor: Preprocessor<PlatformEvent>;
  private readonly emit: AgentEventListener;
  private readonly logger: Logger;
  private readonly generation: () => JournalGeneration | undefined;
  private readonly contactHubRoomId: () => string | undefined;

  public constructor(options: TurnRunnerOptions) {
    this.agentId = options.agentId;
    this.link = options.link;
    this.adapter = options.adapter;
    this.preprocessor = options.preprocessor;
    this.emit = options.emit;
    this.logger = options.logger;
    this.generation = options.generation;
    this.contactHubRoomId = options.contactHubRoomId;
  }

  /** A room message, from someone else, that the adapter says answers what its held turn waits on. */
  public isControlEvent(event: PlatformEvent): boolean {
    const adapter = this.adapter;
    if (event.type !== "message_created" || !event.roomId || !adapter.isControlMessage) {
      return false;
    }
    const message = toPlatformMessage(event.roomId, event.payload);
    return !isSelfEcho(message.senderId, message.senderType, this.agentId)
      && !isSyntheticTurn(message)
      && adapter.isControlMessage(message, event.roomId);
  }

  public async run(
    context: ExecutionContext,
    event: PlatformEvent,
    admitted: () => boolean,
    holdRoomUntil: (ended: Promise<void>) => void,
    stopped: AbortSignal,
  ): Promise<boolean> {
    if (!admitted() || stopped.aborted) return false;
    const input = await this.preprocessor.process(context, event, this.agentId);
    if (!admitted()) return false;
    if (!input) {
      this.logger.debug("preprocessor returned no input", {
        roomId: context.roomId,
        eventType: event.type,
        messageId: messageIdOf(event),
      });
      return false;
    }

    const isSynthetic = isSyntheticTurn(input.message);
    const message: TurnMessage = { id: String(input.message.id ?? ""), synthetic: isSynthetic, settles: Boolean(input.message.id) && !isSynthetic };
    // A turn that settles a message holds the room's journal for its whole run,
    // including the end it records: a release that lands meanwhile — the room left,
    // or reopening beside it — closes the handle only once the turn's hold ends.
    const hold = message.settles ? this.generation()?.holdRoom(context.roomId) : undefined;
    try {
      return await this.runTurn(context, input, message, admitted, holdRoomUntil, stopped, hold);
    } finally {
      hold?.end();
    }
  }

  private async runTurn(
    context: ExecutionContext,
    input: FrameworkAdapterInput,
    message: TurnMessage,
    admitted: () => boolean,
    holdRoomUntil: (ended: Promise<void>) => void,
    stopped: AbortSignal,
    hold: RoomHold | undefined,
  ): Promise<boolean> {
    const roomId = input.roomId;
    const messageId = message.id;
    // Not for a turn already cut short: it would open the journal of a room whose handling may have stopped.
    let journal: RoomJournal | undefined;
    if (hold && !stopped.aborted) {
      try {
        journal = await hold.journal;
      } catch (error) {
        // The generation closed while the journal opened: the turn is cut short,
        // as if the stop had landed before it started.
        if (error instanceof GenerationClosedError) {
          return await this.settleUnstartedTurn(context, input, message, stopModeOf(stopped) ?? "stop", false, undefined);
        }
        // Fail before the adapter runs, so nothing is delivered unjournaled; the
        // turn never started, so its preparation is given back for the next one.
        // Band sees only the kind: the error names local paths and identities.
        this.logger.error("The room's turn journal will not open; the turn fails", { roomId, messageId, error });
        const label = `The room's turn journal will not open (${journalFailureKind(error)}), so the turn failed rather than answer unjournaled`;
        this.emit({ type: "turn.failed", roomId, messageId, error: label });
        context.returnTurnPreparation(input);
        if (message.settles) {
          await this.link.markFailed(roomId, messageId, label, TURN_MARK);
        }
        throw new RecoverableTurnError(label, error);
      }
    }
    if (journal) {
      // A reply to this message a cut-short run left posting settles first, so the announce and the check below see it.
      await this.generation()?.settled(roomId, messageId);
      await announceUnresolvedPublications(journal, roomId, this.emit, this.logger);
    }
    // Preparing the turn awaits (a session's first turn hydrates its history), so a stop can land meanwhile.
    const stoppedWhilePreparing = stopModeOf(stopped);
    if (stoppedWhilePreparing) {
      return await this.settleUnstartedTurn(context, input, message, stoppedWhilePreparing, false, journal);
    }
    if (journal && (await this.settleEndedInbound(journal, roomId, messageId))) {
      // Nothing ran, so the next turn is prepared as this one was.
      context.returnTurnPreparation(input);
      return false;
    }

    if (message.settles) {
      await this.link.markProcessing(roomId, messageId, TURN_MARK);
    }

    if (!admitted()) return false;
    const stoppedBeforeStart = stopModeOf(stopped);
    if (stoppedBeforeStart) {
      return await this.settleUnstartedTurn(context, input, message, stoppedBeforeStart, true, journal);
    }
    const lease = roomId === this.contactHubRoomId() ? undefined : context.openWorkingCycle(
      (working, options) => this.link.reportActivity(roomId, working, options),
    );

    // History ids, not content: enough to tell what a cold-boot turn could recall.
    this.logger.debug("turn starting", {
      roomId,
      messageId,
      isSessionBootstrap: input.isSessionBootstrap,
      historyMessageIds: input.history.raw.map((entry) => entry.id),
    });
    const startedAt = Date.now();
    let succeeded = true;
    let caughtError: unknown;
    let started = false;
    let stopMode: TurnStopMode | null = null;
    // The adapter handed the turn's reply to work that outlives it (a decision wait).
    let detached = false;
    try {
      await lease?.ready;
      if (!admitted()) return false;
      if (!stopped.aborted) {
        this.emit({ type: "turn.started", roomId, messageId });
        started = true;
        // History reads pin this turn's inbound. A reply settles under this
        // turn's inbound through the turn's scope — one the turn's work keeps
        // when it is handed off and outlives the turn — never under whatever
        // the room is turning to next.
        const pinned = pinTurnInbound(input.tools, input.message);
        const cycled = lease ? bindWorkingCycle(pinned, lease) : pinned;
        // The turn's own side of the runtime's publications: a delivery-unknown
        // fences this turn's closing text, never a successor's.
        const journaled = journalingTools(cycled, this.logger);
        const delivering = message.settles
          ? deliveringMessages(journaled, this.messageDelivery(context, input, stopped))
          : journaled;
        // A call settles under this turn's inbound however it reaches the tools, and
        // a reply still in flight when this turn is cut short is refused.
        const tools = scopeTurnTools(
          revokedOnStop(delivering, stopped),
          { inbound: message.settles ? messageId : undefined, stopped },
        );
        const turn = this.adapter.onEvent({
          ...input,
          tools,
          holdRoomUntil: (ended) => {
            detached = true;
            holdRoomUntil(ended);
          },
        });
        const cut = await untilStopped(
          turn,
          stopped,
          (error) => this.logger.debug("A stopped turn failed after the runtime stopped waiting on it", { roomId, messageId, error }),
        );
        stopMode = cut ? stopModeOf(stopped) : null;
        if (stopMode) {
          // An adapter that cannot cancel keeps working: no other turn starts in the room until it ends.
          holdRoomUntil(turn.then(() => undefined, () => undefined));
        }
      }
    } catch (error) {
      succeeded = false;
      caughtError = error;
    } finally {
      await lease?.end();
    }
    if (!started) {
      const stoppedAtStart = stopModeOf(stopped);
      return stoppedAtStart !== null && admitted() && await this.settleUnstartedTurn(context, input, message, stoppedAtStart, true, journal);
    }
    // A turn that finished before the stop landed settles as usual.
    if (stopMode) {
      this.emit({ type: "turn.stopped", roomId, messageId, mode: stopMode });
      return admitted() && await this.settleCutShortMessage(context, message, stopMode, journal);
    }
    this.emit(succeeded
      ? { type: "turn.completed", roomId, messageId }
      : { type: "turn.failed", roomId, messageId, error: turnFailureLabel(caughtError) });
    if (!admitted()) return false;
    this.logger.debug("turn finished", { roomId, messageId, succeeded, durationMs: Date.now() - startedAt });

    if (message.settles) {
      const decision = evaluateAdapterResult(roomId, messageId, succeeded);
      if (decision.decision === "processed") {
        // Recorded first, so a restart before the mark below does not answer it again. Not for a
        // detached turn, whose reply may not have posted yet: it runs again, as without the journal.
        if (!detached) await this.recordTurnDone(journal, roomId, messageId);
        await this.link.markProcessed(roomId, messageId, TURN_MARK);
      } else {
        await this.link.markFailed(roomId, messageId, turnFailureLabel(caughtError), TURN_MARK);
      }
    }

    if (!succeeded) {
      throw caughtError;
    }
    return false;
  }

  /**
   * What the turn's message posts settle under: read back after its trigger,
   * past the room's credited posts. A session's first turn credits the own
   * posts its history holds, so one an earlier process made is never taken
   * for this turn's reply.
   */
  private messageDelivery(context: ExecutionContext, input: FrameworkAdapterInput, stopped: AbortSignal): MessageDelivery {
    if (input.isSessionBootstrap) {
      for (const entry of input.history.raw) {
        if (entry.sender_id === this.agentId && typeof entry.id === "string") context.attributedPosts.add(entry.id);
      }
    }
    return {
      selfId: this.agentId,
      anchor: { id: String(input.message.id), createdAt: input.message.createdAt },
      attributed: context.attributedPosts,
      stopped,
    };
  }

  /**
   * A cut-short turn's message. A stopped one is forgotten, so it runs again
   * once the room resumes: Band serves its own message again, left
   * `processing`, and a synthetic one only this room holds is run again by
   * the room, which the `true` result asks for. An interrupted one is consumed.
   */
  private async settleCutShortMessage(
    context: ExecutionContext,
    message: TurnMessage,
    mode: TurnStopMode,
    journal: RoomJournal | undefined,
  ): Promise<boolean> {
    this.logger.info("turn cut short", { roomId: context.roomId, messageId: message.id, mode });
    if (mode === "stop") {
      if (message.id) context.forgetMessage(message.id);
      return message.synthetic;
    }
    if (message.settles) {
      await this.recordTurnDone(journal, context.roomId, message.id);
      await this.link.markProcessed(context.roomId, message.id, TURN_MARK);
    }
    return false;
  }

  /**
   * A turn cut short before the adapter saw it gives back what preparing it
   * took, so the next turn is prepared as this one was. Its message is
   * settled as a cut-short one; an interrupt claims it first when it was not.
   */
  private async settleUnstartedTurn(
    context: ExecutionContext,
    input: FrameworkAdapterInput,
    message: TurnMessage,
    mode: TurnStopMode,
    claimed: boolean,
    journal: RoomJournal | undefined,
  ): Promise<boolean> {
    context.returnTurnPreparation(input);
    if (mode === "interrupt" && message.settles && !claimed) {
      await this.link.markProcessing(context.roomId, message.id, TURN_MARK);
    }
    return await this.settleCutShortMessage(context, message, mode, journal);
  }

  /**
   * Records that a turn ended, before its message is marked processed. A
   * failed write is logged and the mark goes ahead: it is the mark that
   * settles the message, and a lost record only lets a restart answer it again.
   */
  private async recordTurnDone(journal: RoomJournal | undefined, roomId: string, messageId: string): Promise<void> {
    if (!journal) return;
    if (!journal.accepting) {
      // The room's journal is closed (its handling stopped) or no longer admits records
      // (it owed an outcome it could not write); the mark below settles the message
      // as it would without the journal.
      this.logger.debug("Not recording a turn's end: its room's journal is closed or no longer admits records", { roomId, messageId });
      return;
    }
    await bestEffort(() => journal.turnDone(messageId), this.logger, "Failed to record a turn's end in the turn journal", { roomId, messageId });
  }

  /**
   * Before a turn starts. A message whose turn the journal shows ended was
   * answered before a restart that beat its processed mark: it is claimed and
   * marked processed, and not answered again. Resolves true when it was.
   */
  private async settleEndedInbound(journal: RoomJournal, roomId: string, messageId: string): Promise<boolean> {
    if (!journal.answered(messageId)) return false;
    this.logger.info("Message answered before a restart; marking it processed without a turn", { roomId, messageId });
    await this.link.markProcessing(roomId, messageId, TURN_MARK);
    await this.link.markProcessed(roomId, messageId, TURN_MARK);
    return true;
  }
}

/** `tools` whose room-history reads pin `inbound`, so a turn always sees the message it is answering. */
function pinTurnInbound(tools: AdapterToolsProtocol, inbound: PlatformMessageLike): AdapterToolsProtocol {
  const readRoomHistory = tools.readRoomHistory;
  if (!readRoomHistory) {
    return tools;
  }
  return overrideTools(tools, {
    readRoomHistory: (args = {}) => readRoomHistory.call(tools, { ...args, pinned: args.pinned ?? inbound }),
  });
}

/** What kind of journal failure a label may name without its local details. */
function journalFailureKind(error: unknown): string {
  if (error instanceof JournalFileError) return error.kind;
  return error instanceof Error ? error.name : "unknown";
}
