import { BandError } from "@band-ai/rest-client";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { FernRestAdapter } from "../src/client/rest/FernRestAdapter";
import { AttributedPosts } from "../src/client/rest/messageDelivery";
import type { ChatParticipant } from "../src/client/rest/types";
import { DeliveryUnknownError } from "../src/core/deliveryFailedError";
import { scopeTurnTools } from "../src/core/turnScope";
import { resolveEveryoneMentions } from "../src/runtime";
import { deliveringMessages } from "../src/runtime/messageDelivery";
import { OperationConflictError, OperationUnsupportedError, operationFingerprint } from "../src/runtime/journal/operations";
import type { PublicationEngine } from "../src/runtime/journal/publication";
import { AgentTools } from "../src/runtime/tools/AgentTools";
import { ContactCallbackTools } from "../src/runtime/tools/ContactCallbackTools";
import { ExecutionContext } from "../src/runtime/ExecutionContext";
import { buildFakeRestAdapter } from "./support/fakeRestAdapter";
import { FakeRestApi, tmpRoot } from "./testUtils";
import { engineFor, generationIn, openRoom } from "./turnJournalSupport";
import cases from "./fixtures/plan-0194/recipient-cases.json";

const SELF = { id: "agent-1", name: "Sender", type: "Agent" };
const PEER = { id: "peer-1", name: "Everyone", handle: "everyone", type: "User" };

const ROOM = "room-1";

function room(roster: ChatParticipant[] = [SELF, PEER], publication?: PublicationEngine) {
  const rest = new FakeRestApi();
  const read = vi.spyOn(rest, "listChatParticipants").mockResolvedValue(roster);
  const post = vi.spyOn(rest, "createChatMessage").mockResolvedValue({ id: "posted" });
  vi.spyOn(rest, "getAgentMe").mockResolvedValue({ ...SELF, description: null });
  const context = new ExecutionContext({
    roomId: ROOM,
    maxContextMessages: 10,
    link: { rest, agentId: SELF.id },
    publication,
  });
  return { tools: context.getTools(), rest, read, post };
}

function turn(tools: ReturnType<typeof room>["tools"], inbound = "message-1", stopped = new AbortController().signal) {
  const attributed = new AttributedPosts();
  return {
    tools: deliveringMessages(scopeTurnTools(tools, { inbound, stopped }), {
      selfId: SELF.id,
      anchor: { id: inbound, createdAt: new Date(0) },
      attributed,
    }),
    attributed,
  };
}

