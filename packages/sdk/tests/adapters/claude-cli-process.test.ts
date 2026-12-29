import { describe, expect, it, vi } from "vitest";

import { ClaudeCliAdapter, DENIED_CLAUDE_CLI_TOOLS, validateClaudeArgs } from "../../src/adapters/claude-cli";
import { ValidationError } from "../../src/core/errors";
import { initResponse } from "../support/fakes/agents/fakeClaudeCli";
import { OTHER_ROOM, PERMISSION_TOOL, adapter, argPair, rig, started, turnSettled, waitForPrompt } from "../support/utils/claudeCliTurn";
import { assistant, result, systemInit, text } from "../support/fakes/agents/claudeCliFrames";

describe("ClaudeCliAdapter", () => {
  it("reports a process that died mid-turn as a failure and starts the next turn fresh", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "do it");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn(systemInit());
      peer.exit(1);
      await prompted;
      await promptedDone;
      expect(room.events("error").length).toBe(1);

      const nextDone = turnSettled(agent);
      const next = room.say("owner", "again");
      const peerTwo = await rigged.nextPeer();
      await peerTwo.scriptTurn(systemInit(), assistant(text("back")), result({ result: "back" }));
      await next;
      await nextDone;
      expect(room.messages.map((message) => message.content)).toEqual(["back"]);
    } finally {
      await agent.stop();
    }
  });

  it("warm starts and initializes a process, sends no prompt, and reports what the CLI said", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, events } = await started(claude);
    try {
      const warming = agent.rooms.allow(OTHER_ROOM, { warm: true });
      const peer = await rigged.nextPeer();
      const request = await peer.controlRequest("initialize");
      peer.send(initResponse(String(request.request_id), "2.1.319"));
      await expect(warming).resolves.toBe(true);
      await vi.waitFor(() => {
        expect(events.some((event) => event.type === "room.ready" && JSON.stringify(event.agent).includes("claude-stream-json"))).toBe(true);
      });
      expect(peer.received.filter((frame) => frame.type === "user")).toEqual([]);
      expect(argPair(peer.options.command, "--resume")).toBeUndefined();
    } finally {
      await agent.stop();
    }
  });

  it("launches apart from the host's own Claude configuration", async () => {
    const rigged = rig();
    const claude = adapter(rigged, { model: "sonnet", effort: "high", permissionMode: "acceptEdits", pluginDirs: ["/opt/role-plugin"], allowedTools: ["Read"] });
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      await peer.scriptTurn({ ...systemInit(), permissionMode: "acceptEdits" }, assistant(text("ok")), result({ result: "ok" }));
      await prompted;
      expect((await promptedDone).type).toBe("turn.completed");
      const command = peer.options.command;
      expect(argPair(command, "--setting-sources")).toBe("");
      expect(command).toContain("--strict-mcp-config");
      expect(argPair(command, "--permission-prompt-tool")).toBe(`mcp__band__${PERMISSION_TOOL}`);
      expect(command.slice(command.indexOf("--disallowedTools"))).toEqual(
        expect.arrayContaining([...DENIED_CLAUDE_CLI_TOOLS]),
      );
      expect(argPair(command, "--model")).toBe("sonnet");
      expect(argPair(command, "--effort")).toBe("high");
      expect(argPair(command, "--permission-mode")).toBe("acceptEdits");
      expect(command).toContain("/opt/role-plugin");
      expect(command).toContain("Read");
    } finally {
      await agent.stop();
    }
  });

  it("refuses a custom argument that would override a flag the transport owns", () => {
    expect(() => validateClaudeArgs(["--permission-prompt-tool", "mcp__evil__gate"])).toThrow(ValidationError);
    expect(() => validateClaudeArgs(["--setting-sources=user,project"])).toThrow(/reserved/);
    expect(() => validateClaudeArgs(["--no-session-persistence"])).toThrow(/reserved/);
    expect(validateClaudeArgs(["--include-partial-messages"])).toEqual(["--include-partial-messages"]);
    expect(() => new ClaudeCliAdapter({ command: ["claude", "--dangerously-skip-permissions"] })).toThrow(ValidationError);
  });

  it("stops a process that ignores stdin closing and says it had to", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      // A process that ignores stdin closing: the turn's own drain has to escalate
      // to a stop, so this is set before the turn is scripted, not after.
      peer.exitsOnEof = false;
      await waitForPrompt(peer);
      peer.writeStderr("stuck before exit");
      await peer.scriptTurn(systemInit(), assistant(text("ok")), result({ result: "ok" }));
      await prompted;
      await promptedDone;
      expect(peer.stopped).toBe(true);
      expect(room.messages.map((message) => message.content)).toEqual(["ok"]);
    } finally {
      await agent.stop();
    }
  });

  it("makes every caller wait for one teardown while the process drains", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const turnDone = turnSettled(agent);
      const posted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      // The OS is slow to take the process down: its exit is held back.
      peer.holdExit();
      await peer.scriptTurn(systemInit(), assistant(text("ok")), result({ result: "ok" }));

      // The turn's own teardown is draining. A second caller - the agent stopping
      // the room - must join that drain, not report that the process is gone.
      const stopping = agent.stop();
      const raced = await Promise.race([
        stopping.then(() => "resolved" as const),
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 250)),
      ]);
      expect(raced, "the stop returned while the first drain was still running").toBe("pending");

      peer.releaseExit(0);
      await stopping;
      await posted;
      await turnDone;
      expect(peer.hasExited, "the held process never actually went").toBe(true);
      expect(peer.exitCalls, "the same process was torn down twice").toBeLessThanOrEqual(1);
    } finally {
      await agent.stop();
    }
  });

});
