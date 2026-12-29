import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { PlatformChatMessage } from "../../src/client/rest/types";
import { AGENT_ID, BandPlatform, person } from "../support/fakes/band/bandPlatform";

import { CodexAdapter } from "../../src/adapters/codex";
import {
  CodexJsonRpcError,
  type CodexRpcEvent,
} from "../../src/adapters/codex/appServerClient";
import { HistoryProvider } from "../../src/runtime/types";
import { expectTurnFailed } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { FakeCodexClient, defaultRequestHandler } from "../support/fakes/agents/fakeCodexClient";
import { ToolSchemaFakeTools } from "../support/fakes/band/toolSchemaFakeTools";

describe("CodexAdapter", () => {
  it("falls back to a new thread and injects history when resume fails", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "notification",
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "msg-1",
              text: "resumed via fallback",
            },
          },
        },
        {
          kind: "notification",
          method: "turn/completed",
          params: {
            turn: {
              id: "turn-1",
              status: "completed",
              error: null,
            },
          },
        },
      ],
      requestHandler: async (method, params) => {
        if (method === "thread/resume") {
          throw new CodexJsonRpcError(-32002, "Thread expired");
        }
        return defaultRequestHandler(method, params);
      },
    });

    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() },
      factory: async () => fakeClient,
    });

    await adapter.onMessage(
      makeMessage("continue"),
      tools,
      new HistoryProvider([
        {
          sender_name: "Alice",
          sender_type: "User",
          content: "Earlier context",
          message_type: "text",
        },
        {
          message_type: "task",
          metadata: {
            codex_thread_id: "thread-old",
          },
        },
      ]),
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-42" },
    );

    expect(fakeClient.requestCalls.map((call) => call.method)).toContain("thread/resume");
    expect(fakeClient.requestCalls.map((call) => call.method)).toContain("thread/start");

    const turnStart = fakeClient.requestCalls.find((call) => call.method === "turn/start");
    expect(turnStart?.params.input).toEqual([
      {
        type: "text",
        text: "[Conversation History]\nThe following is the conversation history from a previous session. Use it to maintain continuity.\n[Alice]: Earlier context",
      },
      { type: "text", text: "[User]: continue" },
    ]);
    expect(tools.messages).toEqual(["resumed via fallback"]);
  });

  it("does not resume an older thread when bootstrap metadata requests a reset", async () => {
    const tools = new ToolSchemaFakeTools();
    const fakeClient = new FakeCodexClient({
      events: [
        {
          kind: "notification",
          method: "item/completed",
          params: {
            item: {
              type: "agentMessage",
              id: "msg-1",
              text: "fresh thread after reset",
            },
          },
        },
        {
          kind: "notification",
          method: "turn/completed",
          params: {
            turn: {
              id: "turn-1",
              status: "completed",
              error: null,
            },
          },
        },
      ],
    });

    const adapter = new CodexAdapter({ config: { cwd: tmpRoot() },
      factory: async () => fakeClient,
    });

    await adapter.onMessage(
      {
        ...makeMessage("restart here"),
        metadata: {
          linear_reset_room_session: true,
        },
      },
      tools,
      new HistoryProvider([
        {
          sender_name: "Alice",
          sender_type: "User",
          content: "Old context that should be ignored",
          message_type: "text",
        },
        {
          message_type: "task",
          metadata: {
            codex_thread_id: "thread-old",
          },
        },
      ]),
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-reset" },
    );

    expect(fakeClient.requestCalls.map((call) => call.method)).not.toContain("thread/resume");
    expect(fakeClient.requestCalls.map((call) => call.method)).toContain("thread/start");
    const turnStart = fakeClient.requestCalls.find((call) => call.method === "turn/start");
    expect(turnStart?.params.input).toEqual([
      { type: "text", text: "[User]: restart here" },
    ]);
    expect(tools.messages).toEqual(["fresh thread after reset"]);
  });

  describe("room history when the first turn does not deliver it", () => {
    const answer: CodexRpcEvent[] = [
      { kind: "notification", method: "item/completed", params: { item: { type: "agentMessage", id: "answer", text: "Done." } } },
      { kind: "notification", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed", error: null } } },
    ];
    const sentAt = "2026-03-02T00:00:00.000Z";
    const remembered = (id: string, content: string, overrides: Partial<PlatformChatMessage> = {}): PlatformChatMessage => ({
      id, content, sender_id: "owner", sender_type: "User", sender_name: "owner",
      message_type: "text", metadata: {}, inserted_at: sentAt, updated_at: sentAt, ...overrides,
    });
    const turnInputsOf = (clients: FakeCodexClient[]) => clients
      .flatMap((client) => client.requestCalls)
      .filter((call) => call.method === "turn/start")
      .map((call) => (call.params.input as Array<{ text: string }>).map(({ text }) => text));
    /** Hands out `clients` in order; an error stands for a client that fails to start. */
    const factoryOf = (clients: Array<FakeCodexClient | Error>) => {
      const unused = [...clients];
      return async () => {
        const next = unused.shift();
        if (!(next instanceof FakeCodexClient)) throw next ?? new Error("No more fake Codex clients");
        return next;
      };
    };
    // Only the clock is faked, so the client-start cooldown can pass between turns.
    const passStartCooldown = () => {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
      onTestFinished(() => { vi.useRealTimers(); });
    };
    const rejectFirstTurnStart = (error: Error) => {
      let rejected = false;
      return (method: string, params: Record<string, unknown>) => {
        if (method === "turn/start" && !rejected) {
          rejected = true;
          throw error;
        }
        return defaultRequestHandler(method, params);
      };
    };

    it.each([
      {
        failure: "Codex rejects turn/start and the thread is kept",
        clients: () => [new FakeCodexClient({
          requestHandler: rejectFirstTurnStart(new CodexJsonRpcError(-32600, "model not available")),
          events: [...answer, ...answer],
        })],
      },
      {
        failure: "the transport fails during turn/start and the client is replaced",
        clients: () => [
          new FakeCodexClient({ requestHandler: rejectFirstTurnStart(new Error("app-server transport closed")) }),
          new FakeCodexClient({ events: [...answer, ...answer] }),
        ],
      },
      {
        failure: "the transport closes after turn/start was accepted and the client is replaced",
        clients: () => [
          new FakeCodexClient({ events: [{ kind: "notification", method: "transport/closed", params: {} }] }),
          new FakeCodexClient({ events: [...answer, ...answer] }),
        ],
      },
    ])("reaches the next accepted turn exactly once: $failure", async ({ clients: createClients }) => {
      const clients = createClients();
      const adapter = new CodexAdapter({ factory: factoryOf(clients), config: { cwd: tmpRoot() } });
      await using platform = await BandPlatform.start(adapter, [person("owner")]);
      platform.rest.remember("room-1", remembered("earlier", "the launch code is 42"));
      const room = await platform.room("room-1");

      expect((await room.sayAndSettle("owner", "first")).outcome).toBe("failed");
      expect((await room.sayAndSettle("owner", "second")).outcome).toBe("processed");
      expect((await room.sayAndSettle("owner", "third")).outcome).toBe("processed");

      const turnInputs = turnInputsOf(clients);
      expect(turnInputs).toHaveLength(3);
      expect(turnInputs[0]).toContainEqual(expect.stringMatching(/^\[Conversation History\][^]*\n\[owner\]: the launch code is 42$/));
      expect(turnInputs[1]).toEqual([
        expect.stringMatching(/^\[Conversation History\][^]*\n\[owner\]: the launch code is 42\n\[owner\]: first$/),
        "[owner]: second",
      ]);
      expect(turnInputs[2]).toEqual(["[owner]: third"]);
    });

    describe.each([
      { ending: "the client fails to start", first: "first", outcome: "failed", failedStarts: [new Error("spawn failed")] },
      { ending: "it is a local command", first: "/status", outcome: "processed", failedStarts: [] },
    ])("when the first turn ends before a thread exists: $ending", ({ first, outcome, failedStarts }) => {
      it("sends the history with the next turn, once", async () => {
        const client = new FakeCodexClient({ events: [...answer, ...answer] });
        const adapter = new CodexAdapter({ factory: factoryOf([...failedStarts, client]), config: { cwd: tmpRoot() } });
        await using platform = await BandPlatform.start(adapter, [person("owner")]);
        platform.rest.remember("room-1", remembered("earlier", "the launch code is 42"));
        const room = await platform.room("room-1");

        expect((await room.sayAndSettle("owner", first)).outcome).toBe(outcome);
        passStartCooldown();
        expect((await room.sayAndSettle("owner", "second")).outcome).toBe("processed");
        expect((await room.sayAndSettle("owner", "third")).outcome).toBe("processed");

        const turnInputs = turnInputsOf([client]);
        expect(turnInputs).toHaveLength(2);
        expect(turnInputs[0][0]).toMatch(/^\[Conversation History\][^]*\n\[owner\]: the launch code is 42\n/);
        expect(turnInputs[0].at(-1)).toBe("[owner]: second");
        expect(turnInputs[0].filter((text) => text.includes("second"))).toHaveLength(1);
        expect(turnInputs[1]).toEqual(["[owner]: third"]);
      });

      it("still resumes the earlier session's thread on the next turn", async () => {
        const client = new FakeCodexClient({ events: answer });
        const adapter = new CodexAdapter({ factory: factoryOf([...failedStarts, client]), config: { cwd: tmpRoot() } });
        await using platform = await BandPlatform.start(adapter, [person("owner")]);
        platform.rest.remember("room-1", remembered("earlier", "the launch code is 42"));
        platform.rest.remember("room-1", remembered("mapping", "Codex thread status: mapped", {
          sender_id: AGENT_ID, sender_type: "Agent", message_type: "task", metadata: { codex_thread_id: "thread-earlier" },
        }));
        const room = await platform.room("room-1");

        expect((await room.sayAndSettle("owner", first)).outcome).toBe(outcome);
        passStartCooldown();
        expect((await room.sayAndSettle("owner", "second")).outcome).toBe("processed");

        expect(client.requestCalls.filter(({ method }) => method.startsWith("thread/")).map(({ method, params }) => [method, params.threadId]))
          .toEqual([["thread/resume", "thread-earlier"]]);
        expect(turnInputsOf([client]).flat()).not.toContainEqual(expect.stringContaining("the launch code is 42"));
      });
    });

    it("does not reach a session reset after the rejected turn", async () => {
      const client = new FakeCodexClient({
        requestHandler: rejectFirstTurnStart(new CodexJsonRpcError(-32600, "model not available")),
        events: answer,
      });
      const adapter = new CodexAdapter({ factory: async () => client, config: { cwd: tmpRoot() } });
      await using platform = await BandPlatform.start(adapter, [person("owner")]);
      platform.rest.remember("room-1", remembered("earlier", "the launch code is 42"));
      const room = await platform.room("room-1");

      expect((await room.sayAndSettle("owner", "first")).outcome).toBe("failed");
      const reset = await room.say("owner", "start over", { metadata: { linear_reset_room_session: true } });
      expect(await room.outcome(reset)).toBe("processed");

      expect(turnInputsOf([client])[1]).toEqual(["[owner]: start over"]);
    });

    it("keeps re-sent history in time order, and entries without an id apart", async () => {
      const client = new FakeCodexClient({
        requestHandler: rejectFirstTurnStart(new CodexJsonRpcError(-32600, "model not available")),
        events: answer,
      });
      const adapter = new CodexAdapter({ factory: async () => client, config: { cwd: tmpRoot() } });
      await adapter.onStarted("Codex Agent", "Codex test agent");
      const entry = (content: string, minute: number, id?: string) => ({
        id, content, sender_name: "owner", message_type: "text", created_at: new Date(Date.UTC(2026, 2, 2, 0, minute)).toISOString(),
      });
      const [a, b, c] = [entry("A", 2, "a"), entry("B", 3, "b"), entry("C", 4, "c")];
      const turn = (current: typeof a, raw: Array<Record<string, unknown>>, isSessionBootstrap: boolean) => adapter.onMessage(
        { ...makeMessage(current.content), id: current.id! }, new ToolSchemaFakeTools(), new HistoryProvider(raw), null, null,
        { isSessionBootstrap, roomId: "room-1" },
      );

      // B and C were already queued when A's turn read the room.
      await expectTurnFailed(turn(a, [entry("old one", 0), entry("old two", 1), b, c], true));
      await turn(b, [entry("live without id", 1), a, b], false);

      expect(turnInputsOf([client])[1][0].split("\n").slice(2))
        .toEqual(["old one", "old two", "live without id", "A", "C"].map((content) => `[owner]: ${content}`));
    });
  });
});
