import { LinearDocument as L } from "@linear/sdk";

import { resolveLogger, type Logger } from "../../../core/logger";
import type {
  HandleAgentSessionEventInput,
  LinearBandBridgeConfig,
  PendingBootstrapRequest,
  SessionRoomStore,
  SessionRoomRecord,
} from "../types";
import { normalizeOptionalHandle } from "../handles";
import { postThought, postError } from "../activities";
import { sendRecoveryActivityIfStale } from "../stale-session-guard";
import { canceledSince, updateSessionRecord } from "../store";
import { resolveHostAgentHandle } from "./host-handle";
import {
  tryMoveIssueToStarted,
  trySetAgentAsDelegate,
  trySetSessionExternalUrl,
  type AutoStartResult,
} from "./linear-updates";
import {
  buildBridgeMessage,
  detectSessionIntent,
  extractIssueAssigneeField,
  extractIssueDelegateField,
  extractIssueStateField,
  extractIssueTeamId,
  extractIssueTeamKey,
  extractIssueTeamName,
  extractPromptedResponseBody,
} from "./message";
import { selectRelevantPeerHandles } from "./peer-selection";
import { deliverToRoom, resolveRoomRecord, SessionCanceledError, type RoomScope } from "./rooms";
import { createLinearBridgeRuntime, type LinearBridgeRuntime } from "./runtime";

interface NormalizedBridgeConfig {
  roomStrategy: "issue" | "session";
  writebackMode: "final_only" | "activity_stream";
  hostAgentHandle: string | null;
  bandAppBaseUrl: string;
}

const DEFAULT_APP_BASE_URL = "https://app.band.ai";

const SUPPORTED_ACTIONS = new Set(["created", "updated", "canceled", "prompted"]);

// Issue state types eligible for auto-start.
const AUTO_START_ELIGIBLE_TYPES: Set<string> = new Set(["backlog", "unstarted", "triage"]);

export function getAgentSessionEventKey(
  payload: HandleAgentSessionEventInput["payload"],
): string {
  return [
    payload.agentSession.id,
    normalizeAction(payload.action) ?? String(payload.action ?? "unknown"),
    payload.agentSession.updatedAt ?? payload.agentSession.createdAt ?? "",
    typeof payload.webhookTimestamp === "number" ? String(payload.webhookTimestamp) : "",
  ].join(":");
}

