import type { Logger } from "../../core/logger";
import { delayUntilStopped } from "../../core/signals";
import type { BandMcpBackend } from "../../mcp/backends";
import type { OpencodeClientLike } from "./client";

/** How long a dropped event stream waits before reconnecting, doubling per failure up to the cap. */
const EVENT_STREAM_RETRY_MS = { initial: 1_000, max: 30_000 } as const;

/**
 * One OpenCode client and everything started with it, held from the moment
 * the start begins: turns share its `ready`, and shutdown tears down exactly
 * this set, even mid-start.
 */
export interface Connection {
  readonly client: OpencodeClientLike;
  /** Settles to null when the backend failed to start. */
  readonly backend: Promise<BandMcpBackend | null>;
  /** Resolves once Band's tools are registered, or failed to be. */
  readonly ready: Promise<OpencodeClientLike>;
  readonly events: Promise<void>;
  /** Aborted when shutdown begins. */
  readonly closing: AbortController;
  /** The name Band's tools were registered under, and are removed by. */
  readonly mcpServerName: string;
}

export interface ConnectionOptions {
  /** The name Band's tools are registered under on OpenCode. */
  mcpServerName: string;
  onEvent: (event: Record<string, unknown>) => Promise<void>;
  logger: Logger;
}

/** Registers Band's tools on `client` and starts reading its events. */
export function openConnection(
  client: OpencodeClientLike,
  backend: Promise<BandMcpBackend | null>,
  options: ConnectionOptions,
): Connection {
  const closing = new AbortController();
  return {
    client,
    backend,
    ready: registerMcpBackend(client, backend, options).then(() => client),
    events: runEventLoop(client, closing.signal, options),
    closing,
    mcpServerName: options.mcpServerName,
  };
}

export async function closeConnection(connection: Connection): Promise<void> {
  connection.closing.abort();
  // The client closes first, so a backend still starting can't register through it; that backend is stopped once it listens.
  try {
    await closeClient(connection.client, connection.mcpServerName);
  } finally {
    await (await connection.backend)?.stop();
  }
  await connection.events;
}

async function registerMcpBackend(
  client: OpencodeClientLike,
  backend: Promise<BandMcpBackend | null>,
  { mcpServerName, logger }: ConnectionOptions,
): Promise<void> {
  const started = await backend;
  if (!started) {
    return;
  }
  const { url } = started.server as { url?: string | null };
  if (!url) {
    logger.warn("OpenCode MCP backend has no URL.");
    return;
  }
  try {
    await client.registerMcpServer({
      name: mcpServerName,
      url,
      headers: started.authToken ? { Authorization: `Bearer ${started.authToken}` } : undefined,
    });
  } catch (error) {
    logger.warn("Failed to register OpenCode MCP backend", { error });
  }
}

async function closeClient(client: OpencodeClientLike, mcpServerName: string): Promise<void> {
  try {
    await client.deregisterMcpServer(mcpServerName);
  } catch {}
  await client.close();
}

// Bound to one client: a closed client's stream ends without throwing, and must not move on to its successor.
async function runEventLoop(
  client: OpencodeClientLike,
  closing: AbortSignal,
  { onEvent, logger }: ConnectionOptions,
): Promise<void> {
  let retryDelayMs: number = EVENT_STREAM_RETRY_MS.initial;
  while (!closing.aborted) {
    try {
      for await (const event of client.iterEvents()) {
        retryDelayMs = EVENT_STREAM_RETRY_MS.initial;
        await onEvent(event);
      }
    } catch (error) {
      if (closing.aborted) {
        return;
      }
      logger.warn("OpenCode event stream failed", { error, retryDelayMs });
      await delayUntilStopped(retryDelayMs, closing);
      retryDelayMs = Math.min(retryDelayMs * 2, EVENT_STREAM_RETRY_MS.max);
    }
  }
}
