import type { RestApi } from "../../../client/rest/types";
import type { Logger } from "../../../core/logger";
import { normalizeOptionalHandle } from "../handles";
import type { LinearBridgeRuntime } from "./runtime";

export async function resolveHostAgentHandle(input: {
  bandRest: RestApi;
  configuredHostHandle: string | null;
  logger: Logger;
  runtime: LinearBridgeRuntime;
}): Promise<string> {
  if (input.configuredHostHandle) {
    input.runtime.resolvedHostHandleCache.set(input.bandRest, input.configuredHostHandle);
    return input.configuredHostHandle;
  }

  const cachedAuthenticated = input.runtime.authenticatedHostHandleCache.get(input.bandRest);
  if (cachedAuthenticated) {
    input.runtime.resolvedHostHandleCache.set(input.bandRest, cachedAuthenticated);
    return cachedAuthenticated;
  }

  const cached = input.runtime.resolvedHostHandleCache.get(input.bandRest);
  if (cached) {
    return cached;
  }

  const identity = await input.bandRest.getAgentMe();
  const authenticatedAgentHandle = normalizeOptionalHandle(identity.handle);
  if (authenticatedAgentHandle) {
    input.runtime.authenticatedHostHandleCache.set(input.bandRest, authenticatedAgentHandle);
    input.runtime.resolvedHostHandleCache.set(input.bandRest, authenticatedAgentHandle);
    return authenticatedAgentHandle;
  }

  throw new Error(
    "Linear bridge could not resolve the host agent handle. Set hostAgentHandle or use a REST adapter whose getAgentMe() returns handle.",
  );
}
