import { describe, expect, it, vi } from "vitest";

import { DEFAULT_MAX_PAGES, DEFAULT_PAGE_SIZE } from "../../src/client/rest/pagination";
import { UnsupportedFeatureError, ValidationError } from "../../src/core/errors";
import { ExecutionContext } from "../../src/runtime/rooms/ExecutionContext";
import type { RestApi } from "../../src/client/rest/types";
import { DEFAULT_CONTEXT_CACHE_TTL_SECONDS } from "../../src/runtime/types";
import { FakeRestApi } from "../support/fakes/band/fakeRestApi";
import { makeLoggerSpy } from "../support/utils/loggerSpy";
import { makeMessage, wireMention } from "../support/utils/messages";

const SECOND_PAGE = "cursor-2";

/** A room whose context never ends: one message per page, each page pointing at the next. */
class EndlessContextRest extends FakeRestApi {
  public async getChatContext({ cursor }: { cursor?: string }) {
    const page = Number(cursor ?? 0) + 1;
    return {
      data: [{ id: `m${page}`, content: `message ${page}`, sender_id: "u1", sender_type: "User", inserted_at: "2026-03-01T00:00:00.000Z", message_type: "text" }],
      metadata: { has_more: true, next_cursor: String(page) },
    };
  }
}

function makeContext(restOverrides?: Partial<RestApi>, options?: {
  maxContextMessages?: number;
  enableContextCache?: boolean;
  contextCacheTtlSeconds?: number;
  enableContextHydration?: boolean;
}) {
  return new ExecutionContext({
    roomId: "room-1",
    link: {
      rest: new FakeRestApi(restOverrides),
      capabilities: {},
    },
    maxContextMessages: options?.maxContextMessages ?? 3,
    enableContextCache: options?.enableContextCache,
    contextCacheTtlSeconds: options?.contextCacheTtlSeconds,
    enableContextHydration: options?.enableContextHydration,
  });
}

