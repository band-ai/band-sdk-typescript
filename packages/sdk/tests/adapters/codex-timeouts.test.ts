import { describe, expect, it, vi } from "vitest";

import { CodexAdapter } from "../../src/adapters/codex";
import {
  type CodexClientLike,
  type CodexRpcEvent,
} from "../../src/adapters/codex/appServerClient";
import type { InitializeParams } from "../../src/adapters/codex/appServerProtocol";
import { HistoryProvider } from "../../src/runtime/types";
import { expectTurnFailed, findFailureEvent } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { FakeCodexClient } from "../support/fakes/agents/fakeCodexClient";
import { ToolSchemaFakeTools } from "../support/fakes/band/toolSchemaFakeTools";

describe("CodexAdapter", () => {
  it("emits a structured sendFailure with code 'timeout' and fails the turn when interrupted (e.g. a recvEvent timeout)", async () => {
    vi.useFakeTimers();
    try {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({ hangWhenEmpty: true });
    const adapter = new CodexAdapter({ factory: async () => fakeClient, config: { cwd: tmpRoot(), turnTimeoutMs: 1_000 } });
    await adapter.onStarted("Codex Agent", "Codex parity adapter");

    const turn = adapter.onMessage(
      makeMessage("hello"),
      tools,
      new HistoryProvider([]),
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-interrupt" },
    );
    turn.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    await expectTurnFailed(turn);

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "codex",
      code: "timeout",
      message: "Turn timed out",
    });
    // Posted alongside the structured event, not replaced by it: this is the
    // one reply that has always notified the requester their turn failed, and
    // mentions ride on messages only. The friendly sentence stays the visible
    // text while the raw provider message goes in the event.
    expect(tools.messages).toEqual(["I stopped before completing this request."]);
    expect(fakeClient.requestCalls.some((call) => call.method === "turn/interrupt")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("evicts the shared client on turn timeout so a replacement turn started before the abandoned turn completes cannot lose its events to a stale drain", async () => {
    class QueueingFakeCodexClient implements CodexClientLike {
      public readonly requestCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      public closeCalls = 0;
      private readonly queue: CodexRpcEvent[] = [];
      private waiter: { resolve: (event: CodexRpcEvent) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> | null } | null = null;
      private turnCount = 0;
      private closed = false;

      public async connect(): Promise<void> {}
      public async initialize(params: InitializeParams): Promise<void> {
        await this.request("initialize", params as unknown as Record<string, unknown>);
      }

      public async request<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
        const safeParams = params ?? {};
        this.requestCalls.push({ method, params: safeParams });
        if (method === "turn/start") {
          this.turnCount += 1;
          return { turn: { id: `turn-${this.turnCount}`, status: "inProgress", error: null } } as TResult;
        }
        if (method === "thread/start") {
          return { thread: { id: "thread-1" }, model: "gpt-5.3-codex" } as TResult;
        }
        return {} as TResult;
      }

      public async notify(): Promise<void> {}
      public async respond(): Promise<void> {}
      public async respondError(): Promise<void> {}
      public async close(): Promise<void> {
        this.closed = true;
        this.closeCalls += 1;
        this.queue.length = 0;
        if (this.waiter) {
          const waiter = this.waiter;
          this.waiter = null;
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.reject(new Error("Codex client closed"));
        }
      }

      public push(event: CodexRpcEvent): void {
        if (this.closed) {
          return;
        }
        if (this.waiter) {
          const waiter = this.waiter;
          this.waiter = null;
          if (waiter.timer) clearTimeout(waiter.timer);
          waiter.resolve(event);
          return;
        }
        this.queue.push(event);
      }

      public async recvEvent(timeoutMs?: number): Promise<CodexRpcEvent> {
        if (this.closed) {
          throw new Error("Codex client closed");
        }
        if (this.queue.length > 0) {
          return this.queue.shift() as CodexRpcEvent;
        }
        return await new Promise<CodexRpcEvent>((resolve, reject) => {
          const timer = timeoutMs === undefined ? null : setTimeout(() => {
            this.waiter = null;
            reject(new Error("Timed out waiting for Codex app-server event"));
          }, timeoutMs);
          this.waiter = { resolve, reject, timer };
        });
      }
    }

    vi.useFakeTimers();
    try {
      const tools = new ToolSchemaFakeTools();
      const abandonedClient = new QueueingFakeCodexClient();
      const replacementClient = new QueueingFakeCodexClient();
      let factoryCalls = 0;
      const adapter = new CodexAdapter({
        factory: async () => {
          factoryCalls += 1;
          return factoryCalls === 1 ? abandonedClient : replacementClient;
        },
        config: { cwd: tmpRoot(), turnTimeoutMs: 1_000 },
      });
      await adapter.onStarted("Codex Agent", "Codex parity adapter");

      const turn1 = adapter.onMessage(
        makeMessage("hello"),
        tools,
        new HistoryProvider([]),
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-drain-race" },
      );
      turn1.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      await expectTurnFailed(turn1);

      const nextTools = new ToolSchemaFakeTools();
      const turn2 = adapter.onMessage(
        makeMessage("follow up"),
        nextTools,
        new HistoryProvider([]),
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-drain-race" },
      );
      await vi.advanceTimersByTimeAsync(0);

      abandonedClient.push({
        kind: "notification",
        method: "item/agentMessage/delta",
        params: { delta: "STRAY-FROM-TURN-1 " },
      });
      abandonedClient.push({
        kind: "notification",
        method: "turn/completed",
        params: { turn: { id: "turn-1", status: "interrupted", error: null } },
      });

      await Promise.resolve();
      await Promise.resolve();

      replacementClient.push({
        kind: "notification",
        method: "item/agentMessage/delta",
        params: { delta: "real-turn-2-answer" },
      });
      replacementClient.push({
        kind: "notification",
        method: "turn/completed",
        params: { turn: { id: "turn-1", status: "completed", error: null } },
      });
      await turn2;

      expect(nextTools.messages).toEqual(["real-turn-2-answer"]);
      expect(factoryCalls).toBe(2);
      expect(abandonedClient.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a turn timeout without waiting on a close() that never settles, and the next turn gets a new client", async () => {
    vi.useFakeTimers();
    try {
      const tools = new ToolSchemaFakeTools();
      const abandonedClient = new FakeCodexClient({ hangWhenEmpty: true });
      abandonedClient.closeNeverSettles = true;
      const replacementClient = new FakeCodexClient({
        events: [
          {
            kind: "notification",
            method: "item/agentMessage/delta",
            params: { delta: "fresh-client-answer" },
          },
          {
            kind: "notification",
            method: "turn/completed",
            params: { turn: { id: "turn-1", status: "completed", error: null } },
          },
        ],
      });
      let factoryCalls = 0;
      const adapter = new CodexAdapter({
        factory: async () => {
          factoryCalls += 1;
          return factoryCalls === 1 ? abandonedClient : replacementClient;
        },
        config: { cwd: tmpRoot(), turnTimeoutMs: 1_000 },
      });
      await adapter.onStarted("Codex Agent", "Codex parity adapter");

      const turn1 = adapter.onMessage(
        makeMessage("hello"),
        tools,
        new HistoryProvider([]),
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-hanging-close" },
      );
      turn1.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      await expectTurnFailed(turn1);
      expect(abandonedClient.closeCalls).toBe(1);

      const nextTools = new ToolSchemaFakeTools();
      await adapter.onMessage(
        makeMessage("follow up"),
        nextTools,
        new HistoryProvider([]),
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-hanging-close" },
      );
      expect(nextTools.messages).toEqual(["fresh-client-answer"]);
      expect(factoryCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
