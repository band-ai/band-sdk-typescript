import type { Logger } from "../../../core/logger";
import { withoutTrailingSlashes } from "../../../core/trailingSlashes";
import type { HandleAgentSessionEventInput } from "../types";

export async function trySetSessionExternalUrl(input: {
  linearClient: HandleAgentSessionEventInput["deps"]["linearClient"];
  sessionId: string;
  roomId: string;
  appBaseUrl: string;
  logger: Logger;
}): Promise<void> {
  if (typeof input.linearClient.agentSessionUpdateExternalUrl !== "function") {
    input.logger.info("linear_thenvoi_bridge.set_external_url_skipped_no_api", {
      sessionId: input.sessionId,
    });
    return;
  }

  const base = withoutTrailingSlashes(input.appBaseUrl);
  const roomUrl = `${base}/rooms/${input.roomId}`;
  await input.linearClient.agentSessionUpdateExternalUrl(input.sessionId, {
    externalUrls: [{ label: "View in Band", url: roomUrl }],
  });

  input.logger.info("linear_thenvoi_bridge.external_url_set", {
    sessionId: input.sessionId,
    roomId: input.roomId,
    url: roomUrl,
  });
}

export async function trySetAgentAsDelegate(input: {
  linearClient: HandleAgentSessionEventInput["deps"]["linearClient"];
  issueId: string;
  appUserId: string;
  logger: Logger;
}): Promise<{ set: boolean; delegateName: string | null }> {
  const issue = await input.linearClient.issue(input.issueId);
  const existingDelegateId = issue.delegateId;
  if (existingDelegateId) {
    input.logger.info("linear_thenvoi_bridge.delegate_already_set", {
      issueId: input.issueId,
      existingDelegateId,
    });
    return { set: false, delegateName: null };
  }

  await input.linearClient.updateIssue(input.issueId, {
    delegateId: input.appUserId,
  });

  // Re-fetch the issue to get the delegate's display name for the bridge message.
  let delegateName: string | null = null;
  try {
    const updated = await input.linearClient.issue(input.issueId);
    const delegate = await updated.delegate;
    delegateName = delegate?.displayName ?? delegate?.name ?? null;
  } catch {
    // Best-effort: if re-fetch fails, the caller falls back to appUserId.
  }

  input.logger.info("linear_thenvoi_bridge.delegate_set", {
    issueId: input.issueId,
    delegateId: input.appUserId,
  });
  return { set: true, delegateName };
}

export interface AutoStartResult {
  moved: boolean;
  stateId: string | null;
  stateName: string | null;
}

export async function tryMoveIssueToStarted(input: {
  linearClient: HandleAgentSessionEventInput["deps"]["linearClient"];
  issueId: string;
  teamId: string;
  logger: Logger;
}): Promise<AutoStartResult> {
  const response = await input.linearClient.workflowStates({
    filter: {
      team: { id: { eq: input.teamId } },
      type: { eq: "started" },
    },
  });

  const nodes = Array.isArray(response.nodes) ? response.nodes : [];

  // Linear paginates at 50 nodes by default — safe for workflow states (teams rarely exceed this).
  const startedStates = [...nodes].sort((a, b) => a.position - b.position);

  const targetState = startedStates[0];
  if (!targetState?.id) {
    input.logger.info("linear_thenvoi_bridge.auto_start_no_started_state", {
      issueId: input.issueId,
      teamId: input.teamId,
    });
    return { moved: false, stateId: null, stateName: null };
  }

  await input.linearClient.updateIssue(input.issueId, {
    stateId: targetState.id,
  });

  input.logger.info("linear_thenvoi_bridge.auto_start_moved", {
    issueId: input.issueId,
    stateId: targetState.id,
    stateName: targetState.name ?? null,
  });

  return {
    moved: true,
    stateId: targetState.id,
    stateName: targetState.name ?? null,
  };
}
