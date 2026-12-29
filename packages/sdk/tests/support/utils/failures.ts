import { expect } from "vitest";
import { missingReplyMessage } from "@band-ai/band-sdk-core";

import { ProviderTurnFailedError } from "../../../src/core/providerFailure";
import { TURN_FAILURE_PROVIDER } from "../../../src/core/turn";
import { FAILURE_EVENT_TYPE, FAILURE_METADATA_KEY } from "../../../src/contracts/protocols";
import { type CapturedToolEvent, FakeTools } from "../fakes/band/fakeTools";

/** The failure events an adapter posted, located the way a client locates one. */
export function failureEvents<E extends { messageType?: unknown }>(tools: { readonly events: readonly E[] }): E[] {
  return tools.events.filter((event) => event.messageType === FAILURE_EVENT_TYPE);
}

/** A failure a turn reported, as the room sees it: its text and the provider it blames. */
export interface ReportedFailure {
  readonly content: string;
  readonly provider: unknown;
}

/** The report of a turn that ended without a reply: band-sdk-core's text, blamed on the runtime's verdict. */
export const MISSING_REPLY: ReportedFailure = { content: missingReplyMessage(), provider: TURN_FAILURE_PROVIDER };

/** The failures among `events`, in order; an error-typed event that carries no failure is left out. */
export function reportedFailures(
  events: readonly { readonly messageType?: unknown; readonly content: string; readonly metadata?: Record<string, unknown> }[],
): ReportedFailure[] {
  return events.flatMap((event) => {
    const failure = event.messageType === FAILURE_EVENT_TYPE
      ? event.metadata?.[FAILURE_METADATA_KEY] as { provider?: unknown } | undefined
      : undefined;
    return failure ? [{ content: event.content, provider: failure.provider }] : [];
  });
}

export function findFailureEvent(tools: FakeTools): CapturedToolEvent | undefined {
  return failureEvents(tools)[0];
}

/**
 * A terminal provider failure reports to the room and then fails the turn, so
 * `PlatformRuntime` still marks the message failed and the platform still
 * re-syncs it. Returning instead would silently flip a failed turn to
 * `processed` and drop its retry — see `ProviderTurnFailedError`.
 */
export async function expectTurnFailed(turn: Promise<unknown>): Promise<void> {
  await expect(turn).rejects.toBeInstanceOf(ProviderTurnFailedError);
}
