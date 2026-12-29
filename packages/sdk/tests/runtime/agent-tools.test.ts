import { describe, expect, it, onTestFinished } from "vitest";

import { RestFacade } from "../../src/client/rest/RestFacade";
import type { RespondContactRequestArgs, ToolOperationResult } from "../../src/contracts/dtos";
import { expectedList, MEMORY_LIST_SCOPES } from "../../src/contracts/memory";
import { isToolExecutorError, toLegacyToolExecutorErrorMessage } from "../../src/contracts/protocols";
import { createDeferred } from "../../src/core/deferred";
import { JournalPublicationError } from "../../src/runtime/journal/errors";
import { AgentTools } from "../../src/runtime/tools/AgentTools";
import { suppressToolActivity } from "../../src/runtime/turns/workingState";
import { SeededRestApi } from "../support/fakes/band/seededRestApi";
import { createFacade, SpyRestApi } from "../support/fakes/band/spyRestApi";
import { makeRoster } from "../support/utils/messages";
import { scopedActivity } from "../support/utils/scopedActivity";

describe("AgentTools", () => {
  it("observes valid scoped execution through proxies, preserves effects, and suppresses shared MCP observations only", async () => {
    const entered = createDeferred();
    const release = createDeferred();
    onTestFinished(() => release.resolve());
    class HeldRest extends SeededRestApi {
      public override async createChatMessage(...args: Parameters<SeededRestApi["createChatMessage"]>) {
        entered.resolve();
        await release.promise;
        return await super.createChatMessage(...args);
      }
    }
    const rest = new HeldRest();
    await using scope = await scopedActivity(rest);
    const pending = scope.tools.executeToolCall("band_send_message", { content: "sentinel", mentions: ["@jane"] });
    await entered.promise;
    await scope.lease.flush();
    expect(scope.reports.entries.at(-1)).toEqual({ kind: "tool_call", name: "band_send_message" });
    release.resolve();
    await pending;
    await scope.lease.flush();
    expect(scope.reports.entries.at(-1)).toEqual({ kind: "reasoning" });
    expect(scope.tools.turn.verdict()).toBe("complete");
    const count = scope.reports.entries.length;
    await suppressToolActivity(async () => {
      await Promise.resolve();
      await scope.tools.executeToolCall("band_send_message", { content: "second", mentions: ["@jane"] });
    });
    await scope.lease.flush();
    expect(scope.reports.entries).toHaveLength(count);
    expect(rest.chatMessages.map((message) => message.content)).toEqual(["sentinel", "second"]);
    expect(JSON.stringify(scope.reports.entries)).not.toContain("sentinel");
  });

  it("runs a Band tool and returns its result while activity delivery is stalled", async () => {
    const rest = new SeededRestApi();
    await using scope = await scopedActivity(rest);
    const release = scope.hold();
    await scope.tools.executeToolCall("band_send_message", { content: "hello", mentions: ["@jane"] });
    expect(rest.chatMessages.map((message) => message.content)).toEqual(["hello"]);
    expect(scope.reports.entries).toEqual([{ kind: "reasoning" }]);
    release();
    await scope.lease.flush();
    expect(scope.reports.entries.slice(1)).toEqual([{ kind: "tool_call", name: "band_send_message" }, { kind: "reasoning" }]);
  });

  it("does not observe invalid, absent or capability-rejected calls, and retires a facade on context close", async () => {
    await using scope = await scopedActivity(new SeededRestApi(), { memory: false });
    for (const [name, args] of [["band_send_message", {}], ["missing", {}], ["band_list_memories", {}]] as const) {
      expect(isToolExecutorError(await scope.tools.executeToolCall(name, args))).toBe(true);
    }
    await scope.lease.flush();
    expect(scope.reports.entries).toEqual([{ kind: "reasoning" }]);
    await scope.context.closeWorkingState();
    const count = scope.reports.entries.length;
    await scope.tools.executeToolCall("band_no_reply", {});
    expect(scope.reports.entries).toHaveLength(count);
  });

  it("exposes optional adapter methods only for enabled capabilities", () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new SpyRestApi()),
      capabilities: {
        peers: true,
        contacts: false,
        memory: false,
      },
    });

    const adapterTools = tools.getAdapterTools() as unknown as Record<string, unknown>;
    expect(typeof adapterTools.lookupPeers).toBe("function");
    expect(adapterTools.listContacts).toBeUndefined();
    expect(adapterTools.listMemories).toBeUndefined();
  });

  // Adapters never touch an AgentTools instance directly — ExecutionContext
  // hands them getAdapterTools()'s frozen object. A messaging method missing
  // from it is a TypeError on the exact path that reports failures, and the
  // cast inside buildAdapterTools means the compiler cannot say so.
  it("binds every ungated messaging method onto the object adapters actually receive", () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new SpyRestApi()),
      capabilities: { peers: false, contacts: false, memory: false },
    });

    const adapterTools = tools.getAdapterTools() as unknown as Record<string, unknown>;
    for (const methodName of ["sendMessage", "sendEvent", "sendFailure"]) {
      expect(typeof adapterTools[methodName], `${methodName} missing from adapter tools`).toBe("function");
    }
  });

  it("includes lookup tool schema only when peers enabled", () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
      capabilities: { peers: false },
    });

    const schemas = tools.getToolSchemas("openai");
    const hasLookup = schemas.some(
      (entry) => (entry.function as { name?: string } | undefined)?.name === "band_lookup_peers",
    );
    expect(hasLookup).toBe(false);
  });

  it("logs an unclassified tool execution failure instead of only returning it as data", async () => {
    class FailingRestApi extends SeededRestApi {
      public override async listMemories(): ReturnType<SeededRestApi["listMemories"]> {
        throw new Error("memory service unavailable");
      }
    }

    const errorLogs: Array<{ message: string; context?: Record<string, unknown> }> = [];
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new FailingRestApi() }),
      capabilities: { memory: true },
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: (message, context) => errorLogs.push({ message, context }),
      },
    });

    const result = await tools.executeToolCall("band_list_memories", {});
    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolExecutionError",
      toolName: "band_list_memories",
      message: "memory service unavailable",
    });

    // An unclassified execution failure must be debuggable from the logs, not
    // just visible in the tool-call result the LLM sees.
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]?.message).toBe("unexpected tool execution error");
    expect(errorLogs[0]?.context).toMatchObject({ toolName: "band_list_memories" });
  });

  it("converts a poisoned journal's refusal without logging it as unexpected, warning that the room's replies are muted", async () => {
    const errorLogs: Array<{ message: string; context?: Record<string, unknown> }> = [];
    const warnLogs: Array<{ message: string; context?: Record<string, unknown> }> = [];
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
      inboundMessageId: () => "msg-1",
      logger: {
        debug: () => {},
        info: () => {},
        warn: (message, context) => warnLogs.push({ message, context }),
        error: (message, context) => errorLogs.push({ message, context }),
      },
      publication: {
        publishReply: async () => {
          throw new JournalPublicationError(
            "The room's journal can no longer record what this reply owes",
            "poisoned",
          );
        },
      } as never,
    });

    const result = await tools.executeToolCall("band_send_message", {
      content: "hello",
      mentions: ["@jane"],
    });
    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolExecutionError",
      toolName: "band_send_message",
      details: { kind: "poisoned" },
    });
    expect(errorLogs).toEqual([]);
    expect(warnLogs).toEqual([{ message: "the room's journal refused a tool call", context: { toolName: "band_send_message", kind: "poisoned" } }]);
  });

  it("leaves another handler's own {ok:false} business result untouched, unlike send_event", async () => {
    class ContactBusinessResultRestApi extends SeededRestApi {
      public override async respondContactRequest(
        request: RespondContactRequestArgs,
      ): Promise<ToolOperationResult> {
        this.contactRequestResponses.push(request);
        return { ok: false, message: "request already resolved" };
      }
    }

    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new ContactBusinessResultRestApi() }),
      capabilities: { contacts: true },
    });

    const result = await tools.executeToolCall("band_respond_contact_request", {
      action: "approve",
      handle: "jane",
    });

    expect(isToolExecutorError(result)).toBe(false);
    expect(result).toEqual({ ok: false, message: "request already resolved" });
  });

  it("wraps execution errors as LLM-friendly strings", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
      roster: makeRoster([]),
    });

    const result = await tools.executeToolCall("band_send_message", {
      content: "hello",
      mentions: ["@nonexistent"],
    });
    expect(isToolExecutorError(result)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_send_message",
    });
    expect(toLegacyToolExecutorErrorMessage(result)).toContain("Invalid arguments for band_send_message");
  });

  it("returns error string for unknown tools", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
    });

    const result = await tools.executeToolCall("unknown_tool", {});
    expect(isToolExecutorError(result)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolNotFoundError",
      toolName: "unknown_tool",
    });
    expect(toLegacyToolExecutorErrorMessage(result)).toBe("Unknown tool: unknown_tool");
  });

  it("returns a structured execution error when a tool fails after validation passes", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new SpyRestApi()),
      capabilities: {
        peers: false,
      },
    });

    const result = await tools.executeToolCall("band_lookup_peers", {});

    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolExecutionError",
      toolName: "band_lookup_peers",
    });
  });

  it("normalizes blank task ids when creating a chatroom through tool execution", async () => {
    const rest = new SpyRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
    });

    await expect(
      tools.executeToolCall("band_create_chatroom", { task_id: "   " }),
    ).resolves.toBe("room-2");
    await expect(
      tools.executeToolCall("band_create_chatroom", { task_id: " task-9 " }),
    ).resolves.toBe("room-for-task-9");

    expect(rest.createChat).toHaveBeenNthCalledWith(1, undefined, expect.any(Object));
    expect(rest.createChat).toHaveBeenNthCalledWith(2, "task-9", expect.any(Object));
  });

  it("validates required contact and memory identifiers before delegating", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
      capabilities: { contacts: true, memory: true },
    });

    await expect(tools.removeContact({ target: "contactId", contactId: "   " })).rejects.toThrow(
      "contactId is required",
    );
    await expect(tools.respondContactRequest({
      action: "approve",
      target: "requestId",
      requestId: "   ",
    })).rejects.toThrow("requestId is required");
    await expect(tools.getMemory("   ")).rejects.toThrow("memoryId is required");
  });

  it("supports anthropic schemas and extra contact and memory execution branches", async () => {
    const api = new SeededRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api }),
      capabilities: { contacts: true, memory: true },
    });

    const schemas = tools.getToolSchemas("anthropic", { includeMemory: true });

    await expect(
      tools.executeToolCall("band_remove_contact", {
        handle: "  @jane  ",
      }),
    ).resolves.toEqual({ status: "removed" });
    await expect(
      tools.executeToolCall("band_respond_contact_request", {
        action: "cancel",
        handle: "  weather  ",
      }),
    ).resolves.toEqual({
      id: "req-1",
      status: "cancelled",
    });
    await expect(
      tools.executeToolCall("band_list_memories", {
        page_size: "7",
        scope: "all",
        system: "working",
        type: "semantic",
        segment: "guideline",
        status: "archived",
        content_query: "  tea  ",
      }),
    ).resolves.toMatchObject({
      metadata: { pageSize: 7 },
    });
    await expect(
      tools.executeToolCall("band_store_memory", {
        content: "remember",
        thought: "because",
        system: "working",
        type: "semantic",
        segment: "guideline",
        scope: "organization",
        metadata: { source: "test" },
      }),
    ).resolves.toMatchObject({
      content: "remember",
      scope: "organization",
    });

    expect(schemas.some((entry) => entry.name === "band_store_memory")).toBe(true);
    expect(api.removedContacts).toContainEqual({ target: "handle", handle: "@jane" });
    expect(api.contactRequestResponses).toContainEqual({
      action: "cancel",
      target: "handle",
      handle: "weather",
    });
    expect(api.memoryQueries).toContainEqual({
      page_size: 7,
      scope: "all",
      system: "working",
      type: "semantic",
      segment: "guideline",
      status: "archived",
      content_query: "tea",
    });
    expect(api.storedMemories).toContainEqual({
      content: "remember",
      thought: "because",
      system: "working",
      type: "semantic",
      segment: "guideline",
      scope: "organization",
      metadata: { source: "test" },
    });
  });

  it("reports validation errors for bad contact and memory tool arguments", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
      capabilities: { contacts: true, memory: true },
    });

    await expect(
      tools.executeToolCall("band_respond_contact_request", {
        action: "wave",
        request_id: "req-1",
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_respond_contact_request",
    });
    await expect(
      tools.executeToolCall("band_list_memories", {
        status: "bad-status",
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_list_memories",
    });
    await expect(
      tools.executeToolCall("band_store_memory", {
        content: "remember",
        thought: "because",
        system: "working",
        type: "semantic",
        segment: "guideline",
        scope: "bad-scope",
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_store_memory",
    });
  });

  it("returns structured validation errors for invalid event and memory query arguments", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new SpyRestApi()),
      capabilities: {
        memory: true,
      },
    });

    await expect(
      tools.executeToolCall("band_send_event", {
        content: "status",
        message_type: "not-real",
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      details: {
        validationErrors: [expect.stringContaining("message_type: Invalid value 'not-real'")],
      },
    });

    await expect(
      tools.executeToolCall("band_list_memories", {
        scope: "bad-scope",
        status: "bad-status",
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      message: `scope must be one of: ${expectedList(MEMORY_LIST_SCOPES)}`,
    });
  });
});
