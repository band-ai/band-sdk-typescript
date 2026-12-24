import { describe, expect, it, vi } from "vitest";
import { BandClient } from "@band-ai/rest-client";

import { RestFacade } from "../src/client/rest/RestFacade";
import { FernRestAdapter } from "../src/client/rest/FernRestAdapter";
import type { FernBandClientLike } from "../src/client/rest/types";
import { AttributedPosts, type MessageDelivery } from "../src/client/rest/messageDelivery";
import { DeliveryUnknownError } from "../src/core/deliveryFailedError";
import { RoomExecutionStoppedError } from "../src/core/errors";
import { FakeBandRoom, SELF_ID } from "./support/fakeBandRoom";
import { buildFakeRestAdapter } from "./support/fakeRestAdapter";
import { createFakeFetchServer } from "./support/fakeFetchServer";

const ROOM = "room-1";
const USER = "user-1";
const CONTENT = "Done @user-1";
const MESSAGE = { content: CONTENT, mentions: [{ id: USER, handle: USER }] };
const KEY = "792a92df-ecb9-43c3-8d27-08af5413cb86";
const ACK = { data: { id: "stored-1", success: true, recipients: [] } };

function roomWithAnchor(): { room: FakeBandRoom; delivery: MessageDelivery } {
  const room = new FakeBandRoom(ROOM, { [CONTENT]: "Done @[[user-1]]" });
  const anchor = room.seed({ id: "trigger", content: "Hi", senderId: USER });
  const delivery = {
    selfId: SELF_ID,
    anchor: { id: anchor.id, createdAt: new Date(anchor.inserted_at) },
    attributed: new AttributedPosts(),
  };
  return { room, delivery };
}

function storedIds(room: FakeBandRoom): string[] {
  return room.stored.filter((message) => message.sender_id === SELF_ID).map(({ id }) => id);
}

async function loseAcknowledgement(): Promise<{ room: FakeBandRoom; error: unknown }> {
  const { room, delivery } = roomWithAnchor();
  const stop = new AbortController();
  room.script({ kind: "committedNoResponse" });
  const result = room.adapter().createChatMessage(ROOM, MESSAGE, { delivery: { ...delivery, stopped: stop.signal } })
    .catch((error: unknown) => error);
  await room.posted(1);
  stop.abort();
  return { room, error: await result };
}

