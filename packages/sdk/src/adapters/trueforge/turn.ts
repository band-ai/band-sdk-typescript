import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

import type { AdapterToolsProtocol } from "../../contracts/protocols";
import type { TurnTools } from "../../core/turn";
import type { McpConnectionClaim, McpConnectionScope } from "../../mcp/connectionScope";
import { revokedOnStop } from "../../runtime/turns/turnRevocation";
import type { PlatformMessage } from "../../runtime/types";

/** Set by TrueForge on every MCP request, naming the session that made it. */
const SESSION_HEADER = "x-tfg-session-id";
/** Set by us through {@link MCP_HEADERS_HEADER}, naming the turn that made it. */
const TURN_HEADER = "x-band-turn";
/** Carries extra headers for a turn's MCP requests, keyed by connector name. TrueForge does not store them. */
const MCP_HEADERS_HEADER = "x-tfg-mcp-headers";

export type TurnCut = "cancelled" | "detached";

/** One Band message's turn: its identity on the MCP boundary, and its tools until it ends. */
export class BandTurn implements McpConnectionScope {
  /** The TrueForge session running the turn, once known; no MCP call is served before. */
  public sessionId: string | null = null;
  /** Tells the turn's MCP calls from any other turn's of the same session. */
  public key: string = randomUUID();
  private readonly revoked = new AbortController();
  private readonly cutShort = new AbortController();
  private readonly mcpTools: AdapterToolsProtocol;

  /** `tools` stay the adapter's own, to report on the turn after its MCP calls are refused. */
  public constructor(public readonly roomId: string, public readonly message: PlatformMessage, public readonly tools: TurnTools) {
    this.mcpTools = revokedOnStop(tools, this.revoked.signal);
  }

  public get active(): boolean {
    return !this.revoked.signal.aborted;
  }

  /** Aborts, with a {@link TurnCut}, when Band stops waiting on the turn. */
  public get signal(): AbortSignal {
    return this.cutShort.signal;
  }

  public toolsForRoom(roomId: string): AdapterToolsProtocol | undefined {
    return this.active && roomId === this.roomId ? this.mcpTools : undefined;
  }

  /** Gives the next TrueForge turn on the same message its own identity. */
  public renewKey(): void {
    this.key = randomUUID();
  }

  /** Refuses every later MCP call of the turn, including one still running. */
  public revoke(reason = "ended"): void {
    this.revoked.abort(reason);
  }

  public cut(reason: TurnCut): void {
    this.revoke(reason);
    this.cutShort.abort(reason);
  }

  /** The request headers that make TrueForge name this turn on its calls to `connector`. */
  public requestHeaders(connector: string): Record<string, string> {
    return { [MCP_HEADERS_HEADER]: JSON.stringify({ [connector]: { [TURN_HEADER]: this.key } }) };
  }
}

/**
 * Places an MCP request on the active turn of its session. A turn resumed on
 * another replica after an approval no longer carries our header, so such a
 * request may only use a connection the turn already opened.
 */
export function claimTurn(turns: Iterable<BandTurn>, headers: IncomingHttpHeaders): McpConnectionClaim | undefined {
  const sessionId = headers[SESSION_HEADER];
  const key = headers[TURN_HEADER];
  for (const turn of turns) {
    if (!turn.active || turn.sessionId === null || turn.sessionId !== sessionId) continue;
    if (key === undefined) return { scope: turn, mayOpen: false };
    return key === turn.key ? { scope: turn, mayOpen: true } : undefined;
  }
  return undefined;
}
