import { HTTP_BAD_REQUEST, HTTP_REQUEST_TIMEOUT, HTTP_SERVER_ERROR, statusCodeOf } from "../../core/errors";

/** Turn creation and cancellation act, so a lost response is looked into rather than sent again. */
export const SINGLE_ATTEMPT = { maxRetries: 0 } as const;

/** Whether TrueForge answered and refused, so the request had no effect; a server error, a timeout or silence says nothing. */
export function isRefusal(error: unknown): boolean {
  const status = statusCodeOf(error);
  return status !== undefined && status >= HTTP_BAD_REQUEST && status < HTTP_SERVER_ERROR && status !== HTTP_REQUEST_TIMEOUT;
}
