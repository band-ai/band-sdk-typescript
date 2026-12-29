import { beforeEach, describe, expect, it, vi } from "vitest";

import { BandLink } from "../../src/platform/BandLink";
import { WebSocketDisconnectError } from "../../src/platform/streaming/disconnectReason";
import { FakeRestApi } from "../support/fakes/band/fakeRestApi";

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

  it("normalizes websocket URL and connects once", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket/websocket",
      apiKey: "key-1",
      agentId: "agent-1",
    });

    const socket = phoenixMock.FakeSocket.instances[0];
    expect(socket?.url).toBe("wss://example.test/socket");
    expect(socket?.params).toMatchObject({
      agent_id: "agent-1",
    });
    expect(socket?.params).not.toHaveProperty("api_key");

    await transport.connect();
    await transport.connect();
    expect(transport.isConnected()).toBe(true);
  });

  it("omits agent_id for a user connection, which the platform rejects when present", () => {
    new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "user-key",
    });

    expect(phoenixMock.FakeSocket.instances[0]?.params).not.toHaveProperty("agent_id");
  });

  it("passes explicit conflict policy as a socket param", () => {
    new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
      conflictPolicy: "reject",
    });

    expect(phoenixMock.FakeSocket.instances[0]?.params).toMatchObject({
      on_conflict: "reject",
    });
  });

  it("passes BandLink conflict policy into the socket params", () => {
    new BandLink({
      agentId: "agent-1",
      apiKey: "key-1",
      restApi: new FakeRestApi(),
      wsUrl: "wss://example.test/socket",
      conflictPolicy: "reject",
    });

    expect(phoenixMock.FakeSocket.instances[0]?.params).toMatchObject({
      on_conflict: "reject",
    });
  });

  it("does not report connected while mandatory agent_control join is pending", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });

    const socket = phoenixMock.FakeSocket.instances[0];
    if (socket) {
      const originalChannel = socket.channel.bind(socket);
      socket.channel = (topic: string) => {
        const channel = originalChannel(topic);
        if (topic === "agent_control:agent-1") {
          channel.joinOutcome = "pending";
        }
        return channel;
      };
    }

    const connectPromise = transport.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(transport.isConnected()).toBe(false);

    socket?.emitError({ status: 403 });
    await expect(connectPromise).rejects.toBeInstanceOf(WebSocketDisconnectError);
  });

  it("hands a failed mandatory agent_control join to Session as a dropped socket", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });
    let failedOnce = false;

    const socket = phoenixMock.FakeSocket.instances[0];
    if (socket) {
      const originalChannel = socket.channel.bind(socket);
      socket.channel = (topic: string) => {
        const channel = originalChannel(topic);
        if (topic === "agent_control:agent-1" && !failedOnce) {
          failedOnce = true;
          channel.joinOutcome = "error";
        }
        return channel;
      };
    }

    const connecting = transport.connect();
    await flush();
    // Not a local stop: the live socket is closed so phoenix reconnects as Session decides.
    expect(socket?.liveCloses).toBe(1);
    expect(socket?.disconnectCount).toBe(0);
    expect(transport.isConnected()).toBe(false);

    socket?.emitOpen();
    await connecting;
    expect(transport.isConnected()).toBe(true);
  });

  it("does not require agent_control when no agent id is configured", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });

    const socket = phoenixMock.FakeSocket.instances[0];
    if (socket) {
      const originalChannel = socket.channel.bind(socket);
      socket.channel = (topic: string) => {
        const channel = originalChannel(topic);
        channel.joinOutcome = "error";
        return channel;
      };
    }

    await expect(transport.connect()).resolves.toBeUndefined();
    expect(transport.isConnected()).toBe(true);
    expect(socket?.channels.has("agent_control:agent-1")).toBe(false);
  });

});
