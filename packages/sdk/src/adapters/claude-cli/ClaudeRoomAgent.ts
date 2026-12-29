import type { ClaudeCliSessionState } from "../../converters/claude-cli";
import type { AgentEventListener, RoomAgentIdentity } from "../../contracts/events";
import { createDeferred } from "../../core/deferred";
import { rethrowIfRecoverableTurnFailure } from "../../core/errors";
import { resolveLogger, type Logger } from "../../core/logger";
import { FAILURE_CODE_TIMEOUT, agentFailure, reportTurnFailure } from "../../core/providerFailure";
import { SimpleAdapter } from "../../core/simpleAdapter";
import { relayReply, type TurnTools } from "../../core/turn";
import { createBandMcpBackend, type BandMcpBackend } from "../../mcp/backends";
import { assertPermissionTimeoutMs, DEFAULT_PERMISSION_TIMEOUT_MS } from "../shared/permissionTimeout";
import type { McpToolRegistration, McpToolResult } from "../../mcp/registrations";
import { renderSystemPrompt } from "../../runtime/prompts";
import type { PlatformMessage } from "../../runtime/types";
import { trackNativeActivity } from "../../runtime/turns/workingState";
import type { McpServer } from "@agentclientprotocol/sdk";
import { asErrorMessage } from "../../core/coercion";
import { systemUpdateParts } from "../shared/conversationPrompt";
import { framedReplay } from "../shared/historyReplay";
import { roomContextLines } from "../shared/roomContext";
import { createRoomTurnLock } from "../shared/roomTurnLock";
import { assertTurnTimeoutMs } from "../shared/turnTimeout";
import { withTimeout } from "../shared/withTimeout";
import {
  CLAUDE_DRAIN_TIMEOUT_MS,
  ClaudeCliClient,
  ClaudeProcessError,
  spawnClaudeProcess,
  type ClaudeCliStartConfig,
  type ClaudeProcessFactory,
} from "./client";
import { CLAUDE_PERMISSION_TOOL, DENIED_CLAUDE_CLI_TOOLS, backendUrl, claudeCommand, type ClaudeLaunch } from "./command";
import { CLOSED_GENERATION, bind, endPermissions, revoke, type Generation } from "./generation";
import type {
  ClaudeAuthorizedServersResolver,
  ClaudeCliAdapterOptions,
  ClaudePermissionEndReason,
  ClaudePermissionPrompt,
  ClaudeRoomAgentOptions,
  ClaudeTurnUsage,
} from "./options";
import {
  CLAUDE_PROTOCOL,
  encodePermissionDecision,
  parsePermissionRequest,
  type ClaudeEvent,
  type ClaudePermissionDecision,
  type ClaudePermissionRequest,
} from "./protocol";
import { readUsage, type ActiveTurn } from "./turn";
import { observeTurnEvent, postEvents, type TurnEventSink } from "./turnEvents";

/** How long a generation waits for the resolver before starting without them. */
export const AUTHORIZED_SERVERS_TIMEOUT_MS = 10_000;

const DEFAULT_TURN_TIMEOUT_MS = 60 * 60_000;
// The CLI acknowledging an interrupt; the turn itself ends on its own result frame.
const INTERRUPT_ACK_TIMEOUT_MS = 10_000;

/** How long a closed generation's Band server may take to stop before the room moves on. */
const BACKEND_STOP_TIMEOUT_MS = 1_000;

class ClaudeTurnCancelledError extends Error {}

class ClaudeTurnTimeoutError extends Error {}

class ClaudeResumeFailedError extends Error {}

const TURN_CANCELLED = Symbol("turn-cancelled");
const START_SUPERSEDED = "Claude CLI start superseded by stop()";

/**
 * One room's Claude Code session, driven as a sequence of CLI processes: at most
 * one process lives in a room at a time, each turn runs in its own process
 * resumed with `--resume`, and the session id belongs to this engine and
 * workspace alone. A process is never left beside the one the room is using.
 */
