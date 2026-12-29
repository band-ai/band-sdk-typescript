/**
 * Stand-ins for the `phoenix` package's `Socket` and `Channel`. Load with
 * `await vi.hoisted(() => import(...))` so `vi.mock("phoenix")` can use them.
 * `FakeSocket.instances` is shared by every test in the file: call `reset()` in `beforeEach`.
 */
type Outcome = "ok" | "error" | "timeout" | "pending";

// Models Phoenix's real behavior: one join `Push` per channel, reused for
// every automatic rejoin. `.receive()` hooks registered on it accumulate
// and are re-fired on every settlement, never just the first.
class FakeJoinPush {
  private readonly hooks: Array<{
    status: Exclude<Outcome, "pending">;
    callback: (payload?: unknown) => void;
  }> = [];

  public receive(
    status: Outcome,
    callback: (payload?: unknown) => void,
  ): FakeJoinPush {
    if (status !== "pending") {
      this.hooks.push({ status, callback });
    }
    return this;
  }

  public settle(outcome: Exclude<Outcome, "pending">): void {
    for (const hook of this.hooks) {
      if (hook.status === outcome) {
        queueMicrotask(() =>
          hook.callback(outcome === "ok" ? {} : { error: outcome }),
        );
      }
    }
  }
}

export class FakeChannel {
  public readonly topic: string;
  public readonly handlers = new Map<
    string,
    (payload: Record<string, unknown>) => void
  >();
  public joinOutcome: Outcome = "ok";
  public leaveOutcome: Outcome = "ok";
  public leaveCallCount = 0;
  public readonly joinPush = new FakeJoinPush();
  private pendingLeaveCallbacks: Map<Outcome, (payload?: unknown) => void> | null = null;
  private nextRef = 1;

  public constructor(topic: string) {
    this.topic = topic;
  }

  public on(
    event: string,
    handler: (payload: Record<string, unknown>) => void,
  ): number {
    this.handlers.set(event, handler);
    return this.nextRef++;
  }

  public off(event: string, _ref?: number): void {
    this.handlers.delete(event);
  }

  public emit(event: string, payload: Record<string, unknown>): void {
    this.handlers.get(event)?.(payload);
  }

  public join(): FakeJoinPush {
    const outcome = this.joinOutcome;
    if (outcome !== "pending") {
      // Deferred, like a real server round-trip: `doJoin` registers its
      // receive hooks synchronously right after this returns, and they
      // must be in place before the settlement fires.
      queueMicrotask(() => this.joinPush.settle(outcome));
    }
    return this.joinPush;
  }

  /** Simulates Phoenix resending this channel's join push on a later
   *  automatic rejoin, without calling `.join()` again. */
  public settleRejoin(outcome: Exclude<Outcome, "pending">): void {
    this.joinPush.settle(outcome);
  }

  public leave(): {
    receive: (
      kind: Outcome,
      callback: (payload?: unknown) => void,
    ) => unknown;
  } {
    this.leaveCallCount += 1;
    if (this.leaveOutcome === "pending") {
      const callbacks = new Map<Outcome, (payload?: unknown) => void>();
      this.pendingLeaveCallbacks = callbacks;
      const chain = {
        receive: (kind: Outcome, callback: (payload?: unknown) => void) => {
          callbacks.set(kind, callback);
          return chain;
        },
      };
      return chain;
    }
    return this.receiver(this.leaveOutcome);
  }

  /** Settles a `leave()` call left pending via `leaveOutcome = "pending"`. */
  public settleLeave(outcome: Exclude<Outcome, "pending">): void {
    const callbacks = this.pendingLeaveCallbacks;
    this.pendingLeaveCallbacks = null;
    callbacks?.get(outcome)?.(outcome === "ok" ? {} : { error: outcome });
  }

  private receiver(outcome: Outcome): {
    receive: (
      kind: Outcome,
      callback: (payload?: unknown) => void,
    ) => unknown;
  } {
    const chain = {
      receive: (kind: Outcome, callback: (payload?: unknown) => void) => {
        if (kind === outcome && kind !== "pending") {
          queueMicrotask(() =>
            callback(kind === "ok" ? {} : { error: kind }),
          );
        }
        return chain;
      },
    };
    return chain;
  }
}

class FakeChannelList extends Array<FakeChannel> {
  public get(topic: string): FakeChannel | undefined {
    return this.find((channel) => channel.topic === topic);
  }

