import { describe, expect, it } from "vitest";

import { EVIDENCE_MAX_CHARACTERS, FAILURE_CAUSE, groupFailuresByCause, type FailureCause } from "./failureCause";

/** Failure text as the nightly recorded it, one per provider wording. */
const OPENAI_NO_CREDITS =
  'expected delivery status "processed", but it was failed after 1 attempt(s): 429 You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.';
const GOOGLE_EMPTY_RESPONSE =
  'round 3: expected delivery status "processed", but it was failed after 1 attempt(s): Internal error: Provider request failed: Google API returned an empty response (finishReason STOP with no content) after 3 attempts\nno update in 120000ms';

const ANTHROPIC_LOW_BALANCE = "no reply within 120000ms; the agent reported: Claude Code returned an error result: Credit balance is too low";

const causeOf = (error: string): FailureCause | undefined => groupFailuresByCause([{ source: "adapter", error }])[0]?.cause;

describe("a failure's cause", () => {
  it.each([
    OPENAI_NO_CREDITS,
    ANTHROPIC_LOW_BALANCE,
    'no reply within 120000ms; it posted instead: "@[[2863b8f2]] Error: 400 Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."',
    "no reply within 120000ms; the agent reported: 429: Your project has exceeded its monthly spending cap. Please go to AI Studio at https://ai.studio/spend to manage your project spend cap.",
    'no reply within 120000ms; it posted instead: "@[[2863b8f2]] Google API error (429): Your project is temporarily rate-limited to prevent exceeding its monthly spending cap."',
    'round 0: expected delivery status "processed", but it was failed after 1 attempt(s): I couldn\'t complete this request (failed): Quota exceeded. Check your plan and billing details.',
  ])("is billing when the provider says the account is out of credit: %s", (error) => {
    expect(causeOf(error)).toBe(FAILURE_CAUSE.billing);
  });

  it.each([
    GOOGLE_EMPTY_RESPONSE,
    'expected delivery status "processed", but it was failed after 1 attempt(s): 503: The service is currently unavailable.',
    "no reply within 120000ms; the agent reported: GatewayTimeoutError",
    "no reply within 120000ms; the agent reported: An error occurred with the LLM request.",
  ])("is the provider's when the provider reports its own error: %s", (error) => {
    expect(causeOf(error)).toBe(FAILURE_CAUSE.provider);
  });

  it.each([
    "reply does not contain \"pineapple\": expected '@[[2863b8f2]] I do not recall' to contain 'pineapple'",
    'round 1: expected delivery status "processed", but it was still processing',
    "no reply within 120000ms; the agent reported: Invalid request: Workspace Trust Required: /tmp/room is not trusted.",
    'expected delivery status "processed", but it was failed after 1 attempt(s): {"error":{"code":400,"message":"Function call is missing a thought_signature in functionCall parts."}}',
    "expected { …(13) } to be an instance of UnprocessableEntityError",
    "no reply within 120000ms; the agent reported: Quota exceeded for this minute, retry shortly",
  ])("stays unclassified when no provider blames itself: %s", (error) => {
    expect(causeOf(error)).toBe(FAILURE_CAUSE.unclassified);
  });

  it("is billing when one failure carries both a provider error and an exhausted account", () => {
    expect(causeOf(`the agent reported: GatewayTimeoutError\n${OPENAI_NO_CREDITS}`)).toBe(FAILURE_CAUSE.billing);
  });
});

describe("a night's failures grouped by cause", () => {
  it("counts each cause once per failure, under the adapter it failed for, and quotes the provider", () => {
    const groups = groupFailuresByCause([
      { source: "openai", error: OPENAI_NO_CREDITS },
      { source: "langgraph", error: OPENAI_NO_CREDITS },
      { source: "openai", error: OPENAI_NO_CREDITS },
      { source: "omp-acp", error: GOOGLE_EMPTY_RESPONSE },
      { source: "codex", error: 'expected delivery status "processed", but it was still processing' },
    ]);

    expect(groups).toEqual([
      {
        cause: FAILURE_CAUSE.billing,
        count: 3,
        sources: { openai: 2, langgraph: 1 },
        evidence: ["You have no credits remaining."],
      },
      {
        cause: FAILURE_CAUSE.provider,
        count: 1,
        sources: { "omp-acp": 1 },
        evidence: ["returned an empty response (finishReason STOP with no content) after 3 attempts"],
      },
      { cause: FAILURE_CAUSE.unclassified, count: 1, sources: { codex: 1 }, evidence: [] },
    ]);
  });

  it("quotes every exhausted provider once, so each account to top up is named", () => {
    const [billing] = groupFailuresByCause([
      { source: "claude-sdk", error: ANTHROPIC_LOW_BALANCE },
      { source: "openai", error: OPENAI_NO_CREDITS },
      { source: "claude-sdk", error: ANTHROPIC_LOW_BALANCE },
    ]);

    expect(billing?.evidence).toEqual([
      "Credit balance is too low",
      "You have no credits remaining.",
    ]);
  });

  it("quotes one statement once, whether the agent reported it or posted it as its reply", () => {
    const cap = "Your project has exceeded its monthly spending cap. Please go to AI Studio to manage it.";
    const [billing] = groupFailuresByCause([
      { source: "gemini", error: `no reply within 120000ms; the agent reported: Google API error (429): ${cap}` },
      { source: "google-adk", error: `no reply within 120000ms; it posted instead: "@[[2863b8f2]] Google API error (429): Your project has exceeded its monthly spending cap."` },
      { source: "codex", error: "the agent reported: I couldn't complete this request (failed): Quota exceeded. Check your plan and billing details.\nno update in 120000ms" },
    ]);

    expect(billing?.evidence).toEqual(["monthly spending cap.", "Quota exceeded. Check your plan and billing details."]);
  });

  it("caps a long provider line, and redacts a credential before the cut can split it", () => {
    const key = "sk-ant-abcdEFGH1234567890zzzz";
    const lead = "Credit balance is too low, ";
    const [billing] = groupFailuresByCause([{ source: "plugin", error: `${lead}${"x".repeat(EVIDENCE_MAX_CHARACTERS - lead.length - key.length / 2)} ${key} and more` }]);
    const [evidence = ""] = billing?.evidence ?? [];

    expect(evidence).toHaveLength(EVIDENCE_MAX_CHARACTERS);
    expect(evidence).not.toContain(key.slice(0, 8));
  });

  it("has no group for a run with no failure", () => {
    expect(groupFailuresByCause([])).toEqual([]);
  });
});
