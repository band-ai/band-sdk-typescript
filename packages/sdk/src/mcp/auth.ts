import { randomBytes, timingSafeEqual } from "node:crypto";

export const LOOPBACK_HOST = "127.0.0.1";
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([LOOPBACK_HOST, "::1", "localhost"]);

/** Whether only this machine can reach a server listening on `host`. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

/** Generates a fresh per-backend bearer token for an MCP server. */
export function generateAuthToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Checks a request's `Authorization` header against a configured bearer token.
 * Comparison is constant-time to avoid leaking the token via response timing.
 * When `authToken` is unset, every request is authorized (auth is opt-in).
 */
export function isAuthorizedRequest(
  authorizationHeader: string | undefined,
  authToken: string | undefined,
): boolean {
  if (!authToken) {
    return true;
  }

  if (!authorizationHeader) {
    return false;
  }

  const expected = Buffer.from(`Bearer ${authToken}`);
  const actual = Buffer.from(authorizationHeader);
  if (expected.length !== actual.length) {
    return false;
  }

  return timingSafeEqual(expected, actual);
}