describe("ExecutionContext coverage", () => {
  it("rejects an invalid direct maxContextMessages value", () => {
    expect(() => makeContext(undefined, { maxContextMessages: 0 })).toThrow(ValidationError);
  });

  it("keeps a zero-TTL cache valid across elapsed time", async () => {
    vi.useFakeTimers();
    try {
      const listParticipants = vi.fn(async () => []);
      const getChatContext = vi.fn(async () => ({ data: [] }));
      const ctx = new ExecutionContext({
        roomId: "room-1",
        link: {
          rest: {
            ...(new FakeRestApi() as RestApi),
            listChatParticipants: listParticipants,
            getChatContext,
          },
          capabilities: {},
        },
        maxContextMessages: 3,
        contextCacheTtlSeconds: 0,
      });

      await ctx.hydrateContext();
      // Past the schema default TTL so a silent fallback to that default would miss and re-fetch.
      await vi.advanceTimersByTimeAsync((DEFAULT_CONTEXT_CACHE_TTL_SECONDS + 1) * 1000);
      await ctx.hydrateContext();

      expect(listParticipants).toHaveBeenCalledTimes(1);
      expect(getChatContext).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrates paginated context, caches it, and honors force refresh", async () => {
    const listParticipants = vi.fn(async () => [
      { id: "u1", name: "Jane", type: "User", handle: "@jane" },
    ]);
    const getChatContext = vi.fn(
      async (request: { chatId: string; cursor?: string; limit?: number }) => {
        if (request.cursor === undefined) {
          return {
            data: [{
              id: "m1",
              content: "one",
              sender_id: "u1",
              sender_type: "User",
              inserted_at: "2026-03-01T00:00:00.000Z",
              message_type: "text",
            }],
            metadata: { has_more: true, next_cursor: SECOND_PAGE },
          };
        }

        return {
          data: [{
            id: "m2",
            content: "two",
            sender_id: "a1",
            sender_type: "Agent",
            inserted_at: "2026-03-01T00:01:00.000Z",
            message_type: "text",
          }],
          metadata: { has_more: false },
        };
      },
    );
    const ctx = new ExecutionContext({
      roomId: "room-1",
      link: {
        rest: {
          ...(new FakeRestApi() as RestApi),
          listChatParticipants: listParticipants,
          getChatContext,
        },
        capabilities: {},
      },
      maxContextMessages: 3,
    });

    const first = await ctx.hydrateContext();
    const cached = await ctx.hydrateContext();
    const refreshed = await ctx.hydrateContext(true);

    expect(first.messages.map((entry) => entry.id)).toEqual(["m1", "m2"]);
    expect(first.participants).toEqual([{ id: "u1", name: "Jane", type: "User", handle: "@jane" }]);
    expect(getChatContext).toHaveBeenCalledWith(
      { chatId: "room-1", limit: DEFAULT_PAGE_SIZE },
      expect.anything(),
    );
    expect(cached).toBe(first);
    expect(refreshed).not.toBe(first);
    expect(listParticipants).toHaveBeenCalledTimes(2);
    expect(getChatContext).toHaveBeenCalledTimes(4);
  });

  it("warns and hydrates the last messages it read when the room's context outruns the page cap", async () => {
    const logger = makeLoggerSpy();
    const ctx = new ExecutionContext({
      roomId: "room-1",
      link: {
        rest: new EndlessContextRest(),
        capabilities: {},
      },
      maxContextMessages: 2,
      logger,
    });

    const hydrated = await ctx.hydrateContext();

    expect(hydrated.messages.map((entry) => entry.id)).toEqual([`m${DEFAULT_MAX_PAGES - 1}`, `m${DEFAULT_MAX_PAGES}`]);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { roomId: "room-1" });
  });

  it("falls back to local context when hydrated context is unsupported", async () => {
    const ctx = makeContext({
      getChatContext: async () => {
        throw new UnsupportedFeatureError("not available");
      },
    });
    ctx.recordMessage(makeMessage("hello"));

    const hydrated = await ctx.hydrateContext();
    const history = await ctx.getHydratedHistory("msg-1");

    expect(hydrated.messages).toHaveLength(1);
    expect(hydrated.messages[0]?.content).toBe("hello");
    expect(history).toEqual([]);
  });

  it("resolves mention tokens in hydrated history from each message's own metadata", async () => {
    const mention = (id: string, handle: string) => wireMention({ id, name: handle, handle, type: "user" });
    const item = (id: string, content: string, mentions: unknown[]) => ({
      id,
      content,
      sender_id: "u1",
      sender_type: "User",
      inserted_at: "2026-03-01T00:00:00.000Z",
      message_type: "text",
      metadata: { mentions },
    });
    const ctx = new ExecutionContext({
      roomId: "room-1",
      link: {
        rest: {
          ...(new FakeRestApi() as RestApi),
          listChatParticipants: async () => [],
          getChatContext: async () => ({
            data: [
              item("m1", "@[[p1]] first", [mention("p1", "alice")]),
              item("m2", "@[[p2]] second @[[p1]]", [mention("p2", "bob")]),
            ],
          }),
        },
        capabilities: {},
      },
      maxContextMessages: 3,
    });

    const history = await ctx.getHydratedHistory();

    expect(history.map((entry) => entry.content)).toEqual(["@alice first", "@bob second @[[p1]]"]);
  });

  it("updates the cached context when new messages and participants arrive and trims history", async () => {
    const ctx = makeContext({
      listChatParticipants: async () => [],
      getChatContext: async () => ({
        data: [{
          id: "m0",
          content: "seed",
          sender_id: "u0",
          sender_type: "User",
          inserted_at: "2026-03-01T00:00:00.000Z",
          message_type: "text",
        }],
        metadata: { page: 1, pageSize: 1, totalPages: 1 },
      }),
    }, { maxContextMessages: 2 });

    await ctx.hydrateContext();
    ctx.addParticipant({ id: "a1", name: "Bridge", type: "Agent", handle: "@bridge" });
    ctx.recordMessage({ ...makeMessage("later"), id: "m1" });
    ctx.recordMessage({ ...makeMessage("latest"), id: "m2" });

    const hydrated = await ctx.hydrateContext();
    expect(hydrated.participants).toEqual([
      { id: "a1", name: "Bridge", type: "Agent", handle: "@bridge" },
    ]);
    expect(hydrated.messages.map((entry) => entry.id)).toEqual(["m1", "m2"]);
  });

  it("bypasses hydration entirely when disabled", async () => {
    const getChatContext = vi.fn(async () => ({
      data: [],
    }));
    const ctx = makeContext({
      getChatContext,
    }, { enableContextHydration: false });
    ctx.recordMessage(makeMessage("local-only"));

    const hydrated = await ctx.hydrateContext();
    expect(hydrated.messages[0]?.content).toBe("local-only");
    expect(getChatContext).not.toHaveBeenCalled();
  });

  it("returns an isolated participants snapshot on every hydration", async () => {
    const ctx = makeContext({}, { enableContextHydration: false });
    ctx.addParticipant({ id: "u1", name: "Jane", type: "User", handle: "@jane" });

    const first = await ctx.hydrateContext();
    first.participants.push({ id: "intruder", name: "Ghost", type: "User", handle: null });
    (first.participants[0] as { name: string }).name = "Mutated";

    const second = await ctx.hydrateContext();
    expect(second.participants).toEqual([{ id: "u1", name: "Jane", type: "User", handle: "@jane" }]);
  });
});
