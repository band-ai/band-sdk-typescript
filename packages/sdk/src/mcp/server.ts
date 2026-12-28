import type { AdapterToolsProtocol } from "../contracts/protocols";
import type { Logger } from "../core/logger";
import { ValidationError } from "../core/errors";
import type {
  BridgeRegistrations,
  BuildRegistrationsOptions,
  McpToolRegistration,
} from "./registrations";
import { buildBridgeRegistrations, registerTools } from "./registrations";
import { MCP_SERVER_NAME, MCP_SERVER_VERSION } from "../contracts/toolSchemas";
import { isAuthorizedRequest, isLoopbackHost, LOOPBACK_HOST } from "./auth";
import { AdmissionTransport } from "./admission";
import type { McpConnectionResolver, McpConnectionScope } from "./connectionScope";

export interface BandMcpServerOptions {
  /** @internal */
  execute?: BuildRegistrationsOptions["execute"];
  /** Single tools instance (no room scoping) or a room resolver, as `McpToolRegistration.execute` describes. */
  tools: AdapterToolsProtocol | ((roomId: string) => AdapterToolsProtocol | undefined);
  /** Server name advertised to MCP clients. */
  name?: string;
  /** Address to listen on. Defaults to loopback; any other address needs `authToken`. */
  host?: string;
  /** Port to listen on. Defaults to auto-selecting from 50000-60000. */
  port?: number;
  /** Enable memory tools. */
  enableMemoryTools?: boolean;
  /** Enable board and task tools. */
  enableTaskTools?: boolean;
  /** Advertise `operation_id` on keyed-operation tools; see `BuildRegistrationsOptions.enableOperationIds`. */
  enableOperationIds?: boolean;
  /** Enable contact tools. */
  enableContactTools?: boolean;
  /** Additional MCP tool registrations to expose alongside the built-in tools. */
  additionalTools?: McpToolRegistration[];
  /**
   * When set, every `/mcp` request must carry `Authorization: Bearer <authToken>`
   * or is rejected with a 401. Unset (the default) leaves the server open, matching
   * prior behavior for callers that don't opt in.
   */
  authToken?: string;
  /**
   * With `enableOperationIds`, consulted before a keyed call's origin resolves:
   * once it reports false, no call pins an origin or fences a turn.
   */
  admissionGuard?: () => boolean;
  /** Where refused requests and keyed calls are logged, by class only; silent by default. */
  logger?: Logger;
  /**
   * With a `tools` resolver, whether the server scopes its tools to the call's
   * `room_id` (the default): `false` stands a single-context server on the
   * resolver's `""` result.
   */
  multiRoom?: boolean;
  /**
   * Binds each connection to the work its requests name, for a client that
   * outlives one turn. With it, calls run on that scope's tools instead of
   * `tools`, and a request it cannot place is refused with a 403.
   */
  resolveConnection?: McpConnectionResolver;
}

const WILDCARD_HOSTS: ReadonlySet<string> = new Set(["0.0.0.0", "::"]);
const PORT_RANGE_START = 50000;
const PORT_RANGE_END = 60000;
const SESSION_IDLE_TTL_MS = 15 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

interface SessionRecord {
  mcpServer: InstanceType<typeof import("@modelcontextprotocol/sdk/server/mcp.js").McpServer>;
  transport: import("@modelcontextprotocol/sdk/server/streamableHttp.js").StreamableHTTPServerTransport;
  createdAt: number;
  lastSeenAt: number;
  /** What the connection acts for, when the server binds connections. */
  scope?: McpConnectionScope;
}

/**
 * Standalone MCP server that exposes Band agent tools over Streamable HTTP.
 *
 * Uses `@modelcontextprotocol/server` (optional peer dependency) and `express`.
 * Install with: `npm install @modelcontextprotocol/server express`
 */
export class BandMcpServer {
  private readonly options: BandMcpServerOptions;
  private readonly bridge: BridgeRegistrations;
  private readonly host: string;
  private httpServer: import("node:http").Server | null = null;
  private actualPort: number | null = null;
  private readonly sessions = new Map<string, SessionRecord>();
  private sessionSweepTimer: ReturnType<typeof setInterval> | null = null;

