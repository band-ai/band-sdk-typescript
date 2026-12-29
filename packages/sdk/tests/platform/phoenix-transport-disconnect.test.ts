import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentControlTopic } from "@band-ai/band-sdk-core";

import { TransportError } from "../../src/core/errors";
import { WebSocketDisconnectError } from "../../src/platform/streaming/disconnectReason";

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

  it("forgets local channel ownership when a disconnect leave fails", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();
    await transport.join("room:failed-leave", {});

    const socket = phoenixMock.FakeSocket.instances[0];
    const oldChannel = socket?.channels.get("room:failed-leave");
    if (oldChannel) {
      oldChannel.leaveOutcome = "error";
    }

    await expect(transport.disconnect()).rejects.toBeInstanceOf(TransportError);
    expect(socket?.channels.has("room:failed-leave")).toBe(false);

    await transport.connect();
    await expect(transport.join("room:failed-leave", {})).resolves.toBeUndefined();
    expect(socket?.channels.has("room:failed-leave")).toBe(true);
  });

  it("waits for the raw socket to close before completing disconnect", async () => {
    const transport = new PhoenixChannelsTransport({ wsUrl: "wss://example.test/socket", apiKey: "key-1" });
    await transport.connect();
    const socket = phoenixMock.FakeSocket.instances[0]!;
    socket.closeStalls = true;
    let stopped = false;
    const stopping = transport.disconnect().then(() => { stopped = true; });
    await vi.waitFor(() => expect(socket.disconnectCount).toBe(1));
    expect(stopped).toBe(false);
    socket.finishDisconnect();
    await stopping;
    expect(stopped).toBe(true);
  });

  it("reports incomplete socket closure and failed leaves together, while clearing channel ownership", async () => {
    const transport = new PhoenixChannelsTransport({ wsUrl: "wss://example.test/socket", apiKey: "key-1" });
    await transport.connect();
    await transport.join("room:failed-close", {});
    const socket = phoenixMock.FakeSocket.instances[0]!;
    socket.channels.get("room:failed-close")!.leaveOutcome = "error";
    socket.closeStalls = true;
    const stopping = transport.disconnect();
    const rejected = expect(stopping).rejects.toMatchObject({
      errors: [expect.any(TransportError), expect.objectContaining({ message: "Phoenix socket close handshake did not finish" })],
    });
    await vi.waitFor(() => expect(socket.disconnectCount).toBe(1));
    socket.finishDisconnect(2);
    await rejected;
    expect(socket.channels.has("room:failed-close")).toBe(false);
    expect(transport.isConnected()).toBe(false);
  });

  describe("once stopped, refuses phoenix's own reconnects", () => {
    type FakeSocket = InstanceType<typeof phoenixMock.FakeSocket>;
    const CONTROL_TOPIC = agentControlTopic("agent-1");

    it.each<{
      name: string;
      agentId?: string;
      terminal: boolean;
      stop: (transport: PhoenixChannelsTransport, socket: FakeSocket) => Promise<void>;
    }>([
      {
        name: "disconnect()",
        agentId: "agent-1",
        terminal: false,
        stop: async (transport) => {
          await transport.connect();
          await transport.disconnect();
        },
      },
      {
        name: "a supersede",
        agentId: "agent-1",
        terminal: true,
        stop: async (transport, socket) => {
          await transport.connect();
          await flush();
          socket.channels.get(CONTROL_TOPIC)?.emit("supersede", {
            reason: "session.already_connected",
            message: "superseded",
            retryable: false,
            correlation_id: null,
          });
        },
      },
      {
        name: "a non-retryable upgrade failure",
        agentId: "agent-1",
        terminal: true,
        stop: async (transport, socket) => {
          const connecting = transport.connect();
          socket.emitError({
            status: 409,
            body: { error: { code: "connection_conflict", message: "conflict", request_id: null } },
          });
          await expect(connecting).rejects.toBeInstanceOf(WebSocketDisconnectError);
        },
      },
    ])("after $name", async ({ agentId, terminal, stop }) => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
        agentId,
      });
      const socket = phoenixMock.FakeSocket.instances[0]!;
      await stop(transport, socket);

      // The call phoenix's reconnect timer makes.
      const connectsBefore = socket.connectCount;
      socket.connect();
      await flush();
      expect(socket.connectCount).toBe(connectsBefore);
      expect(transport.isConnected()).toBe(false);

      if (terminal) {
        await expect(transport.connect()).rejects.toBeInstanceOf(WebSocketDisconnectError);
      } else {
        await transport.connect();
        expect(transport.isConnected()).toBe(true);
      }
    });
  });

});
