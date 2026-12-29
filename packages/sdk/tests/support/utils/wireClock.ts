import { vi } from "vitest";
import { SessionPolicy, type SessionPolicyConfig } from "@band-ai/band-sdk-core";

/**
 * A core `SessionPolicy` for real-wire transport tests: reconnects within tens
 * of milliseconds and no rapid-disconnect floors or breaker unless overridden.
 */
export function fastSessionPolicy(overrides: Partial<SessionPolicyConfig> = {}): SessionPolicy {
  return new SessionPolicy({
    baseDelayS: 0.01,
    factor: 1,
    maxDelayS: 0.05,
    stableResetS: 60,
    rapidDisconnectUptimeS: 0,
    rapidWindowS: 300,
    rapidFirstMinDelayS: 0,
    rapidSecondMinDelayS: 0,
    rapidCooldownBaseS: 0,
    rapidCooldownStepS: 0,
    rapidCooldownMaxS: 0,
    rapidThreshold: 1_000,
    heartbeatIntervalS: 30,
    deadThresholdS: 60,
    ...overrides,
  });
}

/**
 * Fakes the clock phoenix's timers and core `Session` read, while socket IO
 * stays real. Inside a delay window, await recorded events and advance the
 * clock; `vi.waitFor` would advance it on every poll.
 */
export const FAKE_WIRE_CLOCK: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ["setTimeout", "clearTimeout", "performance"],
};

/**
 * Advances `FAKE_WIRE_CLOCK` in small steps, so real socket IO gets turns
 * between the timers phoenix chains (close polling, reconnects) instead of
 * one long advance running them back to back.
 */
export async function advanceWireClock(ms: number, stepMs = 100): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
    await vi.advanceTimersByTimeAsync(Math.min(stepMs, ms - elapsed));
    await realIoTurn();
  }
}

/**
 * Lets at least one real millisecond of IO run, so a loaded machine cannot
 * spend a whole wire budget before a local round trip completes. `Date.now`
 * and `setImmediate` are real under `FAKE_WIRE_CLOCK`.
 */
async function realIoTurn(): Promise<void> {
  const start = Date.now();
  while (Date.now() === start) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
