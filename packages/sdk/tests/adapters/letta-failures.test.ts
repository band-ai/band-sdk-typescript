import { describe, expect, it, vi } from "vitest";

import { LettaAdapter } from "../../src/adapters/letta/LettaAdapter";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, failureEvents, findFailureEvent } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { FakeLettaClient, approvalResponse, assistantResponse } from "../support/fakes/agents/fakeLettaClient";

describe("LettaAdapter", () => {
  it("reports, then fails the turn, when the per-call API timeout is exceeded", async () => {
    const client = new FakeLettaClient();
    // Make the API call hang indefinitely
    client.agents.messages.create = async () => {
      return new Promise<never>(() => {
        // never resolves
      });
    };

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      responseTimeoutSeconds: 0.05, // 50ms
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await expectTurnFailed(
      adapter.onMessage(
        makeMessage("Hang", "room-api-timeout"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-api-timeout" },
      ),
    );

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "letta",
      message: "Letta API call timed out",
      code: null,
    });
  });

  it("reports, then fails the turn, when agent creation hangs past responseTimeoutSeconds", async () => {
    const client = new FakeLettaClient();
    // Make agent creation hang indefinitely
    client.agents.create = async () => {
      return new Promise<never>(() => {
        // never resolves
      });
    };

    const adapter = new LettaAdapter({
      clientFactory: async () => client,
      responseTimeoutSeconds: 0.05, // 50ms
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await expectTurnFailed(
      adapter.onMessage(
        makeMessage("Hi", "room-create-timeout"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-create-timeout" },
      ),
    );

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "letta",
      message: "Letta agent creation timed out",
      code: null,
    });
  });

  it("reports, then fails the turn, on a client error", async () => {
    const client = new FakeLettaClient();
    client.agents.messages.create = async () => {
      throw new Error("Letta API error");
    };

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
    await expectTurnFailed(
      adapter.onMessage(
        makeMessage("Hi", "room-err"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-err" },
      ),
    );

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent).toBeDefined();
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "letta",
      message: "Letta API error",
      code: null,
    });
    expect(logger.error).toHaveBeenCalledWith(
      "Letta adapter request failed",
      expect.objectContaining({ roomId: "room-err" }),
    );
  });

  it("reports, then fails the turn, on a client initialization failure", async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const adapter = new LettaAdapter({
      clientFactory: async () => {
        throw new Error("init failed");
      },
      logger,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();
    await expectTurnFailed(
      adapter.onMessage(
        makeMessage("Hi", "room-init"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-init" },
      ),
    );

    const failureEvent = findFailureEvent(tools);
    expect(failureEvent).toBeDefined();
    expect(failureEvent?.metadata?.failure).toMatchObject({
      provider: "letta",
      message: "init failed",
      code: null,
    });
    expect(logger.error).toHaveBeenCalledWith(
      "Letta client initialization failed",
      expect.objectContaining({ error: expect.any(Error) }),
    );
  });

  it("reports, then fails the turn, when the tool loop stops on responseTimeoutSeconds", async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeLettaClient();
      // Queue many approval responses — more than will be processed before timeout
      for (let i = 0; i < 20; i++) {
        client.responseBatches.push(
          approvalResponse("slow_tool", { i }, `tc-timeout-${i}`),
        );
      }
      client.responseBatches.push(assistantResponse("Final"));

      const adapter = new LettaAdapter({
        clientFactory: async () => client,
        responseTimeoutSeconds: 5,
        maxToolRounds: 100, // high limit so timeout is the binding constraint
      });

      await adapter.onStarted("Agent", "An agent");

      const tools = new FakeTools();

      // Advance time past the deadline inside the tool loop by
      // making each messages.create call advance the clock by 2s.
      // With the derived AbortController, the per-call timeout properly
      // cancels the request when the remaining deadline is exceeded.
      const originalCreate = client.agents.messages.create;
      client.agents.messages.create = async (agentId, params) => {
        vi.advanceTimersByTime(2_000);
        return originalCreate.call(client.agents.messages, agentId, params);
      };

      // With 5s timeout and 2s per call: initial call (2s, remaining 5s OK) +
      // round 1 tool result call (2s, remaining 3s OK) + round 2 tool result
      // call (2s > remaining 1s) → per-call timeout fires and aborts the request.
      await expectTurnFailed(
        adapter.onMessage(
          makeMessage("Tick", "room-timeout"),
          tools,
          [],
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-timeout" },
        ),
      );

      const failureEvent = findFailureEvent(tools);
      expect(failureEvent?.metadata?.failure).toMatchObject({
        provider: "letta",
        message: "Letta API call timed out",
        code: null,
      });

      // Some tool rounds should have completed before the timeout
      const toolCalls = client.messageCreateCalls.filter((c) =>
        c.params.messages?.some((m) => "type" in m && m.type === "tool_return"),
      );
      expect(toolCalls.length).toBeLessThan(100);
      expect(toolCalls.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces cooldown after a client init failure, reporting and then failing the turn", async () => {
    let attempts = 0;
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const adapter = new LettaAdapter({
      clientFactory: async () => {
        attempts += 1;
        throw new Error("init failed");
      },
      logger,
    });

    await adapter.onStarted("Agent", "An agent");

    const tools = new FakeTools();

    // First call triggers init failure
    await expectTurnFailed(
      adapter.onMessage(
        makeMessage("Hi", "room-cooldown"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-cooldown" },
      ),
    );
    expect(attempts).toBe(1);
    expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
      provider: "letta",
      message: "init failed",
      code: null,
    });

    // Immediate second call should hit cooldown — still a reported provider
    // failure, so still a failed turn rather than a quietly processed one.
    await expectTurnFailed(
      adapter.onMessage(
        makeMessage("Hi again", "room-cooldown"),
        tools,
        [],
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-cooldown" },
      ),
    );
    // Should not have attempted init again
    expect(attempts).toBe(1);
    const cooldownFailure = failureEvents(tools)[1];
    expect(cooldownFailure?.metadata?.failure).toMatchObject({
      provider: "letta",
      code: null,
    });
    expect((cooldownFailure?.metadata?.failure as { message?: string })?.message).toMatch(/load failed recently/);
  });

});