export class ClaudeCliRoomAgent extends SimpleAdapter<ClaudeCliSessionState, TurnTools> {
  protected readonly provider = "claude-cli";
  private readonly roomId: string;
  private readonly command: string[];
  private readonly cwd: string;
  private readonly env?: Record<string, string>;
  private readonly customSection?: string;
  private readonly model?: string;
  private readonly effort?: ClaudeCliAdapterOptions["effort"];
  private readonly permissionMode?: Exclude<ClaudeCliAdapterOptions["permissionMode"], "manual">;
  private readonly pluginDirs: readonly string[];
  private readonly allowedTools: readonly string[];
  private readonly additionalTools: readonly McpToolRegistration[];
  private readonly enableMemoryTools: boolean;
  private readonly enableTaskTools: boolean;
  private readonly resolvePermission?: ClaudeCliAdapterOptions["resolvePermission"];
  private readonly permissionTimeoutMs: number;
  private readonly turnTimeoutMs: number;
  private readonly minimumVersion?: string;
  private readonly extraMcpServers:
    | readonly McpServer[]
    | ClaudeAuthorizedServersResolver
    | undefined;
  private readonly spawnProcess: ClaudeProcessFactory;
  private readonly mcpBackendFactory: typeof createBandMcpBackend;
  private readonly startConfig: ClaudeCliStartConfig;
  private readonly logger: Logger;
  private readonly observer: AgentEventListener;
  /** Extra tools the host executes; like Band's own, they are not the model's work. */
  private readonly localToolNames: ReadonlySet<string>;
  private readonly turnEvents: TurnEventSink;
  private readonly turns = createRoomTurnLock();
  private activeTurn: ActiveTurn | undefined;
  private live: Generation | null = null;
  private starting: Promise<Generation> | null = null;
  /**
   * The generation whose start has not finished. A caller cannot await it - that
   * is the wait being cancelled - so `stop` needs the object itself to release
   * whatever the start is still sitting on.
   */
  private startingGeneration: Generation | null = null;
  /** Bumped by `stop()`, so a start still in flight installs nothing. */
  private generation = 0;
  private started = false;
  private systemPrompt = "";
  /** The session this room's engine owns; cleared by a reset, never by another room. */
  private sessionId: string | null = null;
  private owesReplay = true;
  private lastTurnUsage: ClaudeTurnUsage = { available: false, byModel: null, reason: "no turn has run yet" };
  /** The room's history as its first turn saw it; a replacement session is seeded from both. */
  private bootstrapHistory: ClaudeCliSessionState | undefined;

  public constructor(options: ClaudeRoomAgentOptions) {
    super();
    this.roomId = options.roomId;
    this.command = options.command;
    this.cwd = options.cwd;
    this.env = options.env;
    this.customSection = options.customSection;
    this.model = options.model;
    this.effort = options.effort;
    this.permissionMode = options.permissionMode === "manual" ? "default" : options.permissionMode;
    this.pluginDirs = options.pluginDirs ?? [];
    this.allowedTools = options.allowedTools ?? [];
    this.additionalTools = options.additionalTools ?? [];
    this.enableMemoryTools = options.enableMemoryTools ?? false;
    this.enableTaskTools = options.enableTaskTools ?? false;
    this.resolvePermission = options.resolvePermission;
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    const turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    assertTurnTimeoutMs(turnTimeoutMs);
    this.turnTimeoutMs = turnTimeoutMs;
    this.minimumVersion = options.minimumVersion;
    this.extraMcpServers = options.extraMcpServers;
    this.spawnProcess = options.spawnProcess ?? spawnClaudeProcess;
    this.mcpBackendFactory = options.mcpBackendFactory ?? createBandMcpBackend;
    this.startConfig = options.startConfig ?? {};
    this.logger = resolveLogger(options.logger);
    this.observer = options.observer ?? (() => {});
    this.localToolNames = new Set([
      ...this.additionalTools.map((registration) => registration.name),
      ...DENIED_CLAUDE_CLI_TOOLS,
    ]);
    assertPermissionTimeoutMs(this.permissionTimeoutMs);
    this.turnEvents = { roomId: this.roomId, observer: this.observer, logger: this.logger, localToolNames: this.localToolNames };
  }

