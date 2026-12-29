import type { PermissionOption } from "@agentclientprotocol/sdk";

import { isAuthorizedSender } from "@band-ai/band-sdk-core";

import { createDeferred, type Deferred } from "../../core/deferred";
import { resolveLogger, type Logger } from "../../core/logger";
import type { TurnTools } from "../../core/turn";
import type { PlatformMessage } from "../../runtime/types";
import type { ACPClientSessionState } from "../../converters/acp-client";
import type {
  ACPClientExtensionContext,
  ACPClientExtensionHandler,
  ACPClientStdioOptions,
  ACPPermissionRequest,
} from "../acp";
import { ACPRoomAgent } from "../acp/ACPRoomAgent";
import { ACP_PERMISSION_METHOD } from "../acp/client";
import type { ACPRoomAgentOptions } from "../acp/clientOptions";
import { CURSOR_ASK_QUESTION_METHOD, CURSOR_CREATE_PLAN_METHOD } from "../acp/cursorExtensions";
import type { ACPPermissionAbandonReason, ACPPermissionEndReason, CollectedChunk } from "../acp/types";
import { abandon } from "../shared/abandon";
import { DecisionRegistry, senderAllowlist, TIMED_OUT, type DecisionEntry } from "../shared/decisions";
import { replyToSender } from "../shared/replyToSender";
import { runUntilReleased } from "../shared/runUntilReleased";
import { commandWords } from "../../runtime/formatters";
import { CURSOR_COMMAND, CURSOR_DECISION_MESSAGES, CURSOR_VERB, DECISION_KIND, type DecisionKind } from "./messages";
import { allowBandMcpTools } from "./permissions";

export const DEFAULT_CURSOR_ACP_COMMAND = ["agent", "acp"] as const;
// Cursor refuses a session in a workspace nobody trusted. This trusts the workspace only; it is
// not `--force`, which allows commands.
export const CURSOR_TRUST_WORKSPACE_FLAG = "--trust";
export const DEFAULT_CURSOR_DECISION_TIMEOUT_MS = 300_000;
export const DEFAULT_CURSOR_MAX_PENDING_DECISIONS = 10;

export type CursorApprovalMode = "manual" | "autoAccept" | "autoDecline";
export type CursorQuestionMode = "manual" | "autoFirst" | "autoCancel";
export type CursorPlanMode = "manual" | "autoAccept" | "autoDecline";

export interface CursorACPAdapterOptions extends Omit<ACPClientStdioOptions, "command" | "authMethod" | "env" | "extensionHandler" | "resolvePermission"> {
  command?: string | string[];
  env?: Record<string, string>;
  apiKey?: string;
  authToken?: string;
  approvalMode?: CursorApprovalMode;
  questionMode?: CursorQuestionMode;
  planMode?: CursorPlanMode;
  decisionTimeoutMs?: number;
  /** Unanswered decisions each room may hold; the oldest is ended to make room for a new one. */
  maxPendingDecisions?: number;
  decisionAuthorizedSenders?: readonly string[];
}

/** The Cursor options a room's engine reads; the rest reach it through its ACP options. */
export type CursorDecisionSettings = Pick<
  CursorACPAdapterOptions,
  "approvalMode" | "questionMode" | "planMode" | "decisionTimeoutMs" | "maxPendingDecisions" | "decisionAuthorizedSenders"
>;

// Why a decision ended without an answer. `timeout` is shared with the ACP base class, whose own permission timeout aborts with it.
const END_REASON = {
  timeout: "timeout" satisfies ACPPermissionAbandonReason,
  turnCancelled: "turn-cancelled" satisfies ACPPermissionAbandonReason,
  turnFinished: "turn_finished",
  roomCleanup: "room_cleanup",
  stopped: "stopped",
  evicted: "evicted",
  promptDeliveryFailed: "prompt_delivery_failed",
} as const;
// A permission offers its options as a single choice under this key.
const PERMISSION_CHOICE = DECISION_KIND.permission;

type EndReason = (typeof END_REASON)[keyof typeof END_REASON] | ACPPermissionEndReason;

interface CursorTurn {
  messageId: string;
  roomId: string;
  sessionId?: string;
  tools: TurnTools;
  requesterId: string;
  // Hands the room's message queue back to the platform, so a reply to this turn's decision can reach the adapter.
  releaseRoom: () => void;
}

