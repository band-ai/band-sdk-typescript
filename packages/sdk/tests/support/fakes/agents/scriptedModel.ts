import { createServer, type Server, type ServerResponse } from "node:http";
import { json } from "node:stream/consumers";

import { RecordLog } from "../../utils/recordLog";
import { listenOnLoopback } from "../../utils/loopback";

export interface ModelMessage {
  readonly role: string;
  readonly content?: unknown;
}

export interface ModelRequest {
  readonly messages: readonly ModelMessage[];
  /** The names of the tools the agent offered. */
  readonly tools: readonly string[];
}

interface ChatRequest {
  messages?: ModelMessage[];
  tools?: Array<{ function: { name: string } }>;
}

/** What the model does next: call one tool, or say something and end its turn. */
export type ModelStep = { call: string; args: Record<string, unknown> } | { say: string };
export type ModelScript = (request: ModelRequest, step: number) => ModelStep | Promise<ModelStep>;

/**
 * An OpenAI-compatible chat model on a local port that streams what a script
 * decides, for a real agent server to run its real loop on. A script is picked
 * by a word in the newest user message, and `step` counts the tool results since.
 */
export class ScriptedModel implements AsyncDisposable {
  public readonly requests = new RecordLog<ModelRequest>();
  private readonly scripts = new Map<string, ModelScript>();
  private calls = 0;

  private readonly server: Server = createServer((request, response) => void json(request).then((body) => this.answer(body as ChatRequest, response)));
  public port = 0;

  public static async start(): Promise<ScriptedModel> {
    const model = new ScriptedModel();
    model.port = Number(new URL(await listenOnLoopback(model.server)).port);
    return model;
  }

  /** Runs `script` for every turn whose newest user message contains `word`. */
  public on(word: string, script: ModelScript): void {
    this.scripts.set(word, script);
  }

  private async answer(body: ChatRequest, response: ServerResponse): Promise<void> {
    const request: ModelRequest = { messages: body.messages ?? [], tools: (body.tools ?? []).map((tool) => tool.function.name) };
    this.requests.record(request);
    const newest = request.messages.map(({ role }) => role).lastIndexOf("user");
    const said = textOf(request.messages[newest]);
    const step = request.messages.slice(newest + 1).filter(({ role }) => role === "tool").length;
    const script = [...this.scripts].find(([word]) => said.includes(word))?.[1];
    const next = script ? await script(request, step) : { say: `No script for: ${said}` };
    if (response.destroyed) return;

    const delta = "say" in next
      ? { role: "assistant", content: next.say }
      : { role: "assistant", tool_calls: [{ index: 0, id: `call_${++this.calls}`, type: "function", function: { name: next.call, arguments: JSON.stringify(next.args) } }] };
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (choice: object) => response.write(`data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, ...choice }] })}\n\n`);
    send({ delta, finish_reason: null });
    send({ delta: {}, finish_reason: "say" in next ? "stop" : "tool_calls" });
    response.end("data: [DONE]\n\n");
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

export function textOf(message: ModelMessage | undefined): string {
  const { content } = message ?? {};
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part: { text?: string }) => part.text ?? "").join("") : "";
}
