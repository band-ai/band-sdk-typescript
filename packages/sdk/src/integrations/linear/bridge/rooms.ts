import type { RestApi } from "../../../client/rest/types";
import type { Logger } from "../../../core/logger";
import type { HandleAgentSessionEventInput, SessionRoomRecord, SessionRoomStore } from "../types";
import { ensureRoomParticipants } from "./participants";
import type { LinearBridgeRuntime } from "./runtime";

const RECOVERED_ROOM_EVENT_RETRY_LIMIT = 2;
const RECOVERED_ROOM_EVENT_RETRY_BASE_DELAY_MS = 1_000;

export async function resolveRoomRecord(input: {
  bandRest: RestApi;
  store: HandleAgentSessionEventInput["deps"]["store"];
  roomStrategy: "issue" | "session";
  sessionId: string;
  issueId: string | null;
  logger: Logger;
  runtime: LinearBridgeRuntime;
}): Promise<SessionRoomRecord> {
  // Keep a single in-flight room lookup when multiple sessions target one issue.
  const lockScope = input.roomStrategy === "issue" && input.issueId
    ? `issue:${input.issueId}`
    : `session:${input.sessionId}`;
  const existing = input.runtime.roomResolutionLocks.get(lockScope);
  if (existing) {
    return existing;
  }

  const promise = resolveRoomRecordImpl(input);
  input.runtime.roomResolutionLocks.set(lockScope, promise);
  try {
    return await promise;
  } finally {
    input.runtime.roomResolutionLocks.delete(lockScope);
  }
}

async function resolveRoomRecordImpl(input: {
  bandRest: RestApi;
  store: HandleAgentSessionEventInput["deps"]["store"];
  roomStrategy: "issue" | "session";
  sessionId: string;
  issueId: string | null;
  logger: Logger;
}): Promise<SessionRoomRecord> {
  const existingBySession = await input.store.getBySessionId(input.sessionId);
  if (existingBySession && existingBySession.status !== "canceled") {
    return existingBySession;
  }

  if (input.roomStrategy === "issue" && input.issueId) {
    const existingByIssue = await input.store.getByIssueId(input.issueId);
    if (existingByIssue && existingByIssue.status !== "canceled") {
      const now = new Date().toISOString();
      const linkedRecord: SessionRoomRecord = {
        linearSessionId: input.sessionId,
        linearIssueId: input.issueId,
        bandRoomId: existingByIssue.bandRoomId,
        status: "active",
        lastEventKey: existingBySession?.lastEventKey ?? null,
        createdAt: existingBySession?.createdAt ?? now,
        updatedAt: now,
      };

      await input.store.upsert(linkedRecord);
      return linkedRecord;
    }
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

export async function forwardBridgeMessage(input: {
  bandRest: RestApi;
  store: SessionRoomStore;
  logger: Logger;
  roomRecord: SessionRoomRecord;
  hostAgentHandle: string;
  sessionId: string;
  issueId: string | null;
  message: string;
  messageType: string;
  metadata: Record<string, unknown>;
  recoveredRoomRetryBaseDelayMs?: number;
}): Promise<SessionRoomRecord> {
  try {
    await input.bandRest.createChatEvent(input.roomRecord.bandRoomId, {
      content: input.message,
      messageType: input.messageType,
      metadata: input.metadata,
    });
    return input.roomRecord;
  } catch (error) {
    if (!isRecoverableRoomAccessError(error)) {
      throw error;
    }

    input.logger.warn("linear_thenvoi_bridge.room_forward_recovering_with_fresh_room", {
      sessionId: input.sessionId,
      issueId: input.issueId,
      previousRoomId: input.roomRecord.bandRoomId,
      error: error instanceof Error ? error.message : String(error),
    });

    const recoveredRoom = await createFreshRoomRecord({
      bandRest: input.bandRest,
      store: input.store,
      sessionId: input.sessionId,
      issueId: input.issueId,
      logger: input.logger,
    });

    await ensureRoomParticipants({
      bandRest: input.bandRest,
      roomId: recoveredRoom.bandRoomId,
      handles: [input.hostAgentHandle],
      logger: input.logger,
    });

    let attempt = 0;
    while (true) {
      try {
        await input.bandRest.createChatEvent(recoveredRoom.bandRoomId, {
          content: input.message,
          messageType: input.messageType,
          metadata: input.metadata,
        });
        return recoveredRoom;
      } catch (recoveredError) {
        if (!isRetryableRecoveredRoomEventError(recoveredError) || attempt >= RECOVERED_ROOM_EVENT_RETRY_LIMIT) {
          throw recoveredError;
        }

        attempt += 1;
        const retryBaseDelayMs = input.recoveredRoomRetryBaseDelayMs ?? RECOVERED_ROOM_EVENT_RETRY_BASE_DELAY_MS;
        const delayMs = retryBaseDelayMs * attempt;
        input.logger.warn("linear_thenvoi_bridge.room_recreated_retrying", {
          sessionId: input.sessionId,
          issueId: input.issueId,
          roomId: recoveredRoom.bandRoomId,
          attempt,
          delayMs,
          error: recoveredError instanceof Error ? recoveredError.message : String(recoveredError),
        });
        await sleep(delayMs);
      }
    }
  }
}

async function createFreshRoomRecord(input: {
  bandRest: RestApi;
  store: SessionRoomStore;
  sessionId: string;
  issueId: string | null;
  logger: Logger;
}): Promise<SessionRoomRecord> {
  const now = new Date().toISOString();
  const created = await input.bandRest.createChat();
  const record: SessionRoomRecord = {
    linearSessionId: input.sessionId,
    linearIssueId: input.issueId,
    bandRoomId: created.id,
    status: "active",
    lastEventKey: null,
    createdAt: now,
    updatedAt: now,
  };

  await input.store.upsert(record);
  input.logger.info("linear_thenvoi_bridge.room_recreated", {
    sessionId: input.sessionId,
    issueId: input.issueId,
    roomId: created.id,
  });
  return record;
}

function isRecoverableRoomAccessError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return /\/api\/v1\/agent\/chats\/.+\/events failed \((403|404)/.test(error.message);
}

function isRetryableRecoveredRoomEventError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return /\/api\/v1\/agent\/chats\/.+\/events failed \((403|404|429)/.test(error.message);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
