import { ValidationError } from "../core/errors";

export const UNVERIFIED_PARTICIPANTS = "Couldn't verify room participants. Try again.";

export function usesEveryone(flag: unknown, mentions: unknown): boolean {
  if (flag === undefined) return false;
  if (typeof flag !== "boolean") throw new ValidationError("everyone must be a Boolean");
  if (flag && mentions !== undefined && (!Array.isArray(mentions) || mentions.length !== 0)) {
    throw new ValidationError("Give mentions or everyone, not both.");
  }
  return flag;
}

/** Only tools bound to the SDK's authenticated room path can act on this flag. */
// Runtime and MCP can be loaded from separate CommonJS entry points.
export const AUTHENTICATED_ROOM_SEND = Symbol.for("@band-ai/sdk/authenticatedRoomSend");

export function validateSendToolAudience(args: Record<string, unknown>): boolean {
  const mentions = args.mentions ?? undefined;
  const everyone = usesEveryone(args.everyone ?? undefined, mentions);
  if (args.content == null) throw new ValidationError("content: Field required");
  if (typeof args.content !== "string" || args.content.trim().length === 0) {
    throw new ValidationError("content: A nonempty string is required");
  }
  if (everyone) return true;
  if (mentions === undefined) throw new ValidationError("mentions: Field required");
  if (!Array.isArray(mentions)) throw new ValidationError("mentions: A list of participants is required");
  if (mentions.length === 0) throw new ValidationError("mentions: At least one mention is required");
  // Legacy SDK tool callers can pass concrete references. Preserve the existing
  // normalization, while requiring at least one mention it will retain.
  const recognizable = typeof mentions[0] === "string" ? isNamedMention : isConcreteMention;
  if (!mentions.some(recognizable)) {
    throw new ValidationError("mentions: Supply participant handles or concrete IDs");
  }
  return false;
}

function isNamedMention(mention: unknown): boolean {
  return typeof mention === "string" && mention.trim().length > 0;
}

function isConcreteMention(mention: unknown): boolean {
  return typeof mention === "object" && mention !== null && "id" in mention
    && typeof mention.id === "string" && mention.id.trim().length > 0;
}
