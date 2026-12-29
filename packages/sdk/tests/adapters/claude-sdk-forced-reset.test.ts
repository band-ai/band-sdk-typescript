import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  ClaudeSDKAdapter,
  type ClaudeSDKQueryParams,
} from "../../src/adapters/claude-sdk/ClaudeSDKAdapter";
import { MCP_SERVER_NAME } from "../../src/contracts/toolSchemas";
import { createDeferred } from "../../src/core/deferred";
import { BandPlatform, person, AGENT_ID, AGENT_API_KEY } from "../support/fakes/band/bandPlatform";
import { PlatformRuntime } from "../../src/runtime/PlatformRuntime";
import { BandLink } from "../../src/platform/BandLink";
import { TRANSPORT_CLOSED } from "../support/utils/claudeSdkTurn";

/** Serves buffered items before surfacing a failure, as the SDK's own stream does, so an abort leaves them to be read. */
class BufferedStream<T> implements AsyncIterable<T> {
  private readonly queue: T[] = [];
  private error?: Error;
  private waiter?: { resolve: (result: IteratorResult<T>) => void; reject: (error: Error) => void };

  public enqueue(value: T): void {
    if (this.waiter) {
      const { resolve } = this.waiter;
      this.waiter = undefined;
      resolve({ done: false, value });
    } else this.queue.push(value);
  }

  public fail(error: Error): void {
    this.error = error;
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.reject(error);
  }

  public [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.queue.length > 0) return Promise.resolve({ done: false, value: this.queue.shift()! });
        if (this.error) return Promise.reject(this.error);
        return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
      },
    };
  }
}

