import type { RestApi } from "../../../client/rest/types";
import { hasStatusCode, HTTP_TOO_MANY_REQUESTS, UnsupportedFeatureError } from "../../../core/errors";
import type { Logger } from "../../../core/logger";
import { stripHandlePrefix } from "../handles";
import { roomRequest } from "./room-refusal";

const MAX_PEER_LOOKUP_PAGES = 25;
export const PEER_PAGE_SIZE = 100;

export async function ensureRoomParticipants(input: {
  bandRest: RestApi;
  roomId: string;
  handles: string[];
  logger: Logger;
}): Promise<void> {
  if (input.handles.length === 0) {
    return;
  }

  let existingParticipants;
  try {
    existingParticipants = await roomRequest(input.bandRest.listChatParticipants(input.roomId));
  } catch (error) {
    if (isRetryableRateLimitError(error)) {
      input.logger.warn("linear_thenvoi_bridge.participant_list_rate_limited", {
        roomId: input.roomId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    throw error;
  }
  const existingHandles = new Set(
    existingParticipants
      .map((participant) => stripHandlePrefix(participant.handle ?? participant.name))
      .filter((value): value is string => value.length > 0),
  );

  const missingHandles = input.handles.filter((handle) => !existingHandles.has(handle));
  if (missingHandles.length === 0) {
    return;
  }

  let peersByHandle: Map<string, string>;
  try {
    peersByHandle = await lookupPeerIdsByHandle(input.bandRest, input.roomId, missingHandles);
  } catch (error) {
    if (error instanceof UnsupportedFeatureError) {
      input.logger.warn("linear_thenvoi_bridge.peer_lookup_unavailable", {
        roomId: input.roomId,
        missingHandles,
        reason: error.message,
      });
      return;
    }

    throw error;
  }

  for (const handle of missingHandles) {
    const participantId = peersByHandle.get(handle);
    if (!participantId) {
      input.logger.warn("linear_thenvoi_bridge.peer_not_found", {
        roomId: input.roomId,
        handle,
      });
      continue;
    }

    try {
      await input.bandRest.addChatParticipant(
        input.roomId,
        {
          participantId,
          role: "member",
        },
      );
    } catch (error) {
      input.logger.warn("linear_thenvoi_bridge.add_participant_failed", {
        roomId: input.roomId,
        handle,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!isRetryableRateLimitError(error)) {
        throw error;
      }
    }
  }
}

async function lookupPeerIdsByHandle(
  bandRest: RestApi,
  roomId: string,
  handles: string[],
): Promise<Map<string, string>> {
  if (!bandRest.listPeers) {
    throw new UnsupportedFeatureError("Peer listing is not available in current REST adapter");
  }

  const targets = new Set(handles);
  const found = new Map<string, string>();

  for (let page = 1; page <= MAX_PEER_LOOKUP_PAGES && found.size < targets.size; page += 1) {
    const response = await bandRest.listPeers({
      page,
      pageSize: PEER_PAGE_SIZE,
      notInChat: roomId,
    });

    for (const peer of response.data) {
      const peerId = peer.id;
      if (typeof peerId !== "string" || peerId.length === 0) {
        continue;
      }

      const handleCandidates = [
        typeof peer.handle === "string" ? stripHandlePrefix(peer.handle) : "",
        typeof peer.name === "string" ? stripHandlePrefix(peer.name) : "",
      ].filter((value): value is string => value.length > 0);

      for (const candidate of handleCandidates) {
        if (!targets.has(candidate)) {
          continue;
        }

        found.set(candidate, peerId);
      }
    }

    if (response.data.length < PEER_PAGE_SIZE) {
      break;
    }
  }

  return found;
}

function isRetryableRateLimitError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "retryable" in error) {
    return (error as { retryable?: boolean }).retryable === true;
  }

  return hasStatusCode(error, HTTP_TOO_MANY_REQUESTS);
}