// What a decision asks for; the rest of `PendingDecision` comes from its turn.
interface DecisionSpec {
  kind: DecisionKind;
  choices: Map<string, readonly string[]>;
  multiSelect: ReadonlySet<string>;
}

type QuestionChoices = Pick<DecisionSpec, "choices" | "multiSelect">;

// A permission's option id, or an extension method's result; undefined denies or cancels.
type DecisionAnswer = string | Record<string, unknown> | undefined;

interface PendingDecision extends DecisionSpec {
  roomId: string;
  tools: TurnTools;
  requesterId: string;
  answer: Deferred<DecisionAnswer>;
}

// A room command that does not fit its decision.
const INVALID: unique symbol = Symbol("invalid decision command");

const CANCELLED = { outcome: { outcome: "cancelled" } };

class CursorExtensions implements ACPClientExtensionHandler {
  private adapter: CursorRoomAgent | null = null;
  private readonly todosBySession = new Map<string, Map<string, CursorTodo>>();

  public bind(adapter: CursorRoomAgent): void {
    this.adapter = adapter;
  }

  public async resolvePermission(
    request: ACPPermissionRequest,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    return this.adapter?.resolveCursorPermission(request, signal);
  }

  public async extMethod(
    method: string,
    params: Record<string, unknown>,
    context: ACPClientExtensionContext,
  ): Promise<Record<string, unknown> | null> {
    return this.adapter?.resolveExtension(method, params, context.sessionId) ?? null;
  }

  public async extNotification(
    method: string,
    params: Record<string, unknown>,
    context: ACPClientExtensionContext,
  ): Promise<readonly CollectedChunk[] | void> {
    const sessionId = context.sessionId;
    if (!sessionId) {
      return;
    }
    if (method === "cursor/update_todos") {
      const content = this.updateTodos(sessionId, params);
      if (!content) {
        return;
      }
      return [{ chunkType: "plan", content, metadata: { cursor_todos: true }, streamed: false }];
    }
    if (method === "cursor/task") {
      const description = stringValue(params.description);
      if (!description) {
        return [];
      }
      const subagentType = stringValue(params.subagentType) ?? "unspecified";
      const model = stringValue(params.model);
      const suffix = model ? ` (${model})` : "";
      return [{ chunkType: "plan", content: `[Cursor ${subagentType} task] ${description}${suffix}`, metadata: {}, streamed: false }];
    }
    if (method === "cursor/generate_image") {
      const description = stringValue(params.description);
      if (!description) {
        return [];
      }
      const filePath = stringValue(params.filePath);
      return [{ chunkType: "plan", content: `[Cursor generated image] ${description}${filePath ? ` → ${filePath}` : ""}`, metadata: {}, streamed: false }];
    }
  }

  public forgetSession(sessionId: string): void {
    this.todosBySession.delete(sessionId);
  }

  public clearSessions(): void {
    this.todosBySession.clear();
  }

  private updateTodos(sessionId: string, params: Record<string, unknown>): string | undefined {
    const todos = parseTodos(params.todos);
    if (params.merge === true) {
      const current = this.todosBySession.get(sessionId) ?? new Map<string, CursorTodo>();
      for (const todo of todos) {
        current.set(todo.id, todo);
      }
      this.todosBySession.set(sessionId, current);
    } else {
      this.todosBySession.set(sessionId, new Map(todos.map((todo) => [todo.id, todo])));
    }
    const current = this.todosBySession.get(sessionId);
    return current && current.size > 0
      ? [...current.values()].map((todo) => `- [${todoMark(todo.status)}] ${todo.content}`).join("\n")
      : undefined;
  }
}

export class CursorRoomAgent extends ACPRoomAgent {
  private readonly approvalMode: CursorApprovalMode;
  private readonly questionMode: CursorQuestionMode;
  private readonly planMode: CursorPlanMode;
  private readonly decisionTimeoutMs: number;
  private readonly authorizedSenders: ReadonlySet<string> | null;
  private readonly decisionLogger: Logger;
  private readonly extensions: CursorExtensions;
  // This room's running turn. One at a time: another prompt meanwhile is told the turn is in progress.
  private turn: CursorTurn | null = null;
  // Per engine, so `maxPendingDecisions` caps each room on its own.
  private readonly decisions: DecisionRegistry<PendingDecision>;
  private readonly workspace: string;

