import type { CodexClientLike, CodexRpcEvent } from "../../../../src/adapters/codex/appServerClient";

export type CodexItem = { type: string; id: string } & Record<string, unknown>;

/** A Codex app-server that runs one turn: it completes `items` in order, answers "Done.", and ends the turn. */
export function codexCompleting(items: readonly CodexItem[]): CodexClientLike {
  const notification = (method: string, params: Record<string, unknown>): CodexRpcEvent => ({ kind: "notification", method, params });
  const events = [
    ...items.map((item) => notification("item/completed", { item })),
    notification("item/completed", { item: { type: "agentMessage", id: "answer", text: "Done." } }),
    notification("turn/completed", { turn: { id: "turn-1", status: "completed", error: null } }),
  ];
  const answers: Record<string, unknown> = {
    "initialize": { userAgent: "codex-test" },
    "thread/start": { thread: { id: "thread-1" }, model: "gpt-5.3-codex" },
    "turn/start": { turn: { id: "turn-1", status: "inProgress", error: null } },
  };
  const request = async <TResult>(method: string): Promise<TResult> => {
    if (!(method in answers)) throw new Error(`Unexpected Codex request: ${method}`);
    return answers[method] as TResult;
  };
  return {
    connect: async () => {},
    initialize: async () => { await request("initialize"); },
    request,
    notify: async () => {},
    respond: async () => {},
    respondError: async () => {},
    recvEvent: async () => {
      const next = events.shift();
      if (!next) throw new Error("Codex has nothing more to say");
      return next;
    },
    close: async () => {},
  };
}
