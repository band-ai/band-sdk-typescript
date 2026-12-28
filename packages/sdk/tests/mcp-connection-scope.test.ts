/**
 * The MCP endpoint a long-lived remote client uses across turns: each
 * connection acts for one scope, over real HTTP and the real MCP client.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { SEND_MESSAGE_TOOL_NAME } from "../src/contracts/toolSchemas";
import { createDeferred } from "../src/core/deferred";
import { ValidationError } from "../src/core/errors";
import { createBandMcpBackend } from "../src/mcp/backends";
import type { McpConnectionResolver, McpConnectionScope } from "../src/mcp/connectionScope";
import type { BandMcpServer } from "../src/mcp/server";
import { FakeTools } from "./testUtils";

const TOKEN = "a-stable-secret";
const WORK_HEADER = "x-work";
const SESSION_HEADER = "x-session";

class RecordingTools extends FakeTools {
  public readonly sent: unknown[] = [];

  public override async executeToolCall(name: string, args: Record<string, unknown>): Promise<unknown> {
    this.sent.push(args.content);
    return super.executeToolCall(name, args);
  }
}

/** One piece of work with its own room and tools. */
class Work implements McpConnectionScope {
  public active = true;
  public readonly tools = new RecordingTools();
  public constructor(public readonly key: string, public readonly session: string, public readonly roomId: string) {}

  public toolsForRoom(roomId: string) {
    return this.active && roomId === this.roomId ? this.tools : undefined;
  }
}

/** Names work by its key, or, for a request without one, by its session. */
function resolverOf(work: readonly Work[]): McpConnectionResolver {
  return (headers) => {
    const found = work.find((item) => item.active && item.session === headers[SESSION_HEADER]);
    if (!found) return undefined;
    if (headers[WORK_HEADER] === undefined) return { scope: found, mayOpen: false };
    return headers[WORK_HEADER] === found.key ? { scope: found, mayOpen: true } : undefined;
  };
}

async function serve(work: readonly Work[], authToken = TOKEN): Promise<URL> {
  const backend = await createBandMcpBackend({
    kind: "http", enableMemoryTools: false, getToolsForRoom: () => undefined,
    http: { authToken, resolveConnection: resolverOf(work) },
  });
  onTestFinished(() => backend.stop());
  return new URL((backend.server as BandMcpServer).url!);
}

/** A remote client whose headers may change between requests, as they do between turns. */
async function connect(url: URL, headers: Record<string, string>, token = TOKEN) {
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: (input, init) => {
      const merged = new Headers(init?.headers);
      merged.set("authorization", `Bearer ${token}`);
      for (const [name, value] of Object.entries(headers)) merged.set(name, value);
      return fetch(input, { ...init, headers: merged });
    },
  });
  const client = new Client({ name: "remote", version: "1.0.0" });
  await client.connect(transport);
  onTestFinished(() => transport.close());
  return {
    transport,
    headers,
    say: (roomId: string, content: string) =>
      client.callTool({ name: SEND_MESSAGE_TOOL_NAME, arguments: { room_id: roomId, content, mentions: ["@user"] } }),
  };
}

const sent = ({ tools }: Work) => tools.sent;
const claims = ({ key, session }: Work) => ({ [WORK_HEADER]: key, [SESSION_HEADER]: session });