  public constructor(options: ACPRoomAgentOptions, settings: CursorDecisionSettings) {
    const extensions = new CursorExtensions();
    super({
      ...options,
      extensionHandler: extensions,
      resolvePermission: (request, signal) => extensions.resolvePermission(request, signal),
    });
    extensions.bind(this);
    this.extensions = extensions;
    this.workspace = options.cwd;
    this.approvalMode = settings.approvalMode ?? "manual";
    this.questionMode = settings.questionMode ?? "manual";
    this.planMode = settings.planMode ?? "manual";
    this.decisionTimeoutMs = settings.decisionTimeoutMs ?? DEFAULT_CURSOR_DECISION_TIMEOUT_MS;
    this.authorizedSenders = senderAllowlist(settings.decisionAuthorizedSenders);
    this.decisionLogger = resolveLogger(options.logger);
    this.decisions = new DecisionRegistry({
      maxPending: settings.maxPendingDecisions ?? DEFAULT_CURSOR_MAX_PENDING_DECISIONS,
      logger: this.decisionLogger,
    });
  }

  // Before Cursor starts in this workspace, so its first Band tool call is already allowed.
  public override async onStarted(agentName: string, agentDescription: string): Promise<void> {
    await allowBandMcpTools(this.workspace);
    await super.onStarted(agentName, agentDescription);
  }

  public override async onMessage(
    message: PlatformMessage,
    tools: TurnTools,
    history: ACPClientSessionState,
    participantsMessage: string | null,
    contactsMessage: string | null,
    context: { isSessionBootstrap: boolean; roomId: string },
  ): Promise<void> {
    if (await this.handleControl(message, tools, context.roomId)) {
      tools.turn.settle();
      return;
    }
    if (this.turn) {
      await replyToSender(tools, CURSOR_DECISION_MESSAGES.turnInProgress(), message.senderId);
      tools.turn.settle();
      return;
    }
    const released = createDeferred<void>();
    // A released turn outlives this request, so it is judged when it really ends.
    const releaseRoom = () => released.resolve();
    const turn: CursorTurn = { messageId: message.id, roomId: context.roomId, tools, requesterId: message.senderId, releaseRoom };
    this.turn = turn;
    await runUntilReleased(tools, async (complete) => {
      try {
        await super.onMessage(message, tools, history, participantsMessage, contactsMessage, context);
        await complete();
      } finally {
        this.forgetTurn(turn);
      }
    }, released.promise, this.decisionLogger, { roomId: context.roomId }, (error) => {
      this.decisionLogger.warn("cursor_acp.released_turn_failed", { roomId: turn.roomId, error: String(error) });
    });
  }

  // Only `turn` itself goes: a newer turn may already be running.
  private forgetTurn(turn: CursorTurn): void {
    if (this.turn === turn) {
      this.turn = null;
    }
  }

  protected override async onAcpSessionReady(
    message: PlatformMessage,
    _tools: TurnTools,
    _context: { isSessionBootstrap: boolean; roomId: string },
    sessionId: string,
  ): Promise<void> {
    if (this.turn?.messageId === message.id) {
      this.turn.sessionId = sessionId;
    }
  }

  protected override async onAcpTurnFinished(
    message: PlatformMessage,
    _tools: TurnTools,
    context: { isSessionBootstrap: boolean; roomId: string },
    _completed: boolean,
  ): Promise<void> {
    // Forgotten now, so a late Cursor ask finds no turn to attach to.
    if (this.turn?.messageId === message.id) {
      this.turn = null;
      this.cancelRoom(context.roomId, END_REASON.turnFinished);
    }
  }

  public override async onCleanup(roomId: string): Promise<void> {
    const turn = this.turn;
    this.cancelRoom(roomId, END_REASON.roomCleanup);
    this.turn = null;
    await super.onCleanup(roomId);
    if (turn?.sessionId) {
      this.extensions.forgetSession(turn.sessionId);
    }
  }

  public override async stop(): Promise<void> {
    this.endUnanswered(this.decisions.cancelAll(), END_REASON.stopped);
    this.turn = null;
    this.extensions.clearSessions();
    await super.stop();
  }