  public constructor(options: BandMcpServerOptions) {
    this.options = options;
    this.host = options.host ?? LOOPBACK_HOST;
    if (!isLoopbackHost(this.host) && !options.authToken) {
      throw new ValidationError(`An MCP server listening on ${this.host} needs an authToken`);
    }
    this.bridge = this.buildBridge(options.tools, options.multiRoom);
  }

  private buildBridge(tools: BandMcpServerOptions["tools"], multiRoom: boolean | undefined): BridgeRegistrations {
    const { execute, enableMemoryTools, enableTaskTools, enableOperationIds, enableContactTools, additionalTools, admissionGuard } = this.options;
    return buildBridgeRegistrations(tools, multiRoom, {
      execute, enableMemoryTools, enableTaskTools, enableOperationIds, enableContactTools, additionalTools, admissionGuard,
    });
  }

  /** Port the server is listening on. Null if not started. */
  public get port(): number | null {
    return this.actualPort;
  }

  /** MCP endpoint URL. Null if not started. */
  public get url(): string | null {
    if (this.actualPort === null) {
      return null;
    }
    const host = WILDCARD_HOSTS.has(this.host) ? LOOPBACK_HOST : this.host;
    return `http://${host.includes(":") ? `[${host}]` : host}:${this.actualPort}/mcp`;
  }

  /** Tool names registered on this server. */
  public get toolNames(): string[] {
    return this.bridge.registrations.map((r) => r.name);
  }

  public async start(): Promise<void> {
    // Lazy imports — these are optional peer dependencies.
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
    const { isInitializeRequest } = await import("@modelcontextprotocol/sdk/types.js");
    const expressModule = await import("express");
    const express = expressModule.default ?? expressModule;
    const http = await import("node:http");
    const { randomUUID } = await import("node:crypto");
    const { z } = await import("zod");

    const serverName = this.options.name ?? MCP_SERVER_NAME;

    const app = express();
    app.use(express.json());

    app.get("/healthz", (_req, res) => {
      res.json({ status: "ok" });
    });

    const handleMcpRequest = async (
      req: import("express").Request,
      res: import("express").Response,
    ): Promise<void> => {
      try {
        if (!isAuthorizedRequest(req.headers.authorization, this.options.authToken)) {
          sendMcpError(res, 401, "Unauthorized");
          return;
        }

        const claim = this.options.resolveConnection?.(req.headers);
        if (this.options.resolveConnection && !claim) {
          this.refuse(res, "the request names no active work");
          return;
        }

        const sessionId = getSessionIdHeader(req.headers["mcp-session-id"]);
        let session = sessionId ? this.sessions.get(sessionId) : undefined;
        if (claim && session?.scope !== claim.scope) {
          if (!claim.mayOpen) {
            this.refuse(res, "the connection was not opened for this work");
            return;
          }
          // Reads as an expired session, so the client opens one for the work it names now.
          session = undefined;
        }

        if (!session) {
          if (req.method !== "POST" || sessionId || !isInitializeRequest(req.body)) {
            sendMcpError(res, sessionId ? 404 : 400, sessionId ? "Session not found" : "Bad Request: No valid session ID provided");
            return;
          }

          session = await this.createSession({
            McpServer,
            StreamableHTTPServerTransport,
            serverName,
            sessionIdGenerator: randomUUID,
            z,
            scope: claim?.scope,
          });
        }

        session.lastSeenAt = Date.now();
        await session.transport.handleRequest(req, res, req.body);
      } catch {
        if (!res.headersSent) {
          sendMcpError(res, 500, "Internal server error");
        }
      }
    };

    app.post("/mcp", async (req, res) => {
      await handleMcpRequest(req, res);
    });

    app.get("/mcp", async (req, res) => {
      await handleMcpRequest(req, res);
    });

    app.delete("/mcp", async (req, res) => {
      await handleMcpRequest(req, res);
    });

    const port = this.options.port ?? await findAvailablePort(http, this.host);

    return new Promise<void>((resolve, reject) => {
      const server = http.createServer(app);
      server.on("error", reject);
      server.listen(port, this.host, () => {
        this.httpServer = server;
        const address = server.address();
        this.actualPort = typeof address === "object" && address ? address.port : port;
        this.startSessionSweep();
        resolve();
      });
    });
  }

