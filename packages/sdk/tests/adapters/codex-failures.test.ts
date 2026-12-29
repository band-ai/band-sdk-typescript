import { describe, expect, it, vi } from "vitest";

import { CodexAdapter } from "../../src/adapters/codex";
import {
  CodexJsonRpcError,
  type CodexRpcEvent,
} from "../../src/adapters/codex/appServerClient";
import { HistoryProvider } from "../../src/runtime/types";
import { expectTurnFailed, failureEvents, findFailureEvent } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { FakeCodexClient, defaultRequestHandler } from "../support/fakes/agents/fakeCodexClient";
import { ToolSchemaFakeTools } from "../support/fakes/band/toolSchemaFakeTools";

describe("CodexAdapter", () => {
  it("logs client initialization failures, surfaces them via sendFailure, then fails the turn", async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() },
      factory: async () => {
        throw new Error("codex init failed");
      },
      logger,
    });
    const tools = new ToolSchemaFakeTools();

    await expectTurnFailed(adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-init" },
    ));

    expect(logger.error).toHaveBeenCalledWith(
      "Codex client initialization failed",
      expect.objectContaining({
        error: expect.any(Error),
      }),
    );
    const failureEvent = findFailureEvent(tools);
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "codex",
      message: "codex init failed",
      code: null,
      detail: null,
    });
    expect(tools.messages).toEqual([]);
  });

  it("emits a structured sendFailure for a getOrCreateThread failure (thread/start rejecting after a resume miss)", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      requestHandler: (method, params) => {
        if (method === "thread/start") {
          throw new Error("thread/start failed");
        }
        return defaultRequestHandler(method, params);
      },
    });
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => fakeClient });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await expectTurnFailed(adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-thread-fail" },
    ));

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "codex",
      message: "thread/start failed",
      code: null,
      detail: null,
    });
    expect(tools.messages).toEqual([]);
    expect(fakeClient.requestCalls.some((call) => call.method === "turn/start")).toBe(false);
  });

  it("evicts a client whose thread/start rejected with a transport-level error, so the next turn gets a fresh one instead of retrying a dead client forever", async () => {
    const tools = new ToolSchemaFakeTools();
    let factoryCalls = 0;
    const clients: FakeCodexClient[] = [];
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() },
      factory: async () => {
        factoryCalls += 1;
        const client = new FakeCodexClient({
          events: factoryCalls === 1
            ? []
            : [{
              kind: "notification",
              method: "turn/completed",
              params: { turn: { id: "turn-1", status: "completed", error: null } },
            }],
          requestHandler: (method, params) => {
            if (method === "thread/start" && factoryCalls === 1) {
              throw new Error("app-server transport closed");
            }
            return defaultRequestHandler(method, params);
          },
        });
        clients.push(client);
        return client;
      },
    });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await expectTurnFailed(adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-transport-fail" },
    ));
    expect(factoryCalls).toBe(1);

    await adapter.onMessage(
      makeMessage("hello again"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-transport-fail" },
    );

    expect(factoryCalls).toBe(2);
    expect(clients[1].requestCalls.some((call) => call.method === "turn/start")).toBe(true);
  });

  it("starts a new thread after turn/start evicts the client that owned the old thread", async () => {
    const tools = new ToolSchemaFakeTools();
    let factoryCalls = 0;
    const clients: FakeCodexClient[] = [];
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() },
      factory: async () => {
        factoryCalls += 1;
        const clientNumber = factoryCalls;
        const client = new FakeCodexClient({
          events: clientNumber === 2
            ? [{
              kind: "notification",
              method: "turn/completed",
              params: { turn: { id: "turn-1", status: "completed", error: null } },
            }]
            : [],
          requestHandler: (method, params) => {
            if (method === "thread/start") {
              return { thread: { id: `thread-${clientNumber}` }, model: "gpt-5.3-codex", params };
            }
            if (method === "turn/start" && clientNumber === 1) {
              throw new Error("app-server transport closed");
            }
            return defaultRequestHandler(method, params);
          },
        });
        clients.push(client);
        return client;
      },
    });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await expectTurnFailed(adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-turn-transport-fail" },
    ));

    await adapter.onMessage(
      makeMessage("hello again"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-turn-transport-fail" },
    );

    expect(factoryCalls).toBe(2);
    expect(clients[1].requestCalls.filter((call) => call.method === "thread/start")).toHaveLength(1);
    expect(clients[1].requestCalls.find((call) => call.method === "turn/start")?.params).toMatchObject({
      threadId: "thread-2",
    });
  });

  it("keeps a client whose thread/start rejected with an ordinary Codex JSON-RPC error, since the transport itself is still healthy", async () => {
    const tools = new ToolSchemaFakeTools();
    let factoryCalls = 0;
    let failNext = true;
    const fakeClient = new FakeCodexClient({
      events: [{
        kind: "notification",
        method: "turn/completed",
        params: { turn: { id: "turn-1", status: "completed", error: null } },
      }],
      requestHandler: (method, params) => {
        if (method === "thread/start" && failNext) {
          failNext = false;
          throw new CodexJsonRpcError(-32001, "invalid thread/start params");
        }
        return defaultRequestHandler(method, params);
      },
    });
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() },
      factory: async () => {
        factoryCalls += 1;
        return fakeClient;
      },
    });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await expectTurnFailed(adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-json-rpc-error" },
    ));
    expect(factoryCalls).toBe(1);

    await adapter.onMessage(
      makeMessage("hello again"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-json-rpc-error" },
    );

    expect(factoryCalls).toBe(1);
  });

  it("passes a Codex protocol-level error notification through to sendFailure with its code and detail", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "notification",
          method: "error",
          params: {
            error: { code: "invalid_request", message: "bad turn input" },
          },
        },
        {
          kind: "notification",
          method: "turn/completed",
          params: { turn: { id: "turn-1", status: "completed", error: null } },
        },
      ],
    });
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => fakeClient });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-proto-error" },
    );

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "codex",
      code: "invalid_request",
      message: "bad turn input",
      detail: { code: "invalid_request", message: "bad turn input" },
    });
  });

  it("does not surface a retryable protocol-level error notification as a failure", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "notification",
          method: "error",
          params: {
            error: { message: "transient hiccup" },
            willRetry: true,
          },
        },
        {
          kind: "notification",
          method: "turn/completed",
          params: { turn: { id: "turn-1", status: "completed", error: null } },
        },
      ],
    });
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => fakeClient });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-retry-error" },
    );

    expect(findFailureEvent(tools)).toBeUndefined();
  });

  it("reports a mid-turn error notification only once, even when turn/completed also ends in failure", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "notification",
          method: "error",
          params: {
            error: { code: "invalid_request", message: "bad turn input" },
          },
        },
        {
          kind: "notification",
          method: "turn/completed",
          params: { turn: { id: "turn-1", status: "failed", error: null } },
        },
      ],
    });
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => fakeClient });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await expectTurnFailed(adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-double-report" },
    ));

    const failures = failureEvents(tools);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.metadata?.failure).toMatchObject({
      provider: "codex",
      code: "invalid_request",
      message: "bad turn input",
    });
  });

  it("reports a mid-turn error notification only once, even when the turn is then interrupted", async () => {
    vi.useFakeTimers();
    try {
      const tools = new ToolSchemaFakeTools();
      const fakeClient = new FakeCodexClient({
        hangWhenEmpty: true,
        events: [
          {
            kind: "notification",
            method: "error",
            params: {
              error: { code: "invalid_request", message: "bad turn input" },
            },
          },
        ],
      });
      const adapter = new CodexAdapter({ factory: async () => fakeClient, config: { cwd: tmpRoot(), turnTimeoutMs: 1_000 } });
      await adapter.onStarted("Codex Agent", "Codex parity adapter");

      const turn = adapter.onMessage(
        makeMessage("hello"),
        tools,
        new HistoryProvider([]),
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-double-report-interrupted" },
      );
      turn.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      await expectTurnFailed(turn);

      const failures = failureEvents(tools);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.metadata?.failure).toMatchObject({
        provider: "codex",
        code: "invalid_request",
        message: "bad turn input",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a recvEvent transport rejection as a transport failure, not a timeout", async () => {
    let rejectRecv!: (error: Error) => void;
    const recvStarted = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((inner) => {
        resolve = inner;
      });
      return { promise, resolve };
    })();
    class TransportDeathClient extends FakeCodexClient {
      public override async recvEvent(): Promise<CodexRpcEvent> {
        recvStarted.resolve();
        return await new Promise<CodexRpcEvent>((_, reject) => {
          rejectRecv = reject;
        });
      }
    }
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new TransportDeathClient();
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => fakeClient });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    const turn = adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-recv-transport-death" },
    );
    turn.catch(() => undefined);
    await recvStarted.promise;
    rejectRecv(new Error("Codex app-server closed with code 1."));
    await expectTurnFailed(turn);

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "codex",
      message: expect.stringContaining("Codex app-server closed with code 1."),
    });
    expect((failureEvent?.metadata?.failure as { code?: unknown } | undefined)?.code).not.toBe("timeout");
    expect(fakeClient.closeCalls).toBe(1);
  });

  it("emits a structured sendFailure with the codex-declared turnStatus when the transport closes mid-turn", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        { kind: "notification", method: "transport/closed", params: {} },
      ],
    });
    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => fakeClient });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    await expectTurnFailed(adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-transport-closed" },
    ));

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "codex",
      code: "failed",
      message: expect.stringContaining("Codex transport closed unexpectedly"),
    });
    // Same text in both, as before this contract existed — the event adds
    // structure without taking the requester's notification away.
    expect(tools.messages).toEqual([
      "I couldn't complete this request (failed): Codex transport closed unexpectedly",
    ]);
  });
});