  protected override onTurnCancelled(roomId: string): void {
    this.cancelRoom(roomId, END_REASON.turnCancelled);
  }

  public async resolveExtension(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | null,
  ): Promise<Record<string, unknown>> {
    const turn = this.turn;
    // Only the running prompt's own session may ask. A late ask from a finished
    // prompt can arrive while the next turn is still being established.
    if (!turn || !sessionId || turn.sessionId !== sessionId || this.isTurnCancelled(turn.roomId)) {
      return CANCELLED;
    }
    if (method === CURSOR_ASK_QUESTION_METHOD) {
      return this.resolveQuestion(turn, params);
    }
    if (method === CURSOR_CREATE_PLAN_METHOD) {
      return this.resolvePlan(turn, params);
    }
    return {};
  }

  public async resolveCursorPermission(request: ACPPermissionRequest, signal: AbortSignal): Promise<string | undefined> {
    if (this.approvalMode === "autoAccept") {
      return allowOption(request.options)?.optionId;
    }
    if (this.approvalMode === "autoDecline") {
      return undefined;
    }
    // `routePermissionRequest` already admits only this room's active session.
    const turn = this.turn;
    if (!turn) {
      return undefined;
    }
    const options = request.options.map((option) => option.optionId);
    const token = await this.waitForDecision(turn, { kind: DECISION_KIND.permission, choices: new Map([[PERMISSION_CHOICE, options]]), multiSelect: new Set() }, CURSOR_DECISION_MESSAGES.permissionPrompt, signal);
    return typeof token === "string" && options.includes(token) ? token : undefined;
  }

  protected override isHumanDecision(method: string, params: Record<string, unknown>): boolean {
    if (method === ACP_PERMISSION_METHOD) return this.approvalMode === "manual" && super.isHumanDecision(method, params);
    if (method === CURSOR_ASK_QUESTION_METHOD) return this.asksRoom(questionChoices(params.questions));
    return method === CURSOR_CREATE_PLAN_METHOD && this.planMode === "manual";
  }

  /** A question reaches the room only in manual mode, and only when there is something to choose. */
  private asksRoom(questions: QuestionChoices): boolean {
    return this.questionMode === "manual" && questions.choices.size > 0;
  }

  private async resolveQuestion(turn: CursorTurn, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const questions = questionChoices(params.questions);
    if (!this.asksRoom(questions)) return this.autoAnswer(questions);
    const result = await this.waitForDecision(turn, { kind: DECISION_KIND.question, ...questions }, CURSOR_DECISION_MESSAGES.questionPrompt);
    return isRecord(result) ? result : CANCELLED;
  }

  private autoAnswer(questions: QuestionChoices): Record<string, unknown> {
    return this.questionMode === "autoFirst" && questions.choices.size > 0
      ? answered(Object.fromEntries([...questions.choices].map(([id, options]) => [id, [options[0]]])))
      : CANCELLED;
  }

