import { asNestedMessage, asOptionalRecord, truncate } from "../../core/coercion";
import type { Logger } from "../../core/logger";
import type { TurnTools } from "../../core/turn";
import type { OpencodeTurn } from "./turn";

/** Where a turn's tool calls are reported, when they are. */
export interface ToolReporting {
  enabled: boolean;
  /** Read when a report is posted: the room's tools are those of its latest started turn. */
  room: { readonly tools: TurnTools };
  logger: Logger;
}

/** The session an OpenCode event belongs to, wherever that event kind carries it. */
export function extractSessionId(eventType: string, properties: Record<string, unknown>): string | null {
  if (typeof properties.sessionID === "string" && properties.sessionID.length > 0) {
    return properties.sessionID;
  }

  if (eventType === "message.updated") {
    const info = asOptionalRecord(properties.info);
    return typeof info?.sessionID === "string" ? info.sessionID : null;
  }

  if (eventType === "message.part.updated") {
    const part = asOptionalRecord(properties.part);
    return typeof part?.sessionID === "string" ? part.sessionID : null;
  }

  return null;
}

/** Folds one of OpenCode's message and session events into the live turn it belongs to. */
export async function applyTurnEvent(
  turn: OpencodeTurn,
  eventType: string,
  properties: Record<string, unknown>,
  reporting: ToolReporting,
): Promise<void> {
  if (eventType === "message.updated") {
    const info = asOptionalRecord(properties.info) ?? {};
    const messageId = typeof info.id === "string" ? info.id : null;
    if (info.role === "assistant" && messageId) {
      turn.assistantMessageIds.add(messageId);
      if (info.parentID === turn.messageId) turn.activityMessages.add(messageId);
    }
    const error = info.error;
    if (info.role === "assistant" && error) {
      turn.lastErrorMessage = formatOpenCodeError(error);
    }
    return;
  }

  if (eventType === "message.part.updated") {
    const part = asOptionalRecord(properties.part);
    if (part) {
      await handlePartUpdate(turn, part, reporting);
    }
    return;
  }

  if (eventType === "message.part.delta") {
    handlePartDelta(turn, properties);
    return;
  }

  if (eventType === "session.error") {
    turn.lastErrorMessage = formatOpenCodeError(properties.error);
    turn.sessionError = turn.lastErrorMessage;
    turn.end("completed");
    return;
  }

  if (eventType === "session.idle") {
    const hasText = [...turn.textParts.values()].some((value) => value.trim().length > 0);
    if (turn.lastErrorMessage && !hasText) {
      turn.sessionError = turn.lastErrorMessage;
    }
    turn.end("completed");
  }
}

async function handlePartUpdate(turn: OpencodeTurn, part: Record<string, unknown>, reporting: ToolReporting): Promise<void> {
  const partType = String(part.type ?? "");
  const partId = typeof part.id === "string" ? part.id : null;
  const messageId = typeof part.messageID === "string" ? part.messageID : null;
  if (!partId) {
    return;
  }

  if (partType === "text") {
    if (messageId && turn.assistantMessageIds.has(messageId)) {
      turn.assistantPartTypes.set(partId, "text");
      turn.textParts.set(partId, String(part.text ?? ""));
    }
    return;
  }

  if (partType === "reasoning") {
    if (messageId && turn.assistantMessageIds.has(messageId)) {
      turn.assistantPartTypes.set(partId, "reasoning");
    }
    return;
  }

  if (partType !== "tool") {
    return;
  }

  const state = asOptionalRecord(part.state) ?? {};
  const toolName = typeof part.tool === "string" ? part.tool : "unknown";
  const callId = typeof part.callID === "string" && part.callID.length > 0 ? part.callID : partId;
  const status = String(state.status ?? "");
  const isActive = status === "pending" || status === "running";
  const isTerminal = status === "completed" || status === "error";

  if (messageId && turn.activityMessages.has(messageId)) {
    if (isActive) turn.native.tool(partId, toolName);
    else if (isTerminal) turn.native.end(partId);
  }
  if (!reporting.enabled) return;

  if (isActive && !turn.reportedToolCalls.has(callId)) {
    turn.reportedToolCalls.add(callId);
    await reportToolCall(reporting, toolName, state, callId);
    return;
  }

  if (isTerminal) {
    if (!turn.reportedToolCalls.has(callId)) {
      turn.reportedToolCalls.add(callId);
      await reportToolCall(reporting, toolName, state, callId);
    }
    if (!turn.reportedToolResults.has(callId)) {
      turn.reportedToolResults.add(callId);
      await reportToolResult(reporting, state, callId);
    }
  }
}

function handlePartDelta(turn: OpencodeTurn, properties: Record<string, unknown>): void {
  if (properties.field !== "text") {
    return;
  }

  const partId = typeof properties.partID === "string" ? properties.partID : null;
  const messageId = typeof properties.messageID === "string" ? properties.messageID : null;
  if (!partId || !messageId || !turn.assistantMessageIds.has(messageId)) {
    return;
  }
  if (turn.assistantPartTypes.get(partId) !== "text") {
    return;
  }

  const deltaText = String(properties.delta ?? "");
  turn.textParts.set(partId, `${turn.textParts.get(partId) ?? ""}${deltaText}`);
}

async function reportToolCall(
  { room, logger }: ToolReporting,
  toolName: string,
  state: Record<string, unknown>,
  callId: string,
): Promise<void> {
  try {
    await room.tools.sendEvent(
      JSON.stringify({
        name: toolName,
        args: asOptionalRecord(state.input) ?? {},
        tool_call_id: callId,
      }),
      "tool_call",
    );
  } catch (error) {
    logger.warn("Failed to report OpenCode tool call", { error, callId });
  }
}

async function reportToolResult(
  { room, logger }: ToolReporting,
  state: Record<string, unknown>,
  callId: string,
): Promise<void> {
  const output = state.status === "error"
    ? { error: state.error ?? "OpenCode tool failed" }
    : state.output ?? "";
  try {
    await room.tools.sendEvent(
      JSON.stringify({
        output,
        tool_call_id: callId,
      }),
      "tool_result",
    );
  } catch (error) {
    logger.warn("Failed to report OpenCode tool result", { error, callId });
  }
}

function formatOpenCodeError(error: unknown): string {
  const payload = asOptionalRecord(error);
  if (!payload) {
    return "OpenCode reported an unknown error.";
  }
  const name = typeof payload.name === "string" ? payload.name : "OpenCodeError";
  const message = asNestedMessage(payload.data);
  return message ? `${name}: ${truncate(message)}` : `${name}: OpenCode reported an error.`;
}
