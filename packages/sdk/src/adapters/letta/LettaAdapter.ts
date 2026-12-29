import { SimpleAdapter } from "../../core/simpleAdapter";
import type { AdapterToolsProtocol } from "../../contracts/protocols";
import type { Logger } from "../../core/logger";
import { resolveLogger } from "../../core/logger";
import { RuntimeStateError, rethrowIfRecoverableTurnFailure } from "../../core/errors";
import type { PlatformMessage } from "../../runtime/types";
import { renderSystemPrompt } from "../../runtime/prompts";
import { relayReply, type TurnTools } from "../../core/turn";
import { reportProviderTurnFailure } from "../../core/providerFailure";
import { LazyAsyncValue } from "../shared/lazyAsyncValue";
import { DEFAULT_MAX_TOOL_ROUNDS } from "../shared/toolRounds";
import {
  loadLettaClientFactory,
  type LettaClientFactory,
  type LettaClientLike,
  type LettaMessageCreateParams,
  type LettaResponse,
} from "./client";
import { executeToolCalls, toClientTools, type LettaClientTool } from "./clientTools";
import { buildHistoryPayload } from "./historyInjection";
import { raceTimeout } from "./raceTimeout";
import { collectLettaStream, extractApprovalRequests, extractAssistantText, extractReasoningMessages } from "./responses";
import type { LettaMessages } from "./types";
import { LettaHistoryConverter } from "./types";

// ---------------------------------------------------------------------------
// Adapter options
// ---------------------------------------------------------------------------

