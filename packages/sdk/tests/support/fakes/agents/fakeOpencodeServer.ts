/**
 * An OpenCode server on a local port, speaking the HTTP routes and SSE event
 * stream `@opencode-ai/sdk` uses, so the adapter's real `HttpOpencodeClient`
 * does every request and parses every event as it would against `opencode
 * serve`. Each prompt runs the next scripted agent turn.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { MCP_SERVER_NAME } from "../../../../src/contracts/toolSchemas";
import { createDeferred, type Deferred } from "../../../../src/core/deferred";
import { CallHolds, type HeldCall } from "../../utils/callHolds";
import { RecordLog } from "../../utils/recordLog";

/** Where the adapter registers its Band tools server, and where it deregisters it. */
const MCP_ROUTE = { register: "/mcp", deregister: `/mcp/${MCP_SERVER_NAME}/disconnect` } as const;

export interface Request {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: Record<string, unknown>;
  readonly headers: IncomingMessage["headers"];
}

type Event = { type: string; properties: Record<string, unknown> };

/** An ask OpenCode still waits on, and how to settle the turn awaiting it. */
interface PendingAsk {
  kind: "permission" | "question";
  asked: Record<string, unknown>;
  settle(body: Record<string, unknown>): void;
}

/** A route's canned failure: the status, and the body sent with it. */
interface Failure {
  status: number;
  body: string | Record<string, unknown>;
}

/** What a scripted agent turn can do while OpenCode works on a prompt. */
export class OpencodeTurn {
  private parts = 0;

  public constructor(
    private readonly server: FakeOpencodeServer,
    public readonly sessionId: string,
    public readonly prompt: Record<string, unknown>,
  ) {}

  /** Streams `text` as one assistant message: the text part first, then each delta. */
  public reply(text: string, ...deltas: string[]): string {
    const messageId = `msg_${this.server.nextId()}`;
    const partId = `prt_${++this.parts}`;
    this.emit("message.updated", { info: { id: messageId, role: "assistant", sessionID: this.sessionId } });
    this.emit("message.part.updated", { part: { id: partId, messageID: messageId, sessionID: this.sessionId, type: "text", text } });
    for (const delta of deltas) {
      this.emit("message.part.delta", { sessionID: this.sessionId, messageID: messageId, partID: partId, field: "text", delta });
    }
    return messageId;
  }

  public emit(type: string, properties: Record<string, unknown>): void {
    this.server.broadcast({ type, properties });
  }

  /** Raises a permission ask and resolves with the reply that settles it, from any client or OpenCode itself. */
  public askPermission(properties: Record<string, unknown> = {}): { id: string; reply: Promise<Record<string, unknown>> } {
    const id = typeof properties.id === "string" ? properties.id : `per_${this.server.nextId()}`;
    const asked = { sessionID: this.sessionId, permission: "bash", patterns: ["npm test"], ...properties, id };
    const reply = this.server.pendingAsk("permission", id, asked);
    this.emit("permission.asked", asked);
    return { id, reply };
  }

  /** Raises a question and resolves with the answers, or "rejected". */
  public askQuestion(questions: Array<Record<string, unknown>>, id = `que_${this.server.nextId()}`): { id: string; reply: Promise<string[][] | "rejected"> } {
    const reply = this.server.pendingAsk("question", id, { sessionID: this.sessionId }).then((body) => (body.answers as string[][] | undefined) ?? "rejected" as const);
    this.emit("question.asked", { sessionID: this.sessionId, questions, id });
    return { id, reply };
  }

  /** Calls one of the MCP tools the adapter registered, as OpenCode's model would. */
  public async callTool(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
    const result = await (await this.server.mcpClient()).callTool({ name, arguments: args });
    const content = (result.content as Array<{ type: string; text?: string }> | undefined) ?? [];
    return { isError: result.isError === true ? true : undefined, text: content.map((part) => part.text ?? "").join("") };
  }

  /** Streams `text` as the turn's answer and ends the turn. */
  public answer(text: string): void {
    this.reply(text);
    this.idle();
  }

  public idle(): void {
    this.emit("session.idle", { sessionID: this.sessionId });
  }

  public error(error: unknown): void {
    this.emit("session.error", { sessionID: this.sessionId, error });
  }
}

type Script = (turn: OpencodeTurn) => Promise<void> | void;

export class FakeOpencodeServer implements AsyncDisposable {
  public readonly requests = new RecordLog<Request>();
  private readonly scripts: Script[] = [];
  private readonly turns = new RecordLog<OpencodeTurn>();
  private readonly sessions = new Set<string>();
  private readonly streams = new Set<ServerResponse>();
  private readonly failures = new Map<string, Failure[]>();
  private readonly holds = new CallHolds<[route: string]>();
  private heldAcceptance: Deferred<void> | null = null;
  private readonly asks = new Map<string, PendingAsk>();
  private ids = 0;
  private port = 0;
  private mcp: Promise<Client> | null = null;

