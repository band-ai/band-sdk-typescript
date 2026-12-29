import { RuntimeStateError } from "../../../../src/core/errors";
import { Serializer } from "../../../../src/core/singleFlight";
import type { ControlObserver, DropObserver, ReconnectObserver, ReconnectSnapshot, StreamingTransport, TerminalObserver, TopicHandlers, TopicRejoinObserver } from "../../../../src/platform/streaming/transport";
import { WebSocketDisconnectError, type WebSocketDisconnectReason } from "../../../../src/platform/streaming/disconnectReason";
import { RecordLog } from "../../utils/recordLog";

type SessionOutcome = Pick<StreamingTransport, "getDisconnectReason" | "getTerminalError" | "onTerminal">;

/** The session-outcome part of `StreamingTransport` for a double whose session never fails. */
export abstract class NeverFailingTransport implements SessionOutcome {
  public getDisconnectReason(): WebSocketDisconnectReason | null {
    return null;
  }

  public getTerminalError(): WebSocketDisconnectError | null {
    return null;
  }

  public onTerminal(_observer: TerminalObserver): () => void {
    return () => undefined;
  }
}

type JoinLeaveOutcome = "ok" | "error";

/** Fake `StreamingTransport` driven by `emit(...)`, standing in for the network only. */
export class FakeTransport implements StreamingTransport {
  public readonly joinCalls: string[] = [];
  public readonly leaveCalls: string[] = [];
  /** Every currently-registered reconnect observer — a real transport only ever settles once per generation, but exposing the full set (rather than the last-registered one) lets a test assert exactly how many a caller has live at once. */
  public readonly observers = new Set<ReconnectObserver>();
  public readonly rejoinObservers = new Set<TopicRejoinObserver>();
  public readonly dropObservers = new Set<DropObserver>();
  public readonly controlObservers = new Set<ControlObserver>();
  /** Every topic bound, in order; await it to act once a subscription is in place. */
  public readonly bound = new RecordLog<string>();
  /** Every topic left, in order; await it to act once an unsubscribe has begun. */
  public readonly left = new RecordLog<string>();
  /** Every topic a join was asked for, as it was asked, before any gate holds it. */
  public readonly joining = new RecordLog<string>();
  public disconnectCount = 0;
  /** What `getDisconnectReason()` reports; a test sets it as a retried failure would. */
  public disconnectReason: WebSocketDisconnectReason | null = null;
  private terminalError: WebSocketDisconnectError | null = null;
  private readonly terminalObservers = new Set<TerminalObserver>();
  private readonly handlers = new Map<string, TopicHandlers>();
  private connected = false;
  private readonly joinOutcomes = new Map<string, JoinLeaveOutcome>();
  private readonly leaveOutcomes = new Map<string, JoinLeaveOutcome>();
  private readonly joinGates = new Map<string, Promise<void>>();
  private readonly leaveGates = new Map<string, Promise<void>>();
  private connectGate: Promise<void> = Promise.resolve();
  private releaseConnectGate: (() => void) | null = null;
  private connectError: unknown = null;
  private readonly reconnectDeliveries = new Serializer();

