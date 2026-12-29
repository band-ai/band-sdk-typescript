import type { ToolCallingModel } from "../../../src/adapters";

/** A turn budget short enough for a test on real timers to outlive. */
export const SHORT_TURN_TIMEOUT_MS = 20;

/**
 * A provider request that never answers: it stays pending until its signal
 * aborts, then rejects at once. `signal` is the one it was made with.
 */
export function hangUntilAborted(): { readonly signal: AbortSignal | undefined; request(signal?: AbortSignal): Promise<never> } {
  let seen: AbortSignal | undefined;
  return {
    get signal() {
      return seen;
    },
    request(signal) {
      seen = signal;
      return new Promise<never>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("request aborted")), { once: true });
      });
    },
  };
}

/** A model whose first call hangs until aborted and whose every later call answers `reply`. */
export function hangsOnce(reply: string): { readonly model: ToolCallingModel; readonly hung: ReturnType<typeof hangUntilAborted> } {
  const hung = hangUntilAborted();
  let calls = 0;
  const model: ToolCallingModel = {
    complete: (_request, options) => {
      calls += 1;
      return calls === 1 ? hung.request(options?.signal) : Promise.resolve({ text: reply });
    },
  };
  return { model, hung };
}