  private async resolvePlan(turn: CursorTurn, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.planMode === "autoAccept") {
      return planOutcome("accepted");
    }
    if (this.planMode === "autoDecline") {
      return planOutcome("rejected");
    }
    const title = stringValue(params.title) ?? "Cursor plan";
    const result = await this.waitForDecision(turn, { kind: DECISION_KIND.plan, choices: new Map(), multiSelect: new Set() }, (token) => CURSOR_DECISION_MESSAGES.planPrompt(title, token));
    return isRecord(result) ? result : CANCELLED;
  }

  private async waitForDecision(turn: CursorTurn, spec: DecisionSpec, prompt: (token: string) => string, signal?: AbortSignal): Promise<DecisionAnswer> {
    if (signal?.aborted || this.isTurnCancelled(turn.roomId)) {
      return undefined;
    }
    const entry = this.registerDecision(turn, spec, signal);
    if (!(await this.postPrompt(turn, entry, prompt))) {
      return undefined;
    }
    const result = await this.decisions.wait(entry, entry.payload.answer.promise, { timeoutMs: this.decisionTimeoutMs });
    if (this.isTurnCancelled(turn.roomId)) {
      this.abandonDecision(entry, END_REASON.turnCancelled);
      return undefined;
    }
    if (result !== TIMED_OUT) {
      return result;
    }
    this.endTimedOut(entry);
    return undefined;
  }

  private registerDecision(turn: CursorTurn, spec: DecisionSpec, signal?: AbortSignal): DecisionEntry<PendingDecision> {
    const { entry, removed } = this.decisions.registerMinted(
      { ...spec, roomId: turn.roomId, tools: turn.tools, requesterId: turn.requesterId, answer: createDeferred<DecisionAnswer>() },
      { roomId: turn.roomId },
    );
    this.endUnanswered(removed, END_REASON.evicted);
    if (signal) {
      // The ACP base class aborts on its own timeout too; the claim guard lets only one of them end the decision.
      signal.addEventListener("abort", () => this.abandonDecision(entry, signal.reason as ACPPermissionEndReason), { once: true });
    }
    return entry;
  }

  // False when the prompt failed and the decision ended unanswered.
  private async postPrompt(turn: CursorTurn, entry: DecisionEntry<PendingDecision>, prompt: (token: string) => string): Promise<boolean> {
    try {
      await replyToSender(turn.tools, prompt(entry.token), turn.requesterId);
      return true;
    } catch (error) {
      this.decisionLogger.warn("cursor_acp.decision_prompt_delivery_failed", { roomId: turn.roomId, kind: entry.payload.kind, error: String(error) });
      // A reply that claimed it meanwhile owns the answer; wait for it.
      return !this.abandonDecision(entry, END_REASON.promptDeliveryFailed);
    } finally {
      // Whether or not the prompt landed, the room's reply must not queue behind this turn.
      turn.releaseRoom();
    }
  }

  // Ends a decision nobody has claimed; false when its claimant owns it.
  private abandonDecision(entry: DecisionEntry<PendingDecision>, reason: EndReason): boolean {
    if (!this.decisions.withdraw(entry)) {
      return false;
    }
    switch (reason) {
      case END_REASON.timeout:
        this.endTimedOut(entry);
        break;
      default:
        this.endUnanswered([entry], reason);
    }
    return true;
  }

  // Both deadlines, the registry's and the ACP base class's, tell the requester.
  private endTimedOut(entry: DecisionEntry<PendingDecision>): void {
    const { token, payload: decision } = entry;
    this.endUnanswered([entry], END_REASON.timeout);
    abandon(
      () => replyToSender(decision.tools, CURSOR_DECISION_MESSAGES.timedOut(decision.kind, token), decision.requesterId),
      (error) => {
        this.decisionLogger.warn("cursor_acp.decision_timeout_notice_failed", { roomId: decision.roomId, kind: decision.kind, error: String(error) });
      },
    );
  }

  // Whoever removes an unclaimed ask resolves it.
  private endUnanswered(entries: readonly DecisionEntry<PendingDecision>[], reason: EndReason): void {
    for (const { payload: decision } of entries) {
      decision.answer.resolve(undefined);
      this.decisionLogger.info("cursor_acp.decision_ended", { roomId: decision.roomId, kind: decision.kind, reason });
    }
  }

  /** A `/cursor` command, which answers the room's decisions or lists them. */
  public isControlMessage(message: PlatformMessage): boolean {
    return commandWords(message.content)[0]?.toLowerCase() === CURSOR_COMMAND;
  }

  private async handleControl(message: PlatformMessage, tools: TurnTools, roomId: string): Promise<boolean> {
    if (!this.isControlMessage(message)) {
      return false;
    }
    await replyToSender(tools, this.controlReply(commandWords(message.content), message.senderId, roomId), message.senderId);
    return true;
  }

  private controlReply(words: string[], senderId: string, roomId: string): string {
    if (words.length === 1 || words[1]?.toLowerCase() === CURSOR_VERB.list) {
      const entries = this.decisions.unclaimedInRoom(roomId).map(({ token, payload }) => `\`${token}\` (${payload.kind})`);
      return CURSOR_DECISION_MESSAGES.pendingList(entries);
    }
    const [_, action = "", token = "", ...args] = words;
    const decision = this.decisions.get(token);
    if (!decision || decision.roomId !== roomId) {
      return CURSOR_DECISION_MESSAGES.notPending(token);
    }
    if (!isAuthorizedSender(this.authorizedSenders, senderId)) {
      return CURSOR_DECISION_MESSAGES.notAuthorized();
    }
    const result = commandResult(action, args, decision);
    if (result === INVALID) {
      return CURSOR_DECISION_MESSAGES.invalidCommand(decision.kind, token);
    }
    if (!this.decisions.tryClaim(token)) {
      return CURSOR_DECISION_MESSAGES.notPending(token);
    }
    decision.answer.resolve(result);
    return CURSOR_DECISION_MESSAGES.resolved(decision.kind, token);
  }

  private cancelRoom(roomId: string, reason: EndReason): void {
    this.endUnanswered(this.decisions.cancelRoom(roomId), reason);
  }
}

