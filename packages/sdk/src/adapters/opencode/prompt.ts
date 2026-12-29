import type { PlatformMessage } from "../../runtime/types";
import { roomContextLines } from "../shared/roomContext";
import type { OpencodeAdapterConfig } from "./options";

export const OPENCODE_SYSTEM_NOTE = [
  "Responses are relayed back into the Band room by the adapter.",
  "Use the band_ prefixed tools (for example band_send_message) for Band platform actions when available.",
  "When you need approval or clarification, ask clearly and wait for the user's next room message.",
].join("\n");

export function buildSessionTitle(prefix: string, agentName: string, roomId: string): string {
  return `${prefix}: ${agentName || "Agent"} / ${roomId}`;
}

export function buildModelPayload(config: Required<OpencodeAdapterConfig>): Record<string, string> | undefined {
  if (!config.providerId || !config.modelId) {
    return undefined;
  }
  return {
    providerID: config.providerId,
    modelID: config.modelId,
  };
}

/** The static system prompt plus this turn's room context, without which the Band MCP tools cannot be called. */
export function buildTurnSystem(systemPrompt: string, roomId: string, message: PlatformMessage): string {
  return [
    systemPrompt,
    "",
    "## Room Context",
    ...roomContextLines(roomId, message),
    "",
    "When a tool takes room_id, pass the Current room_id above.",
  ].join("\n");
}

export function buildPromptParts(
  message: PlatformMessage,
  participantsMessage: string | null,
  contactsMessage: string | null,
  options?: { replayMessages?: string[] | null },
): Array<Record<string, unknown>> {
  const lines: string[] = [];
  if (options?.replayMessages && options.replayMessages.length > 0) {
    lines.push("Previous OpenCode session state was missing. Recovered room history:");
    lines.push(...options.replayMessages);
  }
  if (participantsMessage) {
    lines.push(`[System]: ${participantsMessage}`);
  }
  if (contactsMessage) {
    lines.push(`[System]: ${contactsMessage}`);
  }
  lines.push(`[${message.senderName ?? "Unknown"}]: ${message.content}`);
  return [{ type: "text", text: lines.join("\n") }];
}
