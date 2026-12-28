/**
 * A TrueForge server on a local port, speaking the HTTP routes and event
 * stream `@truefoundry/trueforge-sdk` uses, so the adapter's real client makes
 * every request. Each turn runs the next scripted agent, whose tool calls go
 * to the adapter's real MCP endpoint with the headers TrueForge sends. What it
 * assumes of TrueForge is checked by `trueforge-live.test.ts`.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createDeferred } from "../../../src/core/deferred";
import { CallHolds, RecordLog, type HeldCall } from "../../testUtils";

type Json = Record<string, unknown>;
type OpenState = { status: "running" | "paused" };
type EndState = { status: "done"; output: Json | null; required_actions: [] } | { status: "cancelled"; reason: string } | { status: "error"; message: string };
type State = OpenState | (EndState & { completed_at: string });
export type AgentScript = (turn: FakeTurn) => Promise<void> | void;
export type Decision = "allow" | "deny";
export type Route = "listSessions" | "createSession" | "getSession" | "cancel" | "createTurn" | "getTurn" | "listEvents" | "subscribe" | "userEvents";

const THREAD = "main";
const HTTP_OK = 200;

function isOpen({ state }: { state: State }): boolean {
  return state.status === "running" || state.status === "paused";
}

/** One turn, and what its scripted agent can do. */
export class FakeTurn {
  public readonly id = `turn_${randomUUID()}`;
  public readonly createdAt = new Date().toISOString();
  /** The events as stored: each message once, whole. */
  public readonly events: Json[] = [];
  /** The events as streamed: a message, then its deltas under the same id. */
  private readonly streamed: Json[] = [];
  public readonly approvals = new Map<string, (decision: Decision) => void>();
  public state: State = { status: "running" };
  /** Every event stream opened on the turn. */
  public readonly watchers = new RecordLog<ServerResponse>();
  private readonly streams = new Set<ServerResponse>();
  private mcp: Client | undefined;

  public constructor(
    private readonly server: FakeTrueForgeServer,
    public readonly session: FakeSession,
    public readonly input: string,
    public readonly previousTurnId: string | null,
    /** What the turn's creator asked to be sent to each connector; gone once the turn resumes elsewhere. */
    private connectorHeaders: Record<string, Record<string, string>>,
  ) {
    this.emit({ type: "turn.created", turn_id: this.id, session_id: session.id, previous_turn_id: previousTurnId, thread_id: null, state: this.state, input: [{ type: "user.message", content: input }] });
  }

  public emit(event: Json): Json {
    const stored: Json = { id: this.server.nextEventId(), thread_id: THREAD, created_at: new Date().toISOString(), ...event };
    this.events.push(stored);
    const { tool_calls, ...message } = stored;
    this.stream(tool_calls && stored.type === "model.message" ? message : stored);
    if (tool_calls && stored.type === "model.message") {
      this.stream({ ...message, type: "model.message.delta", tool_calls: (tool_calls as Json[]).map((call, index) => ({ index, ...call })) });
    }
    return stored;
  }

  /** Starts a message that is written for a long time; each call streams another piece. */
  public write(): () => void {
    const message = { id: this.server.nextEventId(), thread_id: THREAD, created_at: new Date().toISOString() };
    this.stream({ ...message, type: "model.message" });
    return () => this.stream({ ...message, type: "model.message.delta", content: "more " });
  }

  private stream(event: Json): void {
    this.streamed.push(event);
    this.streams.forEach((stream) => writeEvent(stream, event));
  }

