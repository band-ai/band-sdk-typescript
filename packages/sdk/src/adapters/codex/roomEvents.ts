import type { Logger } from "../../core/logger";
import type { TurnTools } from "../../core/turn";
import type { ThreadItem } from "./appServerProtocol";
import { extractThoughtText, extractToolItem, isThoughtLikeItem, isToolLikeItem } from "./threadItems";

/** Posts a room event that reports on the turn; a failure to post is logged and never fails the turn. */
export async function safeSendEvent(
  tools: TurnTools,
  logger: Logger,
  content: string,
  messageType: string,
  metadata?: Record<string, unknown>,
): Promise<void> {
  try {
    await tools.sendEvent(content, messageType, metadata);
  } catch (error) {
    logger.warn("codex_adapter.event_emit_failed", {
      messageType,
      content,
      metadata,
      error,
    });
  }
}

/** Reports an item Codex finished on its own: a native tool's call and result, or a thought. */
export async function emitItemCompletedEvents(
  tools: TurnTools,
  logger: Logger,
  item: ThreadItem,
  options: {
    roomId: string;
    threadId: string;
    turnId: string;
    enableExecutionReporting: boolean;
    emitThoughtEvents: boolean;
  },
): Promise<void> {
  const metadata = {
    codex_room_id: options.roomId,
    codex_thread_id: options.threadId,
    codex_turn_id: options.turnId,
  };

  if (options.enableExecutionReporting && isToolLikeItem(item)) {
    const [name, args, output] = extractToolItem(item);
    await safeSendEvent(tools, logger, JSON.stringify({
      name,
      args,
      tool_call_id: item.id ?? null,
    }), "tool_call", metadata);
    await safeSendEvent(tools, logger, JSON.stringify({
      name,
      output,
      tool_call_id: item.id ?? null,
    }), "tool_result", metadata);
    return;
  }

  if (options.emitThoughtEvents && isThoughtLikeItem(item)) {
    const thoughtText = extractThoughtText(item);
    if (thoughtText) {
      await safeSendEvent(tools, logger, thoughtText, "thought", metadata);
    }
  }
}
