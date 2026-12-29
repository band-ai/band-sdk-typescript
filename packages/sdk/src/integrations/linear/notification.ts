import type { AppUserNotificationWebhookPayloadWithNotification } from "@linear/sdk/webhooks";

import type { Logger } from "../../core/logger";
import type { LinearBandBridgeDeps, SessionRoomRecord, SessionRoomStore } from "./types";

/** The notification union carried by AppUserNotificationWebhookPayloadWithNotification. */
type Notification = AppUserNotificationWebhookPayloadWithNotification["notification"];

/** Extract a specific member of the notification union by its __typename discriminant. */
type NotificationByType<T extends NonNullable<Notification["__typename"]>> =
  Extract<Notification, { __typename?: T }>;

const MAX_COMMENT_LENGTH = 4_000;
const MAX_ACTOR_NAME_LENGTH = 100;

/** Strip control characters (newlines, tabs, etc.) that could break the message prefix format. */
function sanitizeInlineText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ").trim();
}

/** Strip non-whitespace control characters; preserve newlines and tabs for Markdown content. */
function sanitizeBodyText(text: string): string {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
}

export interface HandleAppUserNotificationInput {
  payload: AppUserNotificationWebhookPayloadWithNotification;
  deps: LinearBandBridgeDeps;
  logger: Logger;
  /** The Linear app-user id from the webhook envelope; used to skip self-notifications. */
  appUserId?: string;
}

export async function handleAppUserNotification(
  input: HandleAppUserNotificationInput,
): Promise<void> {
  const { payload, deps, logger, appUserId } = input;
  const notification = payload.notification;
  const typename = notification.__typename;

  switch (typename) {
    case "IssueUnassignedFromYouNotificationWebhookPayload":
      await handleIssueUnassigned({
        notification,
        deps,
        logger,
      });
      return;
    case "IssueNewCommentNotificationWebhookPayload":
      await handleIssueNewComment({
        notification,
        deps,
        logger,
        appUserId,
      });
      return;
    case "IssueCommentReactionNotificationWebhookPayload":
    case "IssueEmojiReactionNotificationWebhookPayload":
      logReaction({
        notification,
        logger,
      });
      return;
    default:
      logger.info("linear_thenvoi_bridge.notification_unhandled", {
        notificationType: typename,
      });
  }
}

async function handleIssueUnassigned(input: {
  notification: NotificationByType<"IssueUnassignedFromYouNotificationWebhookPayload">;
  deps: LinearBandBridgeDeps;
  logger: Logger;
}): Promise<void> {
  const { notification, deps, logger } = input;
  const handled = new Set<string>();
  const notices = new Map<string, Promise<unknown>>();
  const failures: unknown[] = [];

  let session = await findOpenSession(deps.store, notification.issueId, handled);
  while (session) {
    handled.add(session.linearSessionId);
    const roomId = session.bandRoomId;
    const notice = notices.get(roomId) ?? postUnassigned(deps.bandRest, roomId, notification);
    notices.set(roomId, notice);
    try {
      // Tell the room before canceling: if that fails the session stays active,
      // so a retried notification can try again.
      await notice;
      await deps.store.markCanceled(session.linearSessionId);
      logger.info("linear_thenvoi_bridge.notification_unassigned_handled", {
        issueId: notification.issueId,
        sessionId: session.linearSessionId,
        roomId,
      });
    } catch (error) {
      failures.push(error);
    }
    session = await findOpenSession(deps.store, notification.issueId, handled);
  }

  if (failures.length > 0) {
    throw failures[0];
  }
  if (handled.size === 0) {
    const latest = await deps.store.getByIssueId(notification.issueId);
    logger.info("linear_thenvoi_bridge.notification_unassigned_no_session", {
      issueId: notification.issueId,
      reason: latest ? `session_status_${latest.status}` : "no_active_session",
    });
  }
}

/**
 * An active or waiting session of the issue not yet `handled`. A store that
 * cannot list sessions offers its latest, which gives way once canceled.
 */
