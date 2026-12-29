import type { RestApi } from "../../../client/rest/types";
import type { PeerRecord } from "../../../contracts/dtos";
import { UnsupportedFeatureError } from "../../../core/errors";
import type { Logger } from "../../../core/logger";
import { dedupeHandles, normalizeOptionalHandle } from "../handles";
import type { SessionIntent } from "./message";
import { PEER_PAGE_SIZE } from "./participants";

export async function selectRelevantPeerHandles(input: {
  bandRest: RestApi;
  roomId: string;
  intent: SessionIntent;
  hostAgentHandle: string;
  planningAgentHandles?: string[];
  implementationAgentHandles?: string[];
  logger: Logger;
}): Promise<string[]> {
  const configuredHandles = resolveConfiguredSpecialistHandles(input.intent, {
    planningAgentHandles: input.planningAgentHandles,
    implementationAgentHandles: input.implementationAgentHandles,
  }).filter((handle) => handle !== input.hostAgentHandle);
  if (configuredHandles.length > 0) {
    input.logger.info("linear_thenvoi_bridge.peer_prefetch_selected", {
      roomId: input.roomId,
      intent: input.intent,
      handles: configuredHandles,
      source: "configured",
    });
    return configuredHandles;
  }

  if (!input.bandRest.listPeers) {
    return [];
  }

  let peers: PeerRecord[];
  try {
    const response = await input.bandRest.listPeers({
      page: 1,
      pageSize: PEER_PAGE_SIZE,
      notInChat: input.roomId,
    });
    peers = response.data;
  } catch (error) {
    if (error instanceof UnsupportedFeatureError) {
      return [];
    }

    input.logger.warn("linear_thenvoi_bridge.peer_prefetch_failed", {
      roomId: input.roomId,
      intent: input.intent,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }

  const ranked = peers
    .map((peer) => {
      const handle = normalizeOptionalHandle(typeof peer.handle === "string" ? peer.handle : null);
      return {
        handle,
        score: scorePeerForIntent(peer, input.intent),
      };
    })
    .filter((candidate): candidate is { handle: string; score: number } =>
      typeof candidate.handle === "string"
      && candidate.handle.length > 0
      && candidate.handle !== input.hostAgentHandle,
    )
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score);

  const selected = ranked.slice(0, 2).map((candidate) => candidate.handle);
  if (selected.length > 0) {
    input.logger.info("linear_thenvoi_bridge.peer_prefetch_selected", {
      roomId: input.roomId,
      intent: input.intent,
      handles: selected,
      source: "lookup",
    });
  }

  return selected;
}

function resolveConfiguredSpecialistHandles(
  intent: SessionIntent,
  config: { planningAgentHandles?: string[]; implementationAgentHandles?: string[] },
): string[] {
  const handles = intent === "implementation"
    ? config.implementationAgentHandles
    : config.planningAgentHandles;

  if (!handles || handles.length === 0) {
    return [];
  }

  const configured = handles
    .map((value) => normalizeOptionalHandle(value))
    .filter((value): value is string => Boolean(value));

  if (intent === "implementation") {
    return dedupeHandles(configured);
  }

  const ranked = configured
    .map((handle) => ({
      handle,
      score: /\bplanner\b/.test(handle) ? 3 : /\breviewer\b|\bcodex\b/.test(handle) ? 2 : 1,
    }))
    .sort((left, right) => right.score - left.score)
    .slice(0, 2)
    .map((entry) => entry.handle);

  return dedupeHandles(ranked);
}

function scorePeerForIntent(peer: PeerRecord, intent: SessionIntent): number {
  const description = typeof peer.description === "string" ? peer.description : "";
  const haystack = [
    typeof peer.name === "string" ? peer.name : "",
    typeof peer.handle === "string" ? peer.handle : "",
    description,
  ].join(" ").toLowerCase();

  const weightedTerms = intent === "implementation"
    ? [
      { pattern: /\bimplementer\b|\bimplementation\b/, score: 10 },
      { pattern: /\bengineer\b|\bdeveloper\b|\bcoder\b|\bcoding\b/, score: 8 },
      { pattern: /\bbuild\b|\bfrontend\b|\bui\b/, score: 5 },
      { pattern: /\breviewer\b|\breview\b|\bplanner\b|\bplan\b/, score: -4 },
    ]
    : [
      { pattern: /\bplanner\b|\bplanning\b|\bplan\b/, score: 10 },
      { pattern: /\bclaude\b/, score: 8 },
      { pattern: /\breviewer\b|\breview\b|\bcodex\b/, score: 7 },
      { pattern: /\borchestrator\b|\barchitect\b|\bdesign\b|\bscope\b|\bspec\b/, score: 6 },
      { pattern: /\bimplementer\b|\bimplementation\b/, score: -3 },
    ];

  return weightedTerms.reduce((total, term) => (term.pattern.test(haystack) ? total + term.score : total), 0);
}