  /** Logged, as the caller's operator sees only a failed tool call. */
  private refuse(res: import("express").Response, reason: string): void {
    this.options.logger?.warn("mcp_server.request_refused", { reason });
    sendMcpError(res, 403, `Forbidden: ${reason}`);
  }

  public async stop(): Promise<void> {
    this.stopSessionSweep();
    const activeSessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(activeSessions.map(async (session) => {
      await session.transport.close();
    }));

    if (!this.httpServer) {
      return;
    }

    return new Promise<void>((resolve, reject) => {
      this.httpServer!.close((error) => {
        this.httpServer = null;
        this.actualPort = null;
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
      // Every session is closed by now; a client's kept-alive socket would only delay the stop.
      this.httpServer!.closeAllConnections();
    });
  }

  private async createSession(input: {
    McpServer: typeof import("@modelcontextprotocol/sdk/server/mcp.js").McpServer;
    StreamableHTTPServerTransport: typeof import("@modelcontextprotocol/sdk/server/streamableHttp.js").StreamableHTTPServerTransport;
    serverName: string;
    sessionIdGenerator: () => string;
    z: typeof import("zod").z;
    scope: McpConnectionScope | undefined;
  }): Promise<SessionRecord> {
    const { scope } = input;
    const bridge = scope ? this.buildBridge((roomId) => scope.toolsForRoom(roomId), true) : this.bridge;
    const createdAt = Date.now();
    const mcpServer = new input.McpServer({ name: input.serverName, version: MCP_SERVER_VERSION });
    registerTools(mcpServer, input.z, bridge.registrations);

    let record: SessionRecord | null = null;
    const transport = new input.StreamableHTTPServerTransport({
      sessionIdGenerator: input.sessionIdGenerator,
      onsessioninitialized: (sessionId) => {
        if (!record) {
          return;
        }
        this.sessions.set(sessionId, record);
      },
      onsessionclosed: (sessionId) => {
        this.sessions.delete(sessionId);
      },
    });

    transport.onclose = () => {
      const sessionId = transport.sessionId;
      if (sessionId) {
        this.sessions.delete(sessionId);
      }
    };

    // The admission decorator stands between the client and the framework on
    // every session: a keyed call is fenced and pinned before any validation.
    await mcpServer.connect(new AdmissionTransport(transport, bridge.originResolver, this.options.logger));
    record = {
      mcpServer,
      transport,
      createdAt,
      lastSeenAt: createdAt,
      scope,
    };
    return record;
  }

  private startSessionSweep(): void {
    if (this.sessionSweepTimer) {
      return;
    }

    this.sessionSweepTimer = setInterval(() => {
      void this.closeIdleSessions();
    }, SESSION_SWEEP_INTERVAL_MS);
    this.sessionSweepTimer.unref?.();
  }

  private stopSessionSweep(): void {
    if (!this.sessionSweepTimer) {
      return;
    }

    clearInterval(this.sessionSweepTimer);
    this.sessionSweepTimer = null;
  }

  private async closeIdleSessions(): Promise<void> {
    const cutoff = Date.now() - SESSION_IDLE_TTL_MS;
    // Work still running may wait on a person far longer than a connection's idle limit.
    const idleSessions = [...this.sessions.values()].filter((session) => session.lastSeenAt < cutoff && !session.scope?.active);

    await Promise.all(idleSessions.map(async (session) => {
      await session.transport.close();
    }));
  }
}

function getSessionIdHeader(headerValue: string | string[] | undefined): string | null {
  if (typeof headerValue === "string" && headerValue.length > 0) {
    return headerValue;
  }

  return null;
}

function sendMcpError(
  res: import("express").Response,
  status: number,
  message: string,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message,
    },
    id: null,
  });
}

async function findAvailablePort(http: typeof import("node:http"), host: string): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = PORT_RANGE_START + Math.floor(Math.random() * (PORT_RANGE_END - PORT_RANGE_START));
    const available = await checkPort(http, port, host);
    if (available) {
      return port;
    }
  }

  // Fallback: let the OS assign a port
  return 0;
}

function checkPort(http: typeof import("node:http"), port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}
