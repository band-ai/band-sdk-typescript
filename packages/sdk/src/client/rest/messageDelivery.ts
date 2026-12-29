import * as core from "@band-ai/band-sdk-core";

import { asOptionalRecord } from "../../core/coercion";
import { DeliveryUnknownError } from "../../core/deliveryFailedError";
import { RoomExecutionStoppedError, UnsupportedFeatureError, ValidationError, statusCodeOf } from "../../core/errors";
import type { ChatMessagingRestApi } from "./types";

interface OutboundSendEvidence {
  prior_unknown?: boolean;
  not_dispatched?: boolean;
  status?: number;
  acknowledged?: boolean;
  reported_success?: boolean;
  request_key?: string;
  response_key?: string;
  replayed?: string;
}

type OutboundSendOutcome = "confirmed" | "confirmed_keyed" | "confirmed_replay" | "refused" | "unknown";

// Keep the 7.0.1 consumer viable during the binding rollout. Both fallbacks
// implement the same conservative contract until the newer core is required.
const outboundCore = core as typeof core & {
  classifyOutboundSend?: (evidence: OutboundSendEvidence) => OutboundSendOutcome;
  isOutboundSendKey?: (key: string) => boolean;
};

const CANONICAL_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 405, 413, 415, 422]);

function isOutboundSendKey(key: string): boolean {
  if (typeof key !== "string") return false;
  return outboundCore.isOutboundSendKey?.(key) ?? (key.length === 36 && CANONICAL_V4.test(key));
}

export function outboundSendOutcome(evidence: OutboundSendEvidence): OutboundSendOutcome {
  if (outboundCore.classifyOutboundSend) return outboundCore.classifyOutboundSend(evidence);
  const { acknowledged, reported_success, status, prior_unknown, not_dispatched, request_key, response_key, replayed } = evidence;
  if (not_dispatched) return prior_unknown || status !== undefined || acknowledged || reported_success ? "unknown" : "refused";
  if (status === 200 && request_key === undefined && acknowledged) return prior_unknown ? "unknown" : "confirmed";
  if (status === 201 && acknowledged) {
    if (request_key === undefined || (response_key === undefined && replayed === undefined)) {
      return prior_unknown ? "unknown" : "confirmed";
    }
    if (request_key === response_key && isOutboundSendKey(request_key)) {
      if (replayed === "true") return "confirmed_replay";
      if (replayed === "false" && !prior_unknown) return "confirmed_keyed";
    }
    return "unknown";
  }
  if (!prior_unknown && !reported_success && !acknowledged && status !== undefined && REFUSAL_STATUSES.has(status)) return "refused";
  return "unknown";
}

export const IDEMPOTENCY_KEY = "Idempotency-Key";
export const IDEMPOTENCY_REPLAYED = "Idempotency-Replayed";

/** A recovered uncertain intent is retained without dispatch. Only a fresh intent can begin here. */
export function assertFreshSend(priorUnknown?: boolean, idempotencyKey?: string): void {
  if (priorUnknown) {
    throw new DeliveryUnknownError(new Error("An earlier send may have committed"), undefined, undefined, idempotencyKey);
  }
  if (idempotencyKey !== undefined && !isOutboundSendKey(idempotencyKey)) {
    throw new ValidationError("Idempotency-Key must be a canonical UUIDv4");
  }
}

/** Whether a failure body also claimed success for this response. */
export function hasMessageSuccessClaim(error: unknown): boolean {
  const rawBody = asOptionalRecord(error)?.body;
  let body = asOptionalRecord(rawBody);
  if (!body && typeof rawBody === "string" && rawBody.trimStart().startsWith("{")) {
    try {
      body = asOptionalRecord(JSON.parse(rawBody));
    } catch {
      return false;
    }
  }
  return body?.success === true || asOptionalRecord(body?.data)?.success === true;
}

/** A status from the destination of a redirect cannot settle the original POST. */
export function followedMessageRedirect(error: unknown): boolean {
  return asOptionalRecord(asOptionalRecord(error)?.rawResponse)?.redirected === true;
}

export function classifyFailedAttempt(error: unknown): "refused" | "uncertain" {
  if (error instanceof DeliveryUnknownError || followedMessageRedirect(error)) return "uncertain";
  const outcome = outboundSendOutcome({
    status: statusCodeOf(error),
    reported_success: hasMessageSuccessClaim(error),
    not_dispatched: error instanceof ValidationError || error instanceof RoomExecutionStoppedError || error instanceof UnsupportedFeatureError,
  });
  return outcome === "refused" ? "refused" : "uncertain";
}

/** The IDs of acknowledged posts in a room. */
export interface PostAttribution {
  has(id: string): boolean;
  add(id: string): void;
}

/** A room-scoped record of acknowledgements for delivery-aware adapters. */
export class AttributedPosts implements PostAttribution {
  private readonly ids = new Set<string>();

  public has(id: string): boolean {
    return this.ids.has(id);
  }

  public add(id: string): void {
    this.ids.add(id);
  }
}

/** Context for a turn-owned post. */
export interface MessageDelivery {
  /** The posting agent. */
  selfId: string;
  /** The inbound message the turn is answering. */
  anchor: { id: string; createdAt: Date };
  attributed: PostAttribution;
  /** Cancels a turn-owned post. */
  stopped?: AbortSignal;
}

type OncePort = Pick<ChatMessagingRestApi, "createChatMessageOnce" | "hasOnceCapability">;

/** Whether `api` serves the single-attempt post on SDK-controlled transport: the method stands, and the adapter does not report otherwise. */
export function servesOncePost<T extends OncePort>(api: T): api is T & Required<Pick<OncePort, "createChatMessageOnce">> {
  return api.createChatMessageOnce !== undefined && (api.hasOnceCapability?.() ?? true);
}