describe("outbound message delivery", () => {
  it.each([408, 409, 429, 500, 503])("reports unknown after a stored write answers %i", async (status) => {
    const { room, delivery } = roomWithAnchor();
    room.seed({ id: "matching-prior-post", content: CONTENT, senderId: SELF_ID, mentionIds: [USER] });
    room.failContext(1);
    room.script({ kind: "committedThen", status }, { kind: "created" });

    await expect(room.adapter().createChatMessage(ROOM, MESSAGE, { delivery })).rejects.toBeInstanceOf(DeliveryUnknownError);
    expect(room.posts).toEqual([CONTENT]);
    expect(storedIds(room)).toEqual(["matching-prior-post", "stored-1"]);
    expect(room.contextCursors).toEqual([]);
    expect(delivery.attributed.has("stored-1")).toBe(false);
  });

  it("surfaces a lost response without posting or reading again", async () => {
    const { room, error } = await loseAcknowledgement();
    expect(error).toBeInstanceOf(DeliveryUnknownError);
    expect(room.posts).toEqual([CONTENT]);
    expect(storedIds(room)).toEqual(["stored-1"]);
    expect(room.contextCursors).toEqual([]);
  });

  it("keeps a late commit unknown without spending another attempt", async () => {
    const { room, delivery } = roomWithAnchor();
    const commit = Promise.withResolvers<void>();
    room.script({ kind: "commitsOnRelease", status: 503, release: commit.promise });

    await expect(room.adapter().createChatMessage(ROOM, MESSAGE, { delivery })).rejects.toBeInstanceOf(DeliveryUnknownError);
    expect(storedIds(room)).toEqual([]);
    commit.resolve();
    await commit.promise;
    expect(storedIds(room)).toEqual(["stored-1"]);
    expect(room.posts).toEqual([CONTENT]);
    expect(room.contextCursors).toEqual([]);
  });

  it("allows an explicit new call after a genuine refusal and identical deliberate sends", async () => {
    const { room } = roomWithAnchor();
    room.script(
      { kind: "refused", status: 403, body: { error: { code: "forbidden", message: "Agent execution is stopped in this room" } } },
      { kind: "created" },
      { kind: "created" },
    );
    const rest = room.adapter();

    await expect(rest.createChatMessage(ROOM, MESSAGE)).rejects.toBeInstanceOf(RoomExecutionStoppedError);
    expect(room.posts).toEqual([CONTENT]);
    expect(storedIds(room)).toEqual([]);
    await expect(rest.createChatMessage(ROOM, MESSAGE)).resolves.toMatchObject({ id: "stored-1" });
    await expect(rest.createChatMessage(ROOM, MESSAGE)).resolves.toMatchObject({ id: "stored-2" });
    expect(storedIds(room)).toEqual(["stored-1", "stored-2"]);
  });

  it.each(["false", "true"])("checks the response for a matching receipt and replay marker %s", async (replayed) => {
    const { rest, calls } = buildFakeRestAdapter([{
      status: 201,
      body: ACK,
      headers: { "Idempotency-Key": KEY, "Idempotency-Replayed": replayed },
    }]);
    await expect(rest.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY })).resolves.toEqual({
      ...ACK.data,
      idempotency: { key: KEY, replayed: replayed === "true" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers["idempotency-key"]).toBe(KEY);
  });

  it("sends the key on the user-authenticated message endpoint when selected", async () => {
    const { rest, calls } = buildFakeRestAdapter([{
      status: 201,
      body: ACK,
      headers: { "Idempotency-Key": KEY, "Idempotency-Replayed": "false" },
    }], { messageScope: "me" });
    await expect(rest.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY })).resolves.toMatchObject({
      id: ACK.data.id, idempotency: { key: KEY, replayed: false },
    });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toEqual(`/api/v1/me/chats/${ROOM}/messages`);
    expect(calls[0]!.headers["idempotency-key"]).toBe(KEY);
  });

  it("accepts an old server's acknowledgement without a keyed receipt", async () => {
    const { rest, calls } = buildFakeRestAdapter([{ status: 201, body: { data: { ...ACK.data, idempotency: { key: KEY, replayed: true } } } }]);
    await expect(rest.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY })).resolves.toEqual(ACK.data);
    expect(calls).toHaveLength(1);
  });

  it("accepts an unkeyed HTTP 200 control acknowledgement", async () => {
    const { rest, calls } = buildFakeRestAdapter([{ status: 200, body: ACK }]);
    await expect(rest.createChatMessage(ROOM, MESSAGE)).resolves.toEqual(ACK.data);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers["idempotency-key"]).toBeUndefined();
  });

  it("clears a generated client's inherited message key unless this send supplies its own", async () => {
    const { fetch, calls } = createFakeFetchServer([
      { status: 201, body: ACK },
      { status: 201, body: ACK, headers: { "Idempotency-Key": KEY, "Idempotency-Replayed": "false" } },
    ]);
    const client = new BandClient({
      apiKey: "test-key",
      baseUrl: "http://fake-band.test",
      headers: { "idempotency-key": "f8cee43c-b37a-4f80-97f0-3774beb45bb0" },
      fetch,
    });
    const rest = new FernRestAdapter(client as unknown as FernBandClientLike);
    const keyed = new FernRestAdapter(client as unknown as FernBandClientLike, {
      onceClientFactory: () => client as unknown as FernBandClientLike,
    });

    await rest.createChatMessage(ROOM, MESSAGE);
    await keyed.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY });
    expect(calls.map(({ headers }) => headers["idempotency-key"])).toEqual([undefined, KEY]);
  });

  it("refuses a keyed send on an injected client before dispatch and preserves injected reads", async () => {
    const { fetch, calls } = createFakeFetchServer([
      { status: 200, body: { data: { id: "agent-1", name: "Agent" } } },
    ]);
    const client = new BandClient({ apiKey: "test-key", baseUrl: "http://fake-band.test", fetch });
    const rest = new FernRestAdapter(client as unknown as FernBandClientLike);

    await expect(rest.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY })).rejects.toMatchObject({
      name: "UnsupportedFeatureError",
    });
    await expect(rest.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY, priorUnknown: true })).rejects.toMatchObject({
      kind: "delivery_unknown", idempotencyKey: KEY,
    });
    expect(calls).toHaveLength(0);

    await expect(rest.getAgentMe()).resolves.toMatchObject({ id: "agent-1" });
    expect(calls.map(({ method }) => method)).toEqual(["GET"]);
  });

  it.each([{ data: { success: true } }, { success: true }])("treats a refusal with a contradictory success claim as unknown", async (body) => {
    const { rest, calls } = buildFakeRestAdapter([{ status: 422, body }]);
    await expect(rest.createChatMessage(ROOM, MESSAGE)).rejects.toMatchObject({ kind: "delivery_unknown" });
    expect(calls).toHaveLength(1);
  });

  it("allows either caller or turn cancellation to stop a pending message request", async () => {
    const { room, delivery } = roomWithAnchor();
    const caller = new AbortController();
    const turn = new AbortController();
    room.script({ kind: "committedNoResponse" });
    const result = room.adapter().createChatMessage(ROOM, MESSAGE, {
      abortSignal: caller.signal,
      delivery: { ...delivery, stopped: turn.signal },
    }).catch((error: unknown) => error);

    await room.posted(1);
    turn.abort();
    expect(await result).toMatchObject({ kind: "delivery_unknown" });
    expect(caller.signal.aborted).toBe(false);
    expect(storedIds(room)).toHaveLength(1);
  });

  it("does not treat a refusal from a followed redirect as the original POST's outcome", async () => {
    const redirect = {
      statusCode: 403,
      body: { error: { message: "execution is stopped" } },
      rawResponse: { redirected: true },
    };
    const createChatMessage = vi.fn().mockRejectedValueOnce(redirect);
    const rest = new FernRestAdapter({ chatMessages: { createChatMessage } });

    await expect(rest.createChatMessage(ROOM, MESSAGE)).rejects.toMatchObject({ kind: "delivery_unknown" });
    expect(createChatMessage).toHaveBeenCalledOnce();
  });

  it.each([{ id: "stored-1" }, { id: "stored-1", success: "true" }])(
    "requires explicit acknowledgement from a client without the raw response port",
    async (data) => {
      const createChatMessage = vi.fn().mockResolvedValueOnce({ data });
      const rest = new FernRestAdapter({ chatMessages: { createChatMessage } });

      await expect(rest.createChatMessage(ROOM, MESSAGE)).rejects.toMatchObject({ kind: "delivery_unknown" });
      expect(createChatMessage).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { status: 201, body: ACK, headers: { "Idempotency-Key": KEY } },
    { status: 201, body: { data: { id: "stored-1", success: true } } },
    { status: 200, body: ACK },
    { status: 201, body: ACK.data },
    { status: 201, body: { data: { ...ACK.data, success: "true" } } },
    { status: 201, body: { data: { ...ACK.data, id: " " } } },
    { status: 201, body: { data: { ...ACK.data, recipients: ["recipient-id"] } } },
  ])("reports a partial or malformed acknowledgement as unknown", async (response) => {
    const { rest, calls } = buildFakeRestAdapter([response]);
    await expect(rest.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY })).rejects.toMatchObject({
      kind: "delivery_unknown", idempotencyKey: KEY,
    });
    expect(calls).toHaveLength(1);
  });

  it("rejects a malformed key before dispatch while keeping a recovered unknown unresolved", async () => {
    const { rest, calls } = buildFakeRestAdapter([]);
    await expect(rest.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY.toUpperCase() })).rejects.toMatchObject({ name: "ValidationError" });
    await expect(rest.createChatMessage(ROOM, MESSAGE, { idempotencyKey: KEY, priorUnknown: true })).rejects.toMatchObject({
      kind: "delivery_unknown", idempotencyKey: KEY,
    });
    await expect(rest.createChatMessage(ROOM, MESSAGE, {
      idempotencyKey: KEY,
      headers: { "idempotency-key": KEY },
    })).rejects.toMatchObject({ name: "ValidationError" });
    expect(calls).toHaveLength(0);
  });

  it("refuses to forward a recovered unknown through the REST facade", async () => {
    const { rest, calls } = buildFakeRestAdapter([]);
    const post = vi.spyOn(rest, "createChatMessage");
    const facade = new RestFacade({ api: rest });
    await expect(facade.createChatMessage(ROOM, MESSAGE, { priorUnknown: true })).rejects.toBeInstanceOf(DeliveryUnknownError);
    expect(post).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });
});
