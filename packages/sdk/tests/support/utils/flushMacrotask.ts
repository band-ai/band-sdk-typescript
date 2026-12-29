/** Yields one macrotask, letting queued microtask callbacks run first. */
export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