  /** Calls one of Band's tools, as the model does; with `approval`, a person is asked first. */
  public async callTool(name: string, args: Json, { approval = false } = {}): Promise<{ isError: boolean; text: string } | "denied"> {
    const id = `call_${randomUUID()}`;
    const { connector } = this.server;
    const message = this.emit({
      type: "model.message",
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) }, tool_info: { type: "mcp", name, server_id: connector.name, server_name: connector.name } }],
    });
    if (approval && (await this.askApproval(id, message.id)) === "deny") return "denied";
    try {
      this.mcp ??= await this.connect();
      const result = await this.mcp.callTool({ name, arguments: args });
      const content = result.content as Array<{ text?: string }>;
      return { isError: result.isError === true, text: content.map(({ text }) => text ?? "").join("") };
    } catch (error) {
      return { isError: true, text: String(error) };
    }
  }

  private async askApproval(callId: string, sourceEventId: unknown): Promise<Decision> {
    const answer = createDeferred<Decision>();
    this.approvals.set(callId, answer.resolve);
    this.emit({ type: "tool.approval_required", tool_calls: [{ id: callId, source_event_id: sourceEventId }] });
    this.move({ status: "paused" });
    const decision = await answer.promise;
    this.move({ status: "running" });
    return decision;
  }

  /** The turn goes on without the headers its creator gave, as on another replica. */
  public forgetHeaders(): void {
    this.connectorHeaders = {};
  }

  private async connect(): Promise<Client> {
    const { name, url, authToken } = this.server.connector;
    const client = new Client({ name: "trueforge", version: "0.191.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        const sent = { authorization: `Bearer ${authToken}`, "x-tfg-session-id": this.session.id, ...this.connectorHeaders[name] };
        for (const [key, value] of Object.entries(sent)) headers.set(key, value);
        return fetch(input, { ...init, headers });
      },
    }));
    this.server.onClose(() => client.close());
    return client;
  }

  /** Ends the turn with `text` as its last message, or with nothing. */
  public finish(text?: string): void {
    const output = text === undefined ? null : this.emit({ type: "model.message", content: text });
    this.end({ status: "done", output, required_actions: [] });
  }

  public fail(message: string): void {
    this.end({ status: "error", message });
  }

  public end(state: EndState): void {
    if (!isOpen(this)) return;
    this.state = { ...state, completed_at: new Date().toISOString() };
    this.emit({ type: "turn.done", thread_id: null, state: this.state });
    this.streams.forEach((stream) => stream.end());
  }

  public move(state: OpenState): void {
    if (!isOpen(this)) return;
    this.state = state;
    this.emit({ type: "turn.update", thread_id: null, state });
  }

  public subscribe(stream: ServerResponse, { from, after }: { from: string | null; after: string | null }): void {
    stream.writeHead(HTTP_OK, { "content-type": "text/event-stream" });
    for (const event of this.streamed) if ((from === null || String(event.id) >= from) && (after === null || String(event.id) > after)) writeEvent(stream, event);
    if (!isOpen(this)) {
      stream.end();
      return;
    }
    this.streams.add(stream);
    this.watchers.record(stream);
    stream.on("close", () => this.streams.delete(stream));
  }

  /** Cuts every open event stream, as a restarted proxy does. */
  public dropStreams(): void {
    this.streams.forEach((stream) => stream.destroy());
  }

  public toJSON(): Json {
    return { id: this.id, session_id: this.session.id, previous_turn_id: this.previousTurnId, input: [{ type: "user.message", content: this.input }], state: this.state, created_at: this.createdAt };
  }
}

export class FakeSession {
  public readonly id = `session_${randomUUID()}`;
  public readonly turns: FakeTurn[] = [];
  private readonly createdAt = new Date().toISOString();

  public constructor(private readonly agentName: string, public readonly metadata: Record<string, string>) {}

  public get latest(): FakeTurn | undefined {
    return this.turns.at(-1);
  }

  public toJSON(): Json {
    return {
      id: this.id, agent: { type: "reference", id: "agent_1", name: this.agentName }, metadata: this.metadata, title: null, source: null, metrics: {},
      created_at: this.createdAt, updated_at: this.createdAt, created_by_subject: { id: "user_1", type: "user" },
      last_turn_details: this.latest ? { id: this.latest.id, state: this.latest.state } : null,
    };
  }
}

export class FakeTrueForgeServer implements AsyncDisposable {
  /** The Band connector as an administrator registers it. */
  public connector = { name: "band", url: "", authToken: "" };
  public readonly requests = new RecordLog<{ route: Route; headers: IncomingHttpHeaders }>();
  public readonly sessions: FakeSession[] = [];
  public readonly started = new RecordLog<FakeTurn>();
  /** Keeps a request in flight before it has any effect; with `error`, it is then answered with a 503. */
  public readonly holds = new CallHolds<[route: Route]>();
  /** Turns that were still open when the next one started. */
  public readonly replaced: FakeTurn[] = [];
  /** Routes whose next request takes effect, but whose response is lost. */
  public readonly lostResponses = new Set<Route>();
  private readonly scripts: AgentScript[] = [];
  private readonly closers: Array<() => Promise<unknown>> = [];
  private events = 0;

  private constructor(private readonly server: Server) {}