  /** As the transport contract asks, an abort of `signal` rejects a connect still waiting. */
  public async connect(signal?: AbortSignal): Promise<void> {
    // Like the real transport, a session that ended for good never connects again.
    if (this.terminalError) {
      throw this.terminalError;
    }
    const aborted = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new RuntimeStateError("Transport connect was aborted"));
      if (signal?.aborted) {
        onAbort();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => undefined);
    await Promise.race([this.connectGate, aborted]);
    if (this.connectError) {
      // As the contract asks, a terminal connect failure ends the session before connect rejects.
      if (this.connectError instanceof WebSocketDisconnectError && !this.connectError.reason.retryable) {
        this.terminate(this.connectError);
      }
      throw this.connectError;
    }
    this.connected = true;
  }

  public getDisconnectReason(): WebSocketDisconnectReason | null {
    return this.disconnectReason;
  }

  public getTerminalError(): WebSocketDisconnectError | null {
    return this.terminalError;
  }

  public onTerminal(observer: TerminalObserver): () => void {
    this.terminalObservers.add(observer);
    return () => {
      this.terminalObservers.delete(observer);
    };
  }

  /** Ends the session for good, as a terminal verdict does. */
  public terminate(error: WebSocketDisconnectError): void {
    this.terminalError = error;
    this.disconnectReason = error.reason;
    this.connected = false;
    for (const observer of [...this.terminalObservers]) {
      observer(error);
    }
  }

  /** Makes every future `connect()` call reject with `error` until cleared. */
  public failConnect(error: unknown): void {
    this.connectError = error;
  }

  public clearConnectFailure(): void {
    this.connectError = null;
  }

  public async disconnect(): Promise<void> {
    this.disconnectCount += 1;
    this.connected = false;
  }

  /** Blocks every `connect()` call until the returned function runs. */
  public gateConnect(): void {
    this.connectGate = new Promise((resolve) => {
      this.releaseConnectGate = resolve;
    });
  }

  public releaseConnection(): void {
    this.releaseConnectGate?.();
    this.releaseConnectGate = null;
  }

  public async join(topic: string, handlers: TopicHandlers): Promise<void> {
    this.joinCalls.push(topic);
    this.joining.record(topic);
    // Mirrors the real transport's `if (this.channels.has(topic)) { return; }`
    // fast path: once a topic is bound, a later join() call must not silently
    // rebind it to different handlers.
    if (this.handlers.has(topic)) {
      return;
    }
    const gate = this.joinGates.get(topic);
    if (gate) {
      await gate;
    }
    if (this.joinOutcomes.get(topic) === "error") {
      throw new Error(`join failed: ${topic}`);
    }
    this.handlers.set(topic, handlers);
    this.bound.record(topic);
  }

  public async leave(topic: string): Promise<void> {
    this.leaveCalls.push(topic);
    this.left.record(topic);
    const gate = this.leaveGates.get(topic);
    if (gate) {
      await gate;
    }
    if (this.leaveOutcomes.get(topic) === "error") {
      throw new Error(`leave failed: ${topic}`);
    }
    this.handlers.delete(topic);
  }

  private gate(gates: Map<string, Promise<void>>, topic: string): () => void {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.set(topic, gate);
    return () => {
      gates.delete(topic);
      release();
    };
  }

  /** Blocks every `join(topic, ...)` call until the returned function runs. */
  public gateJoin(topic: string): () => void {
    return this.gate(this.joinGates, topic);
  }

  public gateLeave(topic: string): () => void {
    return this.gate(this.leaveGates, topic);
  }

  private setOutcome(outcomes: Map<string, JoinLeaveOutcome>, topic: string, outcome: JoinLeaveOutcome): void {
    outcomes.set(topic, outcome);
  }

  private clearOutcome(outcomes: Map<string, JoinLeaveOutcome>, topic: string): void {
    outcomes.delete(topic);
  }

  public failJoin(topic: string): void {
    this.setOutcome(this.joinOutcomes, topic, "error");
  }

  public failLeave(topic: string): void {
    this.setOutcome(this.leaveOutcomes, topic, "error");
  }

  public clearJoinFailure(topic: string): void {
    this.clearOutcome(this.joinOutcomes, topic);
  }

  public clearLeaveFailure(topic: string): void {
    this.clearOutcome(this.leaveOutcomes, topic);
  }

  public joinCountOf(topic: string): number {
    return this.joinCalls.filter((t) => t === topic).length;
  }

  /** As the contract asks: resolves on `signal`'s abort, rejects once the session ends for good. */
  public async runForever(signal?: AbortSignal): Promise<void> {
    if (this.terminalError) {
      throw this.terminalError;
    }
    if (!signal) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const stopObserving = this.onTerminal(reject);
      signal.addEventListener("abort", () => {
        stopObserving();
        resolve();
      }, { once: true });
    });
  }

  public async emit(topic: string, event: string, payload: Record<string, unknown>): Promise<void> {
    const topicHandlers = this.handlers.get(topic);
    const handler = topicHandlers?.[event];
    if (!handler) {
      throw new Error(`No handler for ${topic}/${event}`);
    }

    await Promise.resolve(handler(payload));
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public hasTopic(topic: string): boolean {
    return this.handlers.has(topic);
  }

  public onReconnected(observer: ReconnectObserver): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  public onDropped(observer: DropObserver): () => void {
    this.dropObservers.add(observer);
    return () => this.dropObservers.delete(observer);
  }

  public onTopicRejoined(observer: TopicRejoinObserver): () => void {
    this.rejoinObservers.add(observer);
    return () => this.rejoinObservers.delete(observer);
  }

  public onControl(observer: ControlObserver): () => void {
    this.controlObservers.add(observer);
    return () => this.controlObservers.delete(observer);
  }

  /** Pushes an `agent.control` payload as Band does on the agent's control channel. */
  public pushControl(payload: Record<string, unknown>): void {
    for (const observer of [...this.controlObservers]) {
      observer(payload);
    }
  }

  /** Simulates one channel rejoining on a socket that never dropped. */
  public triggerRejoin(topic: string): void {
    for (const observer of [...this.rejoinObservers]) {
      observer(topic);
    }
  }

  /** Simulates a live connection drop the transport will retry on its own. */
  public triggerDrop(reason: WebSocketDisconnectReason = {
    source: "websocket_close",
    code: "websocket.closed",
    message: "dropped",
    retryable: true,
    closeCode: 1006,
    closeReason: null,
  }): void {
    this.connected = false;
    this.disconnectReason = reason;
    // Unisolated, unlike the real transport: a throwing drop observer is an SDK bug the test should fail on.
    for (const observer of [...this.dropObservers]) {
      observer(reason);
    }
  }

  /**
   * Simulates a settled transport-level reconnect for tests driving BandLink's observer(s).
   * Like the real transport, deliveries run one at a time, so a reconnect queues behind
   * a slower earlier one and its socket can drop before its observers start.
   */
  public triggerReconnect(
    snapshot: Omit<ReconnectSnapshot, "attemptedTopics"> &
      Partial<Pick<ReconnectSnapshot, "attemptedTopics">>,
  ): Promise<void> {
    this.connected = true;
    const full: ReconnectSnapshot = {
      ...snapshot,
      attemptedTopics: snapshot.attemptedTopics ?? snapshot.joinedTopics,
    };
    const observers = [...this.observers];
    return this.reconnectDeliveries.run(async () => {
      await Promise.all(observers.map((observer) => observer(full)));
    });
  }
}
