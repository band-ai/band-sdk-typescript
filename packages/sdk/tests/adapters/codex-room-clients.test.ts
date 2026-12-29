import { realpathSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { CodexAdapter } from "../../src/adapters/codex";
import { HistoryProvider } from "../../src/runtime/types";
import { expectTurnFailed } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { roomWorkspacePath, tmpRoot } from "../support/utils/tempWorkspace";
import { FakeCodexClient, defaultRequestHandler } from "../support/fakes/agents/fakeCodexClient";
import { ToolSchemaFakeTools } from "../support/fakes/band/toolSchemaFakeTools";

describe("CodexAdapter", () => {
  describe("per-room clients", () => {
    function answeringClient(text: string): FakeCodexClient {
      return new FakeCodexClient({
        events: [
          { kind: "notification", method: "item/completed", params: { item: { type: "agentMessage", id: "msg-1", text } } },
          { kind: "notification", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed", error: null } } },
        ],
      });
    }

    function turnIn(adapter: CodexAdapter, roomId: string, tools = new ToolSchemaFakeTools()): Promise<void> {
      return adapter.onMessage(makeMessage(`hello from ${roomId}`, roomId), tools, new HistoryProvider([]), null, null, {
        isSessionBootstrap: true,
        roomId,
      });
    }

    it("starts no Codex client until a room's first message", async () => {
      const factory = vi.fn(async () => answeringClient("hi"));
      const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory });

      await adapter.onStarted("Codex Agent", "Codex parity adapter");

      expect(factory).not.toHaveBeenCalled();
    });

    it("gives each room its own client, started and threaded in that room's workspace", async () => {
      const root = tmpRoot();
      const clients = new Map<string, FakeCodexClient>();
      const factory = vi.fn(async ({ roomId }: { roomId: string; cwd: string }) => {
        const client = answeringClient(`answer for ${roomId}`);
        clients.set(roomId, client);
        return client;
      });
      const adapter = new CodexAdapter({ config: { cwd: root }, factory });

      await adapter.onStarted("Codex Agent", "Codex parity adapter");
      await turnIn(adapter, "room-a");
      await turnIn(adapter, "room-b");

      expect(factory.mock.calls.map(([context]) => context)).toEqual([
        { roomId: "room-a", cwd: roomWorkspacePath(root, "room-a") },
        { roomId: "room-b", cwd: roomWorkspacePath(root, "room-b") },
      ]);
      for (const roomId of ["room-a", "room-b"]) {
        const threadStart = clients.get(roomId)?.requestCalls.find((call) => call.method === "thread/start");
        expect(threadStart?.params.cwd).toBe(roomWorkspacePath(root, roomId));
      }
    });

    it("starts each room's client in the folder workspaceForRoom names", async () => {
      const root = tmpRoot();
      const factory = vi.fn(async () => answeringClient("hi"));
      const adapter = new CodexAdapter({
        config: { workspaceForRoom: (roomId) => path.join(root, "custom", roomId) },
        factory,
      });

      await adapter.onStarted("Codex Agent", "Codex parity adapter");
      await turnIn(adapter, "room-a");

      expect(factory).toHaveBeenCalledWith({ roomId: "room-a", cwd: path.join(realpathSync(root), "custom", "room-a") });
    });

    it("rejects cwd together with workspaceForRoom when built", () => {
      expect(() => new CodexAdapter({ config: { cwd: tmpRoot(), workspaceForRoom: () => tmpRoot() } }))
        .toThrow("either cwd or workspaceForRoom");
    });

    it("keeps each concurrent room's events to that room", async () => {
      const adapter = new CodexAdapter({
        config: { cwd: tmpRoot() },
        factory: async ({ roomId }) => answeringClient(`answer for ${roomId}`),
      });
      const toolsA = new ToolSchemaFakeTools();
      const toolsB = new ToolSchemaFakeTools();

      await adapter.onStarted("Codex Agent", "Codex parity adapter");
      await Promise.all([turnIn(adapter, "room-a", toolsA), turnIn(adapter, "room-b", toolsB)]);

      expect(toolsA.messages).toEqual(["answer for room-a"]);
      expect(toolsB.messages).toEqual(["answer for room-b"]);
    });

    it("closes only the leaving room's client", async () => {
      const clients = new Map<string, FakeCodexClient>();
      const adapter = new CodexAdapter({
        config: { cwd: tmpRoot() },
        factory: async ({ roomId }) => {
          const client = answeringClient("hi");
          clients.set(roomId, client);
          return client;
        },
      });

      await adapter.onStarted("Codex Agent", "Codex parity adapter");
      await turnIn(adapter, "room-a");
      await turnIn(adapter, "room-b");
      await adapter.onCleanup("room-a");
      await vi.waitFor(() => expect(clients.get("room-a")?.closeCalls).toBe(1));

      expect(clients.get("room-b")?.closeCalls).toBe(0);
      await adapter.stop();
      expect(clients.get("room-b")?.closeCalls).toBe(1);
    });

    it("closes a client that finishes starting after its room left", async () => {
      let finishInitialize!: () => void;
      const initializing = new Promise<void>((resolve) => { finishInitialize = resolve; });
      const client = new FakeCodexClient({
        events: [
          { kind: "notification", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed", error: null } } },
        ],
        requestHandler: async (method, params) => {
          if (method === "initialize") {
            await initializing;
          }
          return defaultRequestHandler(method, params);
        },
      });
      const adapter = new CodexAdapter({ config: { cwd: tmpRoot() }, factory: async () => client });

      await adapter.onStarted("Codex Agent", "Codex parity adapter");
      const turn = turnIn(adapter, "room-a");
      await vi.waitFor(() => expect(client.requestCalls.map((call) => call.method)).toContain("initialize"));
      await adapter.onCleanup("room-a");
      finishInitialize();

      await expectTurnFailed(turn);
      await adapter.stop();
      expect(client.closeCalls).toBe(1);
    });

    it("keeps another room's client when one room's transport fails", async () => {
      const failing = new FakeCodexClient({
        requestHandler: (method, params) => {
          if (method === "turn/start") {
            throw new Error("app-server transport closed");
          }
          return defaultRequestHandler(method, params);
        },
      });
      const healthy = answeringClient("still here");
      const adapter = new CodexAdapter({
        config: { cwd: tmpRoot() },
        factory: async ({ roomId }) => roomId === "room-a" ? failing : healthy,
      });
      const toolsB = new ToolSchemaFakeTools();

      await adapter.onStarted("Codex Agent", "Codex parity adapter");
      await expectTurnFailed(turnIn(adapter, "room-a"));
      await turnIn(adapter, "room-b", toolsB);

      expect(failing.closeCalls).toBe(1);
      expect(healthy.closeCalls).toBe(0);
      expect(toolsB.messages).toEqual(["still here"]);
    });
  });
});
