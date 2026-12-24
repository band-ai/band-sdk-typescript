import type { Band } from "@band-ai/rest-client";

export interface RestRequestOptions {
  abortSignal?: AbortSignal;
  maxRetries?: number;
  timeoutInSeconds?: number;
  headers?: Record<string, string>;
}

export interface ReportActivityOptions extends RestRequestOptions {
  activity?: Band.AgentActivityDetail;
}

export const DEFAULT_REQUEST_OPTIONS: RestRequestOptions = {
  maxRetries: 3,
};

// `maxRetries` counts retries *after* the first attempt (total attempts =
// maxRetries + 1). getAgentMe uses the shared default above (4 attempts).
// Events use a tighter retry cap. Text messages have a single attempt.
export const MESSAGE_SEND_MAX_RETRIES = 2;
