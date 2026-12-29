import type { TurnTools } from "../../core/turn";
import type { BandMcpBackend } from "../../mcp/backends";
import { ClaudeProcessError, type ClaudeCliClient } from "./client";
import type { ClaudePermissionEndReason } from "./options";

/** A generation whose tools are closed answers nothing, however the request arrives. */
export const CLOSED_GENERATION = "This turn is closed; the request was refused.";

/**
 * One CLI process and the Band access it was given. A generation is bound to
 * exactly one turn, and once closed it answers nothing: a request that arrives
 * late — an MCP call the model queued, or a permission decision a host sat on —
 * is refused rather than run against the next turn's tools.
 */
export interface Generation {
  readonly id: number;
  client: ClaudeCliClient;
  backend: BandMcpBackend;
  /** The turn this generation serves; set once, by `bind`. */
  tools?: TurnTools;
  bound: boolean;
  revoked: boolean;
  readonly permissions: Set<AbortController>;
  /**
   * Ends the start phase as well as the turn: a generation closed while the
   * host is still choosing its authorized servers must not sit and wait for an
   * answer nothing will use.
   */
  readonly startAbort: AbortController;
  /** Tool uses this generation has already answered; a second ask is refused. */
  readonly settled: Set<string>;
  endReason: ClaudePermissionEndReason;
  /**
   * The teardown every caller awaits. A boolean only prevents a second one from
   * starting; a caller that saw it set walked away while the first was still
   * draining the process. Sharing the promise joins them.
   */
  closing?: Promise<void>;
}

export function bind(generation: Generation, tools: TurnTools): void {
  if (generation.bound) {
    throw new ClaudeProcessError("a Claude process serves one turn; this generation was already bound");
  }
  generation.bound = true;
  generation.tools = tools;
}

/** Closes the generation's Band access; later calls are refused whatever asks for them. */
export function revoke(generation: Generation, reason: ClaudePermissionEndReason): void {
  generation.revoked = true;
  generation.endReason = reason;
  if (!generation.startAbort.signal.aborted) generation.startAbort.abort(reason);
}

export function endPermissions(generation: Generation, reason: ClaudePermissionEndReason): void {
  generation.endReason = reason;
  if (!generation.startAbort.signal.aborted) generation.startAbort.abort(reason);
  for (const controller of generation.permissions) {
    if (!controller.signal.aborted) controller.abort(reason);
  }
}