  public static async start(): Promise<FakeTrueForgeServer> {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Json;
        void fake.handle(request.method ?? "", new URL(request.url ?? "", fake.url), request.headers, body, response)
          .catch((error: unknown) => reply(response, 503, { error: { message: String(error) } }));
      });
    });
    const fake = new FakeTrueForgeServer(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return fake;
  }

  public get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  /** What the next turns' agents do, one script a turn. */
  public onTurn(...scripts: AgentScript[]): void {
    this.scripts.push(...scripts);
  }

  public hold(route: Route, options: { error?: Error } = {}): HeldCall<[route: Route]> {
    return this.holds.hold((held) => held === route, options);
  }

  /** Answers a paused turn, as its owner does in the UI. */
  public decide(decision: Decision, turn = this.started.entries.at(-1)!): void {
    turn.approvals.forEach((answer) => answer(decision));
  }

  /** Ids that sort by time, as TrueForge's ULIDs do. */
  public nextEventId(): string {
    return `evt_${String(++this.events).padStart(8, "0")}`;
  }

  public onClose(close: () => Promise<unknown>): void {
    this.closers.push(close);
  }

  private async handle(method: string, url: URL, headers: IncomingHttpHeaders, body: Json, response: ServerResponse): Promise<void> {
    const [sessionId, area, turnId, action] = url.pathname.replace(/^\/api\/v1\/sessions\/?/, "").split("/");
    const route = routeOf(method, sessionId, area, action);
    this.requests.record({ route, headers });
    await this.holds.pass(route);
    const session = this.sessions.find(({ id }) => id === sessionId);
    const turn = session?.turns.find(({ id }) => id === turnId);
    const send = (data: unknown) => this.lostResponses.delete(route) ? response.destroy() : reply(response, HTTP_OK, { data });

    switch (route) {
      case "listSessions": {
        const wanted = [...url.searchParams].flatMap(([key, value]) => key.startsWith("metadata[") ? [[key.slice("metadata[".length, -1), value]] : []);
        return void send(this.sessions.filter(({ metadata }) => wanted.every(([key, value]) => metadata[key!] === value)));
      }
      case "createSession": {
        const created = new FakeSession((body.agent as { name: string }).name, body.metadata as Record<string, string>);
        this.sessions.push(created);
        return void send(created);
      }
    }
    if (!session) return reply(response, 404, { error: { message: "Session not found" } });
    if (route === "getSession") return void send(session);
    if (route === "cancel") {
      session.latest?.end({ status: "cancelled", reason: "client" });
      return void send({});
    }
    if (route === "createTurn") return void send(this.createTurn(session, body, headers));
    if (!turn) return reply(response, 404, { error: { message: "Turn not found" } });
    if (route === "getTurn") return void send(turn);
    if (route === "subscribe") return turn.subscribe(response, { from: url.searchParams.get("from_event_id"), after: url.searchParams.get("after_event_id") });
    return void send(turn.events);
  }

  private createTurn(session: FakeSession, body: Json, headers: IncomingHttpHeaders): FakeTurn {
    const previous = session.latest;
    // TrueForge cancels an open turn when the next one starts, without a word to whoever watches it.
    if (previous && isOpen(previous)) this.replaced.push(previous);
    previous?.end({ status: "cancelled", reason: "client" });
    const [input] = body.input as Array<{ content: string }>;
    const sent = headers["x-tfg-mcp-headers"];
    const turn = new FakeTurn(this, session, input!.content, previous?.id ?? null, typeof sent === "string" ? JSON.parse(sent) as Record<string, Record<string, string>> : {});
    session.turns.push(turn);
    this.started.record(turn);
    const script = this.scripts.shift();
    void Promise.resolve().then(() => script?.(turn)).catch((error: unknown) => turn.fail(String(error)));
    return turn;
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await Promise.allSettled(this.closers.map((close) => close()));
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

function routeOf(method: string, sessionId?: string, area?: string, action?: string): Route {
  if (!sessionId) return method === "POST" ? "createSession" : "listSessions";
  if (area === "cancel") return "cancel";
  if (area !== "turns") return "getSession";
  if (action === "subscribe") return "subscribe";
  if (action === "events") return method === "POST" ? "userEvents" : "listEvents";
  return method === "POST" ? "createTurn" : "getTurn";
}

function reply(response: ServerResponse, status: number, body: Json): void {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ pagination: { limit: 25 }, ...body }));
}

function writeEvent(stream: ServerResponse, event: Json): void {
  stream.write(`data: ${JSON.stringify(event)}\n\n`);
}
