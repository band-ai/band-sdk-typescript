import { stat } from "node:fs/promises";
import type { FrameworkAdapter, Preprocessor } from "../contracts/protocols";
import type { ContactEvent, PlatformEvent } from "../platform/events";
import { BandLink, type BandLinkOptions } from "../platform/BandLink";
import { AgentRuntime } from "./rooms/AgentRuntime";
import { roomIdOf } from "./rooms/subscriptions";
import {
  parseSessionConfig,
  type AgentConfig,
  type ContactEventConfig,
  type ResolvedSessionConfig,
  type SessionConfig,
} from "./types";
import type { PlatformMessage } from "./types";
import type { ParticipantRecord, MetadataMap } from "../contracts/dtos";
import { RuntimeStateError, UnsupportedFeatureError, ValidationError } from "../core/errors";
import { DefaultPreprocessor } from "./preprocessing/DefaultPreprocessor";
import { ContactEventHandler } from "./ContactEventHandler";
import { ExecutionContext, type ExecutionContextOptions } from "./rooms/ExecutionContext";
import type { RuntimeLifecycleState } from "./lifecycle";
import { LifecycleTracker, SingleFlight, isLegalRuntimeTransition, startWithGate, toLifecycleError } from "./lifecycle";
import { combineTeardownErrors, isolateTeardown } from "../core/teardown";
import { resolveLogger, type Logger } from "../core/logger";
import { Limiter } from "../core/singleFlight";
import { turnFailureLabel } from "../core/coercion";
import type { AgentEventListener } from "../contracts/events";
import type { AgentControl, AgentControlMode } from "../platform/control";
import { ControlDeduplicator, controlTargets } from "./control";
import { TurnRunner } from "./turns/TurnRunner";
import { AgentEventHub } from "./agentEvents";
import { announceUnresolvedPublications } from "./journal/announceUnresolved";
import { bestEffort, GenerationClosedError, TurnJournal, type JournalGeneration } from "./journal/TurnJournal";
import { hasErrorCode } from "./journal/records";
import { PublicationEngine } from "./journal/publication";
import { canonicalPlatformIdentity } from "./journal/identity";

/** Trigger of the cleanup `stop()` that `start()` runs on its own failure path. */
const START_CLEANUP_TRIGGER = "start-failed";

export interface AllowRoomOptions {
  /** Start the room's agent process now, reporting `room.ready` or `room.failed`, rather than on its first message. */
  warm?: boolean;
}

export interface PlatformRuntimeOptions {
  agentId: string;
  apiKey: string;
  wsUrl?: string;
  restUrl?: string;
  link?: BandLink;
  linkOptions?: Omit<BandLinkOptions, "agentId" | "apiKey">;
  preprocessor?: Preprocessor<PlatformEvent>;
  sessionConfig?: SessionConfig;
  contactConfig?: ContactEventConfig;
  agentConfig?: AgentConfig;
  logger?: Logger;
  onParticipantAdded?: (roomId: string, participant: ParticipantRecord) => Promise<void> | void;
  onParticipantRemoved?: (roomId: string, participantId: string) => Promise<void> | void;
  roomFilter?: (room: MetadataMap) => boolean;
  contextFactory?: (roomId: string, defaults: ExecutionContextOptions) => ExecutionContext;
  identity?: {
    name: string;
    description?: string | null;
  };
}

/** How many room journals a start's recovery opens at once; the rest queue. */
export const RECOVERY_SLOTS = 8;

export class PlatformRuntime implements AsyncDisposable {
  private readonly _agentId: string;
  private readonly _apiKey: string;
  private readonly _wsUrl?: string;
  private readonly _restUrl?: string;
  private readonly preprocessor: Preprocessor<PlatformEvent>;
  private readonly sessionConfig: ResolvedSessionConfig;
  /** Set with `sessionConfig.journalDir`: the agent's identity-bound v2 journal, activated per start. */
  private readonly journals?: TurnJournal;
  /** The start in flight's journal generation: its rooms, the ownership it holds, and the publications it admitted. */
  private generation?: JournalGeneration;
  /** A start's journal activation in flight; it installs `generation`, which a stop superseding the start closes. */
  private activation?: Promise<void>;
  /**
   * The room admissions recovering a start open their journals at a bounded
   * pace: a platform admitting hundreds of rooms at once would otherwise open
   * hundreds of journal files in the same instant, and a start's recovery is
   * measured in descriptors, not just in outcomes.
   */
  private readonly recoveries = new Limiter(RECOVERY_SLOTS);
  private readonly contactConfig?: ContactEventConfig;
  private readonly agentConfig?: AgentConfig;
  private readonly linkOptions?: Omit<BandLinkOptions, "agentId" | "apiKey">;
  private readonly configuredIdentity?: {
    name: string;
    description?: string | null;
  };
  private readonly logger: Logger;
  private readonly _onParticipantAdded?: (roomId: string, participant: ParticipantRecord) => Promise<void> | void;
  private readonly _onParticipantRemoved?: (roomId: string, participantId: string) => Promise<void> | void;
  private readonly _roomFilter?: (room: MetadataMap) => boolean;
  /** Rooms the host allowed: handled even where `roomFilter` declines them. Kept across restarts. */
  private readonly allowedRooms = new Set<string>();
  /** Rooms the host asked to warm on allow; warmed when start or a running allow admits them. Kept across restarts. */
  private readonly warmRooms = new Set<string>();
  /** Rooms the host denied: paused with source `host` until allowed. Kept across restarts. */
  private readonly hostPausedRooms = new Set<string>();
  private readonly _contextFactory?: (roomId: string, defaults: ExecutionContextOptions) => ExecutionContext;

