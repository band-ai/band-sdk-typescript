import type { AgentEventListener } from "../../contracts/events";
import { MCP_SERVER_NAME } from "../../contracts/toolSchemas";
import type { Logger } from "../../core/logger";
import { REDACTED_VALUE, SENSITIVE_KEY_TERMS, redactCredentialText } from "../../core/sensitiveTerms";
import type { ClaudeEvent } from "./protocol";
import type { ActiveTurn } from "./turn";

const SENSITIVE_KEY = new RegExp(`(${SENSITIVE_KEY_TERMS})`, "i");

/** Where a turn's events are reported as they arrive. */
export interface TurnEventSink {
  roomId: string;
  observer: AgentEventListener;
  logger: Logger;
  /** Extra tools the host executes; like Band's own, they are not the model's work. */
  localToolNames: ReadonlySet<string>;
}

/** Folds one of the CLI's content events into the turn, and tells the host about it. */
export function observeTurnEvent(turn: ActiveTurn, event: Exclude<ClaudeEvent, { type: "system_init" }>, sink: TurnEventSink): void {
  switch (event.type) {
    case "text":
      if (event.text.trim()) turn.texts.push(event.text);
      sink.observer({ type: "message", roomId: sink.roomId, text: event.text });
      return;
    case "reasoning":
      // Streamed to the host only. What the CLI puts in a reply is text.
      sink.observer({ type: "thought", roomId: sink.roomId, text: event.text });
      return;
    case "tool_use":
      return startTool(turn, event, sink);
    case "tool_result":
      return endTool(turn, event, sink);
    case "notice":
      // The CLI speaking for the host (an interrupted tool use); never a reply.
      sink.logger.debug("claude_cli.notice", { roomId: sink.roomId, text: event.text });
      return;
  }
}

/** Posts the turn's tool records in the order they happened. */
export async function postEvents(turn: ActiveTurn): Promise<void> {
  for (const { content, messageType, metadata } of turn.events.splice(0)) {
    await turn.tools.sendEvent(content, messageType, metadata);
  }
}

/**
 * Every tool call is reported, Band's own included, under the CLI's tool name:
 * the host tells a Band tool from a local one, and its activity view tracks the
 * tool-call IDs through these events. Only the CLI's own tools hold the room's
 * working state, which is what `localToolNames` separates.
 */
function isLocallyExecuted(name: string, { localToolNames }: TurnEventSink): boolean {
  return name.startsWith(`mcp__${MCP_SERVER_NAME}__`) || localToolNames.has(name);
}

function startTool(turn: ActiveTurn, event: Extract<ClaudeEvent, { type: "tool_use" }>, sink: TurnEventSink): void {
  if (turn.calls.has(event.id)) return;
  turn.calls.set(event.id, event.name);
  sink.observer({ type: "tool.call", roomId: sink.roomId, toolCallId: event.id, name: event.name, input: event.input });
  post(turn, event.name, "tool_call", {
    tool_call_id: event.id,
    raw_input: redacted(event.input),
    status: "in_progress",
  });
  if (isLocallyExecuted(event.name, sink)) return;
  turn.native.tool(event.id, event.name);
}

function endTool(turn: ActiveTurn, event: Extract<ClaudeEvent, { type: "tool_result" }>, sink: TurnEventSink): void {
  const name = turn.calls.get(event.toolUseId);
  if (name === undefined) return;
  turn.calls.delete(event.toolUseId);
  const status = event.isError ? "failed" : "completed";
  const output = textOf(event.content);
  sink.observer({ type: "tool.result", roomId: sink.roomId, toolCallId: event.toolUseId, status, output });
  post(turn, redactCredentialText(output), "tool_result", { tool_call_id: event.toolUseId, status });
  if (isLocallyExecuted(name, sink)) return;
  turn.native.end(event.toolUseId);
}

function post(turn: ActiveTurn, content: string, messageType: "tool_call" | "tool_result", metadata: Record<string, unknown>): void {
  turn.events.push({ content, messageType, metadata });
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const record = block as Record<string, unknown>;
      return typeof record?.text === "string" ? record.text : record?.type === "image" ? "[image]" : "";
    })
    .join("\n");
}

/**
 * A copy of `value` for the room: values under credential-shaped keys are
 * withheld and credential-shaped text inside strings is masked.
 */
function redacted(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactCredentialText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return REDACTED_VALUE;
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => redacted(entry, seen));
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, SENSITIVE_KEY.test(key) ? REDACTED_VALUE : redacted(entry, seen)]));
}
