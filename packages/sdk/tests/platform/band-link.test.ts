import { describe, expect, it, vi } from "vitest";
import { agentRoomsTopic, chatRoomTopic, roomParticipantsTopic } from "@band-ai/band-sdk-core";

import { BandLink } from "../../src/platform/BandLink";
import type { PlatformEvent } from "../../src/platform/events";
import {
  WebSocketDisconnectError,
  type WebSocketDisconnectReason,
} from "../../src/platform/streaming/disconnectReason";
import { RuntimeStateError, TransportError, UnsupportedFeatureError } from "../../src/core/errors";
import { FakeRestApi } from "../support/fakes/band/fakeRestApi";
import { FakeTransport } from "../support/fakes/band/fakeTransport";
import { recordConnectionChanges } from "../support/utils/connectionChanges";
import { makeLoggerSpy } from "../support/utils/loggerSpy";

const supersededReason = {
  source: "agent_control",
  code: "session.already_connected",
  message: "superseded",
  retryable: false,
  retryAfter: null,
  targetSocketId: null,
  correlationId: null,
} satisfies WebSocketDisconnectReason;

describe("BandLink event waiting", () => {
  it("normalizes subscribed events through Core without losing ordered delivery", async () => {
    const transport = new FakeTransport();
    const warn = vi.fn();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    });

    await link.subscribeAgentRooms();
    await link.subscribeRoom("room-1");
    await link.subscribeAgentContacts();

    await transport.emit("agent_rooms:agent-1", "room_added", {
      id: "room-1",
      title: "A real room",
      task_id: null,
      inserted_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      server_extra: "kept",
    });
    await transport.emit("room_participants:room-1", "participant_added", {
      id: "participant-1",
      name: "Participant",
      type: "Agent",
    });
    await transport.emit("chat_room:room-1", "message_created", {
      id: "message-1",
      content: "@participant hello",
      message_type: "text",
      sender_id: "sender-1",
      sender_type: "Agent",
      chat_room_id: 42,
      inserted_at: "2026-01-01T00:00:01Z",
      updated_at: "2026-01-01T00:00:01Z",
      server_extra: "kept",
    });

    const roomAdded = await link.nextEvent();
    const participantAdded = await link.nextEvent();
    const message = await link.nextEvent();
    expect([roomAdded?.type, participantAdded?.type, message?.type]).toEqual([
      "room_added",
      "participant_added",
      "message_created",
    ]);
    expect(message?.payload).toMatchObject({
      attachments: [],
      metadata: { mentions: [] },
      server_extra: "kept",
      chat_room_id: 42,
    });
    expect(message?.raw).toMatchObject({ server_extra: "kept" });

    const pending = link.nextEvent();
    await transport.emit("chat_room:room-1", "message_created", { id: "invalid" });
    await transport.emit("room_participants:room-1", "participant_removed", {
      id: "participant-1",
      name: "Participant",
      type: "Agent",
    });
    await expect(pending).resolves.toMatchObject({
      type: "participant_removed",
      payload: { id: "participant-1", name: "Participant", type: "Agent" },
    });
    expect(warn).toHaveBeenCalledWith(
      "Invalid message_created payload, dropping event",
      expect.objectContaining({
        issues: expect.any(Array),
        traceContext: null,
        roomId: "room-1",
      }),
    );
  });

  it("delivers Core's compact room and contact payloads", async () => {
    const transport = new FakeTransport();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });
    await link.subscribeAgentRooms();
    await link.subscribeAgentContacts();

    for (const event of ["room_added", "room_removed"] as const) {
      await transport.emit("agent_rooms:agent-1", event, {
        id: "room-compact",
        inserted_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      });
      const received = await link.nextEvent();
      expect(received).toMatchObject({ type: event, payload: { id: "room-compact" } });
      if (received?.type === event) {
        expect(received.payload.title).toBeUndefined();
        expect(received.payload.task_id).toBeUndefined();
      }
    }

    await transport.emit("agent_contacts:agent-1", "contact_request_received", {
      id: "request-1",
      status: "pending",
      inserted_at: "2026-01-01T00:00:00Z",
    });
    await transport.emit("agent_contacts:agent-1", "contact_added", {
      id: "contact-1",
      handle: null,
      name: null,
      type: "Agent",
      inserted_at: "2026-01-01T00:00:01Z",
      is_remote: null,
    });

    await expect(link.nextEvent()).resolves.toMatchObject({
      type: "contact_request_received",
      payload: { id: "request-1" },
    });
    await expect(link.nextEvent()).resolves.toMatchObject({
      type: "contact_added",
      payload: { handle: null, name: null, is_remote: null },
    });
  });

  it("coalesces concurrent connection setup behind one reconnect observer", async () => {
    const transport = new FakeTransport();
    transport.gateConnect();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });

    const first = link.connect();
    const second = link.connect();
    expect(transport.observers.size).toBe(1);

    transport.releaseConnection();
    await Promise.all([first, second]);
    await transport.triggerReconnect({
      generation: 1,
      attemptedTopics: new Set(),
      joinedTopics: new Set(),
    });

    await expect(link.nextEvent()).resolves.toEqual({
      type: "reconnected",
      roomId: null,
      payload: {},
    });
    await link.disconnect();
    expect(transport.observers.size).toBe(0);
  });

  it("finishes cleanup after a terminal callback already marked the link disconnected", async () => {
    const transport = new FakeTransport();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });
    await link.connect();
    await link.subscribeRoom("room-1");

    transport.terminate(new WebSocketDisconnectError(supersededReason));

    await link.disconnect();

    expect(transport.disconnectCount).toBe(1);
    expect(transport.observers.size).toBe(0);
  });

  it("ends with an injected transport's terminal end after boot: waiters reject and the link reports it", async () => {
    const transport = new FakeTransport();
    const link = new BandLink({ agentId: "agent-1", apiKey: "key", restApi: new FakeRestApi(), transport });
    await link.connect();
    const waiting = link.nextEvent();
    const running = link.runForever(new AbortController().signal);
    const error = new WebSocketDisconnectError(supersededReason);

    transport.terminate(error);

    await expect(waiting).rejects.toBe(error);
    await expect(link.nextEvent()).rejects.toBe(error);
    expect(link.isConnected()).toBe(false);
    expect(link.getDisconnectReason()).toBe(supersededReason);
    await expect(running).rejects.toBe(error);
  });

  it("keeps a session that a non-retryable connect failure ended terminal", async () => {
    const transport = new FakeTransport();
    const error = new WebSocketDisconnectError(supersededReason);
    transport.failConnect(error);
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });

    await expect(link.connect()).rejects.toBeInstanceOf(WebSocketDisconnectError);
    expect(link.getDisconnectReason()).toBe(supersededReason);
    expect(transport.observers.size).toBe(0);

    transport.clearConnectFailure();
    await expect(link.connect()).rejects.toBe(error);
    await expect(link.runForever(new AbortController().signal)).rejects.toBe(error);
    expect(link.isConnected()).toBe(false);
  });

  it("disconnects the transport when connect() fails, so a partially-opened socket/channels don't leak", async () => {
    const transport = new FakeTransport();
    transport.failConnect(new Error("boom"));
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });

    await expect(link.connect()).rejects.toThrow("boom");
    expect(transport.disconnectCount).toBe(1);
    expect(transport.observers.size).toBe(0);

    // A second failed retry must not leak another observer registration on
    // top of the first's.
    await expect(link.connect()).rejects.toThrow("boom");
    expect(transport.disconnectCount).toBe(2);
    expect(transport.observers.size).toBe(0);

    transport.clearConnectFailure();
    await expect(link.connect()).resolves.toBeUndefined();
    expect(link.isConnected()).toBe(true);
  });

  it("still tears down local state and clears observers when transport.disconnect() rejects", async () => {
    const transport = new FakeTransport();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });
    await link.connect();
    vi.spyOn(transport, "disconnect").mockRejectedValueOnce(new Error("boom"));

    await expect(link.disconnect()).rejects.toThrow("boom");
    expect(link.isConnected()).toBe(false);
    expect(transport.observers.size).toBe(0);
  });

  it("waits for an in-flight disconnect() before completing a concurrent connect()", async () => {
    const transport = new FakeTransport();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });
    await link.connect();

    let releaseDisconnect: (() => void) | undefined;
    const disconnectGate = new Promise<void>((resolve) => {
      releaseDisconnect = resolve;
    });
    vi.spyOn(transport, "disconnect").mockImplementationOnce(async () => disconnectGate);

    const disconnect = link.disconnect();
    let connectResolved = false;
    const connect = link.connect().then(() => {
      connectResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connectResolved).toBe(false);

    releaseDisconnect?.();
    await disconnect;
    await connect;

    expect(connectResolved).toBe(true);
    expect(link.isConnected()).toBe(true);
    await expect(link.subscribeRoom("room-1")).resolves.toBeUndefined();
  });

  it("aborts an in-flight connect() when disconnect() lands, instead of waiting it out", async () => {
    const transport = new FakeTransport();
    transport.gateConnect();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });

    const connect = link.connect();
    await link.disconnect();

    await expect(connect).rejects.toBeInstanceOf(RuntimeStateError);
    expect(link.isConnected()).toBe(false);
    expect(transport.disconnectCount).toBe(1);
  });

  it("coalesces concurrent disconnect calls into one transport teardown", async () => {
    const transport = new FakeTransport();
    let releaseDisconnect: (() => void) | undefined;
    const disconnectReleased = new Promise<void>((resolve) => {
      releaseDisconnect = resolve;
    });
    const disconnect = vi
      .spyOn(transport, "disconnect")
      .mockImplementation(async () => disconnectReleased);
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });
    await link.connect();

    const first = link.disconnect();
    const second = link.disconnect();
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledTimes(1));

    releaseDisconnect?.();
    await Promise.all([first, second]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("does not publish an old observer's reconnect after a new session starts", async () => {
    const transport = new FakeTransport();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
    });
    await link.connect();
    await link.subscribeRoom("room-1");
    const releaseChatLeave = transport.gateLeave(chatRoomTopic("room-1"));
    const releaseParticipantsLeave = transport.gateLeave(roomParticipantsTopic("room-1"));

    const staleReconnect = transport.triggerReconnect({
      generation: 1,
      attemptedTopics: new Set([chatRoomTopic("room-1"), roomParticipantsTopic("room-1")]),
      joinedTopics: new Set(),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await link.disconnect();
    await link.connect();

    releaseChatLeave();
    releaseParticipantsLeave();
    await staleReconnect;

    const controller = new AbortController();
    const next = link.nextEvent(controller.signal);
    controller.abort();
    await expect(next).resolves.toBeNull();
  });

  const retryableReason = {
    source: "upgrade",
    status: 429,
    code: "too_many_requests",
    message: "Too many websocket connection attempts.",
    retryable: true,
    retryAfter: 7,
    requestId: null,
  } satisfies WebSocketDisconnectReason;

  it.each([
    ["a retryable disconnect error", new WebSocketDisconnectError(retryableReason)],
    ["a boot deadline caused by a retryable refusal", new TransportError("Timed out waiting for Phoenix socket connection", retryableReason)],
  ])("reports the transport's reason after %s, without poisoning runForever", async (_case, failure) => {
    const rejectingTransport = new FakeTransport();
    rejectingTransport.failConnect(failure);
    rejectingTransport.disconnectReason = retryableReason;
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport: rejectingTransport,
    });

    await expect(link.connect()).rejects.toBe(failure);
    expect(link.getDisconnectReason()).toBe(retryableReason);
    const controller = new AbortController();
    const runForever = link.runForever(controller.signal);
    controller.abort();
    await expect(runForever).resolves.toBeUndefined();
  });

  it("removes abort listeners when waiter resolves from queued events", async () => {
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport: new FakeTransport(),
    });

    let addCalls = 0;
    let removeCalls = 0;
    const listeners = new Set<EventListenerOrEventListenerObject>();

    const signal = {
      aborted: false,
      addEventListener: (
        _type: string,
        listener: EventListenerOrEventListenerObject,
      ) => {
        addCalls += 1;
        listeners.add(listener);
      },
      removeEventListener: (
        _type: string,
        listener: EventListenerOrEventListenerObject,
      ) => {
        removeCalls += 1;
        listeners.delete(listener);
      },
    } as unknown as AbortSignal;

    const pending = link.nextEvent(signal);
    expect(addCalls).toBe(1);

    const event = {
      type: "message_created",
      roomId: "room-1",
      payload: {},
      raw: {},
    } as unknown as PlatformEvent;

    link.queueEvent(event);

    await expect(pending).resolves.toBe(event);
    expect(removeCalls).toBe(1);
    expect(listeners.size).toBe(0);
  });

  it("rejects contact subscriptions when contact capability is disabled", async () => {
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport: new FakeTransport(),
      capabilities: { contacts: false },
    });

    await expect(link.subscribeAgentContacts()).rejects.toBeInstanceOf(
      UnsupportedFeatureError,
    );
  });

  it("allows contact subscriptions when contact capability is enabled", async () => {
    const transport = new FakeTransport();
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi(),
      transport,
      capabilities: { contacts: true },
    });

    await expect(link.subscribeAgentContacts()).resolves.toBeUndefined();
    expect(transport.joinCalls).toContain("agent_contacts:agent-1");
  });

  it("propagates mark errors by default", async () => {
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi({
        markMessageProcessed: async () => {
          throw new Error("mark failed");
        },
      }),
      transport: new FakeTransport(),
    });

    await expect(link.markProcessed("room-1", "message-1")).rejects.toThrow(
      "mark failed",
    );
  });

  it("supports explicit best-effort marking", async () => {
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi({
        markMessageProcessed: async () => {
          throw new Error("mark failed");
        },
      }),
      transport: new FakeTransport(),
    });

    await expect(
      link.markProcessed("room-1", "message-1", { bestEffort: true }),
    ).resolves.toBeUndefined();
  });

  it("exposes request-first chat listing semantics via listChats", async () => {
    let capturedRequest: { page: number; pageSize: number } | null = null;
    let capturedOptions: { headers?: Record<string, string> } | undefined;
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi({
        listChats: async (request, options) => {
          capturedRequest = request;
          capturedOptions = options;
          return {
            data: [{ id: "room-1" }],
            metadata: { page: request.page, pageSize: request.pageSize },
          };
        },
      }),
      transport: new FakeTransport(),
    });

    await expect(
      link.listChats({ page: 2, pageSize: 25 }, { headers: { "x-test": "1" } }),
    ).resolves.toEqual({
      data: [{ id: "room-1" }],
      metadata: { page: 2, pageSize: 25 },
    });

    expect(capturedRequest).toEqual({ page: 2, pageSize: 25 });
    expect(capturedOptions).toEqual({ headers: { "x-test": "1" } });
  });

  it("listAllChats paginates until metadata totalPages is reached", async () => {
    const requests: Array<{ page: number; pageSize: number }> = [];
    const link = new BandLink({
      agentId: "agent-1",
      apiKey: "key",
      restApi: new FakeRestApi({
        listChats: async (request) => {
          requests.push(request);
          const pageData =
            request.page === 1
              ? [{ id: "room-1" }, { id: "room-2" }]
              : [{ id: "room-3" }];
          return {
            data: pageData,
            metadata: {
              totalPages: 2,
              page: request.page,
              pageSize: request.pageSize,
            },
          };
        },
      }),
      transport: new FakeTransport(),
    });

    await expect(link.listAllChats({ pageSize: 2 })).resolves.toEqual([
      { id: "room-1" },
      { id: "room-2" },
      { id: "room-3" },
    ]);
    expect(requests).toEqual([
      { page: 1, pageSize: 2 },
      { page: 2, pageSize: 2 },
    ]);
  });
});