  private readonly http: Server = createServer((req, res) => void this.handle(req, res));

  public static async start(): Promise<FakeOpencodeServer> {
    const server = new FakeOpencodeServer();
    // Node's fetch checks a reused idle socket on a `setTimeout`, so a test that fakes timers would stall on one.
    server.http.maxRequestsPerSocket = 1;
    await new Promise<void>((resolve) => server.http.listen(0, "127.0.0.1", resolve));
    server.port = (server.http.address() as AddressInfo).port;
    return server;
  }

  /** Kept past disposal, so a client can be pointed at a server that is gone. */
  public get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  public nextId(): string {
    return String(++this.ids).padStart(4, "0");
  }

  /** Queues the script the next `prompt_async` runs. */
  public onPrompt(script: Script): void {
    this.scripts.push(script);
  }

  /** The `index`th turn a prompt started, once it has. */
  public turn(index = 0): Promise<OpencodeTurn> {
    return this.turns.next(() => true, index);
  }

  /**
   * Starts the next prompt's script before OpenCode answers `prompt_async`,
   * and answers only once released, as when OpenCode asks before the call returns.
   */
  public holdPromptAcceptance(): { release: () => void } {
    const accepted = createDeferred();
    this.heldAcceptance = accepted;
    return { release: () => accepted.resolve() };
  }

  /** Makes the next request to `route` (e.g. "POST /session/:id/abort") fail with `failure`. */
  public failNext(route: string, failure: Failure): void {
    this.failures.set(route, [...(this.failures.get(route) ?? []), failure]);
  }

  /** Keeps the next request to `route` unanswered until released. */
  public hold(route: string): HeldCall<[route: string]> {
    return this.holds.hold((candidate) => candidate === route);
  }

  /** Ends every open event stream, as a restarting server would. */
  public dropEventStreams(): void {
    this.streams.forEach((stream) => stream.destroy());
    this.streams.clear();
  }

  /** Forgets every session, as a server that lost its state would. */
  public forgetSessions(): void {
    this.sessions.clear();
  }

  public broadcast(event: Event): void {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    this.streams.forEach((stream) => stream.write(frame));
  }

  public requestsTo(method: string, pattern: RegExp): Request[] {
    return this.requests.entries.filter((request) => request.method === method && pattern.test(request.path));
  }

  /** Each permission reply OpenCode received, as `[request id, reply]`. */
  public permissionReplies(): Array<[string, unknown]> {
    return this.requestsTo("POST", /^\/permission\//).map((request) => [askId(request), request.body.reply]);
  }

  /** The feedback each permission reply carried, as `[request id, message]`. */
  public permissionFeedback(): Array<[string, unknown]> {
    return this.requestsTo("POST", /^\/permission\//).map((request) => [askId(request), request.body.message]);
  }

  /** Each question reply OpenCode received, as `[request id, answers or "rejected"]`. */
  public questionReplies(): Array<[string, unknown]> {
    return this.requestsTo("POST", /^\/question\/.*\/(reply|reject)$/).map((request) => [askId(request), request.body.answers ?? "rejected"]);
  }

  /** Each registration of the Band tools server OpenCode received. */
  public mcpRegistrations(): Request[] {
    return this.postsTo(MCP_ROUTE.register);
  }

  /** Each deregistration of the Band tools server OpenCode received. */
  public mcpDeregistrations(): Request[] {
    return this.postsTo(MCP_ROUTE.deregister);
  }

  /** Keeps the next deregistration of the Band tools server unanswered until released. */
  public holdMcpDeregistration(): HeldCall<[route: string]> {
    return this.hold(`POST ${MCP_ROUTE.deregister}`);
  }

  public until(predicate: () => boolean): Promise<void> {
    return this.requests.until(predicate);
  }

  private postsTo(path: string): Request[] {
    return this.requests.entries.filter((request) => request.method === "POST" && request.path === path);
  }

  /** Holds `id` open until a reply settles it, with the body that did. */
  public pendingAsk(kind: PendingAsk["kind"], id: string, asked: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((settle) => this.asks.set(id, { kind, asked, settle }));
  }

  /**
   * Answers a permission as OpenCode 1.18's `Permission.reply` does, for whichever client sent it:
   * `reject` also rejects the session's other pending permissions, and `always` approves those its
   * patterns now cover. Each settled ask publishes `permission.replied`.
   */
  public replyPermission(id: string, body: Record<string, unknown>): void {
    const replied = this.settle(id, body, "permission.replied", { reply: body.reply });
    if (!replied || (body.reply !== "reject" && body.reply !== "always")) return;
    const approved = new Set((replied.always ?? replied.patterns) as string[]);
    for (const [other, { kind, asked }] of [...this.asks]) {
      const sameSession = kind === "permission" && asked.sessionID === replied.sessionID;
      const covered = asked.permission === replied.permission && (asked.patterns as string[]).every((pattern) => approved.has(pattern));
      if (sameSession && (body.reply === "reject" || covered)) this.settle(other, { reply: body.reply }, "permission.replied", { reply: body.reply });
    }
  }

  /** Answers a question as OpenCode does, publishing `question.replied`, or `question.rejected` without answers. */
  public replyQuestion(id: string, answers?: string[][]): void {
    if (answers) this.settle(id, { answers }, "question.replied", { answers });
    else this.settle(id, {}, "question.rejected", {});
  }

  private settle(id: string, body: Record<string, unknown>, type: string, properties: Record<string, unknown>): Record<string, unknown> | undefined {
    const pending = this.asks.get(id);
    if (!pending) return undefined;
    this.asks.delete(id);
    pending.settle(body);
    this.broadcast({ type, properties: { sessionID: pending.asked.sessionID, requestID: id, ...properties } });
    return pending.asked;
  }

  /** Resolves with the next request to `method path` that arrives after this call. */
  public awaitRequest(method: string, path: string): Promise<Request> {
    return this.requests.next((request) => request.method === method && request.path === path, this.requests.entries.length);
  }

  /** An MCP client for the tools server the adapter registered, with the headers it registered. */
  public mcpClient(): Promise<Client> {
    this.mcp ??= (async () => {
      const [registration] = this.mcpRegistrations().slice(-1);
      const config = registration!.body.config as { url: string; headers?: Record<string, string> };
      const client = new Client({ name: "fake-opencode", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } }));
      return client;
    })();
    return this.mcp;
  }

