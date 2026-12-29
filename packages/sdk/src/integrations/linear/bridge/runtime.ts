import type { RestApi } from "../../../client/rest/types";
import type { SessionRoomRecord } from "../types";

export interface LinearBridgeRuntime {
  roomResolutionLocks: Map<string, Promise<SessionRoomRecord>>;
  resolvedHostHandleCache: WeakMap<RestApi, string>;
  authenticatedHostHandleCache: WeakMap<RestApi, string>;
}

export function createLinearBridgeRuntime(): LinearBridgeRuntime {
  return {
    roomResolutionLocks: new Map<string, Promise<SessionRoomRecord>>(),
    resolvedHostHandleCache: new WeakMap<RestApi, string>(),
    authenticatedHostHandleCache: new WeakMap<RestApi, string>(),
  };
}
