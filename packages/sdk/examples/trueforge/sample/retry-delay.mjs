/** How long to wait, in milliseconds, before retrying a request the server answered with a Retry-After header. */
export function retryDelayMs(header) {
  return Number(header) * 1000;
}
