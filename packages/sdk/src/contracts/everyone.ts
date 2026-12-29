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
