import { ParticipantRoster } from "@band-ai/band-sdk-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FernRestAdapter } from "../src/client/rest/FernRestAdapter";
import { AgentTools } from "../src/runtime/tools/AgentTools";
import { ContactCallbackTools } from "../src/runtime/tools/ContactCallbackTools";
import { SUSTAINED_429 } from "./support/fakeFetchServer";
import { buildFakeRestAdapter } from "./support/fakeRestAdapter";
import { settleThroughRetries } from "./support/settleThroughRetries";

interface SendPath {
  name: string;
  urlSegment: "messages" | "events";
  attempts: number;
  send: (rest: FernRestAdapter) => Promise<unknown>;
  // `AgentTools.sendEvent` and `ContactCallbackTools.sendEvent` both absorb a
  // send failure instead of rejecting with it — room telemetry, not the
  // agent's answer — so their settled outcome differs from the two
  // `sendMessage` paths, which still reject.
  assertOutcome: (settled: Promise<unknown>) => Promise<void>;
}

const unknownAfter429 = (settled: Promise<unknown>) => expect(settled).rejects.toMatchObject({ kind: "delivery_unknown", cause: { statusCode: 429 } });

const SEND_PATHS: SendPath[] = [
  {
    name: "AgentTools.sendMessage",
    urlSegment: "messages",
    attempts: 1,
    send: (rest) => new AgentTools({ roomId: "room-1", rest }).sendMessage("hi"),
    assertOutcome: unknownAfter429,
  },
  {
    name: "AgentTools.sendEvent",
    urlSegment: "events",
    attempts: 3,
    send: (rest) => new AgentTools({ roomId: "room-1", rest }).sendEvent("hi", "task"),
    assertOutcome: (settled) => expect(settled).resolves.toMatchObject({ ok: false, status: "failed" }),
  },
  {
    name: "ContactCallbackTools.sendMessage",
    urlSegment: "messages",
    attempts: 1,
    send: (rest) => new ContactCallbackTools(rest, "room-1").sendMessage("hi"),
    assertOutcome: unknownAfter429,
  },
  {
    name: "ContactCallbackTools.sendEvent",
    urlSegment: "events",
    attempts: 3,
    send: (rest) => new ContactCallbackTools(rest, "room-1").sendEvent("hi", "task"),
    assertOutcome: (settled) => expect(settled).resolves.toMatchObject({ ok: false, status: "failed" }),
  },
];

describe("message-send retry cap holds through the tool layer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(SEND_PATHS)(
    "$name makes $attempts attempts on a sustained 429 over /$urlSegment",
    async ({ urlSegment, attempts, send, assertOutcome }) => {
      const { rest, calls } = buildFakeRestAdapter(SUSTAINED_429(3));

      await assertOutcome(settleThroughRetries(send(rest)));

      expect(calls).toHaveLength(attempts);
      expect(calls.every((call) => call.url.includes(`/${urlSegment}`))).toBe(true);
    },
  );
});


it("reports an ambiguous HTTP response as a structured send tool outcome", async () => {
  const { rest, calls } = buildFakeRestAdapter([{ status: 503 }]);
  const roster = new ParticipantRoster();
  roster.add({ id: "recipient", handle: "recipient" });
  const tools = new AgentTools({ roomId: "room-1", rest, roster });

  await expect(tools.executeToolCall("band_send_message", { content: "hello", mentions: ["recipient"] }))
    .resolves.toMatchObject({ details: { kind: "delivery_unknown" } });
  expect(calls.map(({ method }) => method)).toEqual(["POST"]);
});
