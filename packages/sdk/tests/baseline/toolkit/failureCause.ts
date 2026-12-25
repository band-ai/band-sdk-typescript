/**
 * Why a live failure happened, read from its error text, so a report can tell an exhausted provider account from
 * a failure that needs triage. A cause is claimed only where the provider's own words say so: every signature
 * below was reported by a provider in a nightly run. Anything else stays `unclassified`. A cause never changes a
 * verdict.
 */
export const FAILURE_CAUSE = { billing: "billing", provider: "provider", unclassified: "unclassified" } as const;

export type FailureCause = (typeof FAILURE_CAUSE)[keyof typeof FAILURE_CAUSE];

/** What the reader is to do about each cause. */
export const FAILURE_CAUSE_ACTION: Record<FailureCause, string> = {
  [FAILURE_CAUSE.billing]: "provider account out of credit or over its cap: top it up",
  [FAILURE_CAUSE.provider]: "the provider reported its own error",
  [FAILURE_CAUSE.unclassified]: "needs triage",
};

/** Ordered: an account over its cap also reports rate limits, and billing is the cause to act on. */
const SIGNATURES: ReadonlyArray<{ cause: FailureCause; pattern: RegExp }> = [
  { cause: FAILURE_CAUSE.billing, pattern: /you have no credits remaining/i },
  { cause: FAILURE_CAUSE.billing, pattern: /credit balance is too low/i },
  { cause: FAILURE_CAUSE.billing, pattern: /monthly spending cap/i },
  { cause: FAILURE_CAUSE.billing, pattern: /quota exceeded/i },
  { cause: FAILURE_CAUSE.provider, pattern: /the service is currently unavailable/i },
  { cause: FAILURE_CAUSE.provider, pattern: /returned an empty response/i },
  { cause: FAILURE_CAUSE.provider, pattern: /GatewayTimeoutError/ },
  { cause: FAILURE_CAUSE.provider, pattern: /an error occurred with the LLM request/i },
];

const EVIDENCE_MAX_CHARACTERS = 160;

interface Diagnosis {
  cause: FailureCause;
  /** The provider's words that decided the cause; none when unclassified. */
  evidence?: string;
}

function diagnose(error: string): Diagnosis {
  for (const { cause, pattern } of SIGNATURES) {
    const match = pattern.exec(error);
    if (match) {
      const [line = ""] = error.slice(match.index).split("\n");
      return { cause, evidence: line.slice(0, EVIDENCE_MAX_CHARACTERS) };
    }
  }
  return { cause: FAILURE_CAUSE.unclassified };
}

/** One failure to classify; `source` is what the report counts it under (an adapter, a lane). */
export interface ReportedFailure {
  source: string;
  error: string;
}

export interface FailureCauseGroup {
  cause: FailureCause;
  count: number;
  sources: Record<string, number>;
  evidence?: string;
}

/** Failures grouped by cause, in the order `FAILURE_CAUSE` lists them; a cause with no failure has no group. */
export function groupFailuresByCause(failures: ReadonlyArray<ReportedFailure>): FailureCauseGroup[] {
  const groups = new Map<FailureCause, FailureCauseGroup>();
  for (const { source, error } of failures) {
    const { cause, evidence } = diagnose(error);
    const group = groups.get(cause) ?? { cause, count: 0, sources: {}, evidence };
    group.count++;
    group.sources[source] = (group.sources[source] ?? 0) + 1;
    groups.set(cause, group);
  }
  return Object.values(FAILURE_CAUSE).flatMap((cause) => groups.get(cause) ?? []);
}
