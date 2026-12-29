import type { RestApi } from "../../../client/rest/types";
import { hasStatusCode, HTTP_TOO_MANY_REQUESTS } from "../../../core/errors";
import type { Logger } from "../../../core/logger";
import { canceledSince, isOpenSession, listOpenSessions, updateSessionRecord } from "../store";
import type { RoomStrategy, SessionRoomRecord, SessionRoomStore } from "../types";
import { ensureRoomParticipants } from "./participants";
import { RoomRefusedError, roomRequest } from "./room-refusal";
import type { LinearBridgeRuntime } from "./runtime";

const RECOVERED_ROOM_EVENT_RETRY_LIMIT = 2;
const RECOVERED_ROOM_EVENT_RETRY_BASE_DELAY_MS = 1_000;

/** The session was canceled while its event was being handled. */
export class SessionCanceledError extends Error {
  public constructor(sessionId: string) {
    super(`Linear session ${sessionId} was canceled`);
    this.name = "SessionCanceledError";
  }
}

export interface RoomScope {
  bandRest: RestApi;
  store: SessionRoomStore;
  roomStrategy: RoomStrategy;
  sessionId: string;
  issueId: string | null;
  logger: Logger;
  runtime: LinearBridgeRuntime;
}

/** The session's room, for an event that arrived when its record was `seen`. */
export async function resolveRoomRecord(scope: RoomScope, seen: SessionRoomRecord | null): Promise<SessionRoomRecord> {
  return await inRoomLock(scope, () => findOrCreateRoomRecord(scope, seen));
}

/**
 * Assigns rooms one at a time per issue, so a later session finds the room an
 * earlier one created or replaced, and still stores its own record.
 */
async function inRoomLock(scope: RoomScope, assign: () => Promise<SessionRoomRecord>): Promise<SessionRoomRecord> {
  const lockScope = scope.roomStrategy === "issue" && scope.issueId
    ? `issue:${scope.issueId}`
    : `session:${scope.sessionId}`;
  const { roomResolutionLocks } = scope.runtime;
  const previous = roomResolutionLocks.get(lockScope);
  const assignment = (async () => {
    await previous?.catch(() => undefined);
    return await assign();
  })();
  roomResolutionLocks.set(lockScope, assignment);
  try {
    return await assignment;
  } finally {
    if (roomResolutionLocks.get(lockScope) === assignment) {
      roomResolutionLocks.delete(lockScope);
    }
  }
}

/** The room the issue's latest session uses, when sessions share one. */
async function findIssueRoom(scope: RoomScope): Promise<string | null> {
  if (scope.roomStrategy !== "issue" || !scope.issueId) {
    return null;
  }
  const latest = await scope.store.getByIssueId(scope.issueId);
  return latest && latest.status !== "canceled" ? latest.bandRoomId : null;
}

/** A room other than the refused one that the issue's sessions use; the open ones count first, since the latest can be the refused session itself. */
async function findOtherIssueRoom(scope: RoomScope, refusedRoomId: string): Promise<string | null> {
  const openRooms = scope.roomStrategy === "issue" && scope.issueId
    ? (await listOpenSessions(scope.store, scope.issueId)).map((session) => session.bandRoomId)
    : [];
  return [...openRooms, await findIssueRoom(scope)].find((roomId) => roomId !== refusedRoomId) ?? null;
}

/** The session's stored record, unless it was canceled after `seen` was read. */
async function readUncanceled(scope: RoomScope, seen: SessionRoomRecord | null): Promise<SessionRoomRecord | null> {
  const current = await scope.store.getBySessionId(scope.sessionId);
  if (canceledSince(seen, current)) {
    throw new SessionCanceledError(scope.sessionId);
  }
  return current;
}

async function findOrCreateRoomRecord(input: RoomScope, seen: SessionRoomRecord | null): Promise<SessionRoomRecord> {
  const existingBySession = await readUncanceled(input, seen);
  if (existingBySession && isOpenSession(existingBySession)) {
    return existingBySession;
  }
  if (existingBySession && existingBySession.status !== "canceled") {
    // Open again from here on, so a cancellation meanwhile finds it.
    const reopened: SessionRoomRecord = { ...existingBySession, status: "active", updatedAt: new Date().toISOString() };
    await input.store.upsert(reopened);
    return reopened;
  }

  const issueRoomId = await findIssueRoom(input);
  if (issueRoomId) {
    const now = new Date().toISOString();
    const linkedRecord: SessionRoomRecord = {
      linearSessionId: input.sessionId,
      linearIssueId: input.issueId,
      bandRoomId: issueRoomId,
      status: "active",
      lastEventKey: existingBySession?.lastEventKey ?? null,
      createdAt: existingBySession?.createdAt ?? now,
      updatedAt: now,
    };

    await input.store.upsert(linkedRecord);
    return linkedRecord;
  }

  const now = new Date().toISOString();
  // Band validates `chat.task_id` as a Band task UUID. Linear issue/session IDs
  // are external identifiers, so this bridge must omit `task_id` unless it has a real
  // Band task to associate with the room.
  const created = await input.bandRest.createChat();
  const createdRecord: SessionRoomRecord = {
    linearSessionId: input.sessionId,
    linearIssueId: input.issueId,
    bandRoomId: created.id,
    status: "active",
    lastEventKey: null,
    createdAt: now,
    updatedAt: now,
  };

  await input.store.upsert(createdRecord);

  input.logger.info("linear_thenvoi_bridge.room_created", {
    sessionId: input.sessionId,
    issueId: input.issueId,
    roomId: created.id,
    roomStrategy: input.roomStrategy,
  });

  return createdRecord;
}