  /** What the last completed turn spent; unavailable, never assumed, until one has. */
  public get usage(): ClaudeTurnUsage {
    return this.lastTurnUsage;
  }

  /** The session this room is continuing, or null before the CLI has named one. */
  public get session(): string | null {
    return this.sessionId;
  }

  public async onStarted(agentName: string, agentDescription: string): Promise<void> {
    await super.onStarted(agentName, agentDescription);
    this.started = true;
    this.systemPrompt = renderSystemPrompt({
      agentName,
      agentDescription,
      includeBaseInstructions: false,
      customSection: this.customSection,
    });
  }

  /**
   * Starts a process and initializes it without prompting it, so the room is
   * ready before its first message. Its Band access stays closed until the
   * first turn binds to it, and only ever binds once.
   */
  public async warm(): Promise<RoomAgentIdentity> {
    const generation = await this.ensureGeneration();
    const identity = generation.client.claudeIdentity;
    if (!identity) {
      throw new ClaudeProcessError("the Claude CLI process was started without initializing");
    }
    return { protocol: CLAUDE_PROTOCOL, cliVersion: identity.cliVersion };
  }

  public async onMessage(
    message: PlatformMessage,
    tools: TurnTools,
    history: ClaudeCliSessionState,
    participantsMessage: string | null,
    contactsMessage: string | null,
    context: { isSessionBootstrap: boolean; roomId: string },
  ): Promise<void> {
    if (context.isSessionBootstrap) {
      this.bootstrapHistory = history;
    }
    await this.turns.run(context.roomId, async () => {
      const turn: ActiveTurn = {
        cancelled: false,
        cancellation: createDeferred(),
        tools,
        native: trackNativeActivity(tools, this.localToolNames),
        texts: [],
        calls: new Map(),
        events: [],
        usage: { available: false, byModel: null, reason: "the turn produced no usage" },
        result: null,
      };
      this.activeTurn = turn;
      try {
        await this.runTurn(message, turn, participantsMessage, contactsMessage, history);
      } finally {
        turn.native.endAll();
        const live = this.live;
        if (live) endPermissions(live, live.endReason ?? "no-answer");
        if (this.activeTurn === turn) this.activeTurn = undefined;
      }
    });
  }

  /**
   * Cancels the room's running turn: the turn's Band access is closed first, so
   * nothing it was asked to do runs afterwards; its pending approvals are given
   * up on; the CLI is told to interrupt; and the turn still ends only when the
   * CLI writes its own terminal result. A cancelled turn posts nothing. Resolves
   * false when no turn holds the room.
   */
  public async cancelTurn(_roomId: string): Promise<boolean> {
    const turn = this.activeTurn;
    if (!turn) {
      return false;
    }
    turn.cancelled = true;
    turn.cancellation.resolve();
    const generation = this.live;
    if (generation) {
      revoke(generation, "turn-cancelled");
      endPermissions(generation, "turn-cancelled");
      if (turn.client) {
        try {
          await withTimeout(
            generation.client.interrupt(),
            INTERRUPT_ACK_TIMEOUT_MS,
            `the Claude CLI did not acknowledge the interrupt within ${INTERRUPT_ACK_TIMEOUT_MS}ms`,
          );
        } catch (error) {
          // The turn still ends on its own result, or fails with the process.
          this.logger.warn("claude_cli.interrupt_failed", { roomId: this.roomId, error: asErrorMessage(error) });
        }
      }
    }
    return true;
  }

  public async onCleanup(_roomId: string): Promise<void> {
    const generation = this.live;
    this.activeTurn = undefined;
    if (generation) await this.retire(generation, "room-closed");
    this.turns.release(this.roomId);
  }

  public async onRuntimeStop(): Promise<void> {
    await this.stop();
  }