async function findOpenSession(
  store: SessionRoomStore,
  issueId: string,
  handled: ReadonlySet<string>,
): Promise<SessionRoomRecord | undefined> {
  const candidates = store.listActiveSessions
    ? await store.listActiveSessions()
    : [await store.getByIssueId(issueId)];
  return candidates.find((session): session is SessionRoomRecord =>
    session?.linearIssueId === issueId && isOpen(session) && !handled.has(session.linearSessionId));
}

function isOpen(session: SessionRoomRecord): boolean {
  return session.status === "active" || session.status === "waiting";
}

async function postUnassigned(
  bandRest: LinearBandBridgeDeps["bandRest"],
  roomId: string,
  notification: NotificationByType<"IssueUnassignedFromYouNotificationWebhookPayload">,
): Promise<void> {
  await bandRest.createChatEvent(roomId, {
    content:
      "[Linear]: Issue unassigned from agent. Disengage from active work and await reassignment.",
    messageType: "task",
    metadata: {
      linear_notification_type: "issueUnassignedFromYou",
      linear_issue_id: notification.issueId,
      linear_actor_id: notification.actorId ?? null,
      linear_bridge: "band",
    },
  });
}

async function handleIssueNewComment(input: {
  notification: NotificationByType<"IssueNewCommentNotificationWebhookPayload">;
  deps: LinearBandBridgeDeps;
  logger: Logger;
  appUserId?: string;
}): Promise<void> {
  const { notification, deps, logger, appUserId } = input;

  // Skip comments authored by the app user itself to prevent feedback loops
  // (bot comments → notification → forward to room → bot may comment again).
  if (appUserId && notification.actorId === appUserId) {
    logger.info("linear_thenvoi_bridge.notification_comment_self_skipped", {
      issueId: notification.issueId,
      commentId: notification.commentId,
      actorId: notification.actorId,
    });
    return;
  }

  // getByIssueId returns the most recent non-canceled session for this issue
  const existing = await deps.store.getByIssueId(notification.issueId);

  if (!existing || !isOpen(existing)) {
    logger.info("linear_thenvoi_bridge.notification_comment_skipped", {
      issueId: notification.issueId,
      reason: existing ? `session_status_${existing.status}` : "no_active_session",
    });
    return;
  }

  let actorName = sanitizeInlineText(notification.actor?.name ?? "");
  if (actorName.length > MAX_ACTOR_NAME_LENGTH) {
    actorName = actorName.slice(0, MAX_ACTOR_NAME_LENGTH) + "\u2026";
  }
  if (actorName.length === 0) {
    actorName = "Unknown user";
  }
  let commentBody = sanitizeBodyText(notification.comment.body ?? "");
  if (commentBody.length > MAX_COMMENT_LENGTH) {
    commentBody = commentBody.slice(0, MAX_COMMENT_LENGTH) + "\u2026";
  }

  if (!notification.actor?.name) {
    logger.info("linear_thenvoi_bridge.notification_comment_actor_fallback", {
      issueId: notification.issueId,
      commentId: notification.commentId,
      actorId: notification.actorId ?? null,
    });
  }

  await deps.bandRest.createChatEvent(existing.bandRoomId, {
    content: `[Linear Comment from ${actorName}]: ${commentBody}`,
    messageType: "text",
    metadata: {
      linear_notification_type: "issueNewComment",
      linear_issue_id: notification.issueId,
      linear_comment_id: notification.commentId,
      linear_actor_id: notification.actorId ?? null,
      linear_bridge: "band",
    },
  });

  logger.info("linear_thenvoi_bridge.notification_comment_forwarded", {
    issueId: notification.issueId,
    commentId: notification.commentId,
    sessionId: existing.linearSessionId,
    roomId: existing.bandRoomId,
  });
}

function logReaction(input: {
  notification:
    | NotificationByType<"IssueCommentReactionNotificationWebhookPayload">
    | NotificationByType<"IssueEmojiReactionNotificationWebhookPayload">;
  logger: Logger;
}): void {
  const { notification, logger } = input;
  logger.info("linear_thenvoi_bridge.notification_reaction", {
    notificationType: notification.__typename,
    issueId: notification.issueId,
    actorId: notification.actorId ?? null,
    commentId: "commentId" in notification ? notification.commentId : null,
    reactionEmoji: notification.reactionEmoji,
  });
}
