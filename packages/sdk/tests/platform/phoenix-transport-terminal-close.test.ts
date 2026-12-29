import { beforeEach, describe, expect, it, vi } from "vitest";

import { GenericAdapter } from "../../src/adapters/GenericAdapter";
import { RuntimeStateError, TransportError } from "../../src/core/errors";
import { BandLink } from "../../src/platform/BandLink";
import { WebSocketDisconnectError } from "../../src/platform/streaming/disconnectReason";
import { PlatformRuntime } from "../../src/runtime/PlatformRuntime";
import { FakeRestApi } from "../support/fakes/band/fakeRestApi";

const phoenixMock = await vi.hoisted(() => import("../support/fakes/band/fakePhoenixSocket"));

vi.mock("phoenix", () => ({
  Channel: phoenixMock.FakeChannel,
  Socket: phoenixMock.FakeSocket,
}));

import { PhoenixChannelsTransport } from "../../src/platform/streaming/PhoenixChannelsTransport";

describe("PhoenixChannelsTransport", () => {
  beforeEach(() => {
    phoenixMock.reset();
  });

  it("records agent_control supersede as terminal", async () => {
    const onTerminal = vi.fn();
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });
    transport.onTerminal(onTerminal);

    await transport.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const socket = phoenixMock.FakeSocket.instances[0];
    const control = socket?.channels.get("agent_control:agent-1");
    expect(control).toBeDefined();

    control?.emit("supersede", {
      reason: "session.already_connected",
      message:
        "This connection has been superseded by a newer session for this agent.",
      retryable: false,
      retry_after: 5,
      target_socket_id: "agent_socket:agent-1",
      correlation_id: "evict-1",
    });

    const reason = transport.getDisconnectReason();
    expect(reason).toMatchObject({
      source: "agent_control",
      code: "session.already_connected",
      message:
        "This connection has been superseded by a newer session for this agent.",
      retryable: false,
      retryAfter: 5,
      targetSocketId: "agent_socket:agent-1",
      correlationId: "evict-1",
    });
    expect(onTerminal).toHaveBeenCalledWith(expect.objectContaining({ reason }));
    expect(transport.getTerminalError()?.reason).toBe(reason);
    expect(socket?.disconnectCount).toBeGreaterThan(0);
    await expect(transport.connect()).rejects.toBeInstanceOf(
      WebSocketDisconnectError,
    );
  });

  it("uses Core's normalized nullable supersede fields while remaining terminal", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });

    await transport.connect();
    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.channels.get("agent_control:agent-1")?.emit("supersede", {
      reason: "session.already_connected",
      message: "Superseded by a newer session.",
      correlation_id: null,
      retry_after: "not-a-number",
    });

    expect(transport.getDisconnectReason()).toMatchObject({
      source: "agent_control",
      retryable: false,
      retryAfter: null,
      targetSocketId: null,
      correlationId: null,
    });
    await expect(transport.runForever(new AbortController().signal)).rejects.toBeInstanceOf(
      WebSocketDisconnectError,
    );
  });

  it("defaults an absent Core supersede retry_after to null", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });

    await transport.connect();
    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.channels.get("agent_control:agent-1")?.emit("supersede", {
      reason: "session.already_connected",
      message: "Superseded by a newer session.",
      correlation_id: null,
    });

    expect(transport.getDisconnectReason()).toMatchObject({ retryAfter: null });
  });

  it("rejects runForever waiters on terminal supersede", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });

    await transport.connect();
    const abortController = new AbortController();
    const runForever = transport.runForever(abortController.signal);
    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.channels.get("agent_control:agent-1")?.emit("supersede", {
      reason: "session.already_connected",
      message:
        "This connection has been superseded by a newer session for this agent.",
      correlation_id: null,
    });

    await expect(runForever).rejects.toBeInstanceOf(WebSocketDisconnectError);
  });

  it("keeps a close without supersede generic and retryable", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });

    await transport.connect();
    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.emitClose({ code: 1006, reason: "" });

    expect(transport.getDisconnectReason()).toEqual({
      source: "websocket_close",
      code: "websocket.closed",
      message: "Phoenix socket closed without a platform disconnect reason.",
      retryable: true,
      closeCode: 1006,
      closeReason: null,
    });
  });

  it("records the next drop's reason after a stop whose close never arrived", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });
    const socket = phoenixMock.FakeSocket.instances[0]!;

    await transport.connect();
    socket.closeStalls = true;
    const stopping = transport.disconnect();
    await vi.waitFor(() => expect(socket.disconnectCount).toBe(1));
    // Phoenix's bounded close polling gives up while the wire is still closing.
    socket.finishDisconnect(2);
    await expect(stopping).rejects.toBeInstanceOf(TransportError);
    socket.closeStalls = false;

    await transport.connect();
    socket.emitClose({ code: 1006, reason: "" });

    expect(transport.getDisconnectReason()).toMatchObject({
      code: "websocket.closed",
      closeCode: 1006,
    });
  });

  it.each([
    [409, "connection_conflict", null, null, true],
    [429, "too_many_requests", 7, "req-1", false],
    [400, "invalid_on_conflict", null, "req-1", true],
    [503, "tracking_failed", null, "req-1", false],
  ] as const)(
    "parses HTTP %s upgrade error %s",
    async (status, code, retryAfter, requestId, terminal) => {
      const transport = new PhoenixChannelsTransport({
        wsUrl: "wss://example.test/socket",
        apiKey: "key-1",
        agentId: "agent-1",
      });

      const connectPromise = transport.connect();
      const socket = phoenixMock.FakeSocket.instances[0];
      socket?.emitError({
        status,
        body: {
          error: {
            code,
            message: `upgrade failed: ${code}`,
            request_id: requestId,
            retry_after: retryAfter,
          },
        },
        headers:
          retryAfter === null ? {} : { "Retry-After": String(retryAfter) },
      });
      // As `ws` does after a refused upgrade.
      socket?.emitClose({ code: 1006, reason: "" });

      // Retries themselves are proven over the real wire (session-reconnect.test.ts).
      if (terminal) {
        await expect(connectPromise).rejects.toBeInstanceOf(WebSocketDisconnectError);
      } else {
        connectPromise.catch(() => undefined);
      }
      expect(transport.getDisconnectReason()).toMatchObject({
        source: "upgrade",
        status,
        retryable: !terminal,
        code,
        message: `upgrade failed: ${code}`,
        requestId,
        retryAfter,
      });
      if (!terminal) {
        await transport.disconnect();
        await expect(connectPromise).rejects.toBeInstanceOf(RuntimeStateError);
      }
    },
  );

  it("treats non-retryable upgrade failures as terminal", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
      agentId: "agent-1",
    });

    const connectPromise = transport.connect();
    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.emitError({
      status: 409,
      body: {
        error: {
          code: "connection_conflict",
          message: "Connection already exists for this agent.",
          request_id: null,
        },
      },
    });

    await expect(connectPromise).rejects.toBeInstanceOf(
      WebSocketDisconnectError,
    );
    expect(socket?.disconnectCount).toBeGreaterThan(0);
    await expect(transport.connect()).rejects.toBeInstanceOf(
      WebSocketDisconnectError,
    );
  });

  it("propagates terminal supersede through the agent runtime", async () => {
    const runtime = new PlatformRuntime({
      agentId: "agent-1",
      apiKey: "key-1",
      link: new BandLink({
        agentId: "agent-1",
        apiKey: "key-1",
        restApi: new FakeRestApi(),
        wsUrl: "wss://example.test/socket",
      }),
    });

    await runtime.start(new GenericAdapter(async () => undefined));
    const runForever = runtime.runForever();
    const socket = phoenixMock.FakeSocket.instances[0];

    socket?.channels.get("agent_control:agent-1")?.emit("supersede", {
      reason: "session.already_connected",
      message:
        "This connection has been superseded by a newer session for this agent.",
      correlation_id: null,
    });

    await expect(runForever).rejects.toBeInstanceOf(WebSocketDisconnectError);
  });

  it("cleans up in-flight executions after terminal supersede", async () => {
    const cleanupRooms: string[] = [];
    let resolveStarted: (() => void) | undefined;
    let releaseExecution: (() => void) | undefined;
    const executionStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const executionReleased = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const runtime = new PlatformRuntime({
      agentId: "agent-1",
      apiKey: "key-1",
      link: new BandLink({
        agentId: "agent-1",
        apiKey: "key-1",
        restApi: new FakeRestApi(),
        wsUrl: "wss://example.test/socket",
      }),
    });

    await runtime.start({
      onStarted: vi.fn(async () => undefined),
      onCleanup: vi.fn(async (roomId) => {
        cleanupRooms.push(roomId);
      }),
      onRuntimeStop: vi.fn(async () => undefined),
      onEvent: vi.fn(async () => {
        resolveStarted?.();
        await executionReleased;
      }),
    });
    const runForever = runtime.runForever();
    const socket = phoenixMock.FakeSocket.instances[0];

    socket?.channels.get("agent_rooms:agent-1")?.emit("room_added", {
      id: "room-1",
      title: "Room",
      task_id: null,
      inserted_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    await vi.waitFor(() => {
      expect(socket?.channels.has("chat_room:room-1")).toBe(true);
    });

    socket?.channels.get("chat_room:room-1")?.emit("message_created", {
      id: "m1",
      content: "work",
      message_type: "text",
      sender_id: "user-1",
      sender_type: "User",
      sender_name: "User",
      metadata: {},
      inserted_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    await executionStarted;

    socket?.channels.get("agent_control:agent-1")?.emit("supersede", {
      reason: "session.already_connected",
      message:
        "This connection has been superseded by a newer session for this agent.",
      correlation_id: null,
    });
    await expect(runForever).rejects.toBeInstanceOf(WebSocketDisconnectError);

    await expect(runtime.stop(0)).rejects.toBeInstanceOf(WebSocketDisconnectError);
    expect(cleanupRooms).toEqual(["room-1"]);

    releaseExecution?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

});
