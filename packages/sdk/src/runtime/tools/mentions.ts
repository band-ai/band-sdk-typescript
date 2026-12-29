import type { ParticipantFields } from "@band-ai/band-sdk-core";

import type { MentionReference } from "../../contracts/dtos";
import { ValidationError } from "../../core/errors";
import { mentionLabel, normalizeMentionHandle } from "../formatters";

/**
 * The participant each mention names, by id, then handle, then display name.
 * Throws when one names nobody in the list.
 */
export function matchMentions(
  names: string[],
  participants: ParticipantFields[],
): MentionReference[] {
  const participantsByHandle = new Map<string, MentionReference>();
  const participantsById = new Map<string, MentionReference>();
  const participantsByName = new Map<string, MentionReference>();
  for (const participant of participants) {
    const ref: MentionReference = {
      id: String(participant.id),
      handle: typeof participant.handle === "string" ? participant.handle : undefined,
    };
    participantsById.set(ref.id, ref);
    const handle = participant.handle;
    if (typeof handle === "string") {
      participantsByHandle.set(normalizeMentionHandle(handle), ref);
    }
    const name = participant.name;
    if (typeof name === "string" && name.trim().length > 0) {
      participantsByName.set(name.trim().toLowerCase(), ref);
      // The label inbound history shows for a participant with no handle.
      participantsByName.set(mentionLabel(name).toLowerCase(), ref);
    }
  }

  return names.map((mention) => {
    // Try by ID first (UUID strings), then by handle, then by display name.
    const byId = participantsById.get(mention);
    if (byId) {
      return byId;
    }

    const normalized = normalizeMentionHandle(mention);
    const found = participantsByHandle.get(normalized);
    if (found) {
      return found;
    }

    const byName = participantsByName.get(normalized) ?? participantsByName.get(mention.trim().toLowerCase());
    if (byName) {
      return byName;
    }

    throw new ValidationError(`Mention '${mention}' not found in participants`);
  });
}