interface CursorTodo {
  id: string;
  content: string;
  status: string;
}

function allowOption(options: readonly PermissionOption[]): PermissionOption | undefined {
  return options.find((option) => option.kind === "allow_once") ?? options.find((option) => option.kind === "allow_always");
}

function questionChoices(value: unknown): QuestionChoices {
  const choices = new Map<string, readonly string[]>();
  const multiSelect = new Set<string>();
  if (!Array.isArray(value)) return { choices, multiSelect };
  for (const question of value) {
    if (!isRecord(question) || typeof question.id !== "string" || !Array.isArray(question.options)) continue;
    const options = question.options.filter(isRecord).map((option) => stringValue(option.id)).filter((id): id is string => !!id);
    if (options.length === 0) continue;
    choices.set(question.id, options);
    if (question.allowMultiple === true) multiSelect.add(question.id);
  }
  return { choices, multiSelect };
}

type CommandResult = DecisionAnswer | typeof INVALID;

function commandResult(action: string, args: readonly string[], decision: PendingDecision): CommandResult {
  switch (decision.kind) {
    case DECISION_KIND.permission:
      return permissionResult(action, args, decision);
    case DECISION_KIND.plan:
      return planResult(action);
    case DECISION_KIND.question:
      return action === CURSOR_VERB.answer ? questionResult(args, decision) : INVALID;
  }
}

function permissionResult(action: string, args: readonly string[], decision: PendingDecision): CommandResult {
  switch (action) {
    case CURSOR_VERB.deny:
      return undefined;
    case CURSOR_VERB.select: {
      const [choice, ...extra] = args;
      return choice && extra.length === 0 && decision.choices.get(PERMISSION_CHOICE)!.includes(choice) ? choice : INVALID;
    }
    default:
      return INVALID;
  }
}

function planResult(action: string): CommandResult {
  switch (action) {
    case CURSOR_VERB.accept:
      return planOutcome("accepted");
    case CURSOR_VERB.reject:
      return planOutcome("rejected");
    default:
      return INVALID;
  }
}

function questionResult(args: readonly string[], decision: PendingDecision): CommandResult {
  const selected: Record<string, string[]> = {};
  for (const argument of args) {
    const [id, raw] = argument.split("=", 2);
    const values = raw?.split(",") ?? [];
    if (!isValidSelection(decision, selected, id, values)) return INVALID;
    selected[id] = values;
  }
  return Object.keys(selected).length === decision.choices.size ? answered(selected) : INVALID;
}

// An offered question, not yet answered, with offered values: several only where it allows them.
function isValidSelection(decision: PendingDecision, selected: Record<string, string[]>, id: string | undefined, values: readonly string[]): id is string {
  const offered = id ? decision.choices.get(id) : undefined;
  return !!id && !!offered && !selected[id] && values.length > 0
    && (values.length === 1 || decision.multiSelect.has(id))
    && values.every((value) => offered.includes(value));
}

function planOutcome(outcome: "accepted" | "rejected"): Record<string, unknown> {
  return { outcome: { outcome } };
}

function answered(selected: Record<string, readonly string[]>): Record<string, unknown> {
  return { outcome: { outcome: "answered", answers: Object.entries(selected).map(([questionId, selectedOptionIds]) => ({ questionId, selectedOptionIds })) } };
}

function parseTodos(value: unknown): CursorTodo[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((todo) => {
    if (!isRecord(todo)) return [];
    const id = stringValue(todo.id);
    const content = stringValue(todo.content);
    const status = stringValue(todo.status);
    return id && content && status ? [{ id, content, status }] : [];
  });
}

function todoMark(status: string): string {
  switch (status) {
    case "completed":
      return "x";
    case "in_progress":
      return "~";
    case "cancelled":
      return "-";
    default:
      return " ";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
