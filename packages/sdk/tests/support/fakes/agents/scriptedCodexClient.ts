import type { CodexClientLike, CodexRpcEvent } from "../../../../src/adapters/codex/appServerClient";
import type { InitializeParams } from "../../../../src/adapters/codex/appServerProtocol";

export const THREAD = "thread-1";
export const TURN = "turn-1";

type Reply = { id: number | string; result?: Record<string, unknown>; error?: { code: number; message: string } };

/** An app-server that answers the handshake and plays one turn's events. */
export class ScriptedCodexClient implements CodexClientLike {
  public readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  public readonly replies: Reply[] = [];
  private readonly events: CodexRpcEvent[];

  public constructor(events: CodexRpcEvent[] = [], private readonly modelList: unknown = { data: [] }) {
    this.events = [...events];
  }

  public async connect(): Promise<void> {}

  public async initialize(_params: InitializeParams): Promise<void> {}

  public async request<TResult>(method: string, params: Record<string, unknown> = {}): Promise<TResult> {
    this.requests.push({ method, params });
    const answers: Record<string, unknown> = {
      "thread/start": { thread: { id: THREAD }, model: "gpt-5.3-codex" },
      "turn/start": { turn: { id: TURN, status: "inProgress", error: null } },
      "model/list": this.modelList,
    };
    if (!(method in answers)) throw new Error(`the scripted Codex client has no answer for ${method}`);
    return answers[method] as TResult;
  }

  public async notify(): Promise<void> {}

  public async respond(id: number | string, result: Record<string, unknown>): Promise<void> {
    this.replies.push({ id, result });
  }

  public async respondError(id: number | string, code: number, message: string): Promise<void> {
    this.replies.push({ id, error: { code, message } });
  }

  public async recvEvent(): Promise<CodexRpcEvent> {
    const next = this.events.shift();
    if (!next) throw new Error("the scripted Codex turn has no more events");
    return next;
  }

  public async close(): Promise<void> {}

  public params(method: string): Record<string, unknown> | undefined {
    return this.requests.find((request) => request.method === method)?.params;
  }
}

export const TURN_COMPLETED: CodexRpcEvent = {
  kind: "notification",
  method: "turn/completed",
  params: { turn: { id: TURN, status: "completed", error: null } },
};

export function serverRequest(id: number, method: string, params: Record<string, unknown> = {}): CodexRpcEvent {
  return { kind: "request", id, method, params: { threadId: THREAD, turnId: TURN, ...params } };
}

/** A dynamic tool call the model makes inside the scripted turn. */
export function toolCall(id: number, tool: string): CodexRpcEvent {
  return serverRequest(id, "item/tool/call", { callId: `call-${id}`, tool, arguments: { q: "x" } });
}
