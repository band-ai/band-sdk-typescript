import type { HistoryConverter, MessagingTools, PlatformMessageLike } from "../../contracts/protocols";
import type { AgentEventListener, RoomAgentIdentity } from "../../contracts/events";
import { asErrorMessage } from "../../core/coercion";
import { resolveLogger, type Logger } from "../../core/logger";
import { reportProviderTurnFailure } from "../../core/providerFailure";
import { SimpleAdapter } from "../../core/simpleAdapter";
import { isolatedListener } from "../../runtime/agentEvents";
import { RoomWorkspaces, type RoomWorkspaceOptions } from "./roomWorkspace";

const ADAPTER_STOPPED_ERROR = "Adapter is stopped; start it again before sending messages";

/** One room's adapter: owns that room's agent process and nothing shared. */
export type RoomEngine<H, TTools> = SimpleAdapter<H, TTools> & {
  onRuntimeStop(): Promise<void>;
  isControlMessage?(message: PlatformMessageLike, roomId: string): boolean;
  /** Starts the room's agent process now rather than on its first message, resolving with what it said about itself. */
  warm?(): Promise<RoomAgentIdentity>;
};

export interface RoomScopedAdapterOptions<H> extends RoomWorkspaceOptions {
  historyConverter?: HistoryConverter<H>;
  logger?: Logger;
}

interface RoomEntry<E> {
  engine: E;
  ready: Promise<void>;
}

/**
 * Public adapter that gives every room its own engine, created on the room's
 * first message with the room's own workspace, and stopped when the room
 * leaves. Rooms share nothing, so one room's failure cannot reach another.
 */
