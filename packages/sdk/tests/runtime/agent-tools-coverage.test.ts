import { describe, expect, it, vi } from "vitest";

import { RestFacade } from "../../src/client/rest/RestFacade";
import type { RestApi } from "../../src/client/rest/types";
import {
  expectedList,
  MEMORY_LIST_SCOPES,
  MEMORY_SEGMENTS,
  MEMORY_STORE_SCOPES,
  MEMORY_SYSTEMS,
  MEMORY_TYPES,
} from "../../src/contracts/memory";
import { UnsupportedFeatureError, ValidationError } from "../../src/core/errors";
import { AgentTools } from "../../src/runtime/tools/AgentTools";
import { makeRoster } from "../support/utils/messages";

class CoverageRestApi {
  public readonly createChatMessage = vi.fn(async () => ({ ok: true }));
  public readonly createChatEvent = vi.fn(async () => ({ ok: true }));
  public readonly createChat = vi.fn(async (taskId?: string) => ({ id: taskId ? `room-for-${taskId}` : "room-2" }));
  public readonly addChatParticipant = vi.fn(async () => ({ ok: true }));
  public readonly removeChatParticipant = vi.fn(async () => ({ ok: true }));
  public readonly listChatParticipants = vi.fn(async (): Promise<Array<{
    id: string;
    name: string;
    type: string;
    handle: string;
  }>> => []);
  public readonly listContacts = vi.fn(async (request: { page: number; pageSize: number }) => ({
    data: [],
    metadata: { page: request.page, pageSize: request.pageSize, totalCount: 0, totalPages: 0 },
  }));
  public readonly addContact = vi.fn(async (request: { handle: string; message?: string }) => ({
    ok: true,
    ...request,
  }));
  public readonly removeContact = vi.fn(async (request: { target: string; handle?: string; contactId?: string }) => ({
    ok: true,
    ...request,
  }));
  public readonly listContactRequests = vi.fn(
    async (request: { page: number; pageSize: number; sentStatus: string }) => ({
      sent: {
        data: [],
        metadata: { page: request.page, pageSize: request.pageSize, totalCount: 0, totalPages: 0 },
      },
      received: {
        data: [],
        metadata: { page: 1, pageSize: 50, totalCount: 0, totalPages: 0 },
      },
      sentStatus: request.sentStatus,
    }),
  );
  public readonly respondContactRequest = vi.fn(async (request: {
    action: string;
    target: string;
    handle?: string;
    requestId?: string;
  }) => ({
    ok: true,
    ...request,
  }));
  public readonly listPeers = vi.fn(async ({ page }: { page: number }) => {
    if (page === 1) {
      return {
        data: [{ id: "peer-1", name: "Not It", type: "Agent", handle: "@peer/not-it" }],
        metadata: { page: 1, pageSize: 100, totalCount: 2, totalPages: 2 },
      };
    }

    return {
      data: [{ id: "peer-2", name: "Target Agent", type: "Agent", handle: "@peer/target" }],
      metadata: { page: 2, pageSize: 100, totalCount: 2, totalPages: 2 },
    };
  });
  public readonly listMemories = vi.fn(async (request: Record<string, unknown>) => ({
    data: [{ id: "memory-1", content: "remembered" }],
    metadata: { page: 1, pageSize: Number(request.page_size ?? 50), totalCount: 1, totalPages: 1 },
  }));
  public readonly storeMemory = vi.fn(async (request: Record<string, unknown>) => ({
    id: "memory-2",
    ...request,
  }));
  public readonly getMemory = vi.fn(async (memoryId: string) => ({
    id: memoryId,
    content: "remembered",
  }));
  public readonly supersedeMemory = vi.fn(async (memoryId: string) => ({ ok: true, id: memoryId }));
  public readonly archiveMemory = vi.fn(async (memoryId: string) => ({ ok: true, id: memoryId }));

  public async getAgentMe() {
    return { id: "agent-1", name: "Agent", description: null };
  }

  public async markMessageProcessing() {
    return { ok: true };
  }

  public async markMessageProcessed() {
    return { ok: true };
  }

  public async markMessageFailed() {
    return { ok: true };
  }
}

function createFacade(rest: CoverageRestApi): RestFacade {
  return new RestFacade({ api: rest as unknown as RestApi });
}

