/**
 * Why a live failure happened, read from its error text, so a report can tell an exhausted provider account from
 * a failure that needs triage. A cause is claimed only where the provider's own words say so: every signature
 * below was reported by a provider in a nightly run. Anything else stays `unclassified`. A cause never changes a
 * verdict.
 */
import { redactDiagnosticText } from "../../support/live-report/redactDiagnostics";

export const FAILURE_CAUSE = { billing: "billing", provider: "provider", unclassified: "unclassified" } as const;

export type FailureCause = (typeof FAILURE_CAUSE)[keyof typeof FAILURE_CAUSE];

/** What the reader is to do about each cause. */
export const FAILURE_CAUSE_ACTION: Record<FailureCause, string> = {
  [FAILURE_CAUSE.billing]: "provider account out of credit or over its cap: top it up",
  [FAILURE_CAUSE.provider]: "the provider reported its own error",
  [FAILURE_CAUSE.unclassified]: "needs triage",
};

/** Ordered: billing is the cause to act on, so it wins a text that also carries a provider error. */
const SIGNATURES: ReadonlyArray<{ cause: FailureCause; pattern: RegExp }> = [
  { cause: FAILURE_CAUSE.billing, pattern: /you have no credits remaining/i },
  { cause: FAILURE_CAUSE.billing, pattern: /credit balance is too low/i },
  { cause: FAILURE_CAUSE.billing, pattern: /monthly spending cap/i },
  { cause: FAILURE_CAUSE.billing, pattern: /quota exceeded\. check your plan and billing/i },
  { cause: FAILURE_CAUSE.provider, pattern: /the service is currently unavailable/i },
  { cause: FAILURE_CAUSE.provider, pattern: /returned an empty response/i },
  { cause: FAILURE_CAUSE.provider, pattern: /GatewayTimeoutError/ },
  { cause: FAILURE_CAUSE.provider, pattern: /an error occurred with the LLM request/i },
];

export const EVIDENCE_MAX_CHARACTERS = 160;
/** Up to the full stop that ends a sentence, even inside a quoted reply; one in a URL or a version does not. */
const SENTENCE_END = /^.*?\.(?=["'”]?(?:\s|$))/;

interface Diagnosis {
  cause: FailureCause;
  /** The provider's words that decided the cause; none when unclassified. */
  evidence?: string;
}

function diagnose(error: string): Diagnosis {
  for (const { cause, pattern } of SIGNATURES) {
    const match = pattern.exec(error);
    if (match) {
      const [signature] = match;
      const [rest = ""] = error.slice(match.index + signature.length).split("\n");
      // The signature through the end of its sentence, so one statement reads the same however the failure framed it.
      const sentence = signature + (SENTENCE_END.exec(rest)?.[0] ?? rest);
      // Redacted before the cut: half a credential is no longer recognisable as one.
      return { cause, evidence: redactDiagnosticText(sentence).slice(0, EVIDENCE_MAX_CHARACTERS) };
    }
  }
  return { cause: FAILURE_CAUSE.unclassified };
}

/** One failure to classify; `source` is what the report counts it under (a cast, a lane). */
export interface ReportedFailure {
  source: string;
  error: string;
}

export interface FailureCauseGroup {
  cause: FailureCause;
  count: number;
  sources: Record<string, number>;
  /** Each distinct wording that decided the cause, so two exhausted accounts are both named. */
  evidence: string[];
}

/** Failures grouped by cause, in the order `FAILURE_CAUSE` lists them; a cause with no failure has no group. */
export function groupFailuresByCause(failures: ReadonlyArray<ReportedFailure>): FailureCauseGroup[] {
  const groups = new Map<FailureCause, FailureCauseGroup>();
  for (const { source, error } of failures) {
    const { cause, evidence } = diagnose(error);
    const group = groups.get(cause) ?? { cause, count: 0, sources: {}, evidence: [] };
    group.count++;
    group.sources[source] = (group.sources[source] ?? 0) + 1;
    if (evidence && !group.evidence.includes(evidence)) group.evidence.push(evidence);
    groups.set(cause, group);
  }
  return Object.values(FAILURE_CAUSE).flatMap((cause) => groups.get(cause) ?? []);
}
