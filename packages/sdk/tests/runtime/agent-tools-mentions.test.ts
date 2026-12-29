import { describe, expect, it } from "vitest";

import { RestFacade } from "../../src/client/rest/RestFacade";
import { isToolExecutorError, toLegacyToolExecutorErrorMessage } from "../../src/contracts/protocols";
import { ValidationError } from "../../src/core/errors";
import { AgentTools } from "../../src/runtime/tools/AgentTools";
import { SeededRestApi } from "../support/fakes/band/seededRestApi";
import { createFacade, SpyRestApi } from "../support/fakes/band/spyRestApi";
import { makeRoster } from "../support/utils/messages";

describe("AgentTools mentions", () => {
  it("sends messages with resolved mentions", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
      roster: makeRoster([{ id: "u1", handle: "@jane", name: "Jane", type: "User" }]),
    });

    const result = await tools.sendMessage("hi", ["@jane"]);
    expect(result).toEqual({ ok: true });

    const resultNoAt = await tools.sendMessage("hi", ["jane"]);
    expect(resultNoAt).toEqual({ ok: true });

    const resultByName = await tools.sendMessage("hi", ["Jane"]);
    expect(resultByName).toEqual({ ok: true });
  });

  it("validates send_message requires mentions", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
    });

    const result = await tools.executeToolCall("band_send_message", {
      content: "hello",
      mentions: [],
    });
    expect(isToolExecutorError(result)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_send_message",
    });
    expect(toLegacyToolExecutorErrorMessage(result)).toContain("Invalid arguments for band_send_message");
    expect(toLegacyToolExecutorErrorMessage(result)).toContain("mentions: At least one mention is required");
  });

  it("normalizes mention objects and task ids through tool execution", async () => {
    const api = new SeededRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api }),
      roster: makeRoster([{ id: "u1", handle: "@jane", name: "Jane", type: "User" }]),
    });

    await expect(
      tools.executeToolCall("band_send_message", {
        content: "hello",
        mentions: [
          { id: "u1", handle: "@jane", name: "Jane", username: "jane" },
          { nope: true },
          "ignored",
        ],
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      tools.executeToolCall("band_create_chatroom", {
        task_id: "  task-123  ",
      }),
    ).resolves.toBe("r2");

    expect(api.chatMessages).toEqual([
      {
        chatId: "room-1",
        content: "hello",
        mentions: [{ id: "u1", handle: "@jane", name: "Jane", username: "jane" }],
      },
    ]);
    expect(api.createdChats).toEqual(["task-123"]);
  });

  it("normalizes mention objects before sending a message", async () => {
    const rest = new SpyRestApi();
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

  it("resolves string mentions by id, handle, and display name after syncing participants", async () => {
    const rest = new SpyRestApi();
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
    const rest = new SpyRestApi();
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
    const rest = new SpyRestApi();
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
      const rest = new SpyRestApi();
      rest.listChatParticipants.mockResolvedValue(live);
      const tools = new AgentTools({ roomId: "room-1", rest: createFacade(rest), roster: makeRoster(cached) });
      // SpyRestApi's mock is typed without parameters; the message is its second argument.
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
});
