import { describe, expect, it, vi } from "vitest";

import { LettaAdapter } from "../../src/adapters/letta/LettaAdapter";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { makeMessage } from "../support/utils/messages";
import { FakeLettaClient, assistantResponse } from "../support/fakes/agents/fakeLettaClient";

describe("LettaAdapter", () => {
  it("reuses the same agent for the same room", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      assistantResponse("First"),
      assistantResponse("Second"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("A", "room-1"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    );
    await adapter.onMessage(
      makeMessage("B", "room-1"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    );

    expect(client.agentCreateCount).toBe(1);
    expect(tools.messages).toEqual(["First", "Second"]);
  });

  it("creates separate agents for different rooms", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      assistantResponse("Room A"),
      assistantResponse("Room B"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-a"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-a" },
    );
    await adapter.onMessage(
      makeMessage("Hi", "room-b"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-b" },
    );

    expect(client.agentCreateCount).toBe(2);
    expect(tools.messages).toEqual(["Room A", "Room B"]);
  });

  it("uses shared lettaAgentId when provided", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(assistantResponse("Shared agent response"));

    const adapter = new LettaAdapter({
      lettaAgentId: "pre-existing-agent",
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-1"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    );

    expect(client.agentCreateCount).toBe(0);
    expect(client.messageCreateCalls[0].agentId).toBe("pre-existing-agent");
    expect(tools.messages).toEqual(["Shared agent response"]);
  });

  it("cleans up room state and deletes the Letta agent on onCleanup", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      assistantResponse("Hello"),
      assistantResponse("After cleanup"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-clean"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-clean" },
    );

    expect(client.agentCreateCount).toBe(1);
    expect(client.agentDeleteCount).toBe(0);

    await adapter.onCleanup("room-clean");

    expect(client.agentDeleteCount).toBe(1);

    await adapter.onMessage(
      makeMessage("Hi again", "room-clean"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-clean" },
    );

    // After cleanup, a new agent should be created for the room
    expect(client.agentCreateCount).toBe(2);
  });

  it("does not delete shared agent on cleanup", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(assistantResponse("Hello"));

    const adapter = new LettaAdapter({
      lettaAgentId: "shared-agent",
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-shared"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-shared" },
    );

    await adapter.onCleanup("room-shared");

    expect(client.agentDeleteCount).toBe(0);
  });

  it("serializes concurrent agent creation for the same room", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(
      assistantResponse("First"),
      assistantResponse("Second"),
    );

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await Promise.all([
      adapter.onMessage(
        makeMessage("A", "room-race"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-race" },
      ),
      adapter.onMessage(
        makeMessage("B", "room-race"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-race" },
      ),
    ]);

    expect(client.agentCreateCount).toBe(1);
    expect(tools.messages).toHaveLength(2);
  });

  it("throws when a message arrives for a room being cleaned up", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(assistantResponse("Hello"));

    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      logger,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-drop"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-drop" },
    );

    // Start cleanup but send a message while it's in progress
    const cleanupPromise = adapter.onCleanup("room-drop");
    await expect(
      adapter.onMessage(
        makeMessage("Late message", "room-drop"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-drop" },
      ),
    ).rejects.toThrow("Room room-drop is being cleaned up; message rejected");
    await cleanupPromise;

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("being cleaned up"),
      expect.objectContaining({ roomId: "room-drop" }),
    );
  });

  it("does not double-delete when onCleanup is called concurrently for the same room", async () => {
    const client = new FakeLettaClient();
    client.responseBatches.push(assistantResponse("Hello"));

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await adapter.onMessage(
      makeMessage("Hi", "room-double-clean"),
      tools,
      [],
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-double-clean" },
    );

    expect(client.agentDeleteCount).toBe(0);

    await Promise.all([
      adapter.onCleanup("room-double-clean"),
      adapter.onCleanup("room-double-clean"),
    ]);

    expect(client.agentDeleteCount).toBe(1);
  });

});
