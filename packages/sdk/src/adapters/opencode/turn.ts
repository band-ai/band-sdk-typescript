import { createDeferred } from "../../core/deferred";
import type { RecoverableTurnError } from "../../core/errors";
import type { TurnTools } from "../../core/turn";
import { trackNativeActivity, type NativeActivity } from "../../runtime/turns/workingState";
import { opencodeMessageId } from "./messageId";

// "completed" came from OpenCode; "cancelled" exits quietly and skips the timeout abort.
export type TurnEndOutcome = "completed" | "cancelled";

/** One turn's state. A turn is still current while its room's `turn` is this object. */
export class OpencodeTurn {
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
  // The adapter's turn watch rethrows it, even after the turn backgrounded.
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