export interface LettaAdapterOptions {
  model?: string;
  lettaApiKey?: string;
  lettaBaseUrl?: string;
  lettaAgentId?: string;
  embedding?: string;
  memoryBlocks?: Array<{ label: string; value: string }>;
  serverTools?: string[];
  includeBaseTools?: boolean;
  contextWindowLimit?: number;
  maxToolRounds?: number;
  responseTimeoutSeconds?: number;
  systemPrompt?: string;
  customSection?: string;
  includeBaseInstructions?: boolean;
  /**
   * Most turns of prior conversation to replay into a new session.
   * Defaults to 100.  The value is a cap, not a toggle: `0` replays none.
   *
   * A reply is never replayed without the question it answers, so the result
   * can be one turn shorter than the cap - and `1` replays nothing whenever
   * the newest turn is an answer.
   */
  maxHistoryMessages?: number;
  emitReasoningEvents?: boolean;
  historyConverter?: LettaHistoryConverter;
  clientFactory?: LettaClientFactory;
  logger?: Logger;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

const DEFAULT_MODEL = "openai/gpt-4o";
const DEFAULT_RESPONSE_TIMEOUT_SECONDS = 120;
const DEFAULT_MAX_HISTORY_MESSAGES = 100;

export class LettaAdapter extends SimpleAdapter<
  LettaMessages,
  TurnTools
> {
  protected readonly provider = "letta";

  private readonly model: string;
  private readonly lettaApiKey?: string;
  private readonly lettaBaseUrl?: string;
  private readonly sharedLettaAgentId?: string;
  private readonly embedding?: string;
  private readonly memoryBlocks: Array<{ label: string; value: string }>;
  private readonly serverTools: string[];
  private readonly includeBaseTools: boolean;
  private readonly contextWindowLimit?: number;
  private readonly maxToolRounds: number;
  private readonly responseTimeoutSeconds: number;
  private readonly systemPromptOverride?: string;
  private readonly customSection?: string;
  private readonly includeBaseInstructions: boolean;
  private readonly maxHistoryMessages: number;
  private readonly emitReasoningEvents: boolean;
  private readonly clientFactory?: LettaClientFactory;
  private readonly logger: Logger;

  private readonly clientLoader: LazyAsyncValue<LettaClientLike>;
  private systemPrompt = "";

  private readonly roomAgents = new Map<string, string>();
  private readonly bootstrappedRooms = new Set<string>();
  private readonly roomAgentInitPromises = new Map<string, Promise<string>>();
  private readonly roomBootstrapInitPromises = new Map<
    string,
    Promise<void>
  >();
  private readonly cleaningUpRooms = new Set<string>();
  private readonly roomAbortControllers = new Map<string, AbortController>();
  private readonly roomBootstrapFailures = new Map<string, number>();

  private readonly lettaHistoryConverter: LettaHistoryConverter;

  public constructor(options: LettaAdapterOptions = {}) {
    const historyConverter =
      options.historyConverter ?? new LettaHistoryConverter();
    super({ historyConverter });

    this.lettaHistoryConverter = historyConverter;

    this.model = options.model ?? DEFAULT_MODEL;
    this.lettaApiKey = options.lettaApiKey;
    this.lettaBaseUrl = options.lettaBaseUrl;
    this.sharedLettaAgentId = options.lettaAgentId;
    this.embedding = options.embedding;
    this.memoryBlocks = options.memoryBlocks ?? [];
    this.serverTools = options.serverTools ?? [];
    this.includeBaseTools = options.includeBaseTools ?? false;
    this.contextWindowLimit = options.contextWindowLimit;
    this.maxToolRounds = Math.max(
      1,
      options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS,
    );
    this.responseTimeoutSeconds = Math.max(
      1,
      options.responseTimeoutSeconds ?? DEFAULT_RESPONSE_TIMEOUT_SECONDS,
    );
    this.systemPromptOverride = options.systemPrompt;
    this.customSection = options.customSection;
    this.includeBaseInstructions = options.includeBaseInstructions ?? true;
    this.maxHistoryMessages =
      options.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES;
    this.emitReasoningEvents = options.emitReasoningEvents ?? false;
    this.clientFactory = options.clientFactory;
    this.logger = resolveLogger(options.logger);
    this.clientLoader = new LazyAsyncValue({
      load: async () => this.createClient(),
      retryBackoffMs: 2_000,
      onRejected: (error) => {
        this.logger.error("Letta client initialization failed", { error });
      },
    });
  }

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------

  public async onStarted(
    agentName: string,
    agentDescription: string,
  ): Promise<void> {
    await super.onStarted(agentName, agentDescription);
    this.lettaHistoryConverter.setAgentName(agentName);

    this.systemPrompt =
      this.systemPromptOverride ??
      renderSystemPrompt({
        agentName,
        agentDescription,
        customSection: this.customSection,
        includeBaseInstructions: this.includeBaseInstructions,
      });
  }

  public async onMessage(
    message: PlatformMessage,
    tools: TurnTools,
    history: LettaMessages,
    participantsMessage: string | null,
    contactsMessage: string | null,
    context: { isSessionBootstrap: boolean; roomId: string },
  ): Promise<void> {
    // Guard against messages arriving while onCleanup is draining in-flight
    // promises. Without this, a late message could re-populate maps that
    // onCleanup is about to clear, leaving orphaned Letta agents.
    if (this.cleaningUpRooms.has(context.roomId)) {
      const reason = `Room ${context.roomId} is being cleaned up; message rejected`;
      this.logger.warn(reason, { roomId: context.roomId });
      throw new RuntimeStateError(reason);
    }

    try {
      const signal = this.getRoomAbortSignal(context.roomId);
      const client = await this.ensureClient();
      const agentId = await this.getOrCreateAgent(
        client,
        context.roomId,
        signal,
      );

      if (context.isSessionBootstrap) {
        await this.ensureBootstrapHistory(
          client,
          agentId,
          context.roomId,
          history,
          tools,
          signal,
        );
      }

      const userContent = buildUserMessage({
        content: message.content,
        senderName: message.senderName,
        participantsMessage,
        contactsMessage,
      });

      // Refresh tool schemas on every message so dynamic tool additions/removals
      // are picked up mid-session.
      const clientTools = toClientTools(tools.getOpenAIToolSchemas());
      const assistantText = await this.executeWithToolLoop(
        client,
        agentId,
        userContent,
        clientTools,
        tools,
        signal,
      );

      await relayReply(tools, assistantText, [{ id: message.senderId }]);
    } catch (error) {
      rethrowIfRecoverableTurnFailure(error);

      await reportProviderTurnFailure(tools, this.logger, this.provider, "Letta adapter request failed", error, {
        roomId: context.roomId,
      });
    }
  }

  public async onCleanup(roomId: string): Promise<void> {
    if (this.cleaningUpRooms.has(roomId)) {
      return;
    }

    this.cleaningUpRooms.add(roomId);

    // Abort any in-flight API calls for this room so pending promises
    // resolve quickly rather than blocking cleanup for the full timeout.
    this.roomAbortControllers.get(roomId)?.abort();

    try {
      const pendingAgent = this.roomAgentInitPromises.get(roomId);
      const pendingBootstrap = this.roomBootstrapInitPromises.get(roomId);
      const pending = [pendingAgent, pendingBootstrap].filter(
        (p): p is Promise<string> | Promise<void> => p != null,
      );
      if (pending.length > 0) {
        await Promise.allSettled(pending);
      }

      const agentId = this.roomAgents.get(roomId);
      if (agentId && !this.sharedLettaAgentId) {
        try {
          const client = this.clientLoader.current;
          if (client?.agents.delete) {
            await raceTimeout(
              () => client.agents.delete!(agentId),
              this.responseTimeoutSeconds * 1_000,
              "Letta agent deletion timed out",
            );
          }
        } catch (error) {
          this.logger.debug("Failed to delete Letta agent on cleanup", {
            agentId,
            roomId,
            error,
          });
        }
      }

      this.roomAgents.delete(roomId);
      this.bootstrappedRooms.delete(roomId);
      this.roomAgentInitPromises.delete(roomId);
      this.roomBootstrapInitPromises.delete(roomId);
      this.roomBootstrapFailures.delete(roomId);
    } finally {
      this.roomAbortControllers.delete(roomId);
      this.cleaningUpRooms.delete(roomId);
    }
  }

  // -----------------------------------------------------------------------
  // Per-room abort signals
  // -----------------------------------------------------------------------

  private getRoomAbortSignal(roomId: string): AbortSignal {
    let controller = this.roomAbortControllers.get(roomId);
    if (!controller) {
      controller = new AbortController();
      this.roomAbortControllers.set(roomId, controller);
    }
    return controller.signal;
  }

  // -----------------------------------------------------------------------
  // Agent-per-room management
  // -----------------------------------------------------------------------

  private async getOrCreateAgent(
    client: LettaClientLike,
    roomId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (this.sharedLettaAgentId) {
      return this.sharedLettaAgentId;
    }

    const existing = this.roomAgents.get(roomId);
    if (existing) {
      return existing;
    }

    const initializing = this.roomAgentInitPromises.get(roomId);
    if (initializing) {
      return initializing;
    }

    const initPromise = (async (): Promise<string> => {
      const agent = await raceTimeout(
        (s) =>
          client.agents.create(
            {
              name: `band-room-${roomId.slice(0, 16)}`,
              model: this.model,
              ...(this.embedding ? { embedding: this.embedding } : {}),
              system: this.systemPrompt || undefined, // intentional: empty string treated as no system prompt
              memory_blocks:
                this.memoryBlocks.length > 0 ? this.memoryBlocks : undefined,
              tools: this.serverTools.length > 0 ? this.serverTools : undefined,
              include_base_tools: this.includeBaseTools,
              ...(this.contextWindowLimit
                ? { context_window_limit: this.contextWindowLimit }
                : {}),
            },
            { signal: s },
          ),
        this.responseTimeoutSeconds * 1_000,
        "Letta agent creation timed out",
        signal,
      );

      this.roomAgents.set(roomId, agent.id);
      return agent.id;
    })();

    this.roomAgentInitPromises.set(roomId, initPromise);
    try {
      return await initPromise;
    } finally {
      const pending = this.roomAgentInitPromises.get(roomId);
      if (pending === initPromise) {
        this.roomAgentInitPromises.delete(roomId);
      }
    }
  }

  // -----------------------------------------------------------------------
  // History bootstrap
  // -----------------------------------------------------------------------

  private async ensureBootstrapHistory(
    client: LettaClientLike,
    agentId: string,
    roomId: string,
    history: LettaMessages,
    tools: AdapterToolsProtocol,
    signal?: AbortSignal,
  ): Promise<void> {
    // Shared agents already have their own persistent state/memory managed
    // externally, so injecting history would duplicate or conflict with it.
    if (this.sharedLettaAgentId) {
      return;
    }

    if (this.bootstrappedRooms.has(roomId)) {
      return;
    }

    const initializing = this.roomBootstrapInitPromises.get(roomId);
    if (initializing) {
      await initializing;
      return;
    }

    const initPromise = (async (): Promise<void> => {
      if (this.bootstrappedRooms.has(roomId)) {
        return;
      }
      try {
        await this.injectHistory(client, agentId, history, signal);
        this.bootstrappedRooms.add(roomId);
        this.roomBootstrapFailures.delete(roomId);
      } catch (error) {
        // Don't mark as bootstrapped — allow retry on next bootstrap attempt.
        const failures =
          (this.roomBootstrapFailures.get(roomId) ?? 0) + 1;
        this.roomBootstrapFailures.set(roomId, failures);

        if (failures >= 3) {
          this.logger.error(
            "Letta history injection failed repeatedly, giving up",
            { agentId, roomId, failures, error },
          );
          // Mark as bootstrapped to stop retrying — the agent will
          // proceed without history rather than failing indefinitely.
          this.bootstrappedRooms.add(roomId);
          this.roomBootstrapFailures.delete(roomId);
        } else {
          this.logger.warn("Letta history injection failed, will retry", {
            agentId,
            roomId,
            attempt: failures,
            error,
          });
        }

        try {
          await tools.sendEvent(
            `Letta history injection failed (attempt ${failures}): response may lack prior context`,
            "warning",
            { letta_agent_id: agentId, roomId, attempt: failures },
          );
        } catch (eventError) {
          this.logger.warn(
            "Failed to emit history injection warning event",
            { roomId, error: eventError },
          );
        }
      }
    })();

    this.roomBootstrapInitPromises.set(roomId, initPromise);
    try {
      await initPromise;
    } finally {
      const pending = this.roomBootstrapInitPromises.get(roomId);
      if (pending === initPromise) {
        this.roomBootstrapInitPromises.delete(roomId);
      }
    }
  }

  private async injectHistory(
    client: LettaClientLike,
    agentId: string,
    history: LettaMessages,
    signal?: AbortSignal,
  ): Promise<void> {
    const payload = buildHistoryPayload(history, this.maxHistoryMessages, this.agentName);
    if (payload === null) {
      return;
    }

    // History is injected as a user message with max_steps: 1 so Letta
    // acknowledges it without running tools. The response is intentionally
    // discarded — it exists only to seed the agent's context window.
    await raceTimeout(
      (s) =>
        client.agents.messages.create(
          agentId,
          {
            messages: [{ role: "user", content: payload }],
            max_steps: 1,
          },
          { signal: s },
        ),
      this.responseTimeoutSeconds * 1_000,
      "Letta history injection timed out",
      signal,
    );
  }

  // -----------------------------------------------------------------------
  // Tool-calling loop
  // -----------------------------------------------------------------------

  private async executeWithToolLoop(
    client: LettaClientLike,
    agentId: string,
    content: string,
    clientTools: LettaClientTool[],
    tools: AdapterToolsProtocol,
    signal?: AbortSignal,
  ): Promise<string | null> {
    // Wall-clock deadline — includes both Letta API time and local tool execution.
    const deadline = Date.now() + this.responseTimeoutSeconds * 1_000;

    let response = await this.timedMessageCreate(
      client,
      agentId,
      {
        messages: [{ role: "user", content }],
        client_tools: clientTools.length > 0 ? clientTools : undefined,
      },
      deadline,
      tools,
      signal,
    );

    let rounds = 0;
    let assistantText: string | null = null;

    while (
      rounds < this.maxToolRounds &&
      Date.now() < deadline &&
      !signal?.aborted
    ) {
      assistantText = extractAssistantText(response.messages) ?? assistantText;

      const approvals = extractApprovalRequests(response.messages);
      if (
        approvals.length === 0 ||
        response.stop_reason.stop_reason !== "requires_approval"
      ) {
        break;
      }

      // Emit reasoning only for intermediate responses that will continue
      // into another tool round; the final response is emitted after the loop.
      await this.emitReasoning(response, tools);

      const toolResults = await executeToolCalls(approvals, tools, this.logger);

      response = await this.timedMessageCreate(
        client,
        agentId,
        {
          messages: [toolResults],
          client_tools: clientTools.length > 0 ? clientTools : undefined,
        },
        deadline,
        tools,
        signal,
      );

      rounds += 1;
    }

    // Pick up any final assistant text and reasoning from the last response.
    assistantText = extractAssistantText(response.messages) ?? assistantText;
    await this.emitReasoning(response, tools);

    return assistantText;
  }

  // -----------------------------------------------------------------------
  // Per-call API deadline
  // -----------------------------------------------------------------------

  private async timedMessageCreate(
    client: LettaClientLike,
    agentId: string,
    params: LettaMessageCreateParams,
    deadline: number,
    tools: AdapterToolsProtocol,
    signal?: AbortSignal,
  ): Promise<LettaResponse> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error("Letta response timeout exceeded before API call");
    }

