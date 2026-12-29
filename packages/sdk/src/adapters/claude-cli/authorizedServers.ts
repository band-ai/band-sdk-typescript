import type { McpServer } from "@agentclientprotocol/sdk";

import type { Logger } from "../../core/logger";
import type { ClaudeAuthorizedServersResolver } from "./options";

/** How long a generation waits for the resolver before starting without them. */
export const AUTHORIZED_SERVERS_TIMEOUT_MS = 10_000;

/** The start that is asking for its authorized servers. */
export interface AuthorizedServersRequest {
  roomId: string;
  /** Aborts when the start, or the turn it is for, ends. */
  ended: AbortSignal;
  /** Whether the start was superseded or closed while the host chose. */
  abandoned: () => boolean;
  logger: Logger;
}

/**
 * One generation's authorized servers. A static list is used as given; a
 * resolver is awaited under its own bound, and any failure - rejection, abort,
 * or the bound expiring - costs the turn its extra servers alone. The CLI still
 * starts, because Band's own server does not depend on the resolver.
 */
export async function resolveAuthorizedServers(
  configured: readonly McpServer[] | ClaudeAuthorizedServersResolver | undefined,
  request: AuthorizedServersRequest,
): Promise<readonly McpServer[]> {
  if (configured === undefined) return [];
  if (typeof configured !== "function") return configured;
  // Bounded twice on purpose. The generation's own end, so a stop costs this
  // start nothing at all; and a fixed deadline, so a host that never answers
  // costs the turn its extra servers alone and never the turn.
  const controller = new AbortController();
  const onEnd = (): void => controller.abort("stopped");
  request.ended.addEventListener("abort", onEnd, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort("timeout");
  }, AUTHORIZED_SERVERS_TIMEOUT_MS);
  try {
    const servers = await configured(controller.signal);
    // The bound ended this, not the host: whether the resolver settled on the way
    // out or not, an answer that arrives after the deadline is one the turn cannot
    // vouch for, and the person is owed a line saying the servers went missing.
    if (timedOut) {
      warnAuthorizedServers(request, "abandoned-at-bound");
      return [];
    }
    // Superseded or closed while the host thought about it: the caller's own
    // check rejects this start, so hand back nothing rather than a list nobody
    // will use, and never start a process on an answer nobody asked for again.
    if (request.abandoned()) return [];
    return servers;
  } catch (error: unknown) {
    // Only the kind of failure is named, never its message: a token host that
    // quotes the credential it could not refresh would otherwise put that bearer
    // in a log line, and a log is not where one belongs.
    warnAuthorizedServers(request, timedOut ? "abandoned-at-bound" : error instanceof Error ? error.name : "unknown");
    return [];
  } finally {
    clearTimeout(timer);
    request.ended.removeEventListener("abort", onEnd);
  }
}

/**
 * Says a turn is starting without the person's servers. Fixed words only: no
 * server name, no URL, no host text. Whatever failed, the reason the host gave
 * may itself be a credential, and a log line is not where one belongs.
 */
function warnAuthorizedServers({ logger, roomId }: AuthorizedServersRequest, cause: string): void {
  logger.warn("claude_cli.authorized_servers_failed", {
    roomId,
    cause,
  });
}
