import { beforeEach, describe, expect, it, vi } from "vitest";


const phoenixMock = await vi.hoisted(() => import("../support/fakes/band/fakePhoenixSocket"));

vi.mock("phoenix", () => ({
  Channel: phoenixMock.FakeChannel,
  Socket: phoenixMock.FakeSocket,
}));

import { PhoenixChannelsTransport } from "../../src/platform/streaming/PhoenixChannelsTransport";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("PhoenixChannelsTransport", () => {
  beforeEach(() => {
    phoenixMock.reset();
  });

  describe("topic rejoin", () => {
    async function connectedWith(...topics: string[]) {
      const transport = new PhoenixChannelsTransport({ wsUrl: "wss://example.test/socket", apiKey: "key-1" });
      await transport.connect();
      for (const topic of topics) {
        await transport.join(topic, {});
      }
      const observer = vi.fn();
      transport.onTopicRejoined(observer);
      return { transport, observer, socket: phoenixMock.FakeSocket.instances[0] };
    }

    it("does not notify for a topic's initial join", async () => {
      const transport = new PhoenixChannelsTransport({ wsUrl: "wss://example.test/socket", apiKey: "key-1" });
      const observer = vi.fn();
      transport.onTopicRejoined(observer);

      await transport.connect();
      await transport.join("room:1", {});
      await flush();

      expect(observer).not.toHaveBeenCalled();
    });

    it("notifies once, with the topic, when a joined channel rejoins on a socket that never dropped", async () => {
      const { observer, socket } = await connectedWith("room:1", "room:2");

      socket?.channels.get("room:1")?.settleRejoin("ok");
      await flush();

      expect(observer).toHaveBeenCalledTimes(1);
      expect(observer).toHaveBeenCalledWith("room:1");
    });

    it("waits for the rejoin that succeeds, not for the attempts that fail", async () => {
      const { observer, socket } = await connectedWith("room:1");
      const channel = socket?.channels.get("room:1");

      channel?.settleRejoin("error");
      channel?.settleRejoin("timeout");
      await flush();
      expect(observer).not.toHaveBeenCalled();

      channel?.settleRejoin("ok");
      await flush();
      expect(observer).toHaveBeenCalledTimes(1);
    });

    it("leaves a rejoin that a reconnect generation was waiting on to that reconnect", async () => {
      const { observer, socket } = await connectedWith("room:1");

      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      await flush();

      expect(observer).not.toHaveBeenCalled();
    });

    it("does not notify for a rejoin while the topic's leave is still in flight", async () => {
      const { transport, observer, socket } = await connectedWith("room:1");
      const channel = socket?.channels.get("room:1");
      if (channel) {
        channel.leaveOutcome = "pending";
      }

      const leave = transport.leave("room:1");
      await Promise.resolve();
      channel?.settleRejoin("ok");
      await flush();
      expect(observer).not.toHaveBeenCalled();

      channel?.settleLeave("ok");
      await leave;
    });

    it("stops notifying an observer that unsubscribed, and keeps notifying the rest when one throws", async () => {
      const { transport, observer, socket } = await connectedWith("room:1");
      const unsubscribed = vi.fn();
      transport.onTopicRejoined(unsubscribed)();
      transport.onTopicRejoined(() => {
        throw new Error("observer failed");
      });
      const last = vi.fn();
      transport.onTopicRejoined(last);

      socket?.channels.get("room:1")?.settleRejoin("ok");
      await flush();

      expect(unsubscribed).not.toHaveBeenCalled();
      expect(observer).toHaveBeenCalledTimes(1);
      expect(last).toHaveBeenCalledTimes(1);
    });
  });

  describe("reconnect snapshot", () => {
    it("does not invoke the reconnect observer for the initial socket open", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      const observer = vi.fn();
      transport.onReconnected(observer);

      await transport.connect();
      await transport.join("room:1", {});
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(observer).not.toHaveBeenCalled();
    });

    it("invokes the observer only after every snapshotted topic settles", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      await transport.connect();
      await transport.join("room:1", {});
      await transport.join("room:2", {});

      const observer = vi.fn();
      transport.onReconnected(observer);

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(observer).not.toHaveBeenCalled();

      socket?.channels.get("room:2")?.settleRejoin("ok");
      await vi.waitFor(() => expect(observer).toHaveBeenCalledTimes(1));
      expect(observer).toHaveBeenCalledWith({
        generation: 1,
        attemptedTopics: new Set(["room:1", "room:2"]),
        joinedTopics: new Set(["room:1", "room:2"]),
      });
    });

    it("includes agent_control in the reconnect snapshot alongside room topics, matching production's always-set agentId", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
        agentId: "agent-1",
      });
      await transport.connect();
      await transport.join("room:1", {});

      const observer = vi.fn();
      transport.onReconnected(observer);

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      socket?.channels.get("agent_control:agent-1")?.settleRejoin("ok");

      await vi.waitFor(() => expect(observer).toHaveBeenCalledTimes(1));
      expect(observer).toHaveBeenCalledWith({
        generation: 1,
        attemptedTopics: new Set(["room:1", "agent_control:agent-1"]),
        joinedTopics: new Set(["room:1", "agent_control:agent-1"]),
      });
    });

    it("holds post-open topic events until the reconnect observer establishes the recovery boundary", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      const order: string[] = [];
      let releaseObserver: (() => void) | undefined;
      const observerReleased = new Promise<void>((resolve) => {
        releaseObserver = resolve;
      });

      await transport.connect();
      await transport.join("room:1", {
        message_created: () => {
          order.push("message");
        },
      });
      transport.onReconnected(async () => {
        order.push("reconnected");
        await observerReleased;
      });

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.emit("message_created", {});
      socket?.channels.get("room:1")?.settleRejoin("ok");

      await vi.waitFor(() => expect(order).toEqual(["reconnected"]));
      releaseObserver?.();
      await vi.waitFor(() => expect(order).toEqual(["reconnected", "message"]));
    });

    it("delivers events for any buffering-exempt topic before reconnect reconciliation settles", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      const delivered: string[] = [];

      await transport.connect();
      await transport.join("room:held", {});
      await transport.join(
        "room:exempt",
        {
          message_created: () => {
            delivered.push("message");
          },
        },
        { exemptFromBuffering: true },
      );

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:exempt")?.emit("message_created", {});

      expect(delivered).toEqual(["message"]);
    });

    it("holds a replacement join until reconnect reconciliation completes", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      let releaseObserver: (() => void) | undefined;
      const observerReleased = new Promise<void>((resolve) => {
        releaseObserver = resolve;
      });
      const observer = vi.fn(async () => observerReleased);

      await transport.connect();
      await transport.join("room:1", {});
      transport.onReconnected(observer);

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      await vi.waitFor(() => expect(observer).toHaveBeenCalledTimes(1));

      await transport.leave("room:1");
      const replacementJoin = transport.join("room:1", {});
      let joined = false;
      void replacementJoin.then(() => {
        joined = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(joined).toBe(false);

      releaseObserver?.();
      await replacementJoin;
      expect(joined).toBe(true);
    });

    it("delivers agent_control supersede without waiting for room-topic settlement", async () => {
      const onTerminal = vi.fn();
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
        agentId: "agent-1",
      });
      transport.onTerminal(onTerminal);
      await transport.connect();
      await transport.join("room:1", {});

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("agent_control:agent-1")?.settleRejoin("ok");
      socket?.channels.get("agent_control:agent-1")?.emit("supersede", {
        reason: "session.already_connected",
        message: "Superseded by another session",
        correlation_id: "supersede-1",
      });

      expect(onTerminal).toHaveBeenCalledTimes(1);
    });

    it("omits topics whose rejoin settles as rejected or timed out", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      await transport.connect();
      await transport.join("room:1", {});
      await transport.join("room:2", {});
      await transport.join("room:3", {});

      const observer = vi.fn();
      transport.onReconnected(observer);

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      socket?.channels.get("room:2")?.settleRejoin("error");
      socket?.channels.get("room:3")?.settleRejoin("timeout");

      await vi.waitFor(() => expect(observer).toHaveBeenCalledTimes(1));
      expect(observer).toHaveBeenCalledWith({
        generation: 1,
        attemptedTopics: new Set(["room:1", "room:2", "room:3"]),
        joinedTopics: new Set(["room:1"]),
      });
    });

    it("removes a topic from the pending snapshot when it is explicitly left before settling", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      await transport.connect();
      await transport.join("room:1", {});
      await transport.join("room:2", {});

      const observer = vi.fn();
      transport.onReconnected(observer);

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      await transport.leave("room:2");

      await vi.waitFor(() => expect(observer).toHaveBeenCalledTimes(1));
      expect(observer).toHaveBeenCalledWith({
        generation: 1,
        attemptedTopics: new Set(["room:1", "room:2"]),
        joinedTopics: new Set(["room:1"]),
      });
    });

    it("drops an incomplete generation superseded by a newer open and publishes only the new recovery", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      await transport.connect();
      await transport.join("room:1", {});
      await transport.join("room:2", {});

      const observer = vi.fn();
      transport.onReconnected(observer);

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      // room:2 never settles for this generation before a second open fires.
      await new Promise((resolve) => setTimeout(resolve, 0));

      socket?.emitOpen();

      // An incomplete observation has no outcome. Publishing its partial
      // success would let reconciliation act on an obsolete socket attempt.
      expect(observer).not.toHaveBeenCalled();

      socket?.channels.get("room:1")?.settleRejoin("ok");
      socket?.channels.get("room:2")?.settleRejoin("ok");

      await vi.waitFor(() => expect(observer).toHaveBeenCalledTimes(1));
      expect(observer).toHaveBeenNthCalledWith(1, {
        generation: 2,
        attemptedTopics: new Set(["room:1", "room:2"]),
        joinedTopics: new Set(["room:1", "room:2"]),
      });
    });

    it("logs a reconnect observer failure instead of leaking an unhandled rejection, and still flushes buffered events afterward", async () => {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const onMessage = vi.fn();
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
        logger,
      });
      await transport.connect();
      await transport.join("room:1", { message_created: onMessage });

      const failure = new Error("observer boom");
      transport.onReconnected(() => {
        throw failure;
      });

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.emit("message_created", { id: "buffered-1" });
      expect(onMessage).not.toHaveBeenCalled();

      socket?.channels.get("room:1")?.settleRejoin("ok");

      await vi.waitFor(() =>
        expect(logger.error).toHaveBeenCalledWith(
          "Reconnect observer failed",
          expect.objectContaining({ generation: 1, error: failure }),
        ),
      );

      // The failing observer must not wedge the transport in buffering
      // state forever: the event it buffered still gets delivered once the
      // generation finishes settling.
      await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith({ id: "buffered-1" }));
    });

    it("stops notifying an observer once it unsubscribes", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      await transport.connect();
      await transport.join("room:1", {});

      const observer = vi.fn();
      const unsubscribe = transport.onReconnected(observer);
      unsubscribe();

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(observer).not.toHaveBeenCalled();
    });

    it("does not deliver a buffered event for a topic that was explicitly left before its generation settles", async () => {
      const onMessage = vi.fn(async () => {});
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      await transport.connect();
      await transport.join("room:1", { message: onMessage });

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();

      // Arrives mid-reconnect, before room:1's rejoin has settled, so it is
      // buffered rather than delivered immediately.
      socket?.channels.get("room:1")?.emit("message", { body: "buffered" });
      expect(onMessage).not.toHaveBeenCalled();

      // The room is torn down (e.g. by reconciliation) before it ever
      // settles — removing the last pending topic finalizes the generation
      // and flushes the buffer.
      await transport.leave("room:1");
      await new Promise((resolve) => setTimeout(resolve, 0));

      // The left topic's already-queued event must not fire against a
      // handler that no longer has a live subscription.
      expect(onMessage).not.toHaveBeenCalled();
    });

    it("does not deliver an old generation to an observer registered by a later session", async () => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
      });
      await transport.connect();
      await transport.join("room:1", {});

      let releaseOldObserver: (() => void) | undefined;
      const oldObserverReleased = new Promise<void>((resolve) => {
        releaseOldObserver = resolve;
      });
      const oldObserver = vi.fn(async () => oldObserverReleased);
      const unregisterOldObserver = transport.onReconnected(oldObserver);

      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitOpen();
      socket?.channels.get("room:1")?.settleRejoin("ok");
      await vi.waitFor(() => expect(oldObserver).toHaveBeenCalledTimes(1));

      unregisterOldObserver();
      await transport.disconnect();
      await transport.connect();
      const newObserver = vi.fn();
      transport.onReconnected(newObserver);

      releaseOldObserver?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(newObserver).not.toHaveBeenCalled();
    });
  });
});
