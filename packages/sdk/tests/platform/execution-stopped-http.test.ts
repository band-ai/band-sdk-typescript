import { describe, expect, it } from "vitest";

import { RoomExecutionStoppedError } from "../../src/core/errors";
import { BandLink } from "../../src/platform/BandLink";
import { activityPeer, json, type ActivityRequest } from "../support/fakes/band/activityPeer";
import { FakeTransport } from "../support/fakes/band/fakeTransport";
import { RecordLog } from "../support/utils/recordLog";

const ROOM = "room-1";
const MESSAGE = "msg-1";

type PeerRest = Awaited<ReturnType<typeof activityPeer>>["rest"];

/** The message-lifecycle endpoints: a claim, and its two acknowledgements. */
const LIFECYCLE_SUFFIXES = ["/processing", "/processed", "/failed"];

/** Band's answer to an agent write in a room it stopped the agent in: 204 for a claim or acknowledgement, 403 for a post. */
function stoppedBand({ request, response }: ActivityRequest): void {
  if (LIFECYCLE_SUFFIXES.some((suffix) => request.url?.endsWith(suffix))) {
    response.writeHead(204);
    response.end();
    return;
  }
  json(response, { error: { code: "forbidden", message: "Agent execution is stopped in this room" } }, 403);
}

describe("Band refusing writes in a room it stopped the agent in, over HTTP", () => {
  it.each([
    ["markMessageProcessing", (rest: PeerRest) => rest.markMessageProcessing(ROOM, MESSAGE)],
    ["markMessageProcessed", (rest: PeerRest) => rest.markMessageProcessed(ROOM, MESSAGE)],
    ["markMessageFailed", (rest: PeerRest) => rest.markMessageFailed(ROOM, MESSAGE, "boom")],
    ["createChatMessage", (rest: PeerRest) => rest.createChatMessage(ROOM, { content: "hi", mentions: [{ id: "user-1" }] })],
    ["createChatEvent", (rest: PeerRest) => rest.createChatEvent(ROOM, { content: "thinking", messageType: "thought" })],
  ])("%s rejects with RoomExecutionStoppedError for the room", async (_name, call) => {
    await using peer = await activityPeer(stoppedBand);

    const refused = await call(peer.rest).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(RoomExecutionStoppedError);
    expect((refused as RoomExecutionStoppedError).roomId).toBe(ROOM);
  });

  it("recognizes Band's stopped refusal sent as plain text, whatever its case", async () => {
    await using peer = await activityPeer(({ response }) => {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("Agent Execution Is Stopped in this room");
    });

    const refused = await peer.rest.createChatMessage(ROOM, { content: "hi", mentions: [{ id: "user-1" }] }).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(RoomExecutionStoppedError);
  });

  it("leaves a claim Band accepts, and a post it forbids for another reason, as they were", async () => {
    await using peer = await activityPeer(({ request, response }) => {
      if (request.url?.endsWith("/processing")) return json(response, { data: { id: MESSAGE } });
      json(response, { error: { code: "forbidden", message: "Not a participant" } }, 403);
    });

    await expect(peer.rest.markMessageProcessing(ROOM, MESSAGE)).resolves.toBeDefined();
    const refused = await peer.rest.createChatMessage(ROOM, { content: "hi", mentions: [{ id: "user-1" }] }).catch((error: unknown) => error);
    expect(refused).not.toBeInstanceOf(RoomExecutionStoppedError);
    expect(refused).toMatchObject({ statusCode: 403 });
  });

  it("tells the link's stop listeners about a refused best-effort claim, which still resolves", async () => {
    await using peer = await activityPeer(stoppedBand);
    const link = new BandLink({ agentId: "agent", apiKey: "secret-test-key", restUrl: peer.origin, transport: new FakeTransport() });
    const stopped = new RecordLog<string>();
    link.onExecutionStopped((roomId) => stopped.record(roomId));

    await link.markProcessing(ROOM, MESSAGE, { bestEffort: true });

    expect(stopped.entries).toEqual([ROOM]);
  });
});
