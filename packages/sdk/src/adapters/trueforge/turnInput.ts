import type { TrueForgeApi } from "@truefoundry/trueforge-sdk";

import { buildReplayMessages } from "../../converters/shared";
import type { HistoryProvider, PlatformMessage } from "../../runtime/types";
import { systemUpdateParts } from "../shared/conversationPrompt";
import { takeLast } from "../shared/history";
import { framedReplay } from "../shared/historyReplay";
import { roomContextLines } from "../shared/roomContext";

const MAX_REPLAYED_MESSAGES = 50;
/** The stored input's first line, which finds a Band message's turn again after a restart or a lost response. */
const TURN_LINE = /^\[Band message (\S+), turn (\S+)\]$/;
const RETRY_NOTE = "[System]: An earlier turn on this message was stopped. Check what it already did before you repeat any action.";

export interface TurnInput {
  message: PlatformMessage;
  key: string;
  participantsMessage: string | null;
  contactsMessage: string | null;
  /** Earlier room messages, for a session that has seen none. */
  replay: readonly string[];
  isRetry: boolean;
}

export function renderTurnInput({ message, key, participantsMessage, contactsMessage, replay, isRetry }: TurnInput): string {
  const request = `[${message.senderName ?? message.senderId}]: ${message.content}`;
  return [
    [`[Band message ${message.id}, turn ${key}]`, ...roomContextLines(message.roomId, message)].join("\n"),
    ...systemUpdateParts(participantsMessage, contactsMessage),
    ...(isRetry ? [RETRY_NOTE] : []),
    ...(replay.length > 0 ? framedReplay(replay, request) : [request]),
  ].join("\n\n");
}

/** What the agent could see before `message`, leaving out its own replies. */
export function replayLines(history: HistoryProvider, message: PlatformMessage, bandAgentId: string): string[] {
  const others = history.raw.filter((entry) => entry.sender_id !== bandAgentId && entry.id !== message.id);
  return takeLast(buildReplayMessages(others), MAX_REPLAYED_MESSAGES).map(({ line }) => line);
}

/** The Band message a stored turn answers; null for a turn Band did not create. */
export function bandTurnOf(turn: TrueForgeApi.Turn): { messageId: string; key: string } | null {
  const [first] = turn.input ?? [];
  const content = first?.type === "user.message" && typeof first.content === "string" ? first.content : "";
  const match = TURN_LINE.exec(content.split("\n", 1)[0] ?? "");
  return match?.[1] && match[2] ? { messageId: match[1], key: match[2] } : null;
}
