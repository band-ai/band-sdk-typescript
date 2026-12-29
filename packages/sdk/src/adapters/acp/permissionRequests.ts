import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";

import type { AgentEventListener } from "../../contracts/events";
import type { Logger } from "../../core/logger";
import type { TurnTools } from "../../core/turn";
import type { ACPClientAdapterBaseOptions } from "./clientOptions";
import { observedToolName } from "./observedEvents";
import { choosePermissionOption, type ACPPermissionAbandonReason, type ACPPermissionEndReason } from "./types";

export const CANCELLED_PERMISSION_RESPONSE: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

export interface PermissionRequestsOptions {
  /** Asks a human; without it every request is approved automatically. */
  resolvePermission: ACPClientAdapterBaseOptions["resolvePermission"];
  timeoutMs: number;
  observer: AgentEventListener;
  logger: Logger;
}

/** The live room and session a permission request belongs to. */
export interface PermissionScope {
  /** Identifies the session on its connection; pending requests are cancelled by it. */
  key: string;
  roomId: string;
  tools: TurnTools;
  /** The turn itself, not a copy: it can be cancelled while the request is pending. */
  turn: { readonly cancelled: boolean } | undefined;
}

/** Answers the agent's permission requests, and cancels the pending ones when their session ends. */
export class PermissionRequests {
  private readonly pending = new Map<string /* session key */, Set<AbortController>>()
  private readonly resolvePermission: PermissionRequestsOptions["resolvePermission"]
  private readonly timeoutMs: number
  private readonly observer: AgentEventListener
  private readonly logger: Logger

  public constructor(options: PermissionRequestsOptions) {
    this.resolvePermission = options.resolvePermission
    this.timeoutMs = options.timeoutMs
    this.observer = options.observer
    this.logger = options.logger
  }

  /** Whether a human answers, rather than each request being approved automatically. */
  public get manual(): boolean {
    return this.resolvePermission !== undefined
  }

  /** A request that cannot be answered resolves as cancelled. */
  public async answer(
    params: RequestPermissionRequest,
    scope: PermissionScope,
  ): Promise<RequestPermissionResponse> {
    const { key, roomId, turn } = scope
    if (turn?.cancelled) {
      // A cancelled turn approves nothing more; the room's next turn can.
      return CANCELLED_PERMISSION_RESPONSE
    }

    // Tracked before the observer runs: a sink attached directly through
    // `attachObserver` may call back synchronously, and its cancel must reach this request.
    const controller = this.resolvePermission ? new AbortController() : undefined
    if (controller) {
      this.trackPending(key, controller)
    }
    const toolCallId = params.toolCall.toolCallId
    const toolName = observedToolName(params.toolCall)
    this.observer({
      type: "approval.requested",
      roomId,
      toolCallId,
      ...(toolName !== undefined ? { toolName } : {}),
      options: params.options.map(({ optionId, name, kind }) => ({ optionId, name, kind })),
    })
    let response: RequestPermissionResponse
    if (controller?.signal.aborted || turn?.cancelled) {
      // `resolveManually` never runs to untrack it.
      if (controller) {
        this.untrackPending(key, controller)
      }
      response = CANCELLED_PERMISSION_RESPONSE
    } else {
      try {
        response = await this.handlePermissionRequest(params, scope, controller)
      } catch (error) {
        this.logger.warn("permission handling failed; cancelling the request", {
          sessionId: params.sessionId,
          roomId,
          error: String(error),
        })
        response = CANCELLED_PERMISSION_RESPONSE
      }
    }
    const { outcome } = response
    this.observer({
      type: "approval.resolved",
      roomId,
      toolCallId,
      outcome: outcome.outcome,
      ...(outcome.outcome === "selected" ? { optionId: outcome.optionId } : {}),
    })
    return response
  }

  public cancel(key: string, reason: ACPPermissionAbandonReason): void {
    for (const controller of this.pending.get(key) ?? []) {
      this.abandon(controller, reason)
    }
  }

  public cancelAll(reason: ACPPermissionAbandonReason): void {
    for (const key of this.pending.keys()) {
      this.cancel(key, reason)
    }
  }

