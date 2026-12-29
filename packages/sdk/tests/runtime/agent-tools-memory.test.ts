import { describe, expect, it } from "vitest";

import { RestFacade } from "../../src/client/rest/RestFacade";
import {
  expectedList,
  MEMORY_LIST_SCOPES,
  MEMORY_SEGMENTS,
  MEMORY_STORE_SCOPES,
  MEMORY_SYSTEMS,
  MEMORY_TYPES,
} from "../../src/contracts/memory";
import { AgentTools } from "../../src/runtime/tools/AgentTools";
import { SeededRestApi } from "../support/fakes/band/seededRestApi";
import { createFacade, SpyRestApi } from "../support/fakes/band/spyRestApi";

describe("AgentTools memory", () => {
  it("delegates memory tools to the REST adapter when enabled", async () => {
    const api = new SeededRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api }),
      capabilities: { memory: true },
    });

    await expect(
      tools.listMemories({ subject_id: " user-1 ", page_size: 5, scope: "subject" }),
    ).resolves.toEqual({
      data: [{ id: "memory-1", content: "Jane likes tea", system: "long_term", type: "semantic", segment: "user" }],
      metadata: { pageSize: 5, totalCount: 1 },
    });
    await expect(
      tools.storeMemory({
        content: "  Jane prefers tea  ",
        system: "long_term",
        type: "semantic",
        segment: "user",
        thought: "  Important preference  ",
        subject_id: " user-1 ",
      }),
    ).resolves.toMatchObject({
      id: "memory-2",
      content: "  Jane prefers tea  ",
      subject_id: " user-1 ",
    });
    await expect(tools.getMemory(" memory-2 ")).resolves.toMatchObject({ id: "memory-2" });
    await expect(tools.supersedeMemory(" memory-2 ")).resolves.toEqual({
      id: "memory-2",
      status: "superseded",
    });
    await expect(tools.archiveMemory(" memory-2 ")).resolves.toEqual({
      id: "memory-2",
      status: "archived",
    });

    expect(api.memoryQueries).toEqual([{ subject_id: " user-1 ", page_size: 5, scope: "subject" }]);
    expect(api.storedMemories).toEqual([
      {
        content: "  Jane prefers tea  ",
        system: "long_term",
        type: "semantic",
        segment: "user",
        thought: "  Important preference  ",
        subject_id: " user-1 ",
      },
    ]);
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
      rest: createFacade(new SpyRestApi()),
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

  it("includes memory tools in schemas only when memory is enabled and requested", () => {
    const toolsWithoutMemory = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new SpyRestApi()),
      capabilities: {
        memory: false,
      },
    });
    const toolsWithMemory = new AgentTools({
      roomId: "room-1",
      rest: createFacade(new SpyRestApi()),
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

  it("covers memory methods and normalizes memory tool inputs", async () => {
    const rest = new SpyRestApi();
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
      rest: createFacade(new SpyRestApi()),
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
    const rest = new SpyRestApi();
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
      rest: createFacade(new SpyRestApi()),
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
    const rest = new SpyRestApi();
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
    const rest = new SpyRestApi();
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
    const rest = new SpyRestApi();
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
    const rest = new SpyRestApi();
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
