import { setTimeout as delay } from "node:timers/promises";

import type { TrueForge, TrueForgeApi } from "@truefoundry/trueforge-sdk";

import { Deadline } from "../../core/deadline";
import type { Logger } from "../../core/logger";
import { isRefusal, SINGLE_ATTEMPT } from "./requests";

/** How long a silent stream is trusted before the stored turn is read and the stream reopened. */
const STREAM_SILENCE_MS = 30_000;
const STREAM_RETRY_MS = 250;

/** One turn's event stream, reopened where it stopped however often it drops. */
export class TurnEvents {
  /** When the turn last did something new. */
  public progressedAt = Date.now();
  private resumeFrom: string | undefined;
  /** How many events of each id were taken in: a message and all its deltas share one. */
  private readonly seen = new Map<string, number>();

  public constructor(private readonly client: TrueForge, private readonly turn: TrueForgeApi.Turn, private readonly logger: Logger) {}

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
      if ((await this.readUntilStateChange(stream, remaining)) !== "dropped") return;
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

  public noteProgress(): void {
    this.progressedAt = Date.now();
  }

  private async readUntilStateChange(stream: AsyncIterable<TrueForgeApi.TurnStreamingEvent>, remaining: () => number): Promise<"changed" | "silent" | "dropped"> {
    const events = stream[Symbol.asyncIterator]();
    const replayed = new Map<string, number>();
    for (;;) {
      using silence = new Deadline(Math.min(STREAM_SILENCE_MS, Math.max(remaining(), 0)));
      const reading = events.next();
      reading.catch(() => undefined);
      const next = await Promise.race([reading, silence.expired]);
      if (!next) return "silent";
      if (next.done) return "dropped";
      if (this.accept(next.value, replayed)) return "changed";
    }
  }

  /** Takes one event in; true when it is new and says the turn's state changed. `replayed` counts this stream's events by id. */
  private accept(event: TrueForgeApi.TurnStreamingEvent, replayed: Map<string, number>): boolean {
    this.resumeFrom = event.id;
    const count = (replayed.get(event.id) ?? 0) + 1;
    replayed.set(event.id, count);
    if (count <= (this.seen.get(event.id) ?? 0)) return false;
    this.seen.set(event.id, count);
    this.noteProgress();
    return event.type === "turn.update" || event.type === "turn.done";
  }
}