    return raceTimeout(
      async (s) => {
        const messages = client.agents.messages;
        if (!messages.createStream) return await messages.create(agentId, params, { signal: s });
        return await collectLettaStream(await messages.createStream(agentId, params, { signal: s }), tools);
      },
      remaining,
      "Letta API call timed out",
      signal,
    );
  }

  // -----------------------------------------------------------------------
  // Reasoning event emission
  // -----------------------------------------------------------------------

  private async emitReasoning(
    response: LettaResponse,
    tools: AdapterToolsProtocol,
  ): Promise<void> {
    if (!this.emitReasoningEvents) {
      return;
    }

    const reasonings = extractReasoningMessages(response.messages);
    for (const reasoning of reasonings) {
      try {
        await tools.sendEvent(reasoning, "thought");
      } catch (error) {
        this.logger.warn("Failed to emit Letta reasoning event", { error });
      }
    }
  }

  // -----------------------------------------------------------------------
  // Client lifecycle
  // -----------------------------------------------------------------------

  private async ensureClient(): Promise<LettaClientLike> {
    return this.clientLoader.get();
  }

  private async createClient(): Promise<LettaClientLike> {
    const factory =
      this.clientFactory ??
      (await loadLettaClientFactory({
        apiKey: this.lettaApiKey,
        baseUrl: this.lettaBaseUrl,
      }));
    return factory();
  }
}