export abstract class RoomScopedAdapter<H, TTools extends MessagingTools, E extends RoomEngine<H, TTools>>
  extends SimpleAdapter<H, TTools>
{
  private readonly roomLogger: Logger;
  private readonly workspaces: RoomWorkspaces;
  private readonly rooms = new Map<string, RoomEntry<E>>();
  // A room that rejoins while its old engine is still closing waits on this.
  private readonly closing = new Map<string, Promise<void>>();
  private stopped = false;
  /** Where engines report local events; a no-op until a sink is attached. Never throws. */
  protected observer: AgentEventListener = () => {};

  protected constructor(options: RoomScopedAdapterOptions<H>) {
    super({ historyConverter: options.historyConverter });
    this.roomLogger = resolveLogger(options.logger);
    this.workspaces = new RoomWorkspaces(options);
  }

  /** Builds the engine for one room; `workspace` is its claimed real path. */
  protected abstract createRoom(roomId: string, workspace: string): E;

  /** Isolated here, so a failing sink cannot change room cleanup, permission answers or errors. */
  public attachObserver(sink: AgentEventListener): void {
    this.observer = isolatedListener(sink, this.roomLogger);
  }

  public override async onStarted(agentName: string, agentDescription: string): Promise<void> {
    await super.onStarted(agentName, agentDescription);
    this.stopped = false;
  }

  public async onMessage(
    message: PlatformMessageLike,
    tools: TTools,
    history: H,
    participantsMessage: string | null,
    contactsMessage: string | null,
    context: { isSessionBootstrap: boolean; roomId: string },
  ): Promise<void> {
    let engine: E;
    try {
      engine = await this.engineFor(context.roomId);
    } catch (error) {
      // Reported as a turn failure: a plain throw here would stop the whole runtime.
      return reportProviderTurnFailure(tools, this.roomLogger, this.provider, "room_scoped_adapter.room_unavailable", error, {
        roomId: context.roomId,
      });
    }
    await engine.onMessage(message, tools, history, participantsMessage, contactsMessage, context);
  }

  /** Asks the room's own engine; a room with no engine yet has nothing to answer. */
  public isControlMessage(message: PlatformMessageLike, roomId: string): boolean {
    return this.roomEngine(roomId)?.isControlMessage?.(message, roomId) ?? false;
  }

  /** The room's engine, or undefined while the room has none. */
  protected roomEngine(roomId: string): E | undefined {
    return this.rooms.get(roomId)?.engine;
  }

  /**
   * Builds and starts the room's engine now, rather than on the room's first
   * message, and resolves with what its agent said about itself; a failure is
   * reported as `room.failed`, as it would be then.
   */
  public async warmRoom(roomId: string): Promise<RoomAgentIdentity | null> {
    const engine = await this.engineFor(roomId);
    return (await engine.warm?.()) ?? null;
  }

  /** Stops the room's engine without waiting for its process to exit. */
  public override async onCleanup(roomId: string): Promise<void> {
    this.retireRoom(roomId, async (engine) => {
      await engine.onCleanup(roomId);
      await engine.onRuntimeStop();
    });
  }

  public async onRuntimeStop(): Promise<void> {
    await this.stop();
  }

  /** Stops every room's engine at once and waits for all of them. */
  public async stop(): Promise<void> {
    this.stopped = true;
    for (const roomId of [...this.rooms.keys()]) {
      this.retireRoom(roomId, (engine) => engine.onRuntimeStop());
    }
    await Promise.all(this.closing.values());
  }

  private retireRoom(roomId: string, close: (engine: E) => Promise<void>): void {
    const entry = this.rooms.get(roomId);
    if (!entry) {
      return;
    }
    this.rooms.delete(roomId);
    const closed: Promise<void> = this.closeRoom(roomId, entry, close).finally(() => {
      if (this.closing.get(roomId) === closed) {
        this.closing.delete(roomId);
      }
      // A rejoined room already holds this claim again.
      if (!this.rooms.has(roomId)) {
        this.workspaces.release(roomId);
      }
    });
    this.closing.set(roomId, closed);
  }

  // Synchronous up to the returned promise, so two concurrent first turns in
  // one room cannot build two engines.
  private engineFor(roomId: string): Promise<E> {
    if (this.stopped) {
      return Promise.reject(new Error(ADAPTER_STOPPED_ERROR));
    }
    const existing = this.rooms.get(roomId);
    if (existing) {
      return existing.ready.then(() => existing.engine);
    }
    let engine: E;
    try {
      engine = this.createEngine(roomId);
    } catch (error) {
      this.reportRoomFailed(roomId, error);
      throw error;
    }
    const entry: RoomEntry<E> = { engine, ready: this.startRoom(roomId, engine) };
    this.rooms.set(roomId, entry);
    // A room that failed to start is dropped, so its next message tries again.
    entry.ready.catch((error: unknown) => {
      this.reportRoomFailed(roomId, error);
      if (this.rooms.get(roomId) === entry) {
        void this.onCleanup(roomId);
      }
    });
    return entry.ready.then(() => engine);
  }

  /** Claims the room's workspace and builds its engine, releasing the claim if that fails. */
  private createEngine(roomId: string): E {
    const workspace = this.workspaces.claim(roomId);
    try {
      return this.createRoom(roomId, workspace);
    } catch (error) {
      this.workspaces.release(roomId);
      throw error;
    }
  }

  /** The room's engine could not be claimed, built or started. */
  private reportRoomFailed(roomId: string, error: unknown): void {
    this.observer({ type: "room.failed", roomId, error: asErrorMessage(error) });
  }

  private async startRoom(roomId: string, engine: E): Promise<void> {
    await this.closing.get(roomId);
    await engine.onStarted(this.agentName, this.agentDescription);
  }

  // Never rejects: a failure is logged, so shutdown and rejoin always proceed.
  private async closeRoom(roomId: string, { engine, ready }: RoomEntry<E>, close: (engine: E) => Promise<void>): Promise<void> {
    await ready.catch(() => undefined);
    try {
      await close(engine);
    } catch (error) {
      this.roomLogger.warn("room_scoped_adapter.room_close_failed", { roomId, error: asErrorMessage(error) });
    }
  }
}