interface RoomDelivery {
  roomRecord: SessionRoomRecord;
  hostAgentHandle: string;
  /** Absent when the embedded agent is handed the task directly. */
  task?: { content: string; messageType: string; metadata: Record<string, unknown> };
}

/**
 * Brings the host agent into the session's room and posts the task there,
 * moving once to another room if Band refuses this one. Returns the room used.
 */
export async function deliverToRoom(
  scope: RoomScope,
  delivery: RoomDelivery & {
    onRoomReplaced: (roomId: string) => void;
    recoveredRoomRetryBaseDelayMs?: number;
  },
): Promise<string> {
  const { roomRecord } = delivery;
  try {
    await attemptDelivery(scope, delivery);
    return roomRecord.bandRoomId;
  } catch (error) {
    if (!(error instanceof RoomRefusedError)) {
      throw error;
    }
    scope.logger.warn("linear_thenvoi_bridge.room_forward_recovering_with_fresh_room", {
      sessionId: scope.sessionId,
      issueId: scope.issueId,
      previousRoomId: roomRecord.bandRoomId,
      error: errorMessage(error.cause),
    });
  }

  const replaced = await inRoomLock(scope, () => replaceRefusedRoom(scope, roomRecord));
  delivery.onRoomReplaced(replaced.bandRoomId);
  await deliverToReplacedRoom(
    scope,
    { ...delivery, roomRecord: replaced },
    delivery.recoveredRoomRetryBaseDelayMs ?? RECOVERED_ROOM_EVENT_RETRY_BASE_DELAY_MS,
  );
  return replaced.bandRoomId;
}

async function attemptDelivery(scope: RoomScope, { roomRecord, hostAgentHandle, task }: RoomDelivery): Promise<void> {
  await ensureRoomParticipants({
    bandRest: scope.bandRest,
    roomId: roomRecord.bandRoomId,
    handles: [hostAgentHandle],
    logger: scope.logger,
  });
  await readUncanceled(scope, roomRecord);
  if (task) {
    await roomRequest(scope.bandRest.createChatEvent(roomRecord.bandRoomId, task));
  }
}

/** Moves the session out of the room Band refused, into the one another session of the issue already moved to, or a new one. */
async function replaceRefusedRoom(scope: RoomScope, refused: SessionRoomRecord): Promise<SessionRoomRecord> {
  await readUncanceled(scope, refused);
  const bandRoomId = await findOtherIssueRoom(scope, refused.bandRoomId)
    ?? (await scope.bandRest.createChat()).id;
  await updateSessionRecord(scope.store, refused, {
    bandRoomId,
    status: "active",
    updatedAt: new Date().toISOString(),
  });
  scope.logger.info("linear_thenvoi_bridge.room_recreated", {
    sessionId: scope.sessionId,
    issueId: scope.issueId,
    roomId: bandRoomId,
  });
  // Still the uncanceled record: a cancellation meanwhile has to stop the delivery.
  return { ...refused, bandRoomId };
}

/** Retries, since a new room can refuse the agent until its access has propagated. */
async function deliverToReplacedRoom(scope: RoomScope, delivery: RoomDelivery, retryBaseDelayMs: number): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await attemptDelivery(scope, delivery);
    } catch (error) {
      const refused = error instanceof RoomRefusedError;
      const failure = refused ? error.cause : error;
      if (!(refused || hasStatusCode(error, HTTP_TOO_MANY_REQUESTS)) || attempt > RECOVERED_ROOM_EVENT_RETRY_LIMIT) {
        throw failure;
      }

      const delayMs = retryBaseDelayMs * attempt;
      scope.logger.warn("linear_thenvoi_bridge.room_recreated_retrying", {
        sessionId: scope.sessionId,
        issueId: scope.issueId,
        roomId: delivery.roomRecord.bandRoomId,
        attempt,
        delayMs,
        error: errorMessage(failure),
      });
      await sleep(delayMs);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