  private readonly events: AgentEventHub;
  /** Stops relaying link changes and control signals; held from start until the matching stop. */
  private stopObservingLink: (() => void) | null = null;
  private readonly controlIds = new ControlDeduplicator();
  private readonly lifecycle: LifecycleTracker<RuntimeLifecycleState>;
  private linkInstance?: BandLink;
  private initPromise: Promise<void> | null = null;
  private runtime?: AgentRuntime;
  private contactHandler?: ContactEventHandler;
  private activeAdapter?: FrameworkAdapter;
  private readonly startGate = new SingleFlight<void>();
  private readonly stopGate = new SingleFlight<boolean>();
  private _agentName = "";
  private _agentDescription = "";
  private contactHubRoomId?: string;
  private contactsSubscribed = false;

  public constructor(options: PlatformRuntimeOptions) {
    if (!options.agentId || options.agentId.trim() === "") {
      throw new ValidationError(
        "agentId is required and must be a non-empty string. Use loadAgentConfig() to load credentials from agent_config.yaml.",
      );
    }

    if (!options.apiKey || options.apiKey.trim() === "") {
      throw new ValidationError(
        "apiKey is required and must be a non-empty string. Use loadAgentConfig() to load credentials from agent_config.yaml.",
      );
    }

    this._agentId = options.agentId;
    this._apiKey = options.apiKey;
    this._wsUrl = options.wsUrl;
    this._restUrl = options.restUrl;
    this.linkInstance = options.link;
    // An explicit top-level logger wins over a link-specific one; absent
    // both, `logger` stays unset so `BandLink` falls back to its own default
    // rather than being forced into this runtime's `NoopLogger`.
    this.linkOptions = {
      ...options.linkOptions,
      logger: options.logger ?? options.linkOptions?.logger,
    };
    this.preprocessor = options.preprocessor ?? new DefaultPreprocessor();
    this.sessionConfig = parseSessionConfig(options.sessionConfig);
    this.contactConfig = options.contactConfig;
    this.agentConfig = options.agentConfig;
    this.logger = resolveLogger(options.logger);
    this.journals = this.sessionConfig.journalDir === undefined
      ? undefined
      : new TurnJournal(this.sessionConfig.journalDir, options.agentId, {
        logger: this.logger,
      });
    this.events = new AgentEventHub(this.logger);
    this.configuredIdentity = options.identity;
    this._onParticipantAdded = options.onParticipantAdded;
    this._onParticipantRemoved = options.onParticipantRemoved;
    this._roomFilter = options.roomFilter;
    this._contextFactory = options.contextFactory;
    this.lifecycle = new LifecycleTracker<RuntimeLifecycleState>({ status: "not_started" }, {
      owner: "PlatformRuntime",
      logContext: { agentId: this._agentId },
      logger: this.logger,
      isLegalTransition: isLegalRuntimeTransition,
    });
  }

  /** Adds a listener for this agent's local events; the returned function removes it. */
  public observe(listener: AgentEventListener): () => void {
    return this.events.observe(listener);
  }

  private observeLink(): void {
    const stopConnection = this.link.onConnectionChange(this.events.emit);
    const stopControl = this.link.onControl((control) => this.applyControl(control));
    const stopObservedStops = this.link.onExecutionStopped((roomId) => this.observeBandStop(roomId));
    this.stopObservingLink = () => {
      stopConnection();
      stopControl();
      stopObservedStops();
    };
    // A borrowed link may already be up, and its connect() then reports nothing.
    if (this.link.isConnected()) {
      this.events.emit({ type: "link.connected", reconnected: false });
    }
  }

  private unobserveLink(): void {
    this.stopObservingLink?.();
    this.stopObservingLink = null;
  }

  /**
   * Band refused a request in `roomId` as stopped, so its stop push was missed
   * or is still on its way: pause the room now, synchronously, so the turn that
   * made the request is cut short before it settles its message, then cancel it.
   */
  private observeBandStop(roomId: string): void {
    const runtime = this.runtime;
    const adapter = this.activeAdapter;
    if (!runtime || !adapter || !this.pauseForBand(runtime, roomId)) {
      return;
    }
    this.logger.info("Band has stopped the agent in a room; pausing it", { roomId });
    this.cancelAdapterTurn(adapter, roomId);
  }

