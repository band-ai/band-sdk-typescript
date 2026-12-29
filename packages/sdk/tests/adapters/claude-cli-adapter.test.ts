import { describe, expect, it } from "vitest";

import { ClaudeCliAdapter } from "../../src/adapters/claude-cli";
import { type FakeClaude } from "../support/fakes/agents/fakeClaudeCli";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { ACT_ARGS, ACT_TOOL, CLOSING_TEXT, TOOL_REPLY, describeTurnOutcomeContract, turnInput, type TurnScript } from "../support/contracts/turnOutcomeContract";
import { OTHER_ROOM, ROOM, adapter, callBand, rig, started, turnSettled, waitForPrompt } from "../support/utils/claudeCliTurn";
import { SESSION, SESSION_DEFAULT, assistant, result, systemInit, text, toolResult, toolUse, useSession, userFrame } from "../support/fakes/agents/claudeCliFrames";

describe("ClaudeCliAdapter", () => {
  it("replies once with the model's closing text and records its own tool use", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "check the deploy");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(
        systemInit(),
        assistant(toolUse("toolu-1", "Bash", { command: "ls" })),
        userFrame(toolResult("toolu-1", "file list")),
        assistant(text("deployed")),
        result({ result: "deployed" }),
      );
      await prompted;
      await promptedDone;
      expect(room.messages.map((message) => message.content)).toEqual(["deployed"]);
      expect(room.events("tool_call").map((event) => event.content)).toEqual(["Bash"]);
      expect(room.events("tool_result").map((event) => event.content)).toEqual(["file list"]);
    } finally {
      await agent.stop();
    }
  });

  it("reports an error result the host did not ask for as a failure with the CLI's reason", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "do it");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit(), result({ subtype: "error_during_execution", is_error: true, errors: ["model overloaded"], result: null, terminal_reason: "failed" }));
      await prompted;
      await promptedDone;
      expect(room.messages).toEqual([]);
      expect(room.events("error").some((event) => event.content.includes("model overloaded"))).toBe(true);
    } finally {
      await agent.stop();
    }
  });

  it("reports the latest turn's usage and never the cumulative totals", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const firstDone = turnSettled(agent);
      const first = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(
        systemInit(),
        assistant(text("ok")),
        result({
          result: "ok",
          total_cost_usd: 0.055,
          modelUsage: { "claude-opus-5-5": { inputTokens: 2, costUSD: 0.055 } },
          model_usage_since_last_result: { "claude-opus-5-5": { inputTokens: 2, costUSD: 0.055 } },
        }),
      );
      await first;
      await firstDone;
      expect(claude.turnUsage(ROOM)).toMatchObject({ available: true });
      expect(JSON.stringify(claude.turnUsage(ROOM))).not.toContain("0.107");

      const nextDone = turnSettled(agent);
      const next = room.say("owner", "two");
      const peerTwo = await rigged.nextPeer();
      await peerTwo.scriptTurn(
        systemInit(),
        assistant(text("ok two")),
        result({
          result: "ok two",
          total_cost_usd: 0.107,
          modelUsage: { "claude-opus-5-5": { inputTokens: 6, costUSD: 0.107 } },
          model_usage_since_last_result: { "claude-opus-5-5": { inputTokens: 4, costUSD: 0.052 } },
        }),
      );
      await next;
      await nextDone;
      expect(claude.turnUsage(ROOM)?.byModel).toEqual({ "claude-opus-5-5": { inputTokens: 4, costUSD: 0.052 } });
    } finally {
      await agent.stop();
    }
  });

  it("reports usage unavailable rather than inventing a number", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit(), assistant(text("ok")), result({ result: "ok" }));
      await prompted;
      await promptedDone;
      expect(claude.turnUsage(ROOM)).toMatchObject({ available: false, byModel: null });
      expect(claude.turnUsage(ROOM)?.reason).toBeTruthy();
    } finally {
      await agent.stop();
    }
  });

  it("relays only the model's assistant text: not thinking, notices, tool output or diagnostics", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room, events } = await started(claude);
    try {
      const turnDone = turnSettled(agent);
      const posted = room.say("owner", "do all of it");
      const peer = await rigged.nextPeer();
      const prompt = "do all of it";
      await peer.scriptTurnAndRead(
        systemInit(),
        // A reasoning block with its attestation signature, never a reply.
        assistant({ type: "thinking", thinking: "PRIVATE-REASONING", signature: "PRIVATE-SIGNATURE" }),
        assistant(toolUse("toolu-1", "Bash", { command: "ls" })),
        userFrame(
          toolResult("toolu-1", "PRIVATE-TOOL-OUTPUT"),
          // The CLI speaking for the host, in the transcript as a user block.
          { type: "text", text: "[Request interrupted by user for tool use] PRIVATE-NOTICE" },
        ),
        assistant(text("the only real reply")),
        // Diagnostics the CLI reports with its result are not model text either.
        result({ result: "the only real reply", errors: ["PRIVATE-DIAGNOSTIC"] }),
      );
      expect(prompt).toBe("do all of it");
      await posted;
      await turnDone;

      // The room's answer is exactly the model's assistant text, once.
      expect(room.messages.map((message) => message.content)).toEqual(["the only real reply"]);
      // Nothing but assistant text reached a reply or a room record: not the
      // thinking block, the host's notice, the CLI's diagnostics, or the result
      // framing. Reasoning may reach the host as a `thought` observer event - that
      // is its channel, not a reply - but its signature never reaches anything.
      const roomSide = JSON.stringify([room.messages, room.events("tool_call"), room.events("tool_result"), room.events("error")]);
      for (const secret of ["PRIVATE-REASONING", "PRIVATE-NOTICE", "PRIVATE-DIAGNOSTIC", "Request interrupted"]) {
        expect(roomSide, `${secret} reached a reply or a room record`).not.toContain(secret);
      }
      const everything = JSON.stringify([room.messages, room.events("tool_call"), room.events("tool_result"), room.events("error"), events]);
      expect(everything, "a reasoning block's attestation signature left the process").not.toContain("PRIVATE-SIGNATURE");
      // A tool's output is reported as tool activity, which is its own record.
      expect(JSON.stringify(room.events("tool_result"))).toContain("PRIVATE-TOOL-OUTPUT");
    } finally {
      await agent.stop();
    }
  });

  it("keeps reasoning out of the reply and never carries its signature", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room, events } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "think about it");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(
        systemInit(),
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "the private reasoning", signature: "Eq8ClongAttestingBlob" },
              text("the answer"),
            ],
          },
          parent_tool_use_id: null,
          session_id: SESSION,
        },
        result({ result: "the answer" }),
      );
      await prompted;
      await promptedDone;
      expect(room.messages.map((message) => message.content)).toEqual(["the answer"]);
      expect([...room.messages.map((m) => m.content), ...room.events("tool_call").map((e) => e.content)].join("\n")).not.toContain("private reasoning");
      expect(JSON.stringify(events)).not.toContain("Eq8ClongAttestingBlob");
      expect(events.filter((event) => event.type === "thought").map((event) => (event as { text: string }).text)).toEqual(["the private reasoning"]);
    } finally {
      await agent.stop();
    }
  });

  it("gives two rooms their own process, session and tools", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room, platform } = await started(claude);
    try {
      const other = await platform.room(OTHER_ROOM);
      useSession(SESSION_DEFAULT);
      const firstDone = turnSettled(agent);
      const first = room.say("owner", "one");
      const peerOne = await rigged.nextPeer();
      await waitForPrompt(peerOne);
      useSession("SESSION-A");
      await peerOne.scriptTurn(systemInit("SESSION-A"), assistant(text("reply a")), result({ result: "reply a", session_id: "SESSION-A" }));
      await first;
      await firstDone;
      const secondDone = turnSettled(agent);
      const second = other.say("owner", "two");
      const peerTwo = await rigged.nextPeer();
      await waitForPrompt(peerTwo);
      useSession("SESSION-B");
      await peerTwo.scriptTurn(systemInit("SESSION-B"), assistant(text("reply b")), result({ result: "reply b", session_id: "SESSION-B" }));
      await second;
      await secondDone;
      expect(peerOne).not.toBe(peerTwo);
      expect(room.messages.map((message) => message.content)).toEqual(["reply a"]);
      expect(other.messages.map((message) => message.content)).toEqual(["reply b"]);
      expect(claude.sessionId(ROOM)).toBe("SESSION-A");
      expect(claude.sessionId(OTHER_ROOM)).toBe("SESSION-B");
    } finally {
      await agent.stop();
    }
  });

  it("settles each observer event once per turn", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room, events } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(
        systemInit(),
        assistant(toolUse("toolu-1", "Bash", { command: "ls" })),
        userFrame(toolResult("toolu-1", "files")),
        assistant(text("ok")),
        result({ result: "ok" }),
      );
      await prompted;
      await promptedDone;
      const calls = events.filter((event) => event.type === "tool.call");
      const results = events.filter((event) => event.type === "tool.result");
      expect(calls).toHaveLength(1);
      expect(results).toHaveLength(1);
      expect((calls[0] as { toolCallId: string }).toolCallId).toBe("toolu-1");
      expect((results[0] as { status: string }).status).toBe("completed");
    } finally {
      await agent.stop();
    }
  });
});

