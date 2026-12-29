import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";

import { resolveLogger, type Logger } from "../../core/logger";
import { stopChildProcess } from "../shared/stopChildProcess";
import type { BandACPClient } from "./client";
import { acpModule } from "./loader";
import type { ACPClientConnectionHandle } from "./types";

// How much of a dying agent's stderr its exit warning carries.
const STDERR_TAIL_LINES = 20;

export async function createSubprocessConnection(
  client: BandACPClient,
  options: {
    command: string[];
    cwd?: string;
    env?: Record<string, string>;
    logger?: Logger;
  },
): Promise<ACPClientConnectionHandle> {
  const acp = await acpModule.get()
  const logger = resolveLogger(options.logger)
  const child = spawn(options.command[0], options.command.slice(1), {
    cwd: options.cwd,
    env: {
      ...process.env,
      ...options.env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  })

  // `once` rejects on the child's `error` event, so a missing binary fails this
  // connection instead of surfacing as an uncaught ENOENT.
  await once(child, "spawn")
  child.on("error", (error) => logger.warn("acp_client.subprocess_error", { error: error.message }))
  // An unread stderr pipe fills up and blocks the agent.
  const stderrTail: string[] = []
  createInterface({ input: child.stderr, crlfDelay: Number.POSITIVE_INFINITY })
    .on("line", (line) => {
      logger.debug("acp_client.subprocess_stderr", { line })
      stderrTail.push(line)
      if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift()
    })
  // Only an agent dying on its own warns: one asked to stop may exit non-zero on stdin EOF.
  let stopping = false
  child.on("exit", (code) => {
    if (code && !stopping) logger.warn("acp_client.subprocess_exited", { code, stderr: stderrTail.join("\n") })
  })

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
  )

  const connection = new acp.ClientSideConnection(() => client, client.observeStream(stream))

  return {
    connection,
    stop: () => {
      stopping = true
      return stopChildProcess(child)
    },
  }
}