export async function handleAgentSessionEvent(
  input: HandleAgentSessionEventInput,
  options?: {
    skipAcknowledgment?: boolean;
    expectedEventKey?: string;
    skipRoomWrite?: boolean;
    runtime?: LinearBridgeRuntime;
  },
): Promise<void> {
  const logger = resolveLogger(input.deps.logger);
  const config = normalizeConfig(input.config);
  const action = normalizeAction(input.payload.action);
  const runtime = options?.runtime ?? createLinearBridgeRuntime();

  if (!action) {
    logger.warn("linear_thenvoi_bridge.ignored_unknown_action", {
      action: input.payload.action,
      sessionId: input.payload.agentSession.id,
    });
    return;
  }

  const sessionId = input.payload.agentSession.id;
  const issueId = input.payload.agentSession.issueId ?? input.payload.agentSession.issue?.id ?? null;
  const eventKey = options?.expectedEventKey ?? getAgentSessionEventKey(input.payload);
  const existingBySession = await input.deps.store.getBySessionId(sessionId);
  if (existingBySession?.lastEventKey === eventKey) {
    logger.info("linear_thenvoi_bridge.duplicate_event_skipped", {
      sessionId,
      issueId,
      action,
      eventKey,
    });
    return;
  }

  if (action === "canceled") {
    await handleCanceledAction({
      deps: input.deps,
      logger,
      sessionId,
      issueId,
      eventKey,
      payloadAction: input.payload.action,
      skipRoomWrite: options?.skipRoomWrite ?? false,
    });
    return;
  }

  if (action === "prompted") {
    await handlePromptedAction({
      deps: input.deps,
      config,
      logger,
      sessionId,
      eventKey,
      payload: input.payload,
      skipRoomWrite: options?.skipRoomWrite ?? false,
    });
    return;
  }

  // If the session already exists and may have gone stale, send a recovery
  // activity before the main update so Linear reactivates the session.
  if (action === "updated" && existingBySession) {
    await sendRecoveryActivityIfStale({
      session: existingBySession,
      linearClient: input.deps.linearClient,
      store: input.deps.store,
      logger,
    });
  }

  // Acknowledge receipt to Linear before room resolution (created only).
  let lastLinearActivityAt: string | null = null;
  if (action === "created" && !options?.skipAcknowledgment) {
    try {
      await postThought(input.deps.linearClient, sessionId, "Received session. Setting up workspace...");
      lastLinearActivityAt = new Date().toISOString();
    } catch (ackError) {
      logger.warn("linear_thenvoi_bridge.acknowledgment_failed", {
        sessionId,
        error: ackError instanceof Error ? ackError.message : String(ackError),
      });
    }
  }

  // Auto-delegate: fire in background, runs concurrently with room resolution (best-effort).
  let delegatePromise: Promise<{ set: boolean; delegateName: string | null }> | undefined;
  if (action === "created" && issueId) {
    const appUserId = input.payload.appUserId;
    if (appUserId) {
      delegatePromise = trySetAgentAsDelegate({
        linearClient: input.deps.linearClient,
        issueId,
        appUserId,
        logger,
      }).catch((delegateError) => {
        logger.warn("linear_thenvoi_bridge.auto_delegate_failed", {
          sessionId,
          issueId,
          appUserId,
          error: delegateError instanceof Error ? delegateError.message : String(delegateError),
        });
        return { set: false, delegateName: null };
      });
    }
  }

  // Auto-start: fire in background, runs concurrently with room resolution (best-effort).
  let autoStartPromise: Promise<AutoStartResult> | undefined;
  if (action === "created" && issueId) {
    const originalStateType = extractIssueStateField(input.payload.agentSession.issue, "type");
    const teamId = extractIssueTeamId(input.payload.agentSession.issue);
    if (teamId && originalStateType && AUTO_START_ELIGIBLE_TYPES.has(originalStateType)) {
      autoStartPromise = tryMoveIssueToStarted({
        linearClient: input.deps.linearClient,
        issueId,
        teamId,
        logger,
      }).catch((autoStartError) => {
        logger.warn("linear_thenvoi_bridge.auto_start_failed", {
          sessionId,
          issueId,
          teamId,
          error: autoStartError instanceof Error ? autoStartError.message : String(autoStartError),
        });
        return { moved: false, stateId: null, stateName: null };
      });
    }
  }

  let roomRecord: SessionRoomRecord | null = null;
  // One link update at a time, so an earlier room's cannot land after a later one's.
  let externalUrlPromise = Promise.resolve();
  const linkRoom = (roomId: string): void => {
    externalUrlPromise = externalUrlPromise.then(() => trySetSessionExternalUrl({
      linearClient: input.deps.linearClient,
      sessionId,
      roomId,
      appBaseUrl: config.bandAppBaseUrl,
      logger,
    })).catch((urlError) => {
      logger.warn("linear_thenvoi_bridge.set_external_url_failed", {
        sessionId,
        roomId,
        error: urlError instanceof Error ? urlError.message : String(urlError),
      });
    });
  };
  try {
    const hostAgentHandle = await resolveHostAgentHandle({
      bandRest: input.deps.bandRest,
      configuredHostHandle: config.hostAgentHandle,
      logger,
      runtime,
    });
    const existingByIssue = config.roomStrategy === "issue" && issueId
      ? await input.deps.store.getByIssueId(issueId)
      : null;
    const roomScope: RoomScope = {
      bandRest: input.deps.bandRest,
      store: input.deps.store,
      roomStrategy: config.roomStrategy,
      sessionId,
      issueId,
      logger,
      runtime,
    };
    roomRecord = await resolveRoomRecord(roomScope, existingBySession);
    if (action === "created") {
      linkRoom(roomRecord.bandRoomId);
    }

    // Intent is computed from the *original* state type (before auto-start) so it reflects
    // why the session was created (e.g. "planning" for backlog issues), not the state we moved it to.
    const sessionIntent = detectSessionIntent({
      issueStateType: extractIssueStateField(input.payload.agentSession.issue, "type"),
      promptContext: input.payload.promptContext,
      commentBody: input.payload.agentSession.comment?.body,
      issueTitle: input.payload.agentSession.issue?.title,
      issueDescription: input.payload.agentSession.issue?.description,
    });
    const suggestedPeerHandles = await selectRelevantPeerHandles({
      bandRest: input.deps.bandRest,
      roomId: roomRecord.bandRoomId,
      intent: sessionIntent,
      hostAgentHandle,
      planningAgentHandles: input.config.planningAgentHandles,
      implementationAgentHandles: input.config.implementationAgentHandles,
      logger,
    });

    // Await auto-delegate before building the message so delegate info is up-to-date.
    // The promise already has a .catch() at creation that converts errors to { set: false, delegateName: null }.
    const delegateResult = await delegatePromise;

    let issueDelegateId = extractIssueDelegateField(input.payload.agentSession.issue, "id");
    let issueDelegateName: string | null =
      extractIssueDelegateField(input.payload.agentSession.issue, "displayName")
      ?? extractIssueDelegateField(input.payload.agentSession.issue, "name");
    if (delegateResult?.set && input.payload.appUserId) {
      issueDelegateId = input.payload.appUserId;
      issueDelegateName = delegateResult.delegateName ?? input.payload.appUserId;
    }

    // Await auto-start before building the message so issue state info is up-to-date.
    // The promise already has a .catch() at creation that converts errors to { moved: false }.
    const autoStartResult = await autoStartPromise;

    let issueStateId = extractIssueStateField(input.payload.agentSession.issue, "id");
    let issueStateName = extractIssueStateField(input.payload.agentSession.issue, "name");
    let resolvedStateType = extractIssueStateField(input.payload.agentSession.issue, "type");
    if (autoStartResult?.moved) {
      if (autoStartResult.stateId) issueStateId = autoStartResult.stateId;
      if (autoStartResult.stateName) issueStateName = autoStartResult.stateName;
      resolvedStateType = "started";
    }

    const message = buildBridgeMessage({
      sessionId,
      issueId,
      issueIdentifier: input.payload.agentSession.issue?.identifier,
      sessionStatus: input.payload.agentSession.status,
      sessionType: input.payload.agentSession.type,
      sessionCreatedAt: input.payload.agentSession.createdAt,
      sessionUpdatedAt: input.payload.agentSession.updatedAt,
      action,
      hostHandle: hostAgentHandle,
      promptContext: input.payload.promptContext,
      issueTitle: input.payload.agentSession.issue?.title,
      issueDescription: input.payload.agentSession.issue?.description,
      issueUrl: input.payload.agentSession.issue?.url,
      issueTeamKey: extractIssueTeamKey(input.payload.agentSession.issue),
      issueTeamName: extractIssueTeamName(input.payload.agentSession.issue),
      issueTeamId: extractIssueTeamId(input.payload.agentSession.issue),
      issueStateId,
      issueStateName,
      issueStateType: resolvedStateType,
      issueAssigneeId: extractIssueAssigneeField(input.payload.agentSession.issue, "id"),
      issueAssigneeName:
        extractIssueAssigneeField(input.payload.agentSession.issue, "displayName")
        ?? extractIssueAssigneeField(input.payload.agentSession.issue, "name"),
      issueDelegateId,
      issueDelegateName,
      commentBody: input.payload.agentSession.comment?.body,
      commentId: input.payload.agentSession.comment?.id,
      sessionIntent,
      suggestedPeerHandles,
      webhookId: input.payload.webhookId,
      webhookTimestamp: input.payload.webhookTimestamp,
      oauthClientId: input.payload.oauthClientId,
      organizationId: input.payload.organizationId,
      appUserId: input.payload.appUserId,
      writebackMode: config.writebackMode,
    });

    const messageMetadata = {
      linear_event_action: action,
      linear_session_id: sessionId,
      linear_issue_id: issueId,
      linear_prompt_context: input.payload.promptContext ?? null,
      linear_writeback_mode: config.writebackMode,
      linear_bridge: "band",
      linear_host_handle: hostAgentHandle,
    };
    const shouldResetRoomSession = Boolean(
      existingByIssue
      && existingByIssue.linearSessionId !== sessionId
      && existingByIssue.bandRoomId === roomRecord.bandRoomId
      && (existingByIssue.status === "completed" || existingByIssue.status === "errored"),
    );

    const authenticatedHostHandle = runtime.authenticatedHostHandleCache.get(input.deps.bandRest) ?? null;
    const canBootstrapDirectly = options?.skipRoomWrite === true
      || authenticatedHostHandle === null
      || authenticatedHostHandle === hostAgentHandle;

    const roomId = await deliverToRoom(roomScope, {
      roomRecord,
      hostAgentHandle,
      task: options?.skipRoomWrite && canBootstrapDirectly
        ? undefined
        : { content: message, messageType: "task", metadata: messageMetadata },
      onRoomReplaced: linkRoom,
      recoveredRoomRetryBaseDelayMs: input.config.recoveredRoomRetryBaseDelayMs,
    });
    if (canBootstrapDirectly) {
      const linearActor = resolveLinearActor(input.payload);
      await enqueueBootstrapRequest(input.deps.store, {
        eventKey,
        linearSessionId: sessionId,
        bandRoomId: roomId,
        expectedContent: message,
        messageType: "task",
        senderId: linearActor.id,
        senderName: linearActor.name,
        metadata: shouldResetRoomSession
          ? {
            ...messageMetadata,
            linear_reset_room_session: true,
          }
          : messageMetadata,
      });
    }

    const now = new Date().toISOString();
    await updateSessionRecord(input.deps.store, roomRecord, {
      status: "active",
      lastEventKey: eventKey,
      lastLinearActivityAt: lastLinearActivityAt ?? roomRecord.lastLinearActivityAt ?? now,
      updatedAt: now,
    });

    // Ensure external URL has been set before returning (already has .catch, won't throw).
    await externalUrlPromise;

    logger.info("linear_thenvoi_bridge.message_forwarded", {
      sessionId,
      issueId,
      roomId,
      action,
    });
  } catch (error) {
    // Ensure background operations have settled before re-throwing
    // (promises already have .catch, so these won't throw).
    await externalUrlPromise;
    await delegatePromise;
    await autoStartPromise;

    if (error instanceof SessionCanceledError) {
      await keepEventKey(input.deps.store, sessionId, eventKey);
      logger.info("linear_thenvoi_bridge.canceled_before_forward", { sessionId, issueId, action });
      return;
    }

    // Report errors back to Linear before re-throwing.
    try {
      await postError(
        input.deps.linearClient,
        sessionId,
        `Bridge error: ${error instanceof Error ? error.message : String(error)}`,
      );
    } catch (reportError) {
      logger.warn("linear_thenvoi_bridge.error_reporting_failed", {
        sessionId,
        error: reportError instanceof Error ? reportError.message : String(reportError),
      });
    }

    const seenRecord = roomRecord ?? existingBySession;
    if (seenRecord) {
      await updateSessionRecord(input.deps.store, seenRecord, {
        status: "errored",
        lastEventKey: eventKey,
        updatedAt: new Date().toISOString(),
      });
    }

    throw error;
  }
}

