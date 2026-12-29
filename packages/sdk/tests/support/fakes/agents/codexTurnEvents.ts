import type { CodexRpcEvent } from "../../../../src/adapters/codex/appServerClient";
import { NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../../../src/contracts/toolSchemas";
import { ACT_ARGS, ACT_TOOL, CLOSING_TEXT, NO_REPLY_ARGS, TOOL_REPLY_ARGS, type TurnScript } from "../../contracts/turnOutcomeContract";

/** The app-server request in which the model calls `tool`. */
export function scriptedToolCall(tool: string, arguments_: Record<string, unknown>): CodexRpcEvent {
  return {
    kind: "request",
    id: 1,
    method: "item/tool/call",
    params: { threadId: "thread-1", turnId: "turn-1", callId: "call-1", tool, arguments: arguments_ },
  };
}

export const TURN_COMPLETED: CodexRpcEvent = {
  kind: "notification",
  method: "turn/completed",
  params: { turn: { id: "turn-1", status: "completed", error: null } },
};

/** The app-server events of one contract turn: the model's tool calls and closing message, then completion. */
export function scriptedTurnEvents(script: TurnScript): CodexRpcEvent[] {
  const call = scriptedToolCall;
  const say = (text: string): CodexRpcEvent => ({
    kind: "notification",
    method: "item/completed",
    params: { item: { type: "agentMessage", id: "msg-1", text } },
  });
  const steps: Record<TurnScript, CodexRpcEvent[]> = {
    decline: [call(NO_REPLY_TOOL_NAME, NO_REPLY_ARGS), say(CLOSING_TEXT)],
    toolReply: [call(SEND_MESSAGE_TOOL_NAME, TOOL_REPLY_ARGS), say(CLOSING_TEXT)],
    act: [call(ACT_TOOL, ACT_ARGS)],
    finalText: [say(CLOSING_TEXT)],
    nothing: [],
  };
  return [...steps[script], TURN_COMPLETED];
}
