import { expect } from "vitest";

/** Fails unless the Band MCP server that listened at `origin` has stopped: its health check no longer connects. */
export async function expectMcpServerStopped(origin: string): Promise<void> {
  await expect(fetch(new URL("/healthz", origin))).rejects.toThrow();
}
