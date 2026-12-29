import type { createBandMcpBackend } from "../../../../src/mcp/backends";

/** A Band tools server that starts but has no URL to hand an agent; `stopped` tells whether it was shut down. */
export function addresslessMcpBackend(): { mcpBackendFactory: typeof createBandMcpBackend; stopped: () => boolean } {
  let stopped = false;
  const mcpBackendFactory: typeof createBandMcpBackend = async () => ({
    kind: "http",
    server: {},
    allowedTools: [],
    stop: async () => { stopped = true; },
  });
  return { mcpBackendFactory, stopped: () => stopped };
}
