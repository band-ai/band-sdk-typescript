/**
 * Shared reads for the isolation scenarios: one lookup turn, and the keys a
 * sender looked up in a room. A repeated lookup is not a leak, so the read is
 * a set of keys.
 */
import type { AgentIdentity } from "../../toolkit/agents";
import type { Room } from "../../toolkit/rooms";
import { lookupCalls, lookupRequest, type LookupCall } from "./lookupTool";
import { takeTurn } from "./turns";

export const lookUp = (room: Room, agent: AgentIdentity, key: string) => takeTurn(room, agent, lookupRequest(key));

/** Which keys were looked up, not how often. */
export const keySet = (calls: LookupCall[]) => new Set(calls.map((call) => call.key));

export const keysOf = async (room: Room, sender: AgentIdentity) => keySet(await lookupCalls(room, sender));