  public cancelByKeyPrefix(prefix: string, reason: ACPPermissionAbandonReason): void {
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith(prefix)) {
        this.cancel(key, reason)
      }
    }
  }

  private async handlePermissionRequest(
    params: RequestPermissionRequest,
    { key, roomId, tools, turn }: PermissionScope,
    controller: AbortController | undefined,
  ): Promise<RequestPermissionResponse> {
    const toolName = params.toolCall.title ?? "unknown"

    // Only the auto path can be decided synchronously; the manual path's
    // real outcome isn't known until a human answers or times out. This is
    // the only value `auto_allowed` can honestly report at emit time, and it
    // reflects *this specific request*'s real outcome — including the
    // empty-`options` edge case `choosePermissionOption` maps to `null`
    // (and `toResponse` below maps to `cancelled`, never "auto-allowed").
    const autoSelection = this.resolvePermission ? undefined : choosePermissionOption(params.options)

    // A room's only way to learn a request is pending at all — if it never
    // posts, no human can honestly be said to have been asked, so this
    // request must end cancelled regardless of what `resolveManually`
    // separately produces (it may already be racing toward a real answer).
    // Tracked outside the `Promise.all` below rather than inferred from
    // timing, so a resolver that happens to answer before this rejection is
    // even observed still can't slip a `selected` outcome past it.
    let requestEventFailed = false

    const [, resolvedChosenId] = await Promise.all([
      // Started immediately rather than serialized in front of a manual
      // wait that can take up to `permissionTimeoutMs`.
      tools.sendEvent(`Permission requested: ${toolName}`, "tool_call", {
        permission_request: true,
        tool_name: toolName,
        tool_call_id: params.toolCall.toolCallId,
        acp_session_id: params.sessionId,
        auto_allowed: autoSelection !== undefined && autoSelection !== null,
      }).catch((error) => {
        requestEventFailed = true
        this.logger.warn("failed to post the permission-requested event; cancelling the request", {
          roomId,
          sessionId: params.sessionId,
          error: String(error),
        })
        // Unblocks `resolveManually` immediately rather than leaving it to
        // run out the full `permissionTimeoutMs` for a request that's
        // already decided.
        if (controller) {
          this.abandon(controller, "no-answer")
        }
      }),
      controller
        ? this.resolveManually(roomId, params, controller, key)
        : Promise.resolve(autoSelection?.optionId),
    ])

    // Checked again here: an answer that raced the turn's cancel must not approve.
    const chosenId = requestEventFailed || turn?.cancelled ? undefined : resolvedChosenId
    const response = this.toResponse(chosenId, params.options, { roomId, sessionId: params.sessionId })

    // Derived from the same response just computed, not from a separate
    // "did resolveManually run to an answer" check: `settled` means this
    // request's own outcome was a real, offered selection; anything else
    // that wasn't already an external teardown (`cancel` / `cancelAll` / the
    // timeout above, all of which abort before this point is ever reached)
    // is `no-answer` — the request ran its own course without producing a
    // usable one.
    if (controller && !controller.signal.aborted) {
      this.abandon(controller, response.outcome.outcome === "selected" ? "settled" : "no-answer")
    }

    return response
  }

  // `undefined`, or an id absent from this request's own `options` (a buggy
  // or stale caller), both map to `cancelled` — never silently treated as a
  // deny. A real match, reject-kind options included, maps to `selected`.
  private toResponse(
    chosenId: string | undefined,
    options: PermissionOption[],
    context: { roomId: string; sessionId: string },
  ): RequestPermissionResponse {
    if (chosenId === undefined) {
      return CANCELLED_PERMISSION_RESPONSE
    }

    if (!options.some((option) => option.optionId === chosenId)) {
      // Warned, not silent: a consumer whose chosen id never applies looks
      // exactly like a user who dismissed the prompt.
      this.logger.warn("resolvePermission chose an option this request does not offer", {
        ...context,
        chosenId,
        optionIds: options.map((option) => option.optionId),
      })
      return CANCELLED_PERMISSION_RESPONSE
    }

    return { outcome: { outcome: "selected", optionId: chosenId } }
  }

  // Races the caller-supplied resolver against `controller`'s abort signal,
  // which is the request's single termination channel: the timeout below
  // fires it with `"timeout"`, and `cancel` / `cancelAll` fire it with the
  // reason their caller supplies. `controller` is the same object tracked in
  // `pending`, so there is exactly one cancellation channel here, not a
  // second hand-rolled one alongside it.
  private async resolveManually(
    roomId: string,
    params: RequestPermissionRequest,
    controller: AbortController,
    pendingKey: string,
  ): Promise<string | undefined> {
    const abandoned = new Promise<undefined>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(undefined))
    })
    const timer = setTimeout(() => this.abandon(controller, "timeout"), this.timeoutMs)
    // Called on its own, so the caller's function never gets this object as `this`.
    const resolve = this.resolvePermission!

    try {
      return await Promise.race([
        // `resolvePermission` is caller-supplied; nothing guarantees it's
        // `async` or otherwise well-behaved. `Promise.resolve().then(...)`
        // normalizes a synchronous throw the same way it normalizes a
        // rejected promise, so both land in the `.catch` below rather than
        // escaping this race uncaught.
        Promise.resolve()
          .then(() => resolve({ ...params, roomId }, controller.signal))
          .then((chosenId) => this.discardLateAnswer(chosenId, controller, roomId, params.sessionId))
          .catch((error) => {
            this.logger.warn("resolvePermission threw; treating as no answer", { error: String(error) })
            return undefined
          }),
        abandoned,
      ])
    } finally {
      clearTimeout(timer)
      // Answered or given up: a cleanup from here on must not abort it.
      this.untrackPending(pendingKey, controller)
      // The final abort reason is decided by `handlePermissionRequest`, once
      // the actual `RequestPermissionResponse` is known — not here, and not
      // unconditionally `"settled"`: that would contradict a response that
      // ends up `cancelled` for a reason other than external teardown (an
      // invalid/missing answer, or the permission-requested event itself
      // failing to post).
    }
  }

  // An answer that lands after the request was given up on can no longer be
  // honoured — the response has already gone back to the agent. It is dropped
  // either way; warning is what makes "my click did nothing" explicable.
  private discardLateAnswer(
    chosenId: string | undefined,
    controller: AbortController,
    roomId: string,
    sessionId: string,
  ): string | undefined {
    if (!controller.signal.aborted || chosenId === undefined) {
      return chosenId
    }

    this.logger.warn("resolvePermission answered after the request was abandoned; discarding", {
      roomId,
      sessionId,
      chosenId,
      reason: String(controller.signal.reason),
    })
    return undefined
  }

  // The only place a permission's controller is ever aborted, so every
  // `signal.reason` a consumer can observe comes from the documented union.
  private abandon(controller: AbortController, reason: ACPPermissionEndReason): void {
    controller.abort(reason)
  }

  private trackPending(key: string, controller: AbortController): void {
    const pending = this.pending.get(key) ?? new Set<AbortController>()
    pending.add(controller)
    this.pending.set(key, pending)
  }

  private untrackPending(key: string, controller: AbortController): void {
    const pending = this.pending.get(key)
    pending?.delete(controller)
    if (pending?.size === 0) {
      this.pending.delete(key)
    }
  }
}
