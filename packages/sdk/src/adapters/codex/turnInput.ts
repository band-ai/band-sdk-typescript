import { asNonEmptyString } from "../../core/coercion";
import type { HistoryProvider, PlatformMessage } from "../../runtime/types";
import { systemUpdateParts } from "../shared/conversationPrompt";
import { takeLast } from "../shared/history";

type RawHistory = HistoryProvider["raw"];

/** One turn's input: the room's earlier history when the thread lacks it, system updates, then the message. */
export function buildTurnInput(input: {
  message: PlatformMessage;
  participantsMessage: string | null;
  contactsMessage: string | null;
  /** Null when the thread already holds the room's history. */
  earlierHistory: RawHistory | null;
  maxHistoryMessages: number;
}): Array<{ type: "text"; text: string }> {
  const items: Array<{ type: "text"; text: string }> = [];

  if (input.earlierHistory) {
    const context = formatHistoryContext(input.earlierHistory, input.maxHistoryMessages);
    if (context) {
      items.push({ type: "text", text: context });
    }
  }

  for (const part of systemUpdateParts(input.participantsMessage, input.contactsMessage)) {
    items.push({ type: "text", text: part });
  }

  items.push({
    type: "text",
    text: `[${input.message.senderName ?? input.message.senderType}]: ${input.message.content}`,
  });

  return items;
}

// After bootstrap, the runtime's history holds only what the room has said
// since, the current message included.
export function historyBefore(message: PlatformMessage, history: HistoryProvider, bootstrapHistory: RawHistory): RawHistory {
  const liveIds = new Set(history.raw.map((entry) => entry.id).filter(Boolean));
  const earlier = bootstrapHistory.filter((entry) => !liveIds.has(entry.id));
  // The set drops entries without an id that a bootstrap turn holds in both lists.
  return [...new Set([...earlier, ...history.raw])]
    .filter((entry) => !entry.id || entry.id !== message.id)
    .sort((a, b) => Date.parse(String(a.created_at)) - Date.parse(String(b.created_at)) || 0);
}

function formatHistoryContext(
  raw: Array<Record<string, unknown>>,
  maxHistoryMessages: number,
): string | null {
  const lines: string[] = [];
  for (const entry of raw) {
    const messageType = String(entry.message_type ?? "");
    if (!["text", "message"].includes(messageType)) {
      continue;
    }

    const content = asNonEmptyString(entry.content);
    if (!content) {
      continue;
    }

    const sender = asNonEmptyString(entry.sender_name)
      ?? asNonEmptyString(entry.sender_type)
      ?? "Unknown";
    lines.push(`[${sender}]: ${content}`);
  }

  if (lines.length === 0) {
    return null;
  }

  const truncated = takeLast(lines, maxHistoryMessages);
  return [
    "[Conversation History]",
    "The following is the conversation history from a previous session. Use it to maintain continuity.",
    ...truncated,
  ].join("\n");
}
