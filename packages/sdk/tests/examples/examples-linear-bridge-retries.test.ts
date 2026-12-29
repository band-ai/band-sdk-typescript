import { BandError } from "@band-ai/rest-client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  createEmbeddedLinearBridgeDispatcher,
  createRateLimitedRestApi,
} from "../../examples/linear-band/linear-band-bridge-server";
import { LinearBandExampleRestApi } from "../../examples/linear-band/linear-band-rest-stub";
import { NoopLogger } from "../../src/core";
import { createLinearBridgeRuntime, createSqliteSessionRoomStore } from "../../src/linear";
import { SKIP_WITHOUT_NODE_SQLITE } from "../linear/nodeSqlite";
import { CallHolds } from "../support/utils/callHolds";
import { RecordLog } from "../support/utils/recordLog";
import { flushMicrotasks } from "../support/utils/turnJournalSupport";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The example's embedded dispatcher over a real store, handing tasks to `bootstrapRoomMessage`. */
function embeddedBridge(bandRest: LinearBandExampleRestApi, bootstrapRoomMessage: (roomId: string) => Promise<void>) {
  const store = createSqliteSessionRoomStore(":memory:");
  onTestFinished(() => store.close?.());
  const processed = new RecordLog<string>();
  const markProcessed = store.markBootstrapRequestProcessed.bind(store);
  store.markBootstrapRequestProcessed = async (eventKey) => {
    await markProcessed(eventKey);
    processed.record(eventKey);
  };
  const dispatcher = createEmbeddedLinearBridgeDispatcher({
    agent: { bootstrapRoomMessage } as never,
    store,
    logger: new NoopLogger(),
  });
  const runtime = createLinearBridgeRuntime();
  const dispatch = (sessionId: string) => void dispatcher.dispatch({
    eventKey: `event-${sessionId}`,
    runtime,
    input: {
      payload: { action: "created", agentSession: { id: sessionId, issueId: "issue-1" } } as never,
      config: { linearAccessToken: "test", linearWebhookSecret: "test", hostAgentHandle: "linear-host" },
      deps: { bandRest, linearClient: {} as never, store },
    },
  });
  return { processed, dispatch };
}

describe("Linear bridge example", () => {
  it.skipIf(SKIP_WITHOUT_NODE_SQLITE)("bootstraps the room again after Band refuses it with a 403", async () => {
    vi.stubEnv("LINEAR_BAND_DISPATCH_RETRY_BASE_DELAY_MS", "0");
    const bootstrapRoomMessage = vi.fn(async () => {})
      .mockRejectedValueOnce(new BandError({ statusCode: 403, body: { error: { message: "Forbidden" } } }));
    const { processed, dispatch } = embeddedBridge(new LinearBandExampleRestApi(), bootstrapRoomMessage);

    dispatch("session-1");
    await processed.until(() => processed.entries.length === 1);

    expect(bootstrapRoomMessage).toHaveBeenCalledTimes(2);
  });

  it.skipIf(SKIP_WITHOUT_NODE_SQLITE)("shares one room between two sessions dispatched at once on an issue", async () => {
    const api = new LinearBandExampleRestApi();
    const creations = new CallHolds<[]>();
    const createChat = api.createChat.bind(api);
    api.createChat = async () => {
      await creations.pass();
      return await createChat();
    };
    const rooms: string[] = [];
    const { processed, dispatch } = embeddedBridge(api, async (roomId) => { rooms.push(roomId); });

    const creation = creations.hold(() => true);
    dispatch("session-1");
    await creation.sending;
    dispatch("session-2");
    await flushMicrotasks();
    creation.release();
    await processed.until(() => processed.entries.length === 2);

    expect(rooms).toEqual(["room-1", "room-1"]);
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