describe("AgentTools coverage", () => {
  it("exposes optional adapter methods only for enabled capabilities", () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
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
      rest: createFacade(new CoverageRestApi()),
      capabilities: { peers: false, contacts: false, memory: false },
    });

    const adapterTools = tools.getAdapterTools() as unknown as Record<string, unknown>;
    for (const methodName of ["sendMessage", "sendEvent", "sendFailure"]) {
      expect(typeof adapterTools[methodName], `${methodName} missing from adapter tools`).toBe("function");
    }
  });

  it("paginates peer lookup when adding a participant by name", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        peers: true,
      },
    });

    await expect(tools.addParticipant("Target Agent")).resolves.toMatchObject({
      id: "peer-2",
      name: "Target Agent",
      status: "added",
    });
    expect(rest.listPeers).toHaveBeenCalledTimes(2);
    expect(rest.listPeers).toHaveBeenNthCalledWith(1, expect.objectContaining({ notInChat: "room-1" }), expect.anything());
    expect(rest.addChatParticipant).toHaveBeenCalledWith(
      "room-1",
      { participantId: "peer-2", role: "member" },
      expect.any(Object),
    );
  });

  it.each([
    ["system", { system: "bad-system", type: "semantic", segment: "user" }, `system must be one of: ${expectedList(MEMORY_SYSTEMS)}`],
    ["type", { system: "long_term", type: "bad-type", segment: "user" }, `type must be one of: ${expectedList(MEMORY_TYPES)}`],
    [
      "segment",
      { system: "long_term", type: "semantic", segment: "bad-segment" },
      `segment must be one of: ${expectedList(MEMORY_SEGMENTS)}`,
    ],
  ] as const)("returns a structured validation error for an invalid %s on band_store_memory", async (_field, overrides, expectedMessage) => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
      capabilities: {
        memory: true,
      },
    });

    const result = await tools.executeToolCall("band_store_memory", {
      content: "remember this",
      thought: "reasoning",
      ...overrides,
    });

    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_store_memory",
      message: expectedMessage,
    });
  });

  it("returns a structured execution error when a tool fails after validation passes", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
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

  it("throws when peer lookup capability is enabled but the adapter does not support the endpoint", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({
        api: {
          async getAgentMe() {
            return { id: "agent-1", name: "Agent", description: null };
          },
          async createChatMessage() {
            return {};
          },
          async createChatEvent() {
            return {};
          },
          async createChat() {
            return { id: "room-2" };
          },
          async listChatParticipants() {
            return [];
          },
          async addChatParticipant() {
            return {};
          },
          async removeChatParticipant() {
            return {};
          },
          async markMessageProcessing() {
            return {};
          },
          async markMessageProcessed() {
            return {};
          },
          async markMessageFailed() {
            return {};
          },
        } as unknown as RestApi,
      }),
      capabilities: {
        peers: true,
      },
    });

    await expect(tools.lookupPeers()).rejects.toBeInstanceOf(UnsupportedFeatureError);
  });

  it("returns a structured validation error when contact tool selectors are ambiguous", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
      capabilities: {
        contacts: true,
      },
    });

    const removeResult = await tools.executeToolCall("band_remove_contact", {
      handle: "@jane",
      contact_id: "contact-1",
    });
    const respondResult = await tools.executeToolCall("band_respond_contact_request", {
      action: "approve",
      handle: "@jane",
      request_id: "request-1",
    });

    expect(removeResult).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_remove_contact",
    });
    expect(respondResult).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_respond_contact_request",
    });
  });

  it("includes memory tools in schemas only when memory is enabled and requested", () => {
    const toolsWithoutMemory = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
      capabilities: {
        memory: false,
      },
    });
    const toolsWithMemory = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
      capabilities: {
        memory: true,
      },
    });

    const withoutMemory = toolsWithoutMemory.getToolSchemas("openai", { includeMemory: true });
    const withMemory = toolsWithMemory.getToolSchemas("openai", { includeMemory: true });

    expect(withoutMemory.some((entry) =>
      (entry.function as { name?: string } | undefined)?.name === "band_store_memory"
    )).toBe(false);
    expect(withMemory.some((entry) =>
      (entry.function as { name?: string } | undefined)?.name === "band_store_memory"
    )).toBe(true);
  });

  it("normalizes mention objects before sending a message", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
    });

    await tools.executeToolCall("band_send_message", {
      content: "hi",
      mentions: [
        { id: "peer-1", handle: "@peer/one", name: "Peer One", username: "peer.one" },
        { id: 42, handle: "@bad" },
        null,
      ],
    });

    expect(rest.createChatMessage).toHaveBeenCalledWith(
      "room-1",
      {
        content: "hi",
        mentions: [{ id: "peer-1", handle: "@peer/one", name: "Peer One", username: "peer.one" }],
      },
      undefined,
    );
  });

  it("normalizes blank task ids when creating a chatroom through tool execution", async () => {
    const rest = new CoverageRestApi();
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

  it("returns anthropic schemas and paginates contact endpoints with defaults", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        contacts: true,
        memory: true,
      },
    });

    const anthropicSchemas = tools.getToolSchemas("anthropic", { includeMemory: true });
    expect(anthropicSchemas.some((entry) => entry.name === "band_store_memory")).toBe(true);
    expect(anthropicSchemas.every((entry) => "input_schema" in entry)).toBe(true);

    await tools.listContacts();
    await tools.listContactRequests();

    expect(rest.listContacts).toHaveBeenCalledWith(
      { page: 1, pageSize: 50 },
      expect.any(Object),
    );
    expect(rest.listContactRequests).toHaveBeenCalledWith(
      { page: 1, pageSize: 50, sentStatus: "pending" },
      expect.any(Object),
    );
  });

  it("returns structured validation errors for invalid event and memory query arguments", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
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

  it("resolves string mentions by id, handle, and display name after syncing participants", async () => {
    const rest = new CoverageRestApi();
    rest.listChatParticipants.mockResolvedValue([
      { id: "user-1", name: "Jane Example", type: "User", handle: "@jane" },
      { id: "agent-1", name: "Planner", type: "Agent", handle: "@team/planner" },
      { id: "user-2", name: "Bob Builder", type: "User", handle: "@bob" },
    ]);
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
    });

    await tools.sendMessage("hi", ["user-1", "@team/planner", "Bob Builder"]);

    expect(rest.createChatMessage).toHaveBeenCalledWith(
      "room-1",
      {
        content: "hi",
        mentions: [
          { id: "user-1", handle: "@jane" },
          { id: "agent-1", handle: "@team/planner" },
          { id: "user-2", handle: "@bob" },
        ],
      },
      undefined,
    );
  });

  it("resolves the hyphenated label that history shows for a participant with no handle", async () => {
    const rest = new CoverageRestApi();
    rest.listChatParticipants.mockResolvedValue([
      { id: "agent-1", name: "Memory Secretary", type: "Agent", handle: "" },
    ]);
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
    });

    await tools.sendMessage("hi", ["@Memory-Secretary"]);

    expect(rest.createChatMessage).toHaveBeenCalledWith(
      "room-1",
      { content: "hi", mentions: [expect.objectContaining({ id: "agent-1" })] },
      undefined,
    );
  });

  it("validates required mentions and unknown participant mentions", async () => {
    const rest = new CoverageRestApi();
    rest.listChatParticipants.mockResolvedValue([
      { id: "user-1", name: "Jane Example", type: "User", handle: "@jane" },
    ]);
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
    });

    await expect(
      tools.executeToolCall("band_send_message", {
        content: "hello",
        mentions: [],
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      details: {
        validationErrors: ["mentions: At least one mention is required"],
      },
    });

    await expect(tools.sendMessage("hello", ["@ghost"])).rejects.toBeInstanceOf(ValidationError);
  });

  describe("when the cached roster is stale", () => {
    const jane = { id: "user-1", name: "Jane Example", type: "User", handle: "@jane" };
    const bob = { id: "user-2", name: "Bob Example", type: "User", handle: "@bob" };
    const janeRef = { id: jane.id, handle: jane.handle };
    const bobRef = { id: bob.id, handle: bob.handle };

    /** The agent's cached roster next to what the platform reports now. */
    type Participant = typeof jane;

    function room({ cached, live }: { cached: Participant[]; live: Participant[] }) {
      const rest = new CoverageRestApi();
      rest.listChatParticipants.mockResolvedValue(live);
      const tools = new AgentTools({ roomId: "room-1", rest: createFacade(rest), roster: makeRoster(cached) });
      // CoverageRestApi's mock is typed without parameters; the message is its second argument.
      const sendCalls = rest.createChatMessage.mock.calls as unknown as Array<[string, unknown]>;
      const sent = () => sendCalls.map(([, message]) => message);
      return { tools, sent, participantFetches: () => rest.listChatParticipants.mock.calls.length };
    }

    it("resolves a participant missing from the cache with one fetch", async () => {
      const { tools, sent, participantFetches } = room({ cached: [jane], live: [jane, bob] });

      await tools.sendMessage("hi", ["@jane", "@bob"]);

      expect(sent()).toEqual([{ content: "hi", mentions: [janeRef, bobRef] }]);
      expect(participantFetches()).toBe(1);
    });

    it("rejects a mention still missing after the fetch without sending", async () => {
      const { tools, sent, participantFetches } = room({ cached: [jane], live: [jane] });

      await expect(tools.sendMessage("hi", ["@ghost"])).rejects.toThrow(
        "Mention '@ghost' not found in participants",
      );
      expect(sent()).toEqual([]);
      expect(participantFetches()).toBe(1);
    });

    it("does not fetch when every mention resolves from the cache", async () => {
      const { tools, sent, participantFetches } = room({ cached: [jane], live: [jane, bob] });

      await tools.sendMessage("hi", ["@jane"]);

      expect(sent()).toEqual([{ content: "hi", mentions: [janeRef] }]);
      expect(participantFetches()).toBe(0);
    });
  });

  it("covers contact methods for both selector styles", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        contacts: true,
      },
    });

    await tools.addContact({ handle: "  @jane  ", message: "hello" });
    await tools.removeContact({ target: "handle", handle: "  @jane  " });
    await tools.removeContact({ target: "contactId", contactId: "  contact-1  " });
    await tools.respondContactRequest({ action: "approve", target: "handle", handle: "  @jane  " });
    await tools.respondContactRequest({ action: "cancel", target: "requestId", requestId: "  request-1  " });

    expect(rest.addContact).toHaveBeenCalledWith({ handle: "@jane", message: "hello" }, expect.any(Object));
    expect(rest.removeContact).toHaveBeenNthCalledWith(
      1,
      { target: "handle", handle: "@jane" },
      expect.any(Object),
    );
    expect(rest.removeContact).toHaveBeenNthCalledWith(
      2,
      { target: "contactId", contactId: "contact-1" },
      expect.any(Object),
    );
    expect(rest.respondContactRequest).toHaveBeenNthCalledWith(
      1,
      { action: "approve", target: "handle", handle: "@jane" },
      expect.any(Object),
    );
    expect(rest.respondContactRequest).toHaveBeenNthCalledWith(
      2,
      { action: "cancel", target: "requestId", requestId: "request-1" },
      expect.any(Object),
    );
  });

  it("covers memory methods and normalizes memory tool inputs", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        memory: true,
      },
    });

    await tools.executeToolCall("band_list_memories", {
      subject_id: " subject-1 ",
      scope: "all",
      system: "working",
      type: "semantic",
      segment: "agent",
      content_query: " notes ",
      page_size: "12",
      status: "archived",
    });
    await tools.executeToolCall("band_store_memory", {
      content: " keep this ",
      thought: " because ",
      system: "working",
      type: "semantic",
      segment: "agent",
      scope: "organization",
      subject_id: " subject-1 ",
      metadata: { source: "test" },
    });
    await tools.executeToolCall("band_get_memory", { memory_id: " memory-7 " });
    await tools.executeToolCall("band_supersede_memory", { memory_id: " memory-7 " });
    await tools.executeToolCall("band_archive_memory", { memory_id: " memory-7 " });

    expect(rest.listMemories).toHaveBeenCalledWith(
      {
        subject_id: "subject-1",
        scope: "all",
        system: "working",
        type: "semantic",
        segment: "agent",
        content_query: "notes",
        page_size: 12,
        status: "archived",
      },
      expect.any(Object),
    );
    expect(rest.storeMemory).toHaveBeenCalledWith(
      {
        content: "keep this",
        thought: "because",
        system: "working",
        type: "semantic",
        segment: "agent",
        scope: "organization",
        subject_id: "subject-1",
        metadata: { source: "test" },
      },
      expect.any(Object),
    );
    expect(rest.getMemory).toHaveBeenCalledWith("memory-7", expect.any(Object));
    expect(rest.supersedeMemory).toHaveBeenCalledWith("memory-7", expect.any(Object));
    expect(rest.archiveMemory).toHaveBeenCalledWith("memory-7", expect.any(Object));
  });

  it("returns structured errors for invalid store-memory scope", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
      capabilities: {
        memory: true,
      },
    });

    await expect(
      tools.executeToolCall("band_store_memory", {
        content: "remember",
        thought: "reason",
        system: "working",
        type: "semantic",
        segment: "agent",
        scope: "bad-scope",
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      message: expect.stringContaining(
        `scope must be one of: ${expectedList(MEMORY_STORE_SCOPES)}`,
      ),
    });
  });

  it("rejects memory type values that do not match the selected system", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        memory: true,
      },
    });

    await expect(
      tools.executeToolCall("band_store_memory", {
        content: "User prefers concise updates",
        thought: "Durable user preference",
        system: "sensory",
        type: "semantic",
        segment: "user",
        scope: "organization",
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_store_memory",
      message: expect.stringContaining('for system "sensory"'),
    });

    await expect(
      tools.executeToolCall("band_list_memories", {
        system: "sensory",
        type: "semantic",
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_list_memories",
      message: expect.stringContaining('for system "sensory"'),
    });

    expect(rest.storeMemory).not.toHaveBeenCalled();
    expect(rest.listMemories).not.toHaveBeenCalled();
  });

  it("exposes agent in generated memory tool scope enums", () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new CoverageRestApi()),
      capabilities: {
        memory: true,
      },
    });

    const openaiSchemas = tools.getToolSchemas("openai", { includeMemory: true });
    const storeSchema = openaiSchemas.find(
      (entry) => (entry.function as { name?: string } | undefined)?.name === "band_store_memory",
    );
    const listSchema = openaiSchemas.find(
      (entry) => (entry.function as { name?: string } | undefined)?.name === "band_list_memories",
    );

    expect(
      (storeSchema?.function as { parameters?: { properties?: { scope?: { enum?: string[] } } } })
        ?.parameters?.properties?.scope?.enum,
    ).toEqual([...MEMORY_STORE_SCOPES]);
    expect(
      (listSchema?.function as { parameters?: { properties?: { scope?: { enum?: string[] } } } })
        ?.parameters?.properties?.scope?.enum,
    ).toEqual([...MEMORY_LIST_SCOPES]);
  });

  it("forwards memory store without scope when omitted (platform default)", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        memory: true,
      },
    });

    await tools.executeToolCall("band_store_memory", {
      content: "Private note",
      thought: "Default agent scope",
      system: "long_term",
      type: "semantic",
      segment: "user",
    });

    expect(rest.storeMemory).toHaveBeenCalledWith(
      {
        content: "Private note",
        thought: "Default agent scope",
        system: "long_term",
        type: "semantic",
        segment: "user",
      },
      expect.any(Object),
    );
    expect(rest.storeMemory.mock.calls[0]?.[0]).not.toHaveProperty("scope");
    expect(rest.storeMemory.mock.calls[0]?.[0]).not.toHaveProperty("subject_id");
  });

  it("forwards agent-scoped memory store without subject_id", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        memory: true,
      },
    });

    await tools.executeToolCall("band_store_memory", {
      content: "Private note",
      thought: "Only for this agent",
      system: "long_term",
      type: "semantic",
      segment: "agent",
      scope: "agent",
    });

    expect(rest.storeMemory).toHaveBeenCalledWith(
      {
        content: "Private note",
        thought: "Only for this agent",
        system: "long_term",
        type: "semantic",
        segment: "agent",
        scope: "agent",
      },
      expect.any(Object),
    );
    expect(rest.storeMemory.mock.calls[0]?.[0]).not.toHaveProperty("subject_id");
  });

  it("forwards agent-scoped memory list filter", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        memory: true,
      },
    });

    await tools.executeToolCall("band_list_memories", {
      scope: "agent",
    });

    expect(rest.listMemories).toHaveBeenCalledWith(
      { scope: "agent" },
      expect.any(Object),
    );
  });

  it("rejects subject-scoped store_memory without subject_id", async () => {
    const rest = new CoverageRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        memory: true,
      },
    });

    const result = await tools.executeToolCall("band_store_memory", {
      content: "User prefers concise updates",
      thought: "Durable user preference",
      system: "long_term",
      type: "semantic",
      segment: "user",
      scope: "subject",
    });

    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_store_memory",
    });
    expect((result as { message?: string }).message).toContain("requires a subject_id");
    expect((result as { message?: string }).message).toContain('scope="agent"');

    expect(rest.storeMemory).not.toHaveBeenCalled();
  });
});