describe("an MCP endpoint that binds connections to work", () => {
  it("serves two pieces of work at once, each only in its own room", async () => {
    const one = new Work("k1", "s1", "room-1");
    const two = new Work("k2", "s2", "room-2");
    const url = await serve([one, two]);
    const [first, second] = await Promise.all([connect(url, claims(one)), connect(url, claims(two))]);

    await Promise.all([first.say("room-1", "one"), second.say("room-2", "two")]);
    expect((await first.say("room-2", "stray")).isError).toBe(true);

    expect(sent(one)).toEqual(["one"]);
    expect(sent(two)).toEqual(["two"]);
  });

  it.each([
    ["no headers", {}],
    ["an unknown session", { [WORK_HEADER]: "k1", [SESSION_HEADER]: "other" }],
    ["another key", { [WORK_HEADER]: "stale", [SESSION_HEADER]: "s1" }],
    ["a session alone, which may not open a connection", { [SESSION_HEADER]: "s1" }],
  ])("refuses a client that names %s", async (_name, headers) => {
    const url = await serve([new Work("k1", "s1", "room-1")]);
    await expect(connect(url, headers)).rejects.toThrow(/Forbidden/);
  });

  it("refuses a client with another endpoint's secret", async () => {
    const url = await serve([new Work("k1", "s1", "room-1")], "first-secret");
    await expect(connect(url, { [WORK_HEADER]: "k1", [SESSION_HEADER]: "s1" }, "second-secret")).rejects.toThrow(/Unauthorized/);
  });

  it("goes on serving an open connection that lost its key, as after a resume elsewhere", async () => {
    const work = new Work("k1", "s1", "room-1");
    const client = await connect(await serve([work]), claims(work));
    delete client.headers[WORK_HEADER];

    await client.say("room-1", "approved later");
    expect(sent(work)).toEqual(["approved later"]);
  });

  it("does not let one piece of work use another's connection by its id", async () => {
    const one = new Work("k1", "s1", "room-1");
    const two = new Work("k2", "s2", "room-2");
    const client = await connect(await serve([one, two]), claims(one));
    Object.assign(client.headers, claims(two));

    await expect(client.say("room-1", "hijacked")).rejects.toThrow();
    expect([...sent(one), ...sent(two)]).toEqual([]);
  });

  it("refuses an ended turn's delayed call while the same session's next turn runs", async () => {
    const ended = new Work("k1", "s1", "room-1");
    const next = new Work("k2", "s1", "room-1");
    next.active = false;
    const late = await connect(await serve([ended, next]), claims(ended));
    ended.active = false;
    next.active = true;

    await expect(late.say("room-1", "too late")).rejects.toThrow(/Forbidden/);
    expect([...sent(ended), ...sent(next)]).toEqual([]);
  });

  it("keeps a waiting turn's connection past the idle limit, and closes it once the turn ended", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    onTestFinished(() => void vi.useRealTimers());
    const work = new Work("k1", "s1", "room-1");
    const client = await connect(await serve([work]), claims(work));

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await client.say("room-1", "after an hour");
    expect(sent(work)).toEqual(["after an hour"]);

    work.active = false;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    work.active = true;
    await expect(client.say("room-1", "gone")).rejects.toThrow(/Session not found/);
  });

  it("stops at once although a client keeps its connection alive", async () => {
    const work = new Work("k1", "s1", "room-1");
    const backend = await createBandMcpBackend({
      kind: "http", enableMemoryTools: false, getToolsForRoom: () => undefined,
      http: { authToken: TOKEN, resolveConnection: resolverOf([work]) },
    });
    const url = new URL((backend.server as BandMcpServer).url!);
    const stuck = createDeferred<void>();
    onTestFinished(() => stuck.resolve());
    vi.spyOn(work.tools, "executeToolCall").mockImplementation(async () => { calling.resolve(); await stuck.promise; return {}; });
    const calling = createDeferred<void>();
    const client = await connect(url, claims(work));
    const call = client.say("room-1", "slow").catch(() => undefined);
    await calling.promise;

    await backend.stop();
    await client.transport.close();
    await call;
    await expect(fetch(url)).rejects.toThrow();
  });
});

describe("where an MCP backend listens", () => {
  const base = { enableMemoryTools: false, getToolsForRoom: () => undefined } as const;

  it("is loopback unless told otherwise", async () => {
    expect((await serve([])).hostname).toBe("127.0.0.1");
  });

  it.each([
    ["another host without a secret", { kind: "http", http: { host: "0.0.0.0" } }],
    ["a blank secret", { kind: "http", http: { authToken: " " } }],
    ["listen options on a kind that does not listen there", { kind: "stdio", http: { authToken: TOKEN } }],
  ] as const)("refuses %s", async (_name, options) => {
    await expect(createBandMcpBackend({ ...base, ...options })).rejects.toThrow(ValidationError);
  });
});