  /** Pauses `roomId` for Band, reporting it; false when Band's pause already held it. */
  private pauseForBand(runtime: AgentRuntime, roomId: string): boolean {
    if (!runtime.pauseRoom(roomId, "band")) {
      return false;
    }
    this.events.emit({ type: "room.paused", roomId, source: "band" });
    return true;
  }

  private reportBandResumed(roomId: string): void {
    this.events.emit({ type: "room.resumed", roomId, source: "band" });
  }

  /** Band played `roomId`, by its push or as a check found: lifts its pause and catches it up. */
  private playBand(roomId: string): void {
    if (this.runtime?.playRoom(roomId)) {
      this.reportBandResumed(roomId);
    }
  }

  /**
   * Applies one `agent.control` signal to the rooms it reaches, all at once,
   * so signals apply in arrival order and only to rooms still handled. A
   * signal that reaches no handled room is not remembered, so a repeat can
   * still apply once the room is handled.
   */
  private applyControl(control: AgentControl): void {
    // Every agent.control push from Band carries an execution id, and the
    // per-execution endpoint's push names that id and no room. A stop or
    // interrupt there would fan out to every room, which no per-execution
    // cancel asks for: drop it and log. A play lifts no pause either: it
    // runs the missed-play check in every room Band has stopped, and a room
    // resumes only once its own /next serves it a message. Agent-wide
    // pushes without an execution id are not sent by the platform; that path
    // stays as the SDK's contract.
    if (control.roomId === null && control.executionId !== null) {
      if (control.mode === "play") {
        this.logger.info("Control play addressed to one execution named no room; checking the Band-stopped rooms for their own plays", { correlationId: control.correlationId, executionId: control.executionId });
        this.runtime?.probeBandStoppedRooms();
      } else {
        this.logger.info("Control signal addressed to one execution named no room; dropping it", { mode: control.mode, correlationId: control.correlationId, executionId: control.executionId });
      }
      return;
    }
    const runtime = this.runtime;
    const adapter = this.activeAdapter;
    const roomIds = runtime ? controlTargets(control, runtime.handledRoomIds()) : [];
    if (!runtime || !adapter || roomIds.length === 0) {
      this.logger.info("Control signal reached no handled room", { mode: control.mode, roomId: control.roomId, scope: control.scope });
      return;
    }
    if (!this.controlIds.firstSighting(control)) {
      this.logger.debug("Ignoring a repeated control signal", { correlationId: control.correlationId });
      return;
    }
    this.logger.info("Applying control signal", {
      mode: control.mode,
      scope: control.scope,
      rooms: roomIds.length,
      correlationId: control.correlationId,
      executionId: control.executionId,
    });
    for (const roomId of roomIds) {
      this.applyControlToRoom(runtime, adapter, roomId, control.mode);
    }
  }

  private applyControlToRoom(runtime: AgentRuntime, adapter: FrameworkAdapter, roomId: string, mode: AgentControlMode): void {
    switch (mode) {
      case "stop":
        this.pauseForBand(runtime, roomId);
        // Also reaches work the adapter kept running after its handler returned.
        this.cancelAdapterTurn(adapter, roomId);
        return;
      case "play":
        this.playBand(roomId);
        return;
      case "interrupt":
        if (!runtime.interruptTurn(roomId)) {
          this.logger.debug("Interrupt found no running turn in the room", { roomId });
        }
        this.cancelAdapterTurn(adapter, roomId);
        return;
    }
  }

  /**
   * Asks the adapter to cancel the room's turn without waiting on it: a cancel
   * is third-party work that may never settle, and no later signal waits on it.
   */
  private cancelAdapterTurn(adapter: FrameworkAdapter, roomId: string): void {
    void Promise.resolve()
      .then(() => adapter.cancelTurn?.(roomId))
      .catch((error: unknown) => {
        this.logger.warn("Adapter failed to cancel a stopped turn", { roomId, error });
      });
  }

  /** Whether the agent handles `room`: one the host allowed, else one `roomFilter` admits, else every room. */
  private admitsRoom(room: MetadataMap): boolean {
    const roomId = roomIdOf(room);
    if (roomId !== undefined && this.allowedRooms.has(roomId)) {
      return true;
    }
    return this._roomFilter?.(room) ?? true;
  }

  /**
   * Whether start's existing-room hydration should subscribe to `room` now.
   * Declined by `roomFilter`, or pending a warm allow, are admitted later by
   * `admitAllowedMemberRooms` (and warmed there when requested). Reconnect
   * still uses {@link admitsRoom}.
   */
  private listsRoomOnStart(room: MetadataMap): boolean {
    const roomId = roomIdOf(room);
    if (roomId !== undefined && this.warmRooms.has(roomId)) {
      return false;
    }
    return this._roomFilter?.(room) ?? true;
  }