const SYSTEM_DELIMITER = "[System Update]:";

const MENTION_OPEN = "@[[";
const MENTION_CLOSE = "]]";

/**
 * Strip platform UUID mention syntax (e.g. `@[[some-uuid]]`) so that
 * Letta / the underlying LLM sees clean text instead of raw IDs.
 *
 * One pass, not `/@\[\[[^\]]+\]\]/g`: on text with many `@[[` and no `]]`
 * that pattern rescans to the end from each one.
 */
function stripUuidMentions(content: string): string {
  let kept = "";
  let from = 0;
  for (;;) {
    const open = content.indexOf(MENTION_OPEN, from);
    const idStart = open + MENTION_OPEN.length;
    const close = open === -1 ? -1 : content.indexOf("]", idStart);
    if (close === -1) {
      return (kept + content.slice(from)).trim();
    }
    const isMention = close > idStart && content.startsWith(MENTION_CLOSE, close);
    // A token that is not a mention is kept through its `]`: no mention can start inside it.
    const end = close + (isMention ? MENTION_CLOSE.length : 1);
    kept += content.slice(from, isMention ? open : end);
    from = end;
  }
}

/**
 * The turn's user message: the room's new message, named after its sender the
 * way the history lines are, so the agent can tell who said it.
 */
function buildUserMessage(input: {
  content: string;
  senderName?: string | null;
  participantsMessage: string | null;
  contactsMessage: string | null;
}): string {
  const text = stripUuidMentions(input.content);
  const content = input.senderName ? `[${input.senderName}]: ${text}` : text;
  const updates: string[] = [];
  if (input.participantsMessage) {
    updates.push(`${SYSTEM_DELIMITER} ${input.participantsMessage}`);
  }
  if (input.contactsMessage) {
    updates.push(`${SYSTEM_DELIMITER} ${input.contactsMessage}`);
  }

  if (updates.length === 0) {
    return content;
  }

  return `${updates.join("\n\n")}\n\n${content}`;
}