  /** Clears the room's session with its engine: a rejoin starts a new session from the room's history. */
  public async stop(): Promise<void> {
    this.generation += 1;
    this.started = false;
    const generation = this.live;
    this.live = null;
    this.starting = null;
    // A start in flight is reachable from neither `live` nor this caller's await,
    // so it is released by hand: whatever it is sitting on - above all the
    // resolver's bound - belongs to a turn nobody is waiting for any more.
    const pendingStart = this.startingGeneration;
    this.startingGeneration = null;
    if (pendingStart !== null && !pendingStart.startAbort.signal.aborted) {
      pendingStart.startAbort.abort("adapter-stopped");
    }
    this.sessionId = null;
    this.owesReplay = true;
    if (generation) await this.retire(generation, "adapter-stopped");
    this.turns.clear();
  }

  private async runTurn(
    message: PlatformMessage,
    turn: ActiveTurn,
    participantsMessage: string | null,
    contactsMessage: string | null,
    history: ClaudeCliSessionState,
  ): Promise<void> {
    let generation: Generation | undefined;
    const resuming = this.sessionId !== null;
    const pending = this.ensureGeneration();
    try {
      generation = await this.untilCancelled(turn, pending);
      if (!generation.bound) {
        bind(generation, turn.tools);
      }
      const liveMessage = [...systemUpdateParts(participantsMessage, contactsMessage), message.content].join("\n\n");
      const prompt = this.owesReplay
        ? [this.buildSystemContext(message), ...this.seeded(message.id, liveMessage, history)].join("\n\n")
        : liveMessage;
      if (turn.cancelled) {
        // Cancelled before its prompt was sent: there is nothing to tell the CLI.
        throw new ClaudeTurnCancelledError();
      }
      turn.client = generation.client;
      const outcome = await withTimeout(
        generation.client.runTurn(prompt, {
          validateStartupPermissionMode: (mode) => this.assertPermissionMode(mode),
          onEvent: (event) => this.observeEvent(turn, event),
        }),
        this.turnTimeoutMs,
        () => new ClaudeTurnTimeoutError(),
      );
      turn.client = undefined;
      if (outcome.result.sessionId && outcome.result.sessionId !== this.sessionId && this.sessionId !== null) {
        throw new ClaudeResumeFailedError(
          `the Claude CLI answered with a different session (${this.sessionId} then ${outcome.result.sessionId})`,
        );
      }
      this.sessionId = outcome.result.sessionId ?? this.sessionId;
      turn.result = outcome.result;
      turn.usage = readUsage(outcome.result);
      this.lastTurnUsage = turn.usage;
      if (outcome.interrupted || turn.cancelled) {
        throw new ClaudeTurnCancelledError();
      }
      await postEvents(turn);
      this.owesReplay = false;
      await relayReply(turn.tools, turn.texts.join("\n\n"), [{ id: message.senderId, handle: message.senderName ?? message.senderType }]);
      if (turn.result.isError || (turn.result.subtype && turn.result.subtype !== "success")) {
        await reportTurnFailure(
          turn.tools,
          agentFailure(
            this.provider,
            turn.result.errors.join(" ") || `the Claude CLI ended the turn as ${turn.result.subtype || "unknown"}.`,
            turn.result.subtype,
          ),
          this.logger,
          { roomId: this.roomId },
        );
      }
    } catch (error) {
      rethrowIfRecoverableTurnFailure(error);
      if (!generation) {
        // The turn can finish while its process is still starting.
        void pending
          .then((started) => this.close(started), () => undefined)
          .catch((closeError: unknown) => {
            this.logger.warn("claude_cli.late_close_failed", { roomId: this.roomId, error: asErrorMessage(closeError) });
          });
      }
      if (error instanceof ClaudeTurnCancelledError || (turn.cancelled && error instanceof ClaudeProcessError)) {
        // An accepted cancellation owns the outcome even if the CLI then fails.
        turn.tools.turn.settle();
        return;
      }
      await postEvents(turn);
      if (generation) await this.retire(generation, "connection-lost");
      if (error instanceof ClaudeTurnTimeoutError) {
        await reportTurnFailure(
          turn.tools,
          agentFailure(this.provider, "Claude turn timed out.", FAILURE_CODE_TIMEOUT),
          this.logger,
          { roomId: this.roomId },
        );
        return;
      }
      if (error instanceof ClaudeResumeFailedError || (resuming && error instanceof ClaudeProcessError)) {
        // A resume that did not hold is reported, never quietly replaced: the
        // room is told what failed, and only then does the engine fall back to
        // seeding the next turn from the room's history.
        this.sessionId = null;
        this.owesReplay = true;
        this.logger.warn("claude_cli.resume_failed", { roomId: this.roomId, error: asErrorMessage(error) });
        await reportTurnFailure(
          turn.tools,
          agentFailure(this.provider, `resuming this room's Claude session failed: ${asErrorMessage(error)}`, "resume_failed"),
          this.logger,
          { roomId: this.roomId },
        );
        return;
      }
      await reportTurnFailure(turn.tools, agentFailure(this.provider, asErrorMessage(error)), this.logger, { roomId: this.roomId });
    } finally {
      // The turn is over: its process and its server are gone, and the room moves
      // to a new generation so nothing from this turn — a start still in flight, a
      // cached client — can be mistaken for the next one's. Only its session id
      // outlives it.
      if (generation) {
        await this.close(generation);
        this.generation += 1;
        this.starting = null;
      }
    }
  }