describe("BandLink rejoin catch-up", () => {
  async function connectedLink(transport = new FakeTransport()) {
    const link = new BandLink({ agentId: "agent-1", apiKey: "key", restApi: new FakeRestApi(), transport });
    await link.connect();
    return { link, transport };
  }

  it("queues a room-scoped reconnected event for a rejoined chat channel and an agent-wide one for agent_rooms", async () => {
    const { link, transport } = await connectedLink();

    transport.triggerRejoin(chatRoomTopic("room-1"));
    transport.triggerRejoin(agentRoomsTopic("agent-1"));

    await expect(link.nextEvent()).resolves.toEqual({ type: "reconnected", roomId: "room-1", payload: {} });
    await expect(link.nextEvent()).resolves.toEqual({ type: "reconnected", roomId: null, payload: {} });
  });

  it.each([roomParticipantsTopic("room-1"), "agent_contacts:agent-1", "agent_control:agent-1", agentRoomsTopic("another-agent"), chatRoomTopic("")])(
    "queues nothing for a rejoined %s",
    async (topic) => {
      const { link, transport } = await connectedLink();

      transport.triggerRejoin(topic);
      transport.triggerRejoin(chatRoomTopic("room-1"));

      await expect(link.nextEvent()).resolves.toEqual({ type: "reconnected", roomId: "room-1", payload: {} });
    },
  );

  it("ignores a rejoin that lands after the session ended", async () => {
    const { link, transport } = await connectedLink();
    const queued = vi.spyOn(link, "queueEvent");
    vi.spyOn(transport, "disconnect").mockImplementation(async () => {
      transport.triggerRejoin(chatRoomTopic("room-1"));
    });

    await link.disconnect();

    expect(queued).not.toHaveBeenCalled();
  });

  it("registers its observers with the session and removes them on disconnect", async () => {
    const { link, transport } = await connectedLink();
    expect(transport.observers.size).toBe(1);
    expect(transport.rejoinObservers.size).toBe(1);

    await link.disconnect();

    expect(transport.observers.size).toBe(0);
    expect(transport.rejoinObservers.size).toBe(0);
  });
});

