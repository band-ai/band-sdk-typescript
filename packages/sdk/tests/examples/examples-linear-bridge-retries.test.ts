import { BandError } from "@band-ai/rest-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createEmbeddedLinearBridgeDispatcher,
  createRateLimitedRestApi,
} from "../../examples/linear-band/linear-band-bridge-server";
import { LinearBandExampleRestApi } from "../../examples/linear-band/linear-band-rest-stub";
import { NoopLogger } from "../../src/core";
import { createSqliteSessionRoomStore } from "../../src/linear";
import { SKIP_WITHOUT_NODE_SQLITE } from "../linear/nodeSqlite";
import { RecordLog } from "../support/utils/recordLog";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Linear bridge example retries", () => {
  it.skipIf(SKIP_WITHOUT_NODE_SQLITE)("bootstraps the room again after Band refuses it with a 403", async () => {
    vi.stubEnv("LINEAR_BAND_DISPATCH_RETRY_BASE_DELAY_MS", "0");
    const store = createSqliteSessionRoomStore(":memory:");
    const processed = new RecordLog<string>();
    const markProcessed = store.markBootstrapRequestProcessed.bind(store);
    store.markBootstrapRequestProcessed = async (eventKey) => {
      await markProcessed(eventKey);
      processed.record(eventKey);
    };
    const bootstrapRoomMessage = vi.fn(async () => {})
      .mockRejectedValueOnce(new BandError({ statusCode: 403, body: { error: { message: "Forbidden" } } }));
    const dispatcher = createEmbeddedLinearBridgeDispatcher({
      agent: { bootstrapRoomMessage } as never,
      store,
      logger: new NoopLogger(),
    });

    void dispatcher.dispatch({
      eventKey: "event-1",
      input: {
        payload: { action: "created", agentSession: { id: "session-1", issueId: "issue-1" } } as never,
        config: { linearAccessToken: "test", linearWebhookSecret: "test", hostAgentHandle: "linear-host" },
        deps: { bandRest: new LinearBandExampleRestApi(), linearClient: {} as never, store },
      },
    });
    await processed.next((eventKey) => eventKey === "event-1");

    expect(bootstrapRoomMessage).toHaveBeenCalledTimes(2);
    await store.close?.();
  });

  it("does not retry a refusal whose text only mentions 429", async () => {
    const api = new LinearBandExampleRestApi();
    const refusal = new BandError({ statusCode: 403, body: { error: { message: "Agent 429 is not a participant" } } });
    const createChatEvent = vi.spyOn(api, "createChatEvent").mockRejectedValue(refusal);
    const limited = createRateLimitedRestApi({ api, minIntervalMs: 0, retryLimit: 1, retryBaseDelayMs: 0 });

    await expect(limited.createChatEvent("room-1", { content: "hi", messageType: "task" })).rejects.toBe(refusal);

    expect(createChatEvent).toHaveBeenCalledTimes(1);
  });
});
