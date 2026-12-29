import { PassThrough, Readable, Writable } from "node:stream";

import { ClientSideConnection, ndJsonStream, type SessionNotification } from "@agentclientprotocol/sdk";

import type { ACPServer } from "../../../../src/adapters/acp";
import { RecordLog } from "../../utils/recordLog";

/** An editor's end of an ACP connection: what it asks the agent, and every session update it was sent. */
export interface AcpEditor extends AsyncDisposable {
  readonly connection: ClientSideConnection;
  readonly updates: RecordLog<SessionNotification>;
  /** The text of every message chunk the editor was sent for `sessionId`, in order. */
  messages(sessionId: string): string[];
  /** Closes the editor's side, as the editor quitting does; resolves once the server has seen it. */
  disconnect(): Promise<void>;
}

const served = new WeakSet<object>();

/** Connects an editor to `server` over stdio pipes, as Zed or Cursor reaches an agent it spawned. */
export async function connectEditor(server: ACPServer): Promise<AcpEditor> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const serving = await server.connectStdio({ stdin, stdout });
  // The server keeps the editor it has: a second one would talk into pipes nobody reads.
  if (served.has(serving)) throw new Error("An editor is already connected to this ACP server");
  served.add(serving);

  const updates = new RecordLog<SessionNotification>();
  const connection = new ClientSideConnection(() => ({
    requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    sessionUpdate: async (update) => updates.record(update),
  }), ndJsonStream(
    Writable.toWeb(stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(stdout) as unknown as ReadableStream<Uint8Array>,
  ));

  const disconnect = async () => {
    stdin.end();
    await serving.closed;
    stdout.end();
    await connection.closed;
  };

  return {
    connection,
    updates,
    messages: (sessionId) => updates.entries.flatMap(({ sessionId: id, update }) => (
      id === sessionId && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : []
    )),
    disconnect,
    [Symbol.asyncDispose]: disconnect,
  };
}
