import type { ChatParticipant } from "../client/rest/types";
import { UNVERIFIED_PARTICIPANTS } from "../contracts/everyone";
import type { MentionReference } from "../contracts/dtos";
import { ValidationError } from "../core/errors";

export function requireEveryoneSender(senderId: unknown): string {
  if (typeof senderId !== "string" || senderId.trim().length === 0 || senderId === "unknown-agent") {
    throw new ValidationError("Can't address everyone because this agent's own ID is unknown.");
  }
  return senderId;
}

/** Resolve ordinary mentions from the full, unfiltered roster in its original order. */
export function resolveEveryoneMentions(
  participants: readonly ChatParticipant[],
  agentId: string | null | undefined,
): Array<MentionReference & { name: string }> {
  const senderId = requireEveryoneSender(agentId);
  if (!Array.isArray(participants as unknown)) throw new ValidationError(UNVERIFIED_PARTICIPANTS);

  const seen = new Set<string>();
  const mentions: Array<MentionReference & { name: string }> = [];
  for (const participant of participants) {
    const id = participant?.id;
    if (typeof id !== "string" || id.trim().length === 0 || seen.has(id)) {
      throw new ValidationError(UNVERIFIED_PARTICIPANTS);
    }
    seen.add(id);
    if (id !== senderId) {
      mentions.push({ id, handle: participant.handle ?? undefined, name: participant.name });
    }
  }

  if (!seen.has(senderId)) throw new ValidationError(UNVERIFIED_PARTICIPANTS);
  if (mentions.length === 0) throw new ValidationError("No one else is in this room.");
  return mentions;
}