const CONTRACT_TURNS: Record<TurnScript, (peer: FakeClaude, tool?: { name: string }) => Promise<void>> = {
  // The CLI runs a Band or custom tool by calling the turn's own MCP server, so
  // a contract turn that "calls" a tool has to reach it for real: announcing a
  // tool use and typing its result by hand would settle nothing on the turn.
  decline: async (peer) => {
    peer.send(systemInit(), assistant(toolUse("toolu-1", "mcp__band__band_no_reply", { reason: "FYI only" })));
    await callBand(peer, "band_no_reply", { reason: "FYI only" });
    peer.send(userFrame(toolResult("toolu-1", "ok")), assistant(text(CLOSING_TEXT)), result({ result: CLOSING_TEXT }));
  },
  toolReply: async (peer) => {
    peer.send(systemInit(), assistant(toolUse("toolu-1", "mcp__band__band_send_message", { content: TOOL_REPLY, mentions: ["@user"] })));
    await callBand(peer, "band_send_message", { content: TOOL_REPLY, mentions: ["@user"] });
    peer.send(userFrame(toolResult("toolu-1", "ok")), assistant(text(CLOSING_TEXT)), result({ result: CLOSING_TEXT }));
  },
  act: async (peer, tool) => {
    // A turn that only acted: a Band tool by default, or the custom tool the
    // contract hands in.
    const name = tool?.name ?? ACT_TOOL;
    peer.send(systemInit(), assistant(toolUse("toolu-1", `mcp__band__${name}`, tool ? {} : ACT_ARGS)));
    await callBand(peer, name, tool ? {} : ACT_ARGS);
    peer.send(userFrame(toolResult("toolu-1", "ok")), result({ result: "" }));
  },
  finalText: async (peer) => {
    peer.send(systemInit(), assistant(text(CLOSING_TEXT)), result({ result: CLOSING_TEXT }));
  },
  nothing: async (peer) => {
    peer.send(systemInit(), result({ result: "" }));
  },
};

async function judgedTurn(
  script: TurnScript,
  tools: FakeTools,
  tool?: { name: string; schema: unknown; handler: () => Promise<unknown>; effect?: unknown },
): Promise<void> {
  const rigged = rig((peer) => {
    // The CLI scripts its turn after it is handed the prompt; it never sends a
    // `user-prompt` control request, so the prompt frame is the gate.
    void peer.waitFor((frame) => frame.type === "user").then(() => CONTRACT_TURNS[script](peer, tool));
  });
  const claude = new ClaudeCliAdapter({
    cwd: tmpRoot(),
    spawnProcess: rigged.spawnProcess,
    ...(tool ? { additionalTools: [tool as never] } : {}),
  });
  await claude.onStarted("Agent", "desc");
  try {
    await claude.onEvent({ ...(await turnInput(tools)), roomId: ROOM } as never);
  } finally {
    await claude.stop();
  }
}

describe("ClaudeCliRoomAgent turn outcome", () => {
  describeTurnOutcomeContract([{ adapter: "ClaudeCliRoomAgent", turn: judgedTurn }]);
});