describe("Claude scoped activity", () => {
  it("aborts and closes query-owned MCP on forced reset before admitting a replacement", async () => {
    const started = [createDeferred(), createDeferred()];
    const releases = [createDeferred(), createDeferred()];
    const finished = [createDeferred(), createDeferred()];
    const options: NonNullable<ClaudeSDKQueryParams["options"]>[] = [];
    const clients: Client[] = [];
    const adapter = new ClaudeSDKAdapter({ queryFn: async function* (params) {
      const index = options.push(params.options!) - 1;
      started[index]!.resolve();
      try {
        await releases[index]!.promise;
        if (params.options?.abortController?.signal.aborted) throw new Error("query aborted");
        yield { type: "result", subtype: "success", result: "Done." } as never;
      } finally { finished[index]!.resolve(); }
    } });
    await using platform = BandPlatform.host([person("owner")]);
    const runtime = new PlatformRuntime({ agentId: AGENT_ID, apiKey: AGENT_API_KEY,
      link: new BandLink({ agentId: AGENT_ID, apiKey: AGENT_API_KEY, ...platform.link }),
    });
    onTestFinished(async () => {
      releases.forEach((release) => release.resolve());
      await Promise.all(finished.slice(0, options.length).map((done) => done.promise));
      await runtime.stop(0);
      await Promise.all(clients.map((client) => client.close()));
    });
    const connect = async (index: number) => {
      const server = options[index]!.mcpServers![MCP_SERVER_NAME] as McpSdkServerConfigWithInstance;
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
      await server.instance.connect(serverTransport);
      const client = new Client({ name: "query-cleanup-test", version: "1" });
      clients.push(client);
      await client.connect(clientTransport);
      return client;
    };
    await runtime.start(adapter);
    const room = await platform.room("room");
    await room.say("owner", "first");
    await started[0]!.promise;
    const first = await connect(0);
    expect((await first.listTools()).tools.length).toBeGreaterThan(0);
    await runtime.resetRoomSession("room", 0);
    expect(options[0]!.abortController!.signal.aborted).toBe(true);
    await expect(first.listTools()).rejects.toThrow(TRANSPORT_CLOSED);
    await room.say("owner", "replacement");
    await started[1]!.promise;
    const second = await connect(1);
    expect((await second.listTools()).tools.length).toBeGreaterThan(0);
    await runtime.stop(0);
    expect(options[1]!.abortController!.signal.aborted).toBe(true);
    await expect(second.listTools()).rejects.toThrow(TRANSPORT_CLOSED);
  });

  it("ends a turn retired by a forced reset without writing into the room", async () => {
    const started = createDeferred();
    const adapter = new ClaudeSDKAdapter({ queryFn: async function* (params) {
      started.resolve();
      const signal = params.options!.abortController!.signal;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw Object.assign(new Error("Claude Code process aborted by user"), { name: "AbortError" });
      yield undefined as never;
    } });
    const turns: Promise<void>[] = [];
    const onMessage = adapter.onMessage.bind(adapter);
    adapter.onMessage = (...args) => { const turn = onMessage(...args); turns.push(turn); return turn; };
    await using platform = BandPlatform.host([person("owner")]);
    const runtime = new PlatformRuntime({ agentId: AGENT_ID, apiKey: AGENT_API_KEY,
      link: new BandLink({ agentId: AGENT_ID, apiKey: AGENT_API_KEY, ...platform.link }),
    });
    onTestFinished(async () => { await runtime.stop(0); });
    await runtime.start(adapter);
    const room = await platform.room("room");
    await room.say("owner", "first");
    await started.promise;
    const posted = platform.rest.posted.entries.length;
    await runtime.resetRoomSession("room", 0);
    await Promise.all(turns);
    expect(platform.rest.posted.entries.slice(posted)).toEqual([]);
  });

  it("keeps a turn retired by a forced reset from writing events it had buffered", async () => {
    const resumes: Array<string | undefined> = [];
    const adapter = new ClaudeSDKAdapter({ enableExecutionReporting: true, queryFn: ({ options }) => {
      resumes.push(options!.resume);
      const stream = new BufferedStream<unknown>();
      if (resumes.length === 1) {
        stream.enqueue({ type: "tool_use_summary", summary: "ran a tool", preceding_tool_use_ids: [] });
        stream.enqueue({ type: "assistant", session_id: "old-session", message: { content: [{ type: "text", text: "partial" }] } });
        options!.abortController!.signal.addEventListener("abort", () => {
          stream.fail(Object.assign(new Error("Claude Code process aborted by user"), { name: "AbortError" }));
        }, { once: true });
      } else stream.enqueue({ type: "result", subtype: "success", result: "fresh", session_id: "new-session" });
      return stream as never;
    } });
    const turns: Promise<void>[] = [];
    const onMessage = adapter.onMessage.bind(adapter);
    adapter.onMessage = (...args) => { const turn = onMessage(...args); turns.push(turn); return turn; };
    await using platform = BandPlatform.host([person("owner")]);
    const writing = createDeferred();
    const gate = createDeferred();
    let held = false;
    const createChatEvent = platform.rest.createChatEvent.bind(platform.rest);
    platform.rest.createChatEvent = async (roomId, event) => {
      if (!held) { held = true; writing.resolve(); await gate.promise; }
      return await createChatEvent(roomId, event);
    };
    const runtime = new PlatformRuntime({ agentId: AGENT_ID, apiKey: AGENT_API_KEY,
      link: new BandLink({ agentId: AGENT_ID, apiKey: AGENT_API_KEY, ...platform.link }),
    });
    onTestFinished(async () => { gate.resolve(); await runtime.stop(0); });
    await runtime.start(adapter);
    const room = await platform.room("room");
    await room.say("owner", "first");
    await writing.promise;
    const posted = platform.rest.posted.entries.length;
    await runtime.resetRoomSession("room", 0);
    gate.resolve();
    await Promise.all(turns);
    expect(platform.rest.posted.entries.slice(posted).filter((entry) => entry.messageType === "task")).toEqual([]);
    await room.say("owner", "second");
    await room.until(() => resumes.length === 2);
    expect(resumes[1]).toBeUndefined();
  });

  it("keeps a turn retired while its reply is being posted from reporting its failure", async () => {
    const adapter = new ClaudeSDKAdapter({ queryFn: async function* () {
      yield { type: "assistant", session_id: "session", message: { content: [{ type: "text", text: "partial answer" }] } } as never;
      yield { type: "result", subtype: "error_max_turns", is_error: true, session_id: "session", errors: ["max turns reached"] } as never;
    } });
    const turns: Promise<void>[] = [];
    const onMessage = adapter.onMessage.bind(adapter);
    adapter.onMessage = (...args) => { const turn = onMessage(...args); turns.push(turn); return turn; };
    await using platform = BandPlatform.host([person("owner")]);
    const runtime = new PlatformRuntime({ agentId: AGENT_ID, apiKey: AGENT_API_KEY,
      link: new BandLink({ agentId: AGENT_ID, apiKey: AGENT_API_KEY, ...platform.link }),
    });
    await runtime.start(adapter);
    const room = await platform.room("room");
    const reply = room.holdMessage((content) => content.includes("partial answer"));
    onTestFinished(async () => { reply.release(); await runtime.stop(0); });
    await room.say("owner", "first");
    await reply.sending;
    const posted = platform.rest.posted.entries.length;
    await runtime.resetRoomSession("room", 0);
    reply.release();
    await Promise.all(turns);
    expect(platform.rest.posted.entries.slice(posted).filter((entry) => entry.messageType === "error")).toEqual([]);
  });

  it("logs a failed query-owned MCP close with its room and keeps the completed turn's outcome", async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const adapter = new ClaudeSDKAdapter({ logger, queryFn: async function* (params) {
      const server = params.options!.mcpServers![MCP_SERVER_NAME] as McpSdkServerConfigWithInstance;
      vi.spyOn(server.instance, "close").mockRejectedValueOnce(new Error("close failed"));
      yield { type: "result", subtype: "success", result: "Done." } as never;
    } });
    await using session = await BandPlatform.join(adapter, [person("owner")]);
    const message = await session.room.say("owner", "hello");
    expect(await session.room.outcome(message)).toBe("processed");
    expect(session.room.messages.map(({ content }) => content)).toEqual(["Done."]);
    expect(logger.warn).toHaveBeenCalledWith("Claude SDK MCP bridge close failed", expect.objectContaining({ roomId: session.room.id }));
  });
});