  public has(topic: string): boolean {
    return this.some((channel) => channel.topic === topic);
  }

  public delete(channelToDelete: FakeChannel): boolean {
    const index = this.indexOf(channelToDelete);
    if (index < 0) {
      return false;
    }
    this.splice(index, 1);
    return true;
  }
}

export class FakeSocket {
  public static readonly instances: FakeSocket[] = [];

  public readonly url: string;
  public readonly params: Record<string, unknown>;
  public readonly channels = new FakeChannelList();
  public readonly joinOutcomes = new Map<string, Outcome>();
  public disconnectCount = 0;
  public connectCount = 0;
  // A close handshake that stalls: phoenix's close callback never fires.
  public closeStalls = false;
  public conn: { readyState: number; close(): void } | null = null;
  /** Live connections the transport closed itself, so phoenix reconnects them. */
  public liveCloses = 0;
  private disconnectCallback?: () => void;
  // Bumped by disconnect(), so an open queued before it never fires, as a
  // real socket closed mid-handshake never opens.
  private connectGeneration = 0;
  private openHandler: (() => void) | null = null;
  private closeHandler:
    | ((event?: { code?: number; reason?: string }) => void)
    | null = null;
  private errorHandler: ((payload: unknown) => void) | null = null;
  private openSynchronously = false;

  public constructor(
    url: string,
    options: { params: Record<string, unknown> },
  ) {
    this.url = url;
    this.params = options.params;
    FakeSocket.instances.push(this);
  }

  public onOpen(handler: () => void): void {
    this.openHandler = handler;
  }

  public onClose(
    handler: (event?: { code?: number; reason?: string }) => void,
  ): void {
    this.closeHandler = handler;
  }

  public onError(handler: (payload: unknown) => void): void {
    this.errorHandler = handler;
  }

  public connect(): void {
    this.transportConnect();
  }

  // As in phoenix 1.8.16, every connect attempt passes through here.
  protected transportConnect(): void {
    this.connectCount += 1;
    this.conn = {
      readyState: 0,
      close: () => {
        this.liveCloses += 1;
        this.onConnClose({ code: 1000, reason: "" });
      },
    };
    const open = (): void => {
      this.conn!.readyState = 1;
      this.openHandler?.();
    };
    if (this.openSynchronously) {
      open();
      return;
    }
    const generation = this.connectGeneration;
    queueMicrotask(() => {
      if (generation === this.connectGeneration) {
        open();
      }
    });
  }

  /** Simulates phoenix's own reconnect: a new attempt whose socket opens at once. */
  public emitOpen(): void {
    this.openSynchronously = true;
    try {
      this.transportConnect();
    } finally {
      this.openSynchronously = false;
    }
  }

  // As in phoenix 1.8.16, every close passes through here before the close callbacks.
  protected onConnClose(event?: { code?: number; reason?: string }): void {
    if (this.conn) this.conn.readyState = 3;
    // A closed attempt never opens afterwards.
    this.connectGeneration += 1;
    this.closeHandler?.(event);
  }

  public disconnect(callback?: () => void): void {
    this.disconnectCount += 1;
    this.connectGeneration += 1;
    this.disconnectCallback = callback;
    if (this.conn) this.conn.readyState = 2;
    if (!this.closeStalls) {
      this.finishDisconnect();
    }
  }

  /** Phoenix can finish its bounded polling before the raw socket reaches CLOSED. */
  public finishDisconnect(readyState = 3): void {
    if (this.conn) this.conn.readyState = readyState;
    if (readyState === 3) this.onConnClose();
    const callback = this.disconnectCallback;
    this.disconnectCallback = undefined;
    callback?.();
  }

  public emitClose(event?: { code?: number; reason?: string }): void {
    this.onConnClose(event);
  }

  public channel(topic: string): FakeChannel {
    const channel = new FakeChannel(topic);
    channel.joinOutcome = this.joinOutcomes.get(topic) ?? "ok";
    this.channels.push(channel);
    return channel;
  }

  public remove(channel: FakeChannel): void {
    this.channels.delete(channel);
  }

  public emitError(payload: unknown): void {
    this.errorHandler?.(payload);
  }
}

export const reset = () => {
  FakeSocket.instances.splice(0, FakeSocket.instances.length);
};