describe("BandLink connection changes", () => {
  function recordedLink() {
    const transport = new FakeTransport();
    const link = new BandLink({ agentId: "agent-1", apiKey: "test-key", transport, restApi: new FakeRestApi() });
    return { transport, link, changes: recordConnectionChanges(link) };
  }

  it("does not report a reconnect up that settled after a newer drop", async () => {
    const { transport, link, changes } = recordedLink();
    await link.connect();
    await link.subscribeRoom("room-1");

    transport.triggerDrop();
    const chat = chatRoomTopic("room-1");
    const participants = roomParticipantsTopic("room-1");
    const releaseLeave = transport.gateLeave(chat);
    const reconnecting = transport.triggerReconnect({
      generation: 1,
      joinedTopics: new Set(),
      attemptedTopics: new Set([chat, participants]),
    });
    await transport.left.until(() => transport.left.entries.includes(chat));
    transport.triggerDrop();
    releaseLeave();
    await reconnecting;

    expect(changes.entries).toEqual([
      { type: "link.connected", reconnected: false },
      { type: "link.disconnected", reason: "dropped" },
    ]);
  });

  it("stays down when a queued reconnect's socket drops before its turn comes", async () => {
    const { transport, link, changes } = recordedLink();
    await link.connect();
    await link.subscribeRoom("room-1");
    const chat = chatRoomTopic("room-1");
    const participants = roomParticipantsTopic("room-1");

    transport.triggerDrop();
    const releaseChat = transport.gateLeave(chat);
    const releaseParticipants = transport.gateLeave(participants);
    const firstReconnect = transport.triggerReconnect({
      generation: 1,
      joinedTopics: new Set(),
      attemptedTopics: new Set([chat, participants]),
    });
    await transport.left.until(() => transport.left.entries.length >= 1);
    transport.triggerDrop();
    // The second socket comes up while the first reconcile still runs, then drops before its own.
    const secondReconnect = transport.triggerReconnect({ generation: 2, joinedTopics: new Set() });
    transport.triggerDrop();
    releaseChat();
    releaseParticipants();
    await firstReconnect;
    await secondReconnect;

    expect(changes.entries).toEqual([
      { type: "link.connected", reconnected: false },
      { type: "link.disconnected", reason: "dropped" },
    ]);
  });

  it("does not report a reconnect up that settled after the session ended for good", async () => {
    const { transport, link, changes } = recordedLink();
    await link.connect();
    await link.subscribeRoom("room-1");

    transport.triggerDrop();
    const chat = chatRoomTopic("room-1");
    const releaseLeave = transport.gateLeave(chat);
    const reconnecting = transport.triggerReconnect({
      generation: 1,
      joinedTopics: new Set(),
      attemptedTopics: new Set([chat, roomParticipantsTopic("room-1")]),
    });
    await transport.left.until(() => transport.left.entries.includes(chat));
    transport.terminate(new WebSocketDisconnectError(supersededReason));
    releaseLeave();
    await reconnecting;

    expect(changes.entries).toEqual([
      { type: "link.connected", reconnected: false },
      { type: "link.disconnected", reason: "dropped" },
      { type: "link.disconnected", reason: "terminal" },
    ]);
  });

  it("does not report dropped before the first up", async () => {
    const { transport, link, changes } = recordedLink();
    transport.gateConnect();
    const connecting = link.connect();
    transport.triggerDrop();
    expect(changes.entries).toEqual([]);
    transport.releaseConnection();
    await connecting;
    expect(changes.entries).toEqual([{ type: "link.connected", reconnected: false }]);
  });

  it("does not report a mid-connect drop or reconnect after a prior closed", async () => {
    const { transport, link, changes } = recordedLink();
    await link.connect();
    await link.disconnect();
    expect(changes.entries).toEqual([
      { type: "link.connected", reconnected: false },
      { type: "link.disconnected", reason: "closed" },
    ]);

    transport.gateConnect();
    const connecting = link.connect();
    transport.triggerDrop();
    await transport.triggerReconnect({ generation: 1, joinedTopics: new Set() });
    expect(changes.entries).toEqual([
      { type: "link.connected", reconnected: false },
      { type: "link.disconnected", reason: "closed" },
    ]);
    transport.releaseConnection();
    await connecting;
    expect(changes.entries).toEqual([
      { type: "link.connected", reconnected: false },
      { type: "link.disconnected", reason: "closed" },
      { type: "link.connected", reconnected: false },
    ]);
  });

  it("keeps connecting, disconnecting and notifying other listeners when one listener throws", async () => {
    const transport = new FakeTransport();
    const logger = makeLoggerSpy();
    const link = new BandLink({ agentId: "agent-1", apiKey: "test-key", transport, restApi: new FakeRestApi(), logger });
    const listenerBug = new Error("listener bug");
    link.onConnectionChange(() => { throw listenerBug; });
    const changes = recordConnectionChanges(link);

    await link.connect();
    await link.disconnect();

    expect(changes.entries).toEqual([
      { type: "link.connected", reconnected: false },
      { type: "link.disconnected", reason: "closed" },
    ]);
    expect(logger.warn.mock.calls.filter(([message]) => message === "Connection change listener failed")).toEqual([
      ["Connection change listener failed", { error: listenerBug }],
      ["Connection change listener failed", { error: listenerBug }],
    ]);
  });

  it("does not report closed after terminal", async () => {
    const { transport, link, changes } = recordedLink();
    await link.connect();

    transport.terminate(new WebSocketDisconnectError(supersededReason));
    await link.disconnect();

    expect(changes.entries).toEqual([
      { type: "link.connected", reconnected: false },
      { type: "link.disconnected", reason: "terminal" },
    ]);
  });
});