export async function completeLinearSession(input: {
  linearClient: {
    createAgentActivity: (request: {
      agentSessionId: string;
      content: {
        type: L.AgentActivityType;
        body: string;
      };
    }) => Promise<unknown>;
  };
  agentSessionId: string;
  body: string;
  store?: SessionRoomStore;
  lastEventKey?: string | null;
}): Promise<void> {
  await input.linearClient.createAgentActivity({
    agentSessionId: input.agentSessionId,
    content: {
      type: L.AgentActivityType.Response,
      body: input.body,
    },
  });

  if (!input.store) {
    return;
  }

  const existing = await input.store.getBySessionId(input.agentSessionId);
  if (!existing) {
    return;
  }

  const now = new Date().toISOString();
  await input.store.upsert({
    ...existing,
    status: "completed",
    lastEventKey: input.lastEventKey ?? existing.lastEventKey ?? null,
    lastLinearActivityAt: now,
    updatedAt: now,
  });
}

function normalizeConfig(config: LinearBandBridgeConfig): NormalizedBridgeConfig {
  return {
    roomStrategy: config.roomStrategy ?? "issue",
    writebackMode: config.writebackMode ?? "final_only",
    hostAgentHandle: normalizeOptionalHandle(config.hostAgentHandle),
    bandAppBaseUrl: config.bandAppBaseUrl ?? DEFAULT_APP_BASE_URL,
  };
}