  public get eventStreamCount(): number {
    return this.requestsTo("GET", /^\/event$/).length;
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await (await this.mcp?.catch(() => null))?.close();
    this.dropEventStreams();
    this.http.closeAllConnections();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const request: Request = { method: req.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), body: await readJson(req), headers: req.headers };
    this.requests.record(request);
    const route = `${request.method} ${request.path.replace(/\/(ses|per|que)_[^/]+/, "/$1_:id")}`;

    const failure = this.failures.get(route)?.shift();
    // OpenCode settles an ask, and publishes that, before its response is on the wire.
    if (!failure) this.answerAsk(request);
    await this.holds.pass(route);
    if (failure) {
      return send(res, failure.status, failure.body);
    }
    if (request.method === "GET" && request.path === "/event") {
      return this.openEventStream(res);
    }
    return this.route(request, res);
  }

  private route(request: Request, res: ServerResponse): void {
    const { method, path, body } = request;
    const session = path.match(/^\/session\/([^/]+)(\/.*)?$/);
    if (method === "POST" && path === "/session") {
      const id = `ses_${this.nextId()}`;
      this.sessions.add(id);
      return send(res, 200, { id, title: body.title });
    }
    if (session && !this.sessions.has(session[1]!)) {
      return send(res, 404, { name: "NotFoundError", data: { message: `Session not found: ${session[1]}` } });
    }
    if (session && method === "GET" && !session[2]) {
      return send(res, 200, { id: session[1] });
    }
    if (session && method === "POST" && session[2] === "/prompt_async") {
      const held = this.heldAcceptance;
      this.heldAcceptance = null;
      if (!held) send(res, 204);
      const script = this.scripts.shift();
      if (script) {
        const turn = new OpencodeTurn(this, session[1]!, body);
        this.turns.record(turn);
        void Promise.resolve(script(turn));
      }
      if (held) void held.promise.then(() => send(res, 204));
      return;
    }
    // Ask replies, aborts and MCP registration simply succeed.
    return send(res, 200, true);
  }

  private answerAsk({ method, path, body }: Request): void {
    const ask = path.match(/^\/(permission|question)\/([^/]+)\/(reply|reject)$/);
    if (method !== "POST" || !ask) return;
    if (ask[1] === "permission") this.replyPermission(ask[2]!, body);
    else this.replyQuestion(ask[2]!, ask[3] === "reply" ? body.answers as string[][] : undefined);
  }

  private openEventStream(res: ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
    this.streams.add(res);
    res.on("close", () => this.streams.delete(res));
  }
}

/** The ask a `/permission/:id/...` or `/question/:id/...` request answers. */
function askId(request: Request): string {
  return request.path.split("/")[2]!;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    return { raw };
  }
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const text = typeof body === "string";
  res.writeHead(status, { "content-type": text ? "text/plain" : "application/json" });
  res.end(text ? body : JSON.stringify(body));
}