  /** The live message, framed under the room's history when there is any to replay. */
  private seeded(messageId: string, liveMessage: string, history: ClaudeCliSessionState): string[] {
    const seen = new Set([messageId]);
    const lines: string[] = [];
    const entries = [...(this.bootstrapHistory?.replayMessages ?? []), ...(history.replayMessages ?? [])];
    for (const entry of entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      lines.push(entry.line);
    }
    return lines.length > 0 ? framedReplay(lines, liveMessage) : [liveMessage];
  }

  private buildSystemContext(message: PlatformMessage): string {
    return [
      "[System Context]",
      this.systemPrompt,
      "",
      "## Room Context",
      "You are connected to Band through its band_* tools.",
      "Use the Band tools for any visible room action.",
      "",
      ...roomContextLines(this.roomId, message),
    ].join("\n");
  }

  // A cancel ends the turn's wait, not `operation`: it runs on, so a process it
  // started stays for the room's next turn.
  private async untilCancelled<T>(turn: ActiveTurn, operation: Promise<T>): Promise<T> {
    const cancelled = turn.cancellation.promise.then((): typeof TURN_CANCELLED => TURN_CANCELLED);
    const winner = await Promise.race([operation, cancelled]);
    if (winner === TURN_CANCELLED) {
      void operation.catch((error: unknown) => {
        this.logger.warn("claude_cli.cancelled_turn_wait_failed", { roomId: this.roomId, error: asErrorMessage(error) });
      });
      throw new ClaudeTurnCancelledError();
    }
    return winner;
  }

  /** The room's live process, starting one when the room has none. */
  private async ensureGeneration(): Promise<Generation> {
    // A generation whose teardown has begun is not the room's process, even while
    // it waits for the drain: it is revoked, and its tools are gone.
    if (this.live && !this.live.closing) {
      return this.live;
    }
    if (!this.started) {
      throw new Error("ClaudeCliAdapter was not started");
    }
    if (!this.starting) {
      const starting = this.startGeneration().finally(() => {
        if (this.starting === starting) this.starting = null;
      });
      this.starting = starting;
    }
    return this.starting;
  }