type SupportedAction = "created" | "updated" | "canceled" | "prompted";

function normalizeAction(action: string | null | undefined): SupportedAction | null {
  if (!action) {
    return null;
  }

  const normalized = action.trim().toLowerCase();
  if (!SUPPORTED_ACTIONS.has(normalized)) {
    return null;
  }

  return normalized as SupportedAction;
}

async function handleCanceledAction(input: {
  deps: HandleAgentSessionEventInput["deps"];
  logger: Logger;
  sessionId: string;
  issueId: string | null;
  eventKey: string;
  payloadAction: string;
  skipRoomWrite: boolean;
}): Promise<void> {
  const existing = await input.deps.store.getBySessionId(input.sessionId);
  if (!existing) {
    input.logger.info("linear_thenvoi_bridge.session_canceled_without_room", {
      sessionId: input.sessionId,
      issueId: input.issueId,
      action: input.payloadAction,
    });
    return;
  }

  await input.deps.store.upsert({
    ...existing,
    status: "canceled",
    lastEventKey: input.eventKey,
    updatedAt: new Date().toISOString(),
  });

  if (!input.skipRoomWrite) {
    await input.deps.bandRest.createChatEvent(existing.bandRoomId, {
      content: "[Linear]: Agent session canceled. Stop in-room execution and await new instructions.",
      messageType: "task",
      metadata: {
        linear_event_action: "canceled",
        linear_session_id: input.sessionId,
        linear_issue_id: input.issueId,
        linear_bridge: "band",
      },
    });
  }

  input.logger.info("linear_thenvoi_bridge.session_canceled", {
    sessionId: input.sessionId,
    issueId: input.issueId,
    hadRoom: Boolean(existing),
    action: input.payloadAction,
  });
}

