import type { IncomingHttpHeaders } from "node:http";

import type { AdapterToolsProtocol } from "../contracts/protocols";

/** The work an MCP connection acts for, fixed when the connection opens. */
export interface McpConnectionScope {
  /** False once that work ended, so its connections may be swept. */
  readonly active: boolean;
  /** The tools a call may run on in `roomId`; undefined refuses the call. */
  toolsForRoom(roomId: string): AdapterToolsProtocol | undefined;
}

export interface McpConnectionClaim {
  readonly scope: McpConnectionScope;
  /**
   * Whether the request itself names its scope, so it may open a connection.
   * One that does not may only go on using a connection already open for it.
   */
  readonly mayOpen: boolean;
}

/** Reads what a request claims to act for from its headers; undefined refuses it. */
export type McpConnectionResolver = (headers: IncomingHttpHeaders) => McpConnectionClaim | undefined;