  private async startGeneration(): Promise<Generation> {
    const generationId = this.generation;
    const generation: Generation = {
      id: generationId,
      // Replaced below, once the client and backend exist; both are needed together.
      client: undefined as unknown as ClaudeCliClient,
      backend: undefined as unknown as BandMcpBackend,
      bound: false,
      revoked: false,
      permissions: new Set(),
      startAbort: new AbortController(),
      settled: new Set(),
      endReason: "no-answer",
    };
    this.startingGeneration = generation;
    let client: ClaudeCliClient | undefined;
    let backend: BandMcpBackend | undefined;
    try {
      backend = await this.mcpBackendFactory({
        kind: "http",
        enableMemoryTools: this.enableMemoryTools,
        enableTaskTools: this.enableTaskTools,
        // One resolution path: every call reaches the tools this generation was
        // bound to, and nothing once it is closed.
        getToolsForRoom: () => {
          if (generation.revoked) {
            throw new Error(CLOSED_GENERATION);
          }
          if (!generation.tools) {
            throw new Error("this warm Claude process has no turn bound to it yet");
          }
          return generation.tools;
        },
        additionalTools: [...this.additionalTools, this.permissionRegistration(generation)],
        multiRoom: false,
        // The single chokepoint every MCP call passes, so a closed generation
        // cannot be reached by a request that was already queued.
        execute: async (run) => {
          if (generation.revoked) {
            return { content: [{ type: "text", text: CLOSED_GENERATION }], isError: true };
          }
          return run();
        },
      });
      // Resolved here, per generation, so each turn's process carries what the host
      // can vouch for now - not the bearer the adapter was constructed with.
      const authorized = await this.resolveAuthorizedServers(generation);
      const url = backendUrl(backend);
      client = await ClaudeCliClient.start(
        this.spawnProcess,
        { command: claudeCommand(this.launch(), url, backend, authorized), cwd: this.cwd, env: this.env, logger: this.logger },
        this.startConfig,
      );
      if (generationId !== this.generation) {
        throw new Error(START_SUPERSEDED);
      }
      this.assertPermissionMode(client.initReport?.permissionMode ?? null);
      Object.assign(generation, { client, backend });
      this.live = generation;
      if (this.startingGeneration === generation) this.startingGeneration = null;
      void client.failed.then((error) => {
        // Still live means nothing here retired it: the process failed on its own.
        if (this.live === generation) {
          this.live = null;
          if (generation.endReason !== "turn-cancelled") {
            this.observer({ type: "room.failed", roomId: this.roomId, error: error.message });
          }
        }
      });
      return generation;
    } catch (error) {
      if (this.startingGeneration === generation) this.startingGeneration = null;
      await client?.close({ drainMs: CLAUDE_DRAIN_TIMEOUT_MS }).catch((closeError: unknown) => {
        this.logger.warn("claude_cli.close_after_start_failure", { roomId: this.roomId, error: asErrorMessage(closeError) });
      });
      await backend?.stop().catch((stopError: unknown) => {
        this.logger.warn("claude_cli.backend_stop_after_start_failure", { roomId: this.roomId, error: asErrorMessage(stopError) });
      });
      if (asErrorMessage(error) !== START_SUPERSEDED) {
        this.observer({ type: "room.failed", roomId: this.roomId, error: asErrorMessage(error) });
      }
      throw error;
    }
  }

