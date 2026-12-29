import type { Deferred } from "../../core/deferred";
import type { TurnTools } from "../../core/turn";
import type { trackNativeActivity } from "../../runtime/turns/workingState";
import type { ClaudeCliClient } from "./client";
import type { ClaudeTurnUsage } from "./options";
import type { ClaudeResultFrame } from "./protocol";

/** The turn holding the room. */
export interface ActiveTurn {
  cancelled: boolean;
  readonly cancellation: Deferred<void>;
  readonly tools: TurnTools;
  readonly native: ReturnType<typeof trackNativeActivity>;
  /** The assistant's text, message by message, for the closing reply. */
  readonly texts: string[];
  /** Native tool calls started and not yet ended, by tool-use id. */
  readonly calls: Map<string, string>;
  /** Redacted tool records, posted when the turn ends and dropped when it is cancelled. */
  readonly events: Array<{ content: string; messageType: "tool_call" | "tool_result"; metadata: Record<string, unknown> }>;
  usage: ClaudeTurnUsage;
  /** The terminal result frame, when the CLI wrote one. */
  result: ClaudeResultFrame | null;
  /** Set only while this turn's prompt is in flight; a cancel interrupts it. */
  client?: ClaudeCliClient;
}

/**
 * The turn's usage, from the CLI's latest-turn field only. `total_cost_usd` and
 * `modelUsage` accumulate across every resumed turn of the session, so reading
 * them per turn would add the same spend again each time.
 */
export function readUsage(result: ClaudeResultFrame): ClaudeTurnUsage {
  if (!result.modelUsageSinceLastResult) {
    return { available: false, byModel: null, reason: "the CLI reported no usage for this turn" };
  }
  return { available: true, byModel: result.modelUsageSinceLastResult, reason: null };
}
