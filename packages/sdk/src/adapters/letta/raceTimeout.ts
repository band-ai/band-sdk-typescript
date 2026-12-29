/**
 * Runs one Letta API call under a deadline and the room's abort signal. The
 * call receives a signal that fires on either, so the request itself is cancelled.
 */
export function raceTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (parentSignal?.aborted) {
    return Promise.reject(new Error("Operation aborted"));
  }

  // Derived controller: aborted by either the parent signal or the timeout.
  // Because the derived signal is passed into the API call, the underlying
  // HTTP request is actually cancelled on timeout — no dangling promise.
  const controller = new AbortController();
  const { signal } = controller;

  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Allow the Node.js process to exit even if the timer is still pending.
  if (typeof timer === "object" && "unref" in timer) {
    timer.unref();
  }

  const cleanup = () => {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  };

  // Guard against the abort listener and the fn() settlement racing:
  // without this flag, if the signal fires between fn()'s rejection and
  // the removeEventListener call, both paths would call reject().
  let settled = false;

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        parentSignal?.aborted
          ? new Error("Operation aborted")
          : new Error(message),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });

    fn(signal).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
