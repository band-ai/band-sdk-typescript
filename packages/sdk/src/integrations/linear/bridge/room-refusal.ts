import { hasStatusCode, HTTP_FORBIDDEN, HTTP_NOT_FOUND } from "../../../core/errors";

/** Band refused a request about the room itself, so the room is gone or closed to the agent; `cause` is the client's error. */
export class RoomRefusedError extends Error {
  public constructor(cause: unknown) {
    super("Band refused the room", { cause });
    this.name = "RoomRefusedError";
  }
}

/**
 * Awaits a request whose 403 or 404 can only be about the room.
 *
 * A room Band stopped the agent in is not refused: its `RoomExecutionStoppedError` carries no status.
 */
export async function roomRequest<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (hasStatusCode(error, HTTP_FORBIDDEN) || hasStatusCode(error, HTTP_NOT_FOUND)) {
      throw new RoomRefusedError(error);
    }
    throw error;
  }
}
