import type { CodexClientLike, CodexRpcEvent } from "../../../../src/adapters/codex/appServerClient";
import type { InitializeParams } from "../../../../src/adapters/codex/appServerProtocol";

export class FakeCodexClient implements CodexClientLike {
  public readonly requestCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  public readonly responses: Array<{ id: number | string; result?: Record<string, unknown>; error?: Record<string, unknown> }> = [];
  public connectCalls = 0;
  public closeCalls = 0;

  private readonly events: CodexRpcEvent[];
  private readonly requestHandler: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  private readonly hangWhenEmpty: boolean;
  public closeNeverSettles = false;

  public constructor(options?: {
    events?: CodexRpcEvent[];
    requestHandler?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
    hangWhenEmpty?: boolean;
  }) {
    this.events = [...(options?.events ?? [])];
    this.requestHandler = options?.requestHandler ?? defaultRequestHandler;
    this.hangWhenEmpty = options?.hangWhenEmpty ?? false;
  }

  public async connect(): Promise<void> {
    this.connectCalls += 1;
  }

  public async initialize(params: InitializeParams): Promise<void> {
    await this.request("initialize", params as unknown as Record<string, unknown>);
    await this.notify("initialized", {});
  }

  public async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
    const safeParams = params ?? {};
    this.requestCalls.push({ method, params: safeParams });
    return await this.requestHandler(method, safeParams) as TResult;
  }

  public async notify(_method: string, _params?: Record<string, unknown>): Promise<void> {}

  public async respond(id: number | string, result: Record<string, unknown>): Promise<void> {
    this.responses.push({ id, result });
  }

  public async respondError(
    id: number | string,
    code: number,
    message: string,
    data?: unknown,
  ): Promise<void> {
    this.responses.push({
      id,
      error: {
        code,
        message,
        ...(data === undefined ? {} : { data }),
      },
    });
  }

  public async recvEvent(): Promise<CodexRpcEvent> {
    const next = this.events.shift();
    if (next) {
      return next;
    }
    if (this.hangWhenEmpty) {
      return new Promise(() => undefined);
    }
    throw new Error("No more fake Codex events available");
  }

  public async close(): Promise<void> {
    this.closeCalls += 1;
    if (this.closeNeverSettles) {
      return new Promise(() => undefined);
    }
  }
}

export function defaultRequestHandler(method: string, params: Record<string, unknown>): unknown {
  if (method === "initialize") {
    return { userAgent: "codex-test" };
  }

  if (method === "thread/start") {
    return {
      thread: { id: "thread-1" },
      model: "gpt-5.3-codex",
      params,
    };
  }

  if (method === "thread/resume") {
    return {
      thread: { id: String(params.threadId ?? "thread-resumed") },
      model: "gpt-5.3-codex",
    };
  }

  if (method === "turn/start") {
    return {
      turn: { id: "turn-1", status: "inProgress", error: null },
    };
  }

  if (method === "model/list") {
    return {
      data: [
        { id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", description: "", hidden: false, isDefault: true },
        { id: "gpt-5.2", displayName: "GPT-5.2", description: "", hidden: false, isDefault: false },
      ],
    };
  }

  if (method === "turn/interrupt") {
    return {};
  }

  throw new Error(`Unexpected fake Codex request: ${method}`);
}

