import { describe, expect, it, vi } from "vitest";

import { AGENT_ID, BandPlatform, person } from "../../../../packages/sdk/tests/flows/support/bandPlatform";
import { TOOL } from "../../src/tools";
import { ROOM } from "./support/band";
import { ClaudeCodeSession, linkTo } from "./support/claudeCode";

const PEOPLE = Array.from({ length: 29 }, (_, index) => {
  const id = index === 0 ? "everyone" : `participant-${index}`;
  return { ...person(id), name: "Shared display name", type: index % 2 === 0 ? "User" : "Agent" };
});
const SENDER = PEOPLE[0].id;

describe("the Claude Code plugin's Everyone audience", () => {
  it("offers Everyone only on send and matches a room-starting explicit control", async () => {
    const platform = BandPlatform.host(PEOPLE);
    const room = await platform.room(ROOM);
    await using session = await ClaudeCodeSession.connect(linkTo(platform));
    const listed = await session.tools();
    const send = listed.find(({ name }) => name === TOOL.send);
    const reply = listed.find(({ name }) => name === TOOL.reply);
    expect(send?.inputSchema.properties?.everyone).toBeDefined();
    expect(send?.inputSchema.required).not.toContain("mentions");
    expect(reply?.inputSchema.properties?.everyone).toBeUndefined();

    const mentions = PEOPLE.map(({ id }) => id);
    const control = await session.callTool(TOOL.send, { room_id: ROOM, content: "same message", mentions });
    const addressed = await session.callTool(TOOL.send, { room_id: ROOM, content: "same message", everyone: true });
    expect(control.isError).toBe(false);
    expect(addressed).toEqual(control);
    expect(room.messages.map(({ mentions, content }) => [content, mentions])).toEqual([
      ["same message", mentions], ["same message", mentions],
    ]);
    const history = await session.callTool(TOOL.fetchMessages, { room_id: ROOM });
    expect(history.text).toContain("same message (id: posted-1)");
    expect(history.text).toContain("same message (id: posted-2)");

    const named = await session.callTool(TOOL.send, { room_id: ROOM, content: "one person", mentions: ["everyone"] });
    expect(named.isError).toBe(false);
    expect(room.messages.at(-1)?.mentions).toEqual([SENDER]);
  });

  it("refuses a departed recipient without shrinking the submitted audience", async () => {
    const platform = BandPlatform.host(PEOPLE);
    const room = await platform.room(ROOM);
    await using session = await ClaudeCodeSession.connect(linkTo(platform));
    const departing = PEOPLE.at(-1)!.id;
    const originalRead = platform.rest.listChatParticipants.bind(platform.rest);
    const read = vi.spyOn(platform.rest, "listChatParticipants").mockImplementationOnce(async (roomId) => {
      const participants = await originalRead(roomId);
      await platform.rest.removeChatParticipant(roomId, departing);
      return participants;
    });
    const post = vi.spyOn(platform.rest, "createChatMessage").mockImplementationOnce(async () => {
      throw Object.assign(new Error("Mentioned participant left the room"), { statusCode: 422 });
    });
    const result = await session.callTool(TOOL.send, { room_id: ROOM, content: "hello", everyone: true, mentions: [] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Mentioned participant left");
    expect(read).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1].mentions?.map(({ id }) => id)).toEqual(PEOPLE.map(({ id }) => id));
    expect(room.messages).toEqual([]);
  });

  it("refuses malformed, mixed, unreadable and missing-self audiences before posting", async () => {
    const platform = BandPlatform.host(PEOPLE);
    const room = await platform.room(ROOM);
    await using session = await ClaudeCodeSession.connect(linkTo(platform));
    const read = vi.spyOn(platform.rest, "listChatParticipants");
    const post = vi.spyOn(platform.rest, "createChatMessage");
    const send = (args: Record<string, unknown>) => session.callTool(TOOL.send, { room_id: ROOM, content: "hello", ...args });
    for (const args of [
      { everyone: true, mentions: [SENDER] },
      { everyone: "true" },
      { everyone: 1 },
      { everyone: true, mentions: [null] },
      { everyone: false },
    ]) {
      expect((await send(args)).isError).toBe(true);
    }
    expect(read).not.toHaveBeenCalled();
    read.mockRejectedValueOnce(new Error("Cannot read roster")).mockResolvedValueOnce(PEOPLE);
    expect((await send({ everyone: true })).text).toContain("Cannot read roster");
    expect((await send({ everyone: true })).text).toContain("verify room participants");
    expect(post).not.toHaveBeenCalled();
    expect(room.messages).toEqual([]);
  });

  it("refuses a session whose verified identity differs from its link", async () => {
    const platform = BandPlatform.host(PEOPLE);
    const room = await platform.room(ROOM);
    vi.spyOn(platform.rest, "getAgentMe").mockResolvedValue({
      id: SENDER, name: "Unexpected identity", description: null, handle: SENDER,
    });
    await using session = await ClaudeCodeSession.connect(linkTo(platform));
    const read = vi.spyOn(platform.rest, "listChatParticipants");
    const result = await session.callTool(TOOL.send, { room_id: ROOM, content: "hello", everyone: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("own ID is unknown");
    expect(read).not.toHaveBeenCalled();
    expect(room.messages).toEqual([]);
  });

  it("refuses everyone on a reply and retains the original sender for an ordinary reply", async () => {
    const platform = BandPlatform.host(PEOPLE);
    const room = await platform.room(ROOM);
    await using session = await ClaudeCodeSession.connect(linkTo(platform));
    const id = await room.say(SENDER, `@[[${AGENT_ID}]] ping`);
    await session.pushOf(id);
    const reply = (args: Record<string, unknown>) => session.callTool(TOOL.reply, { message_id: id, content: "pong", ...args });
    for (const everyone of [true, false, "true", null]) {
      const invalid = await reply({ everyone });
      expect(invalid.isError).toBe(true);
      expect(invalid.text).toContain("only available on send");
    }
    expect((await reply({ message_id: "missing" })).isError).toBe(true);
    expect(room.messages).toEqual([]);
    expect((await reply({})).isError).toBe(false);
    expect(room.messages.map(({ mentions }) => mentions)).toEqual([[SENDER]]);
  });
});
