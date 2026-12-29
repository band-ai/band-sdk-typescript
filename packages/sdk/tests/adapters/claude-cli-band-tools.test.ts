import { describe, expect, it } from "vitest";

import type { AgentEvent } from "../../src/contracts/events";
import { initResponse } from "../support/fakes/agents/fakeClaudeCli";
import { OTHER_ROOM, ROOM, adapter, callBand, rig, started, tryCallBand, turnSettled } from "../support/utils/claudeCliTurn";
import { assistant, result, systemInit, text, toolResult, toolUse, userFrame } from "../support/fakes/agents/claudeCliFrames";

describe("ClaudeCliAdapter", () => {
  it("runs a Band tool through that turn's MCP generation", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "greet them");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit(), assistant(toolUse("toolu-1", "mcp__band__band_send_message", { content: "hello there", mentions: ["@owner"] })));
      const called = await callBand(peer, "band_send_message", { content: "hello there", mentions: ["@owner"] });
      expect(called.isError).not.toBe(true);
      peer.send(userFrame(toolResult("toolu-1", "sent")), assistant(text("said it")), result({ result: "said it" }));
      await prompted;
      await promptedDone;
      // The tool's post is the reply; the model's closing text is not relayed a
      // second time. The Band call is still reported as tool activity, under the
      // CLI's own tool name.
      expect(room.messages.map((message) => message.content)).toEqual(["hello there"]);
      expect(room.events("tool_call").map((event) => event.content)).toEqual(["mcp__band__band_send_message"]);
    } finally {
      await agent.stop();
    }
  });

  it("settles a turn whose reply posted through the Band tool when the CLI then answers and leaves", async () => {
    // The one-turn lifecycle a real installation has: the model posts through the
    // room's Band tool, the CLI writes its terminal `result`, and the process
    // exits in the same breath. The turn must still complete - usage recorded,
    // session kept for the next `--resume`, generation closed in order - and the
    // room must never hear that its harness died.
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    const events: AgentEvent[] = [];
    const observe = agent.observe((event) => events.push(event));
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "greet them");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit(), assistant(toolUse("toolu-1", "mcp__band__band_send_message", { content: "hello there", mentions: ["@owner"] })));
      await callBand(peer, "band_send_message", { content: "hello there", mentions: ["@owner"] });
      // Terminal frame and exit in the same tick: no chance for the reader to
      // finish before the process is reported gone.
      peer.send(
        userFrame(toolResult("toolu-1", "sent")),
        assistant(text("said it")),
        result({
          result: "said it",
          total_cost_usd: 0.02,
          modelUsage: { "claude-opus-5-5": { inputTokens: 3, costUSD: 0.02 } },
          model_usage_since_last_result: { "claude-opus-5-5": { inputTokens: 3, costUSD: 0.02 } },
        }),
      );
      peer.exit(0);
      await prompted;
      await promptedDone;

      expect(room.messages.map((message) => message.content)).toEqual(["hello there"]);
      expect(events.filter((event) => event.type === "turn.failed")).toEqual([]);
      expect(events.filter((event) => event.type === "room.failed")).toEqual([]);
      expect(events.some((event) => event.type === "turn.completed" && event.roomId === ROOM)).toBe(true);
      // The result was read, not skipped: the session it named is what the next
      // turn would resume, and the turn's usage is the CLI's own.
      expect(claude.sessionId(ROOM)).toBeTruthy();
      expect(claude.turnUsage(ROOM)?.byModel).toEqual({ "claude-opus-5-5": { inputTokens: 3, costUSD: 0.02 } });
    } finally {
      observe();
      await agent.stop();
    }
  });

  it("refuses the previous turn's MCP call while the new turn's succeeds", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const firstDone = turnSettled(agent);
      const first = room.say("owner", "one");
      const old = await rigged.nextPeer();
      await old.scriptTurn(systemInit(), assistant(text("done one")), result({ result: "done one" }));
      await first;
      await firstDone;

      const secondDone = turnSettled(agent);
      const second = room.say("owner", "two");
      const next = await rigged.nextPeer();
      const stale = await tryCallBand(old, "band_send_message", { content: "from the old turn", mentions: ["@owner"] });
      expect(stale.refused, "the closed generation still served a Band call").toBe(true);

      const fresh = await tryCallBand(next, "band_send_message", { content: "from the live turn", mentions: ["@owner"] });
      expect(fresh.refused, "the live turn's Band server refused its own call").toBe(false);
      expect(fresh.result?.isError).not.toBe(true);
      await next.scriptTurn(systemInit(), assistant(text("done two")), result({ result: "done two" }));
      await second;
      await secondDone;
      // Turn one's relay and the live generation's Band post; turn two's closing
      // text is not relayed a second time because its turn already replied.
      // Nothing at all came from the closed generation.
      expect(room.messages.map((message) => message.content)).toEqual(["done one", "from the live turn"]);
      expect(room.messages.map((message) => message.content)).not.toContain("from the old turn");
    } finally {
      await agent.stop();
    }
  });

  it("refuses to run a Band tool on a warm process that no turn has bound", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent } = await started(claude);
    try {
      const warming = agent.rooms.allow(OTHER_ROOM, { warm: true });
      const peer = await rigged.nextPeer();
      const request = await peer.controlRequest("initialize");
      peer.send(initResponse(String(request.request_id)));
      await warming;
      const answer = await callBand(peer, "band_send_message", { content: "early", mentions: ["@owner"] });
      expect(answer.isError).toBe(true);
    } finally {
      await agent.stop();
    }
  });

});