async function handlePromptedAction(input: {
  deps: HandleAgentSessionEventInput["deps"];
  config: NormalizedBridgeConfig;
  logger: Logger;
  sessionId: string;
  eventKey: string;
  payload: HandleAgentSessionEventInput["payload"];
  skipRoomWrite: boolean;
}): Promise<void> {
  const existing = await input.deps.store.getBySessionId(input.sessionId);

  if (!existing) {
    input.logger.warn("linear_thenvoi_bridge.prompted_no_room", {
      sessionId: input.sessionId,
    });
    return;
  }

  const userResponse = extractPromptedResponseBody(input.payload);

  if (!userResponse) {
    input.logger.warn("linear_thenvoi_bridge.prompted_empty_response", {
      sessionId: input.sessionId,
    });
    return;
  }

  // Send a recovery activity if the session may have gone stale while waiting.
  await sendRecoveryActivityIfStale({
    session: existing,
    linearClient: input.deps.linearClient,
    store: input.deps.store,
    logger: input.logger,
  });

  const message = `[Linear User Response]: ${userResponse}`;
  const metadata = {
    linear_event_action: "prompted",
    linear_session_id: input.sessionId,
    linear_bridge: "band",
  };

  const canBootstrapDirectly = input.config.hostAgentHandle !== null
    ? true
    : Boolean(normalizeOptionalHandle((await input.deps.bandRest.getAgentMe()).handle));
  if (canceledSince(existing, await input.deps.store.getBySessionId(input.sessionId))) {
    await keepEventKey(input.deps.store, input.sessionId, input.eventKey);
    input.logger.info("linear_thenvoi_bridge.canceled_before_forward", { sessionId: input.sessionId, action: "prompted" });
    return;
  }
  if (!input.skipRoomWrite || !canBootstrapDirectly) {
    await input.deps.bandRest.createChatEvent(existing.bandRoomId, {
      content: message,
      messageType: "text",
      metadata,
    });
  }
  if (canBootstrapDirectly) {
    const linearActor = resolveLinearActor(input.payload);
    await enqueueBootstrapRequest(input.deps.store, {
      eventKey: input.eventKey,
      linearSessionId: input.sessionId,
      bandRoomId: existing.bandRoomId,
      expectedContent: message,
      messageType: "text",
      senderId: linearActor.id,
      senderName: linearActor.name,
      metadata,
    });
  }

  await updateSessionRecord(input.deps.store, existing, {
    status: "waiting",
    lastEventKey: input.eventKey,
    updatedAt: new Date().toISOString(),
  });

  input.logger.info("linear_thenvoi_bridge.prompted_forwarded", {
    sessionId: input.sessionId,
    roomId: existing.bandRoomId,
  });
}

async function enqueueBootstrapRequest(
  store: SessionRoomStore,
  request: Pick<
    PendingBootstrapRequest,
    | "eventKey"
    | "linearSessionId"
    | "bandRoomId"
    | "expectedContent"
    | "messageType"
    | "senderId"
    | "senderName"
    | "metadata"
  >,
): Promise<void> {
  const now = new Date();
  await store.enqueueBootstrapRequest({
    ...request,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
  });
}

function resolveLinearActor(payload: HandleAgentSessionEventInput["payload"]): {
  id: string | null;
  name: string;
} {
  const creator = payload.agentSession.creator;
  const creatorName = typeof creator?.name === "string" ? creator.name.trim() : "";
  const creatorId = typeof creator?.id === "string" ? creator.id.trim() : "";
  if (creatorName.length > 0) {
    return {
      id: creatorId.length > 0 ? creatorId : payload.agentSession.creatorId ?? payload.appUserId ?? null,
      name: creatorName,
    };
  }

  return {
    id: payload.agentSession.creatorId ?? payload.appUserId ?? null,
    name: "Linear User",
  };
}

/** Records an event the session's cancellation stopped, or its redelivery would reactivate the session. */
async function keepEventKey(store: SessionRoomStore, sessionId: string, eventKey: string): Promise<void> {
  const current = await store.getBySessionId(sessionId);
  if (current) {
    await store.upsert({ ...current, lastEventKey: eventKey, updatedAt: new Date().toISOString() });
  }
}
