import type { ClientSideConnection, InitializeResponse } from "@agentclientprotocol/sdk";

import { combineTeardownErrors, isolateTeardown } from "../../core/teardown";
import type { BandMcpBackend } from "../../mcp/backends";
import type { BandACPClient } from "./client";
import { AcpSessionConfigError, asAcpJsonRpcError } from "./sessionConfigReconciliation";
import type { ACPClientConnectionHandle } from "./types";

// Captured together at install, so a turn keeps the connection, client,
// generation, and Band backend it started on even if the connection is
// retired under it.
export interface LiveConnection {
  connection: ClientSideConnection;
  client: BandACPClient;
  generation: number;
  // Stops the backend before the process (see `stoppingBackendFirst`).
  handle: ACPClientConnectionHandle;
  initializeResult: InitializeResponse;
  backend: BandMcpBackend | null;
}

// The installed ACP SDK's `sendRequest` never rejects a pending call when
// its connection closes (no server response ever arrives to reject it
// with) — so a session-establishment RPC in flight when the subprocess
// dies would otherwise hang forever, wedging the room's `sessionsInFlight`
// entry along with it. Racing every such RPC against the connection's own
// `closed` promise gives it a real, prompt failure instead.
export function raceAgainstConnectionClose<T>(connection: ClientSideConnection, operation: Promise<T>): Promise<T> {
  let reject: (error: Error) => void = () => undefined
  const closedRejection = new Promise<never>((_resolve, rejectFn) => {
    reject = rejectFn
  })
  // A plain callback, not a thrown error inside the `.then` — so this
  // derived promise itself never rejects and needs no `.catch` of its own.
  void connection.closed.then(() => reject(new Error("ACP connection closed while a session operation was still in flight")))
  return Promise.race([operation, closedRejection])
}

// An agent's own error response, or a failure that never reached the agent,
// leaves its process usable. Anything else, such as a timeout or a closed
// pipe, means the transport can no longer be trusted.
export function retiresConnection(error: unknown): boolean {
  if (error instanceof AcpSessionConfigError) {
    return error.cause !== undefined && retiresConnection(error.cause)
  }
  return asAcpJsonRpcError(error) === undefined
}

// Revokes Band access before the process is asked to exit, so a process that
// lingers after SIGTERM has already lost its tools.
export function stoppingBackendFirst(handle: ACPClientConnectionHandle, backend: BandMcpBackend | null): ACPClientConnectionHandle {
  if (!backend) {
    return handle
  }
  return {
    connection: handle.connection,
    stop: async () => {
      const errors: unknown[] = []
      await isolateTeardown(errors, () => backend.stop())
      await isolateTeardown(errors, () => handle.stop())
      if (errors.length > 0) {
        throw combineTeardownErrors(errors, "ACP connection stop failed")
      }
    },
  }
}
