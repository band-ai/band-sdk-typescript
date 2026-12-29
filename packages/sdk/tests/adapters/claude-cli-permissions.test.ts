import { describe, expect, it } from "vitest";

import type { ClaudePermissionDecision } from "../../src/adapters/claude-cli";
import { fakeClaudeProcesses, initResponse } from "../support/fakes/agents/fakeClaudeCli";
import { PERMISSION_TOOL, adapter, argPair, callBand, mcpConfig, rig, started, tryCallBand, turnSettled } from "../support/utils/claudeCliTurn";
import { assistant, result, systemInit, text, toolResult, toolUse, userFrame } from "../support/fakes/agents/claudeCliFrames";

describe("ClaudeCliAdapter", () => {
  it("refuses a previous turn's pending permission decision after the room moved on", async () => {
    let release: (decision: ClaudePermissionDecision | undefined) => void = () => undefined;
    let askedHost: () => void = () => undefined;
    const asked = new Promise<void>((resolve) => {
      askedHost = resolve;
    });
    const rigged = rig();
    const claude = adapter(rigged, {
      resolvePermission: (_prompt, signal) =>
        new Promise<ClaudePermissionDecision | undefined>((resolve) => {
          release = resolve;
          askedHost();
          signal.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
      permissionTimeoutMs: 60_000,
    });
    const { agent, room } = await started(claude);
    try {
      const firstDone = turnSettled(agent);
      const first = room.say("owner", "run it");
      const old = await rigged.nextPeer();
      await old.scriptTurn(systemInit(), assistant(toolUse("toolu-1", "Bash", { command: "ls" })));
      const pending = callBand(old, PERMISSION_TOOL, { tool_name: "Bash", input: { command: "ls" }, tool_use_id: "toolu-1" });
      await asked;
      // The host never answers this one: the turn is ended with the approval still
      // waiting, which is what taking the room away from it does.
      release(undefined);
      old.send(userFrame(toolResult("toolu-1", "refused", true)), result({ result: "left it" }));
      await first;
      await firstDone;
      await pending;

      // The room has moved on: a new turn with a generation of its own.
      const secondDone = turnSettled(agent);
      const second = room.say("owner", "and now?");
      const next = await rigged.nextPeer();
      await next.scriptTurn(systemInit(), assistant(text("onwards")), result({ result: "onwards" }));
      await second;
      await secondDone;

      // Only now does a late answer arrive for the closed turn's tool use. It must
      // not resurrect that turn: the ask is refused however it is refused - the
      // server is gone, or the answer is a deny - nothing runs, and nothing posts.
      release({ behavior: "allow", updatedInput: { command: "ls" } });
      const late = await tryCallBand(old, PERMISSION_TOOL, { tool_name: "Bash", input: { command: "ls" }, tool_use_id: "toolu-1" }, 2_000);
      expect(late.refused || late.result?.isError === true, "the closed turn's approval was served again").toBe(true);
      expect(room.messages.map((message) => message.content)).toEqual(["onwards"]);
    } finally {
      await agent.stop();
    }
  });

  it("asks the host about a native tool and runs it once approved, in the shape the CLI accepts", async () => {
    const asked: Array<{ tool: string; input: unknown }> = [];
    const rigged = rig();
    const claude = adapter(rigged, {
      resolvePermission: async (prompt) => {
        asked.push({ tool: prompt.toolName, input: prompt.input });
        return { behavior: "allow", updatedInput: prompt.input };
      },
    });
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "list files");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit(), assistant(toolUse("toolu-1", "Bash", { command: "ls" })));
      const answer = await callBand(peer, PERMISSION_TOOL, { tool_name: "Bash", input: { command: "ls" }, tool_use_id: "toolu-1" });
      // The CLI rejects any answer that is not exactly one text block holding the
      // decision, so the shape is part of the contract.
      expect(Object.keys(answer)).toEqual(["content"]);
      expect(answer.content).toHaveLength(1);
      const block = (answer.content as Array<{ type: string; text: string }>)[0]!;
      expect(block.type).toBe("text");
      expect(JSON.parse(block.text)).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
      expect(asked).toEqual([{ tool: "Bash", input: { command: "ls" } }]);
      peer.send(userFrame(toolResult("toolu-1", "file list")), assistant(text("listed")), result({ result: "listed" }));
      await prompted;
      await promptedDone;
      expect(room.messages.map((message) => message.content)).toEqual(["listed"]);
    } finally {
      await agent.stop();
    }
  });

  it("declines every approval when no permission handler is configured", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "list files");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit(), assistant(toolUse("toolu-1", "Bash", { command: "ls" })));
      const answer = await callBand(peer, PERMISSION_TOOL, { tool_name: "Bash", input: { command: "ls" }, tool_use_id: "toolu-1" });
      expect(JSON.parse((answer.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ behavior: "deny" });
      peer.send(userFrame(toolResult("toolu-1", "denied", true)), assistant(text("no")), result({ result: "no" }));
      await prompted;
      await promptedDone;
      expect(room.events("tool_result").map((event) => event.content)).toContain("denied");
    } finally {
      await agent.stop();
    }
  });

  it("settles a second ask for an already-answered tool use without asking the host again", async () => {
    let asks = 0;
    const rigged = rig();
    const claude = adapter(rigged, {
      resolvePermission: async () => {
        asks += 1;
        return { behavior: "allow", updatedInput: {} };
      },
    });
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "do it");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit(), assistant(toolUse("toolu-1", "Bash")));
      const args = { tool_name: "Bash", input: {}, tool_use_id: "toolu-1" };
      await callBand(peer, PERMISSION_TOOL, args);
      const again = await callBand(peer, PERMISSION_TOOL, args);
      expect(asks).toBe(1);
      expect(JSON.parse((again.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ behavior: "deny" });
      peer.send(result({ result: "ok" }));
      await prompted;
      await promptedDone;
    } finally {
      await agent.stop();
    }
  });

  it("denies an approval the host never answers, at the bound", async () => {
    const rigged = rig();
    const claude = adapter(rigged, {
      resolvePermission: () => new Promise<ClaudePermissionDecision>(() => undefined),
      permissionTimeoutMs: 25,
    });
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "do it");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit(), assistant(toolUse("toolu-1", "Bash")));
      const answer = await callBand(peer, PERMISSION_TOOL, { tool_name: "Bash", input: {}, tool_use_id: "toolu-1" });
      expect(JSON.parse((answer.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ behavior: "deny" });
      peer.send(result({ result: "ok" }));
      await prompted;
      await promptedDone;
    } finally {
      await agent.stop();
    }
  });

  it("maps the manual permission mode to the CLI's default rather than accepting an unknown one", async () => {
    const rigged = rig();
    const claude = adapter(rigged, { permissionMode: "manual" as "default" });
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn({ ...systemInit(), permissionMode: "default" }, assistant(text("ok")), result({ result: "ok" }));
      await prompted;
      expect((await promptedDone).type).toBe("turn.completed");
      expect(argPair(peer.options.command, "--permission-mode")).toBe("default");
    } finally {
      await agent.stop();
    }
  });

  it("passes auto through under its own name and keeps the permission route wired", async () => {
    const rigged = fakeClaudeProcesses();
    const claude = adapter(rigged, {
      permissionMode: "auto",
      extraMcpServers: [
        { name: "granted", type: "http", url: "https://granted.test/mcp", headers: [{ name: "Authorization", value: "Bearer granted-token" }] },
      ],
    });
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      expect(argPair(peer.options.command, "--permission-mode"), "auto must reach the CLI as its own name").toBe("auto");
      expect(argPair(peer.options.command, "--permission-prompt-tool"), "the permission route must stay wired").toBe(`mcp__band__${PERMISSION_TOOL}`);
      expect(Object.keys(mcpConfig(peer).mcpServers), "the authorized server passes through to the CLI").toEqual(["granted", "band"]);
      peer.send(initResponse(String((await peer.controlRequest("initialize")).request_id), "2.1.319", "auto"));
      await peer.scriptTurn(
        { ...systemInit(), permissionMode: "auto" },
        assistant(text("ok")),
        { type: "system", subtype: "status", permissionMode: "plan" },
        result({ result: "ok" }),
      );
      await prompted;
      expect((await promptedDone).type).toBe("turn.completed");
    } finally {
      await agent.stop();
    }
  });

  it("refuses the room when the CLI starts in a mode other than the one asked for", async () => {
    const rigged = fakeClaudeProcesses();
    const claude = adapter(rigged, { permissionMode: "auto" });
    const { agent, room, events } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      // The person asked for auto; this process answers that it runs as default.
      // Never a quiet substitution: the turn must not reach the model.
      peer.send(initResponse(String((await peer.controlRequest("initialize")).request_id), "2.1.319", "default"));
      await prompted;
      const end = await promptedDone;
      expect(end.type).toBe("turn.failed");
      expect(peer.received.some((frame) => frame.type === "user")).toBe(false);
      expect(peer.hasExited).toBe(true);
      expect(
        events.some((event) => event.type === "room.failed" && JSON.stringify(event).includes("started in permission mode default instead of the requested auto")),
        `the person is owed the reason: ${JSON.stringify(events.map((event) => event.type))}`,
      ).toBe(true);
      expect(room.messages.map((message) => message.content)).toEqual([]);
    } finally {
      await agent.stop();
    }
  });

  it("refuses the room when the CLI reports no mode at all for the one asked for", async () => {
    const rigged = fakeClaudeProcesses();
    const claude = adapter(rigged, { permissionMode: "auto" });
    const { agent, room, events } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      peer.send(initResponse(String((await peer.controlRequest("initialize")).request_id), "2.1.319", null));
      await prompted;
      const end = await promptedDone;
      expect(end.type).toBe("turn.failed");
      expect(peer.received.some((frame) => frame.type === "user")).toBe(false);
      expect(peer.hasExited).toBe(true);
      expect(
        events.some((event) => event.type === "room.failed" && JSON.stringify(event).includes("did not report a permission mode")),
        `an unconfirmed mode is as untrustworthy as a wrong one: ${JSON.stringify(events.map((event) => event.type))}`,
      ).toBe(true);
    } finally {
      await agent.stop();
    }
  });

  it.each([
    { source: "session init", initMode: "default", status: [], reason: "started in permission mode default instead of the requested auto" },
    { source: "session init with no mode", initMode: null, status: [], reason: "did not report a permission mode for the requested auto" },
    {
      source: "startup status",
      initMode: "auto",
      status: [{ type: "system", subtype: "status", permissionMode: "default" }],
      reason: "started in permission mode default instead of the requested auto",
    },
  ])("refuses an unconfirmed mode from $source after the handshake accepted auto", async ({ initMode, status, reason }) => {
    const rigged = rig();
    const claude = adapter(rigged, { permissionMode: "auto" });
    const { agent, room, events } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(
        { ...systemInit(), permissionMode: initMode },
        ...status,
        assistant(text("reply under the wrong mode")),
        result({ result: "reply under the wrong mode" }),
      );
      await prompted;
      expect((await promptedDone).type).toBe("turn.failed");
      expect(events).toContainEqual(expect.objectContaining({
        type: "room.failed",
        error: expect.stringContaining(reason),
      }));
      expect(room.messages).toEqual([]);
      expect(peer.hasExited).toBe(true);
    } finally {
      await agent.stop();
    }
  });

});