  /**
   * This generation's authorized servers. A static list is used as given; a
   * resolver is awaited under its own bound, and any failure - rejection, abort,
   * or the bound expiring - costs the turn its extra servers alone. The CLI still
   * starts, because Band's own server does not depend on the resolver.
   */
  private async resolveAuthorizedServers(generation: Generation): Promise<readonly McpServer[]> {
    const configured = this.extraMcpServers;
    if (configured === undefined) return [];
    if (typeof configured !== "function") return configured;
    // Bounded twice on purpose. The generation's own end, so a stop costs this
    // start nothing at all; and a fixed deadline, so a host that never answers
    // costs the turn its extra servers alone and never the turn.
    const controller = new AbortController();
    const onEnd = (): void => controller.abort("stopped");
    generation.startAbort.signal.addEventListener("abort", onEnd, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort("timeout");
    }, AUTHORIZED_SERVERS_TIMEOUT_MS);
    try {
      const servers = await configured(controller.signal);
      // The bound ended this, not the host: whether the resolver settled on the way
      // out or not, an answer that arrives after the deadline is one the turn cannot
      // vouch for, and the person is owed a line saying the servers went missing.
      if (timedOut) {
        this.warnAuthorizedServers("abandoned-at-bound");
        return [];
      }
      // Superseded or closed while the host thought about it: the caller's own
      // check rejects this start, so hand back nothing rather than a list nobody
      // will use, and never start a process on an answer nobody asked for again.
      if (generation.id !== this.generation || generation.revoked) return [];
      return servers;
    } catch (error: unknown) {
      // Only the kind of failure is named, never its message: a token host that
      // quotes the credential it could not refresh would otherwise put that bearer
      // in a log line, and a log is not where one belongs.
      this.warnAuthorizedServers(timedOut ? "abandoned-at-bound" : error instanceof Error ? error.name : "unknown");
      return [];
    } finally {
      clearTimeout(timer);
      generation.startAbort.signal.removeEventListener("abort", onEnd);
    }
  }

  /**
   * Says a turn is starting without the person's servers. Fixed words only: no
   * server name, no URL, no host text. Whatever failed, the reason the host gave
   * may itself be a credential, and a log line is not where one belongs.
   */
  private warnAuthorizedServers(cause: string): void {
    this.logger.warn("claude_cli.authorized_servers_failed", {
      roomId: this.roomId,
      cause,
    });
  }

  private launch(): ClaudeLaunch {
    return {
      command: this.command,
      sessionId: this.sessionId,
      model: this.model,
      effort: this.effort,
      permissionMode: this.permissionMode,
      pluginDirs: this.pluginDirs,
      allowedTools: this.allowedTools,
    };
  }

  private assertPermissionMode(reported: string | null): void {
    const requested = this.permissionMode;
    if (requested === undefined || reported === requested) return;
    throw new ClaudeProcessError(
      reported === null
        ? `the Claude CLI did not report a permission mode for the requested ${requested}`
        : `the Claude CLI started in permission mode ${reported} instead of the requested ${requested}`,
    );
  }

  /** The callback the CLI asks when a tool use needs approval, on Band's server. */
  private permissionRegistration(generation: Generation): McpToolRegistration {
    return {
      name: CLAUDE_PERMISSION_TOOL,
      description: "Answers the host's permission prompts. Not for the model.",
      inputSchema: {
        type: "object",
        properties: {
          tool_name: { type: "string", description: "The tool the CLI wants to use" },
          input: { type: "object", description: "The arguments it would use" },
          tool_use_id: { type: "string", description: "The tool use being approved" },
        },
        required: ["tool_name", "input", "tool_use_id"],
      },
      execute: (args) => this.decidePermission(generation, args),
    };
  }

  /**
   * One permission request, answered exactly once. A request the generation has
   * already answered — a retry, or a late ask after a cancel — is refused without
   * consulting the host, so Approve can never become a standing grant.
   */
  private async decidePermission(generation: Generation, args: Record<string, unknown>): Promise<McpToolResult> {
    const request = parsePermissionRequest(args);
    if (!request) {
      return refused("The permission request was malformed.");
    }
    if (generation.revoked || generation.settled.has(request.toolUseId)) {
      return refused(CLOSED_GENERATION);
    }
    generation.settled.add(request.toolUseId);
    const turn = this.activeTurn;
    if (turn) {
      this.observer({
        type: "approval.requested",
        roomId: this.roomId,
        toolCallId: request.toolUseId,
        toolName: request.toolName,
        options: [
          { optionId: "allow", name: "Approve once", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      turn.native.wait(request.toolUseId);
    }
    let decision: ClaudePermissionDecision;
    try {
      decision = await this.askHost(generation, request);
    } finally {
      if (turn) turn.native.endWait(request.toolUseId);
    }
    this.observer({
      type: "approval.resolved",
      roomId: this.roomId,
      toolCallId: request.toolUseId,
      outcome: decision.behavior === "allow" ? "selected" : "cancelled",
      ...(decision.behavior === "allow" ? { optionId: "allow" } : {}),
    });
    return encodePermissionDecision(decision);
  }

  /** The host's answer, bounded by the permission timeout and the turn's end; anything else denies. */
  private async askHost(generation: Generation, request: ClaudePermissionRequest): Promise<ClaudePermissionDecision> {
    if (!this.resolvePermission) {
      // No host to ask: a Band agent does not approve its own tool calls.
      return { behavior: "deny", message: "No permission handler is configured, so this request was declined." };
    }
    const controller = new AbortController();
    generation.permissions.add(controller);
    const end = (reason: ClaudePermissionEndReason): void => {
      if (!controller.signal.aborted) {
        generation.endReason = reason;
        controller.abort(reason);
      }
    };
    const timer = setTimeout(() => end("timeout"), this.permissionTimeoutMs);
    const abandoned = new Promise<undefined>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    const prompt: ClaudePermissionPrompt = { ...request, roomId: this.roomId, sessionId: this.sessionId ?? "" };
    try {
      const answer = await Promise.race([
        Promise.resolve()
          .then(() => this.resolvePermission!(prompt, controller.signal))
          .catch((error: unknown) => {
            this.logger.warn("claude_cli.resolve_permission_failed", { roomId: this.roomId, error: asErrorMessage(error) });
            return undefined;
          }),
        abandoned,
      ]);
      // An answer landing after the request was given up on cannot reopen it.
      if (controller.signal.aborted || generation.revoked) {
        return { behavior: "deny", message: "This turn no longer waits for that decision." };
      }
      const decision = answer ?? { behavior: "deny", message: "The permission request was answered with nothing usable." };
      end("settled");
      return decision;
    } finally {
      clearTimeout(timer);
      generation.permissions.delete(controller);
    }
  }

  /**
   * Ends the generation's access and takes its process down, reporting a drain
   * that had to be forced. Every caller waits on the same teardown: the room's
   * turn, the engine's stop and a retirement all resolve only when the process
   * has really gone.
   */
  private close(generation: Generation): Promise<void> {
    if (!generation.closing) {
      generation.closing = this.closeGeneration(generation);
    }
    return generation.closing;
  }

  /**
   * Ends a generation's access at once — revoked, its pending approvals given
   * up — and hands back the teardown every other caller is waiting on, so a
   * retirement cannot report success while the process is still draining.
   */
  private retire(generation: Generation, reason: ClaudePermissionEndReason): Promise<void> {
    revoke(generation, reason);
    endPermissions(generation, reason);
    return this.close(generation);
  }

  private async closeGeneration(generation: Generation): Promise<void> {
    // Revocation is immediate, and never waits on the drain; the generation stops
    // being the room's live one only once its process is really gone, so a second
    // caller finds it and joins this teardown instead of declaring it finished.
    revoke(generation, generation.endReason);
    try {
      await this.drainGeneration(generation);
    } finally {
      if (this.live === generation) {
        this.live = null;
      }
    }
  }

  private async drainGeneration(generation: Generation): Promise<void> {
    try {
      const report = await generation.client.close({ drainMs: CLAUDE_DRAIN_TIMEOUT_MS });
      if (!report.drained) {
        this.logger.warn("claude_cli.drain_failed", {
          roomId: this.roomId,
          signal: report.signalCode,
          exitCode: report.exitCode,
          stderr: bounded(report.stderr),
        });
      }
    } finally {
      // The backend has its own deadline and must close even if the process stop failed.
      try {
        await withTimeout(
          generation.backend.stop(),
          BACKEND_STOP_TIMEOUT_MS,
          () => new Error(`the Band MCP server did not stop within ${BACKEND_STOP_TIMEOUT_MS}ms`),
        );
      } catch (error) {
        this.logger.warn("claude_cli.backend_stop_failed", { roomId: this.roomId, error: asErrorMessage(error) });
      }
    }
  }

  private observeEvent(turn: ActiveTurn, event: ClaudeEvent): void {
    if (event.type === "system_init") {
      // A room with no session yet takes the one the CLI named. A resumed turn
      // must not quietly move the room to another session: leaving the id as
      // held lets the turn's terminal check compare them and report the resume
      // as failed.
      if (this.sessionId === null) {
        this.sessionId = event.init.sessionId;
      }
      return;
    }
    observeTurnEvent(turn, event, this.turnEvents);
  }
}

/** Keeps a dying process's stderr out of the logs whole, and bounded. */
function bounded(value: string, max = 2_000): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/** A permission request that will not be considered: denied, and flagged to the CLI. */
function refused(message: string): McpToolResult {
  return { ...encodePermissionDecision({ behavior: "deny", message }), isError: true };
}