describe("typed Everyone sends", () => {
  it("posts the same ordinary mentions as a concrete audience", async () => {
    const roster: ChatParticipant[] = [SELF, PEER, ...Array.from({ length: 28 }, (_, index) => ({
      ...PEER, name: "Same display name", handle: undefined, id: `peer-${index + 2}`,
    }))];
    const mentions = roster.slice(1).map(({ id, handle }) => ({ id, handle: handle ?? undefined }));
    const { tools, read, post } = room(roster);
    const explicit = await tools.sendMessage("hello", mentions);
    const everyone = await tools.sendMessage("hello", [], { everyone: true });
    expect(everyone).toEqual(explicit);
    expect(read.mock.calls.map(([roomId]) => roomId)).toEqual([ROOM]);
    expect(post.mock.calls.map(([, message]) => message)).toEqual([
      { content: "hello", mentions },
      { content: "hello", mentions },
    ]);
  });

  it("rejects a mixed audience before any read or write", async () => {
    const { tools, read, post } = room();
    await expect(tools.sendMessage("hello", ["everyone"], { everyone: true })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("refuses a credential switch before reading the room", async () => {
    const { tools, rest, read, post } = room();
    vi.mocked(rest.getAgentMe).mockResolvedValue({ id: PEER.id, name: PEER.name, description: null });
    await expect(tools.sendMessage("hello", [], { everyone: true })).rejects.toThrow(/agent's own ID is unknown/);
    expect(read).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
});

describe(`recipient cases v${cases.version}`, () => {
  const errors = {
    identity: /own ID is unknown/,
    unverified: /verify room participants/,
    empty: /No one else is in this room/,
  };
  // Owner/caller exclusions and desktop chip insertion belong to other senders.
  for (const testCase of cases.cases.filter((entry) => !("caller" in entry) && !("tagged" in entry))) {
    it(testCase.name, async () => {
      const roster = testCase.roster?.map((id, index) => ({
        id,
        name: "Same display name",
        type: testCase.kinds?.[index] ?? "User",
        status: testCase.status?.[index],
      }));
      if (testCase.complete === false || roster === undefined) {
        const fern = new FernRestAdapter({
          agentApiParticipants: {
            listAgentChatParticipants: async () => ({ data: roster, metadata: { has_more: true } }),
          },
        });
        await expect(fern.listChatParticipants(ROOM, { requireComplete: true })).rejects.toThrow(errors.unverified);
        return;
      }

      if (testCase.error && testCase.error in errors) {
        expect(() => resolveEveryoneMentions(roster, testCase.sender)).toThrow(errors[testCase.error as keyof typeof errors]);
      } else {
        expect(resolveEveryoneMentions(roster, testCase.sender).map(({ id }) => id)).toEqual(testCase.ids);
      }
    });
  }

  it.each([
    { complete: false },
    { metadata: { complete: false } },
  ])("rejects a generated client response explicitly marked incomplete: %j", async (completeness) => {
    const { rest, calls } = buildFakeRestAdapter([{
      status: 200,
      headers: { "content-type": "application/json" },
      body: { data: [SELF, PEER], ...completeness },
    }]);
    const tools = new AgentTools({ roomId: ROOM, rest, authenticatedAgentId: async () => SELF.id });
    await expect(tools.sendMessage("hello", [], { everyone: true })).rejects.toThrow(errors.unverified);
    expect(calls.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
      ["GET", `/api/v1/agent/chats/${ROOM}/participants`],
    ]);
  });

  it("keeps ordinary list compatibility while refusing a roster with filtered rows for Everyone", async () => {
    const fern = new FernRestAdapter({
      agentApiParticipants: {
        listAgentChatParticipants: async () => ({ data: [SELF, PEER, { id: "bad-row" }] }),
      },
    });
    await expect(fern.listChatParticipants(ROOM)).resolves.toEqual([SELF, PEER]);
    await expect(fern.listChatParticipants(ROOM, { requireComplete: true })).rejects.toThrow(errors.unverified);
  });

  it.each([[], [PEER], [SELF], [SELF, PEER, PEER]])("sends nothing for invalid or empty snapshot %#", async (...entries) => {
    const { tools, read, post } = room(entries);
    await expect(tools.sendMessage("hello", [], { everyone: true })).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("propagates read failures and refuses malformed options and contact callbacks", async () => {
    const { tools, rest, read, post } = room();
    const failure = new Error("read failed");
    read.mockRejectedValue(failure);
    await expect(tools.sendMessage("hello", [], { everyone: true })).rejects.toBe(failure);
    await expect(tools.sendMessage("hello", [], { everyone: "true" as never })).rejects.toThrow(/Boolean/);
    await expect(tools.sendMessage("hello", [], { everyone: false })).rejects.toThrow(/Mention at least one/);
    await expect(tools.sendMessage(" ", [], { everyone: true })).rejects.toThrow(/content is required/);
    await expect(new ContactCallbackTools(rest, ROOM).sendMessage("hello", [], { everyone: true })).rejects.toThrow(/contact callbacks/);
    expect(read).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("Everyone replay and delivery", () => {
  it("preserves the pre-Everyone fingerprint for ordinary named operations", () => {
    const named = { kind: "send", content: "hello", mentions: ["everyone"] } as const;
    expect(operationFingerprint(named)).toBe("d30611963a522bcdad1c6e8d87cd998b8ef3b1caa269bfd3611fda4d8393e7c1");
    expect(operationFingerprint({ ...named, everyone: false })).toBe(operationFingerprint(named));
    expect(operationFingerprint({ ...named, mentions: [], everyone: true })).not.toBe(operationFingerprint(named));
  });

  it("joins keyed duplicates, preserves recipients before POST, and replays after restart", async () => {
    const dir = tmpRoot();
    const { generation } = await generationIn(dir, { agentId: SELF.id });
    const first = room([SELF, PEER], engineFor(generation, ROOM));
    const entered = Promise.withResolvers<void>();
    const response = Promise.withResolvers<{ id: string }>();
    onTestFinished(() => response.resolve({ id: "posted-once" }));
    const journal = await openRoom(generation, ROOM);
    const once = vi.fn(async () => {
      entered.resolve();
      return response.promise;
    });
    first.rest.createChatMessageOnce = once;
    const delivery = turn(first.tools);
    const options = { everyone: true, operationId: "room-message" };
    const send = delivery.tools.sendMessage("hello", [], options);
    const join = delivery.tools.sendMessage("hello", [], options);
    await entered.promise;
    expect(journal.operation(options.operationId)).toMatchObject({ recipients: [PEER.id] });
    await expect(delivery.tools.sendMessage("changed", [], options)).rejects.toThrow(OperationConflictError);
    await expect(delivery.tools.sendMessage("hello", ["everyone"], { operationId: options.operationId })).rejects.toThrow(OperationConflictError);
    response.resolve({ id: "posted-once" });
    await expect(Promise.all([send, join])).resolves.toEqual([{ id: "posted-once" }, { id: "posted-once" }]);
    expect(delivery.attributed.has("posted-once")).toBe(true);
    expect(first.read).toHaveBeenCalledTimes(1);
    expect(first.post).not.toHaveBeenCalled();
    expect(once.mock.calls).toEqual([[ROOM, { content: "hello", mentions: [{ id: PEER.id, handle: PEER.handle }] }]]);
    await generation.close();

    const reopened = await generationIn(dir, { agentId: SELF.id });
    const later = room([SELF, { ...PEER, id: "late-joiner" }], engineFor(reopened.generation, ROOM));
    later.rest.createChatMessageOnce = once;
    await expect(turn(later.tools, "message-2").tools.sendMessage("hello", [], options)).resolves.toEqual({ id: "posted-once" });
    expect(later.read).not.toHaveBeenCalled();
    expect(later.post).not.toHaveBeenCalled();
    expect(once).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 503, outcome: DeliveryUnknownError },
    { status: 429, outcome: /HTTP 429/ },
  ])("holds the audience after HTTP $status, without falling back or expanding again", async ({ status, outcome }) => {
    const { generation } = await generationIn(tmpRoot(), { agentId: SELF.id });
    const { tools, rest, read, post } = room([SELF, PEER], engineFor(generation, ROOM));
    const once = vi.fn(async () => { throw new BandError({ statusCode: status }); });
    rest.createChatMessageOnce = once;
    const options = { everyone: true, operationId: "failed" };
    const send = () => turn(tools).tools.sendMessage("hello", [], options);
    await expect(send()).rejects.toThrow(outcome);
    read.mockResolvedValue([SELF, { ...PEER, id: "late-joiner" }]);
    await expect(send()).rejects.toThrow(outcome);
    expect(read).toHaveBeenCalledTimes(1);
    expect(once).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("does not read or write after a stopped turn, journal refusal or missing once transport", async () => {
    const { generation } = await generationIn(tmpRoot(), { agentId: SELF.id });
    const { tools, rest, read, post } = room([SELF, PEER], engineFor(generation, ROOM));
    const options = { everyone: true, operationId: "blocked" };
    await expect(turn(tools).tools.sendMessage("hello", [], options)).rejects.toThrow(OperationUnsupportedError);
    const once = vi.fn(async () => ({ id: "unexpected" }));
    rest.createChatMessageOnce = once;
    await expect(turn(tools, "stopped", AbortSignal.abort("stopped")).tools.sendMessage("hello", [], options)).rejects.toThrow(/turn was cut short/);
    await generation.close();
    await expect(turn(tools).tools.sendMessage("hello", [], options)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(once).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("coalesces concurrent unkeyed Everyone sends separately from empty sends and reads fresh next turn", async () => {
    const { tools, read, post } = room();
    const delivery = turn(tools);
    const roster = Promise.withResolvers<ChatParticipant[]>();
    onTestFinished(() => roster.resolve([SELF, PEER]));
    read.mockReturnValueOnce(roster.promise);
    const first = delivery.tools.sendMessage("hello", [], { everyone: true });
    const joined = delivery.tools.sendMessage("hello", [], { everyone: true });
    await delivery.tools.sendMessage("hello", []);
    expect(post.mock.calls.map(([, message]) => message.mentions)).toEqual([[]]);
    roster.resolve([SELF, PEER]);
    await Promise.all([first, joined]);
    read.mockResolvedValue([SELF, { ...PEER, id: "late-joiner" }]);
    await turn(tools, "message-2").tools.sendMessage("hello", [], { everyone: true });
    expect(read).toHaveBeenCalledTimes(2);
    expect(post.mock.calls.map(([, message]) => message.mentions?.map(({ id }) => id))).toEqual([[], [PEER.id], ["late-joiner"]]);
  });
});