  /**
   * Lets the agent handle `roomId` again, for the host: lifts the pause
   * `denyRoom` put on it, and admits it even where `roomFilter` declines it,
   * at once if Band lists the agent in it, otherwise when Band adds the agent.
   * The allow sticks as a filter override for this runtime; a later deny
   * pauses turns but leaves that override. With `warm`, a member room has its
   * agent process started when start (or a running `allow`) admits it, and
   * `room.ready` or `room.failed` is reported before the room joins. A warm
   * allow before or during start is kept until that admission; a room Band
   * has not listed the agent in yet is not warmed, and a later `room_added`
   * admit starts its process on the first message. A pause Band put on the
   * room stays until Band plays it. A room whose session a reset replaced
   * replays what Band kept on its next message, as a play does. Kept across
   * restarts of this runtime. Resolves true when the room is admitted on return.
   */
  public async allowRoom(roomId: string, options: AllowRoomOptions = {}): Promise<boolean> {
    this.allowedRooms.add(roomId);
    if (options.warm) {
      this.warmRooms.add(roomId);
    }
    if (this.hostPausedRooms.delete(roomId)) {
      this.runtime?.resumeRoom(roomId, "host");
      this.events.emit({ type: "room.resumed", roomId, source: "host" });
    }
    const runtime = this.runtime;
    // A runtime still starting admits it once its start-up has listed its rooms.
    if (runtime?.state.status === "running") {
      await this.admitAllowedMemberRooms(runtime, new Set([roomId]));
      const adapter = this.activeAdapter;
      if (runtime.presence.isAdmitted(roomId) && this.warmRooms.delete(roomId) && adapter) {
        await this.warmRoom(adapter, roomId);
      }
    }
    // Whatever runtime there is now: a stop meanwhile left none, a restart its own admission.
    return this.runtime?.presence.isAdmitted(roomId) ?? false;
  }

  /** Starts the room's agent; reports `room.ready` with what it said about itself, or `room.failed` once whether or not the adapter did. */
  private async warmRoom(adapter: FrameworkAdapter, roomId: string): Promise<void> {
    if (!adapter.warmRoom) {
      this.events.emit({ type: "room.ready", roomId, agent: null });
      return;
    }
    let reported = false;
    const unobserve = this.events.observe((event) => {
      if (event.type === "room.failed" && event.roomId === roomId) reported = true;
    });
    try {
      const agent = await adapter.warmRoom(roomId);
      this.events.emit({ type: "room.ready", roomId, agent });
    } catch (error) {
      if (!reported) {
        this.events.emit({ type: "room.failed", roomId, error: turnFailureLabel(error) });
      }
    } finally {
      unobserve();
    }
  }

  /**
   * Stops the agent taking turns in `roomId`, for the host: pauses it with
   * source `host`, cutting its running turn short and leaving its messages
   * on Band, until `allowRoom`. The room stays subscribed and keeps its
   * session; a room not yet admitted starts paused when it is. Does not drop
   * an earlier allow's filter override. Band is not told, and the pause lasts
   * only as long as this runtime object. Resolves true when it paused a room
   * the agent handles.
   */
  public async denyRoom(roomId: string): Promise<boolean> {
    if (this.hostPausedRooms.has(roomId)) {
      return false;
    }
    this.hostPausedRooms.add(roomId);
    this.events.emit({ type: "room.paused", roomId, source: "host" });
    const runtime = this.runtime;
    const adapter = this.activeAdapter;
    if (!runtime) {
      return false;
    }
    runtime.pauseRoom(roomId, "host");
    if (adapter) {
      this.cancelAdapterTurn(adapter, roomId);
    }
    return runtime.presence.isAdmitted(roomId);
  }

  /**
   * Admits each of `roomIds` the agent is a member of, unless it is already
   * handled. Best-effort, as start-up's own listing is: a room it cannot list
   * now is admitted when Band adds the agent to it.
   */
  private async admitAllowedMemberRooms(runtime: AgentRuntime, roomIds: ReadonlySet<string>): Promise<void> {
    const pending = new Set<string>();
    for (const roomId of roomIds) {
      if (!runtime.presence.isAdmitted(roomId)) {
        pending.add(roomId);
      }
    }
    if (pending.size === 0) {
      return;
    }
    let members: Map<string, MetadataMap>;
    try {
      members = await runtime.presence.memberRooms(pending);
    } catch (error: unknown) {
      if (!(error instanceof UnsupportedFeatureError)) {
        this.logger.warn("Failed to list the rooms the host allowed; admitting them on the next reconnect, restart or allow, or when Band adds the agent", { rooms: pending.size, error });
      }
      // Abandon warm: a later reconnect or room_added admit starts the process
      // on the first message, as a non-warm room would.
      for (const roomId of pending) {
        this.warmRooms.delete(roomId);
      }
      return;
    }
    const adapter = this.activeAdapter;
    for (const [roomId, payload] of members) {
      // A stop since the listing owns the room now.
      if (this.runtime !== runtime) {
        return;
      }
      if (this.warmRooms.delete(roomId) && adapter) {
        await this.warmRoom(adapter, roomId);
      }
      await runtime.presence.admitRoom(roomId, payload);
    }
    for (const roomId of roomIds) {
      if (!runtime.presence.isAdmitted(roomId)) {
        this.warmRooms.delete(roomId);
      }
    }
  }

