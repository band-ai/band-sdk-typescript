import { describe, expect, it, onTestFinished, vi } from "vitest";

import { AttributedPosts } from "../src/client/rest/messageDelivery";
import type { ChatParticipant } from "../src/client/rest/types";
import { scopeTurnTools } from "../src/core/turnScope";
import { ExecutionContext } from "../src/runtime";
import { journalingTools } from "../src/runtime/journal/journalTools";
import type { PublicationEngine } from "../src/runtime/journal/publication";
import { deliveringMessages } from "../src/runtime/messageDelivery";
import { ContactCallbackTools } from "../src/runtime/tools/ContactCallbackTools";
import { BRIDGE_KINDS, openBridge } from "./support/mcpBridges";
import { FakeRestApi, tmpRoot } from "./testUtils";
import { engineFor, generationIn } from "./turnJournalSupport";

const ROOM = "room-1";
const SELF = { id: "agent-1", name: "Sender", type: "Agent" };
const ALL = { id: "peer-1", name: "All", handle: "all", type: "User" };
const EVERYONE = { id: "peer-2", name: "Everyone", handle: "everyone", type: "Agent" };

function room(publication?: PublicationEngine) {
  const rest = new FakeRestApi({}, { ...SELF, description: null });
  const roster = [SELF, ALL, EVERYONE];
  const read = vi.spyOn(rest, "listChatParticipants").mockResolvedValue(roster);
  const post = vi.spyOn(rest, "createChatMessage").mockResolvedValue({ id: "posted" });
  const context = new ExecutionContext({ roomId: ROOM, maxContextMessages: 10, link: { rest, agentId: SELF.id }, publication });
  const roomTools = publication ? journalingTools(context.getTools()) : context.getTools();
  const delivered = deliveringMessages(roomTools, {
    selfId: SELF.id, anchor: { id: "message-1", createdAt: new Date(0) }, attributed: new AttributedPosts(),
  });
  const tools = scopeTurnTools(delivered, { inbound: "message-1", stopped: new AbortController().signal });
  return { tools, rest, read, post };
}

describe("Everyone via MCP registrations", () => {
  it.each(BRIDGE_KINDS)("lists and serves both audiences over %s", async (kind) => {
    const { tools, read, post } = room();
    const bridge = await openBridge(kind, { getToolsForRoom: (id) => id === ROOM ? tools : undefined });
    onTestFinished(() => bridge.close());
    const listed = (await bridge.listTools()).tools.find(({ name }) => name === "band_send_message");
    expect(listed?.inputSchema.properties?.everyone).toBeDefined();
    expect(listed?.inputSchema.required).toEqual(expect.arrayContaining(["content", "room_id"]));
    expect(listed?.inputSchema.required).not.toContain("mentions");
    const call = (content: string, args: Record<string, unknown>) => bridge.callTool({
      name: "band_send_message",
      arguments: { room_id: ROOM, content, ...args },
    });
    for (const [index, args] of [
      { everyone: true, mentions: [] },
      { everyone: true },
      { everyone: true, mentions: null },
      { everyone: null, mentions: ["all"] },
    ].entries()) {
      const result = await call(`hello ${index}`, args);
      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("posted") }]);
    }
    const before = read.mock.calls.length;
    for (const args of [
      { everyone: false },
      { everyone: true, mentions: ["all"] },
      { everyone: "true" },
      { everyone: 1 },
      { everyone: true, mentions: 42 },
      { mentions: [] },
    ]) {
      expect((await call("hello 0", args)).isError).toBe(true);
    }
    expect(read).toHaveBeenCalledTimes(before);
    expect(post.mock.calls.map(([, message]) => message.mentions?.map(({ id }) => id))).toEqual([
      [ALL.id, EVERYONE.id], [ALL.id, EVERYONE.id], [ALL.id, EVERYONE.id], [ALL.id],
    ]);
  });

  it("uses the same keyed publication path as typed calls and refuses changes on that key", async () => {
    const { generation } = await generationIn(tmpRoot(), { agentId: SELF.id });
    const { tools, rest, read, post } = room(engineFor(generation, ROOM));
    const entered = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<{ id: string }>();
    onTestFinished(() => receipt.resolve({ id: "keyed-post" }));
    const once = vi.fn(async () => {
      entered.resolve();
      return receipt.promise;
    });
    rest.createChatMessageOnce = once;
    const bridge = await openBridge("sdk", { getToolsForRoom: (id) => id === ROOM ? tools : undefined, enableOperationIds: true });
    onTestFinished(() => bridge.close());
    const send = (args: Record<string, unknown>) => bridge.callTool({
      name: "band_send_message",
      arguments: { content: "hello", room_id: ROOM, operation_id: "one", ...args },
    });
    const typed = tools.sendMessage("hello", [], { everyone: true, operationId: "one" });
    await entered.promise;
    const join = send({ everyone: true });
    receipt.resolve({ id: "keyed-post" });
    await expect(typed).resolves.toEqual({ id: "keyed-post" });
    const joined = await join;
    expect(joined.isError, JSON.stringify(joined.content)).toBeUndefined();
    read.mockResolvedValue([SELF, { ...ALL, id: "late" }]);
    expect((await send({ everyone: true })).isError).toBeUndefined();
    expect((await send({ mentions: ["everyone"] })).isError).toBe(true);
    expect((await send({ content: "different", everyone: true })).isError).toBe(true);
    expect((await send({ room_id: "other-room", everyone: true })).isError).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(once.mock.calls).toEqual([[ROOM, { content: "hello", mentions: [
      { id: ALL.id, handle: ALL.handle }, { id: EVERYONE.id, handle: EVERYONE.handle },
    ] }]]);
    expect(post).not.toHaveBeenCalled();
  });

  it("does not coalesce an invalid tool call or a named audience into a typed Everyone send", async () => {
    const { tools, read, post } = room();
    const roster = Promise.withResolvers<ChatParticipant[]>();
    onTestFinished(() => roster.resolve([SELF, ALL, EVERYONE]));
    read.mockReturnValueOnce(roster.promise);
    const first = tools.sendMessage("hello", [], { everyone: true });
    const joined = tools.executeToolCall("band_send_message", { content: "hello", everyone: true });
    const invalid = await tools.executeToolCall("band_send_message", { content: "hello", everyone: "true" });
    expect(invalid).toMatchObject({ ok: false });
    await tools.executeToolCall("band_send_message", { content: "hello", mentions: ["all"] });
    expect(post.mock.calls.map(([, message]) => message.mentions?.map(({ id }) => id))).toEqual([[ALL.id]]);
    roster.resolve([SELF, ALL, EVERYONE]);
    await expect(Promise.all([first, joined])).resolves.toEqual([{ id: "posted" }, { id: "posted" }]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("refuses an unavailable identity and a contact callback without any room reads or writes", async () => {
    const { tools, rest, read, post } = room();
    vi.spyOn(rest, "getAgentMe").mockResolvedValue({ id: "unknown-agent", name: SELF.name, description: null });
    const contact = new ContactCallbackTools(rest, ROOM);
    const call = (id: string, bridge: Awaited<ReturnType<typeof openBridge>>) => bridge.callTool({
      name: "band_send_message",
      arguments: { content: "hello", room_id: id, everyone: true },
    });
    const bridge = await openBridge("stdio", { getToolsForRoom: (id) => id === ROOM ? tools : contact });
    onTestFinished(() => bridge.close());
    expect((await call(ROOM, bridge)).isError).toBe(true);
    expect((await call("callback", bridge)).isError).toBe(true);
    await expect(contact.executeToolCall("band_send_message", { content: "hello", everyone: true })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});
