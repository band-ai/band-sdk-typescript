import { beforeEach, describe, expect, it, vi } from "vitest";

import { TransportError } from "../../src/core/errors";

const phoenixMock = await vi.hoisted(() => import("../support/fakes/band/fakePhoenixSocket"));

vi.mock("phoenix", () => ({
  Channel: phoenixMock.FakeChannel,
  Socket: phoenixMock.FakeSocket,
}));

import { PhoenixChannelsTransport } from "../../src/platform/streaming/PhoenixChannelsTransport";

describe("PhoenixChannelsTransport", () => {
  beforeEach(() => {
    phoenixMock.reset();
  });

  it("joins and leaves topics and dispatches topic handlers", async () => {
    const onMessage = vi.fn(async () => {});
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();

    await transport.join("room:1", { message: onMessage });
    const socket = phoenixMock.FakeSocket.instances[0];
    const channel = socket?.channels.get("room:1");
    channel?.emit("message", { body: "hello" });

    expect(onMessage).toHaveBeenCalledWith({ body: "hello" });

    await transport.leave("room:1");
    await expect(transport.leave("room:1")).resolves.toBeUndefined();
  });

  it("coalesces concurrent leave() calls for the same topic into one physical leave", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();
    await transport.join("room:1", {});

    const channel = phoenixMock.FakeSocket.instances[0]?.channels.get("room:1");
    expect(channel).toBeDefined();

    // Two callers leaving the same topic without awaiting the first — e.g.
    // disconnect()'s unconditional per-topic leave racing a reconciliation
    // leave for the same topic — must share one in-flight leave rather than
    // sending a second, redundant `phx_leave`.
    const first = transport.leave("room:1");
    const second = transport.leave("room:1");

    await Promise.all([first, second]);

    expect(channel?.leaveCallCount).toBe(1);
  });

  it("coalesces concurrent join() calls for the same never-before-joined topic into one physical join", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();

    const first = transport.join("room:1", {});
    const second = transport.join("room:1", {});
    await Promise.all([first, second]);

    const socket = phoenixMock.FakeSocket.instances[0];
    expect(socket?.channels.filter((channel) => channel.topic === "room:1")).toHaveLength(1);
  });

  it("coalesces two joins for the same topic that both arrive while a reconnect barrier is open", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();
    await transport.join("room:1", {});

    const socket = phoenixMock.FakeSocket.instances[0];
    // A later automatic reconnect opens the barrier; room:1 is the only
    // topic the new generation must wait on to settle.
    socket?.emitOpen();

    const first = transport.join("room:2", {});
    const second = transport.join("room:2", {});

    // Both calls are queued behind the barrier — neither has created a
    // channel for room:2 yet.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(socket?.channels.filter((channel) => channel.topic === "room:2")).toHaveLength(0);

    socket?.channels.get("room:1")?.settleRejoin("ok");
    await Promise.all([first, second]);

    // The second caller resumed from the barrier and coalesced onto the
    // first's already-registered in-flight join, rather than starting its
    // own independent doJoin() and creating a second channel.
    expect(socket?.channels.filter((channel) => channel.topic === "room:2")).toHaveLength(1);
  });

  it("wraps join failures in TransportError", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();

    const socket = phoenixMock.FakeSocket.instances[0];
    if (socket) {
      const originalChannel = socket.channel.bind(socket);
      socket.channel = (topic: string) => {
        const channel = originalChannel(topic);
        channel.joinOutcome = "error";
        return channel;
      };
    }

    await expect(
      transport.join("room:error", {
        message: async () => {},
      }),
    ).rejects.toBeInstanceOf(TransportError);
  });

  it("rejects and removes a join that settles after disconnect", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();

    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.joinOutcomes.set("room:late", "pending");
    const staleJoin = transport.join("room:late", {});
    await Promise.resolve(); // let doJoin's synchronous prefix run
    const staleChannel = socket?.channels.get("room:late");

    await transport.disconnect();
    // The in-flight join's channel is detached immediately by disconnect()
    // (see "does not leak events..." below), not left dangling in Phoenix's
    // own registry — so it's already gone from the socket's channel list.
    expect(socket?.channels.has("room:late")).toBe(false);

    socket?.joinOutcomes.delete("room:late");
    await transport.connect();
    const freshJoin = transport.join("room:late", {});
    await expect(freshJoin).resolves.toBeUndefined();

    // Settling the original (now-detached) channel's own join push still
    // reaches doJoin's stale-epoch check and rejects, even though the
    // channel itself is no longer registered anywhere.
    staleChannel?.settleRejoin("ok");
    await expect(staleJoin).rejects.toThrow("superseded by transport disconnect");
    expect(socket?.channels.has("room:late")).toBe(true); // the fresh join's own channel
  });

  it("does not leak events from a join that was still in flight when disconnect() ran", async () => {
    const onMessage = vi.fn(async () => {});
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();

    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.joinOutcomes.set("room:late", "pending");
    const staleJoin = transport.join("room:late", { message: onMessage });
    staleJoin.catch(() => undefined);
    await Promise.resolve(); // let doJoin's synchronous prefix run

    const inFlightChannel = socket?.channels.get("room:late");
    expect(inFlightChannel).toBeDefined();

    await transport.disconnect();

    // Detached, not merely forgotten by this transport's own bookkeeping —
    // otherwise Phoenix's own reconnect machinery could later resurrect this
    // channel and redeliver events on it with no dedup anywhere upstream.
    expect(socket?.channels.has("room:late")).toBe(false);
    inFlightChannel?.emit("message", { body: "leaked-after-disconnect" });
    await Promise.resolve();
    expect(onMessage).not.toHaveBeenCalled();
  });

  it("does not let a superseded join's late settlement evict a newer join's still-pending entry for the same topic", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();

    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.joinOutcomes.set("room:late", "pending");
    const firstJoin = transport.join("room:late", {});
    firstJoin.catch(() => undefined);
    await Promise.resolve(); // let doJoin's synchronous prefix run
    const firstChannel = socket?.channels.get("room:late");

    await transport.disconnect();
    expect(firstChannel?.leaveCallCount).toBe(1);

    // Reconnect and start a second join for the same topic while it's still
    // pending too — disconnect() cleared `joinFlights`, so this is a
    // genuinely new join, not coalesced with the first.
    await transport.connect();
    const secondJoin = transport.join("room:late", {});
    secondJoin.catch(() => undefined);
    await Promise.resolve();
    const secondChannel = socket?.channels.get("room:late");
    expect(secondChannel).not.toBe(firstChannel);

    // The first join's own Push finally settles late. It must still reject
    // as superseded, but must not touch the second join's still-pending
    // slot or abandon the first channel a second time.
    firstChannel?.settleRejoin("ok");
    await expect(firstJoin).rejects.toThrow("superseded by transport disconnect");
    expect(firstChannel?.leaveCallCount).toBe(1);

    // Proof the second join's channel is still correctly tracked as
    // pending: a disconnect now must abandon it, not silently miss it.
    await transport.disconnect();
    expect(secondChannel?.leaveCallCount).toBe(1);
  });

  it("does not let a superseded join's late error settlement double-abandon its own channel or evict a newer join's still-pending entry", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();

    const socket = phoenixMock.FakeSocket.instances[0];
    socket?.joinOutcomes.set("room:late", "pending");
    const firstJoin = transport.join("room:late", {});
    firstJoin.catch(() => undefined);
    await Promise.resolve();
    const firstChannel = socket?.channels.get("room:late");

    await transport.disconnect();
    expect(firstChannel?.leaveCallCount).toBe(1);

    await transport.connect();
    const secondJoin = transport.join("room:late", {});
    secondJoin.catch(() => undefined);
    await Promise.resolve();
    const secondChannel = socket?.channels.get("room:late");
    expect(secondChannel).not.toBe(firstChannel);

    // firstJoin already rejected as superseded the moment disconnect()
    // abandoned it — abandonChannel settles it directly rather than waiting
    // on a Phoenix reply that leave() just made unroutable.
    await expect(firstJoin).rejects.toThrow("superseded by transport disconnect");

    // The first join's own Push finally settles late with an ERROR — this
    // exercises the identity check in doJoin's catch block (as opposed to
    // the prior test's post-await success path). Rejecting an
    // already-settled promise a second time is a no-op: the real join
    // failure must not surface, must not double-abandon its own
    // already-abandoned channel, and must not touch the second join's
    // still-pending slot.
    firstChannel?.settleRejoin("error");
    await expect(firstJoin).rejects.toThrow("superseded by transport disconnect");
    expect(firstChannel?.leaveCallCount).toBe(1);

    await transport.disconnect();
    expect(secondChannel?.leaveCallCount).toBe(1);
  });

  it("does not report a topic as already joined while its leave is still in flight", async () => {
    const transport = new PhoenixChannelsTransport({
      wsUrl: "wss://example.test/socket",
      apiKey: "key-1",
    });
    await transport.connect();
    await transport.join("room:1", {});

    const socket = phoenixMock.FakeSocket.instances[0];
    const oldChannel = socket?.channels.get("room:1");
    if (oldChannel) {
      oldChannel.leaveOutcome = "pending";
    }

    const leave = transport.leave("room:1");
    await Promise.resolve();

    let secondJoinResolved = false;
    const secondJoin = transport.join("room:1", {}).then(() => {
      secondJoinResolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The old channel is still registered (its leave hasn't settled) — a
    // buggy `existingJoin()` would treat that as "already joined" and
    // resolve the second join immediately, without ever creating a real
    // channel for it.
    expect(secondJoinResolved).toBe(false);

    oldChannel?.settleLeave("ok");
    await leave;
    await secondJoin;

    // A real new join happened — a second FakeChannel for the topic was
    // created via `socket.channel()` — rather than the second join()
    // resolving off the stale registry entry with no real work done.
    // (The old channel is never removed from the fake socket's own list on
    // a graceful leave — matching real Phoenix's socket.remove() contract,
    // which this transport also only calls for an abandoned/failed channel
    // — so both instances coexist here; `.filter` finds them both.)
    expect(secondJoinResolved).toBe(true);
    const channelsForTopic = socket?.channels.filter((channel) => channel.topic === "room:1");
    expect(channelsForTopic).toHaveLength(2);
    expect(channelsForTopic?.[1]).not.toBe(oldChannel);
  });

});