  /** Current lifecycle state of this runtime. */
  public get state(): RuntimeLifecycleState {
    return this.lifecycle.state;
  }

  public get link(): BandLink {
    if (!this.linkInstance) {
      throw new RuntimeStateError("Runtime is not initialized");
    }

    return this.linkInstance;
  }

  public get name(): string {
    return this._agentName;
  }

  public get agentId(): string {
    return this._agentId;
  }

  public get description(): string {
    return this._agentDescription;
  }

  public get contactConfiguration(): ContactEventConfig | undefined {
    return this.contactConfig;
  }

  /**
   * Whether the contacts channel subscription is currently held.
   *
   * @deprecated Read {@link PlatformRuntime.state} for lifecycle questions: this
   * flag is only ever `true` while the runtime is running and is cleared on
   * teardown, so it conflates "contacts are subscribed" with "the runtime is
   * alive".
   */
  public get isContactsSubscribed(): boolean {
    return this.contactsSubscribed;
  }

  public async initialize(): Promise<void> {
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.doInitialize();
    try {
      await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  private async doInitialize(): Promise<void> {
    if (!this.linkInstance) {
      this.linkInstance = new BandLink({
        ...this.linkOptions,
        agentId: this._agentId,
        apiKey: this._apiKey,
        wsUrl: this._wsUrl,
        restUrl: this._restUrl,
      });
    }

    const me = !this.configuredIdentity || this.link.capabilities.tasks
      ? await this.link.rest.getAgentMe()
      : undefined;
    this.link.dropUnsupported(me?.featureFlags);
    this._agentName = this.configuredIdentity?.name ?? me!.name;
    this._agentDescription = (this.configuredIdentity ? this.configuredIdentity.description : me!.description) ?? "";
  }

  /**
   * The platform identity this start's journal generation binds its rooms to.
   * A standard link's identity is the canonical form of its REST endpoint; a
   * custom REST adapter's URL cannot stand for the platform, so the deployment
   * must name one in `sessionConfig.journalPlatformIdentity`. An explicit value
   * that names a different platform than the link speaks to refuses the start:
   * binding the journal to the wrong platform would let a restart under another
   * deployment replay this one's replies as unsettled.
   */
  private journalIdentity(): string {
    const link = this.link;
    const explicit = this.sessionConfig.journalPlatformIdentity;
    if (link.customRestAdapter) {
      if (explicit === undefined) {
        throw new ValidationError(
          "sessionConfig.journalPlatformIdentity is required when sessionConfig.journalDir is set and the runtime speaks to the platform through a custom REST adapter; the journal's records are bound to a platform identity, and the adapter's URL cannot name one",
        );
      }
      return explicit;
    }
    const identity = canonicalPlatformIdentity(link.restUrl);
    if (explicit !== undefined && explicit !== identity) {
      throw new ValidationError(
        `sessionConfig.journalPlatformIdentity (${explicit}) names a different platform than the link speaks to (${identity}); the journal binds its records to one platform, so start with one or the other`,
      );
    }
    return identity;
  }

  /**
   * The room's execution context: the user's factory, or the default, run over
   * the start generation's publication engine. Each turn runs on the tools the
   * preprocessor gave it, inside the turn's inbound scope: a reply settles
   * durably under the message it answers.
   */
  private contextWithJournal(roomId: string, defaults: ExecutionContextOptions): ExecutionContext {
    const generation = this.generation;
    const extended: ExecutionContextOptions = {
      ...defaults,
      publication: generation
        ? new PublicationEngine({
            roomId,
            generation,
            logger: this.logger,
          })
        : undefined,
    };
    return this._contextFactory ? this._contextFactory(roomId, extended) : new ExecutionContext(extended);
  }

  /**
   * Connect the adapter to the platform.
   *
   * Repeated or concurrent calls join the in-flight start. Calling `start()`
   * while a `stop()` is still in flight rejects with a {@link RuntimeStateError}.
   * A successful start also re-arms teardown, so a runtime whose previous
   * `stop()` failed can be shut down properly on the next attempt.
   */
  public async start(adapter: FrameworkAdapter): Promise<void> {
    await startWithGate({
      lifecycle: this.lifecycle,
      startGate: this.startGate,
      stopGate: this.stopGate,
      ownerName: "PlatformRuntime",
      runStart: () => this.runStart(adapter),
    });
  }

  private async runStart(adapter: FrameworkAdapter): Promise<void> {
    // `startWithGate` has just installed a fresh `"starting"` state. Keeping that
    // exact instance is how every checkpoint below asks "did a stop() take over
    // while I was awaiting?" — a status comparison cannot, because a stop
    // followed by a replacement start is back in `"starting"`, just not this one.
    const startState = this.lifecycle.state;

    try {
      await this.doStart(adapter, startState);
    } catch (error) {
      // A superseded start owns nothing, and a cleanup that already reached a
      // terminal state keeps its own outcome.
      if (this.lifecycle.isCurrent(startState)) {
        this.lifecycle.fail(error, START_CLEANUP_TRIGGER);
      }
      throw error;
    }

    if (this.lifecycle.isCurrent(startState)) {
      this.lifecycle.transition({ status: "running" }, "started");
    }
  }

  private async doStart(adapter: FrameworkAdapter, startState: RuntimeLifecycleState): Promise<void> {
    const assertNotSuperseded = (): void => {
      if (!this.lifecycle.isCurrent(startState)) {
        throw new RuntimeStateError("PlatformRuntime start was superseded by stop()");
      }
    };

    await this.initialize();
    assertNotSuperseded();
    // The journal's ownership is taken before the adapter starts: every room this start
    // serves writes under it, and a start that takes it and then fails gives it back on
    // its cleanup, so a successor start never finds a stale owner.
    if (this.journals) {
      const activation = this.journals.activate(this.journalIdentity()).then((generation) => {
        this.generation = generation;
      });
      this.activation = activation;
      try {
        await activation;
      } finally {
        if (this.activation === activation) this.activation = undefined;
      }
    }
    assertNotSuperseded();
    // Relays link changes until `stop()` unsubscribes, since a borrowed link can outlive this runtime.
    this.observeLink();
    // Claimed before `onStarted` so a stop() landing mid-startup still owes this
    // adapter its `onRuntimeStop` — several adapters only abort a hung startup
    // when that hook runs.
    this.activeAdapter = adapter;

    try {
      adapter.attachObserver?.(this.events.emit);
      await adapter.onStarted(this._agentName, this._agentDescription);
      assertNotSuperseded();

      this.contactHubRoomId = undefined;
      this.contactHandler = new ContactEventHandler({
        config: this.contactConfig ?? { strategy: "disabled" },
        rest: this.link.rest,
        onBroadcast: (message) => {
          const runtime = this.runtime;
          if (!runtime) return;
          for (const context of runtime.getContexts()) {
            context.injectSystemMessage(message);
          }
        },
        onHubEvent: async (roomId, event) => {
          const runtime = this.runtime;
          if (!runtime) return;
          try {
            await runtime.enqueueEvent(roomId, event);
          } catch (error) {
            // The room's execution stopped between the event arriving and being
            // queued; dropping it here keeps it from becoming an unhandled rejection.
            if (!(error instanceof RuntimeStateError)) {
              throw error;
            }
            // Logged at `error`, like every other dropped-event path: this is an
            // unrecoverable loss of a real inbound event, not a routine warning.
            this.logger.error("Dropped contact hub event for a stopped room execution", {
              roomId,
              eventType: event.type,
              error: error.message,
            });
          }
        },
        onHubInit: async (roomId, systemPrompt) => {
          this.contactHubRoomId = roomId;
          const runtime = this.runtime;
          if (!runtime) return;
          runtime.getOrCreateContext(roomId).injectSystemMessage(systemPrompt);
        },
      });

      const turns = new TurnRunner({
        agentId: this._agentId,
        link: this.link,
        adapter,
        preprocessor: this.preprocessor,
        emit: this.events.emit,
        logger: this.logger,
        generation: () => this.generation,
        contactHubRoomId: () => this.contactHubRoomId,
      });
      this.runtime = new AgentRuntime({
        link: this.link,
        agentId: this._agentId,
        sessionConfig: this.sessionConfig,
        agentConfig: this.agentConfig,
        logger: this.logger,
        onRoomAdmitted: (roomId) => {
          this.events.emit({ type: "room.joined", roomId });
          // A room that reopens reports what its journal stands unresolved
          // whether or not Band serves it another message: the report does not
          // ride on an inbound that may never come.
          void this.announceUnresolvedForRoom(roomId).catch((error: unknown) => {
            this.logger.warn("Failed to announce a reopened room's unresolved publications", { roomId, error });
          });
        },
        onRoomRemoved: (roomId) => this.events.emit({ type: "room.left", roomId }),
        onRoomStopped: (roomId) => {
          // A left room holds no file open once what still uses its journal ends.
          this.generation?.release(roomId);
          this.events.emit({ type: "room.stopped", roomId });
        },
        onMissedPlay: (roomId) => this.playBand(roomId),
        onBandStopCleared: (roomId) => this.reportBandResumed(roomId),
        onExecute: (context, event, admitted, holdRoomUntil, stopped) => turns.run(context, event, admitted, holdRoomUntil, stopped),
        isControlEvent: (event) => turns.isControlEvent(event),
        onSessionCleanup: (roomId) => adapter.onCleanup(roomId),
        onContactEvent: (event) => this.handleContactEvent(event),
        onParticipantAdded: this._onParticipantAdded,
        onParticipantRemoved: this._onParticipantRemoved,
        roomFilter: (room) => this.admitsRoom(room),
        listingRoomFilter: (room) => this.listsRoomOnStart(room),
        contextFactory: (roomId, defaults) => this.contextWithJournal(roomId, defaults),
      });
      for (const roomId of this.hostPausedRooms) {
        this.runtime.pauseRoom(roomId, "host");
      }

      await this.runtime.start();
      assertNotSuperseded();
      // Start-up listed its rooms before any allow made while it ran.
      await this.admitAllowedMemberRooms(this.runtime, this.allowedRooms);
      assertNotSuperseded();
      this.contactsSubscribed = Boolean(this.link.capabilities.contacts);
    } catch (error) {
      if (!this.lifecycle.isCurrent(startState)) {
        // A stop() already superseded this start and owns the teardown of
        // whatever it had installed. Cleaning up here would tear down the
        // replacement runtime a later start() has since built.
        throw error;
      }

      try {
        await this.beginStop(undefined, START_CLEANUP_TRIGGER);
      } catch (stopError) {
        throw new AggregateError(
          [error, stopError],
          "PlatformRuntime failed to start and cleanup also failed",
        );
      }
      throw error;
    }
  }

  /**
   * Tear the runtime down and release the platform connection.
   *
   * A concurrent second call joins the in-flight teardown and mirrors its
   * outcome — including rejecting with the *same* `Error` instance — rather than
   * reporting a graceful shutdown it did not perform. A failed teardown does not
   * disable future ones: a subsequent `start()` re-arms `stop()`.
   */
  public async stop(timeoutMs?: number): Promise<boolean> {
    return await this.beginStop(timeoutMs, "stop");
  }

  private async beginStop(timeoutMs: number | undefined, trigger: string): Promise<boolean> {
    return await this.stopGate.run(() => this.runStop(timeoutMs, trigger));
  }

  private async runStop(timeoutMs: number | undefined, trigger: string): Promise<boolean> {
    // A start still in flight is superseded from here, rather than waited on:
    // its next checkpoint sees a lifecycle that moved off the state it began
    // under and aborts instead of installing a live runtime behind this
    // teardown's back. Waiting instead would hand shutdown to the adapter —
    // several only abort a hung `onStarted()` once `onRuntimeStop()` runs
    // below, which a stop parked on that same start would never reach.
    // Clearing the gate keeps a later start() from joining the doomed run.
    // Nothing is awaited before the transitions below, so they stay observable
    // in the caller's own tick.
    this.startGate.reset();

    const runtime = this.runtime;
    const adapter = this.activeAdapter;
    if (!runtime && !adapter) {
      // Nothing was ever constructed, so there is no teardown to run — but a
      // recorded failure (a start that blew up before it built anything) still
      // has to reach this caller. Reporting a graceful shutdown while `state`
      // says "failed" is the same lie this lifecycle exists to remove.
      const failure = this.lifecycle.is("failed") ? this.lifecycle.state.error : undefined;
      // "running" never reaches here: state only becomes "running" in runStart()
      // after `runtime`/`activeAdapter` are already assigned, which the guard
      // above (`!runtime && !adapter`) rules out.
      const closing = failure !== undefined || this.lifecycle.is("starting");
      // A start superseded mid-initialization, or one that failed, may have
      // activated the generation already. The state reads "stopping" until it
      // is closed, so a start() meanwhile is refused rather than contending
      // for the ownership it still holds.
      if (closing) this.lifecycle.transition({ status: "stopping" }, trigger);
      await this.closeGeneration();
      if (failure !== undefined) {
        this.logger.debug("PlatformRuntime stop is resurfacing the recorded start failure", { error: failure });
        this.lifecycle.fail(failure, trigger);
        throw failure;
      }
      if (closing) this.lifecycle.transition({ status: "stopped" }, trigger);
      return true;
    }

    this.lifecycle.transition({ status: "stopping" }, trigger);
    this.runtime = undefined;
    this.contactHandler = undefined;
    this.contactsSubscribed = false;
    this.activeAdapter = undefined;

    const stopOutcome: { graceful?: boolean } = {};
    const errors: unknown[] = [];

    if (runtime) {
      // Quiesce, not tear down: the rooms stop taking turns (and the stop may
      // time out on them), but the platform connection stays up. A stop that
      // timed out can still owe its generation's in-flight posts their
      // transport; disconnecting first would turn their outcomes from
      // "accepted" into "unknown". The connection goes down only after the
      // generation's close below, with `finishStop`.
      await isolateTeardown(errors, async () => {
        const outcome = await runtime.quiesce(timeoutMs);
        stopOutcome.graceful = outcome.graceful;
        if (outcome.error !== null) {
          errors.push(outcome.error);
        }
      });
    }

    await isolateTeardown(errors, () => Promise.resolve(adapter?.onRuntimeStop?.()));

    // The start generation's publications run to their durable outcomes before
    // its ownership releases: the state stays "stopping" (a new start is
    // refused, and ownership is held) while its last posts complete, so a stop
    // that timed out on the rooms' work still lands every admitted reply's
    // outcome on disk before the journal is closed and the connection drops.
    const generation = this.generation;
    if (generation) {
      if (stopOutcome.graceful === false) {
        this.logger.info("The stop timed out; waiting for the start generation's in-flight publications before releasing its journal", {
          agentId: this._agentId,
        });
      }
      await isolateTeardown(errors, () => generation.close());
      this.generation = undefined;
    }

    if (runtime) {
      // Only now does the platform connection go down: every publication the
      // generation admitted has run to its durable outcome, so the disconnect
      // cannot orphan a post or a receipt still owed.
      await isolateTeardown(errors, () => runtime.finishStop());
    }
    // The relay stops only after the disconnect above: observers must still
    // receive the final `link.disconnected`.
    this.unobserveLink();

    if (errors.length > 0) {
      throw this.recordStopFailure(
        combineTeardownErrors(errors, "PlatformRuntime stop failed and adapter cleanup also failed"),
      );
    }

    this.lifecycle.transition({ status: "stopped" }, "stopped");
    return stopOutcome.graceful !== false;
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }

  private recordStopFailure(error: unknown): Error {
    const failure = toLifecycleError(error);
    this.lifecycle.fail(failure, "stop-failed");
    return failure;
  }

  public async runForever(): Promise<void> {
    if (!this.runtime) {
      throw new RuntimeStateError("Runtime not started");
    }

    await this.runtime.waitUntilStopped();
  }

  public async bootstrapRoomMessage(roomId: string, message: PlatformMessage): Promise<void> {
    if (!this.runtime) {
      throw new RuntimeStateError("Runtime not started");
    }

    await this.runtime.bootstrapRoomMessage(roomId, message);
  }

  public async resetRoomSession(roomId: string, timeoutMs?: number): Promise<boolean> {
    if (!this.runtime) {
      throw new RuntimeStateError("Runtime not started");
    }

    return await this.runtime.resetRoomSession(roomId, timeoutMs);
  }

  /**
   * Announces what a room's journal stands unresolved when the room comes
   * back: the report rides on the room's admission, not on an inbound that
   * may never come, and is independent of whether its earlier inbounds
   * settled. A room without a journal, or one that cannot be opened, announces
   * nothing.
   */
  private async announceUnresolvedForRoom(roomId: string): Promise<void> {
    const generation = this.generation;
    if (!generation) return;
    // A room whose journal does not stand has nothing to recover: admission must
    // not create the file, and one that stands opens through the generation, so a
    // turn running in the room shares the same handle rather than a second one.
    const file = generation.roomPath(roomId);
    try {
      await stat(file);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return;
      throw error;
    }
    try {
      // Held once it has a recovery slot, never while it queues.
      await this.recoveries.run(async () => {
        const hold = generation.trackRoom(roomId);
        try {
          await announceUnresolvedPublications(await hold.journal, roomId, this.events.emit, this.logger);
        } finally {
          hold.end();
        }
      });
    } catch (error) {
      // The room's handling stopped first: there is no one to announce to.
      if (!(error instanceof GenerationClosedError)) throw error;
    } finally {
      // An idle room holds no file open: the handle closes once nothing uses it, and the room's next turn reopens it.
      generation.release(roomId);
    }
  }

  /**
   * Closes the start generation: its in-flight publications, its rooms, then
   * the ownership those held. A failed close falls back like every other
   * journal failure: it is logged, never the stop's failure.
   */
  private async closeGeneration(): Promise<void> {
    // A start this stop superseded may still be activating: the ownership it is
    // taking is given back here, before the stop reports the journal free.
    await this.activation?.catch(() => undefined);
    const generation = this.generation;
    if (!generation) return;
    this.generation = undefined;
    await bestEffort(() => generation.close(), this.logger, "Failed to close the start generation's journal", { agentId: this._agentId });
  }

  private async handleContactEvent(event: ContactEvent): Promise<void> {
    if (this.contactHandler) {
      await this.contactHandler.handle(event);
    }
  }
}
