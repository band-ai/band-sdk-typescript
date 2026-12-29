import { describe, expect, it } from "vitest";

import { createDeferred } from "../../src/core/deferred";
import { fakeClaudeProcesses, initResponse } from "../support/fakes/agents/fakeClaudeCli";
import { turnFrames } from "../fixtures/claudeCaptures";
import { makeLoggerSpy } from "../support/utils/loggerSpy";
import { ROOM, adapter, mcpConfig, rig, started, turnSettled, waitForPrompt } from "../support/utils/claudeCliTurn";
import { result, systemInit } from "../support/fakes/agents/claudeCliFrames";

describe("ClaudeCliAdapter", () => {
  it("settles an acknowledged cancellation quietly if startup mode falls back", async () => {
    const rigged = rig();
    const claude = adapter(rigged, { permissionMode: "auto" });
    const { agent, room, events } = await started(claude);
    try {
      const done = turnSettled(agent);
      const posted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      await waitForPrompt(peer);
      expect(await agent.cancelTurn(ROOM)).toBe(true);
      peer.send(
        { ...systemInit(), permissionMode: "auto" },
        { type: "system", subtype: "status", permissionMode: "default" },
        result({ subtype: "error_during_execution", is_error: true }),
      );
      await posted;
      expect((await done).type).toBe("turn.completed");
      expect(room.events("error")).toEqual([]);
      expect(events.some((event) => event.type === "room.failed")).toBe(false);
      expect(peer.hasExited).toBe(true);
    } finally {
      await agent.stop();
    }
  });

  it("settles a cancelled turn quietly on the captured error-shaped result, posting nothing", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room, events } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "run it");
      const peer = await rigged.nextPeer();
      await waitForPrompt(peer);
      const frames = turnFrames("interrupt-pending-permission");
      peer.send(frames[0]!, frames[1]!);
      await new Promise((resolve) => setImmediate(resolve));
      const cancelled = await agent.cancelTurn(ROOM);
      expect(cancelled).toBe(true);
      const interrupt = await peer.controlRequest("interrupt");
      expect(interrupt).toBeDefined();
      peer.send(...frames.slice(2));
      await prompted;
      await promptedDone;
      // The CLI's error-shaped result and exit 1 are a cancellation the host asked
      // for, not a failure: nothing posted, nothing reported failed, and the turn
      // settled. `turn.stopped` is a platform Stop's event, not an adapter
      // cancellation's, so it is not asserted here.
      expect(room.messages).toEqual([]);
      expect(room.events("error")).toEqual([]);
      expect(events.filter((event) => event.type === "turn.failed")).toEqual([]);
      expect(events.some((event) => event.type === "turn.completed" && event.roomId === ROOM)).toBe(true);
    } finally {
      await agent.stop();
    }
  });

  it("cancels before the prompt is sent and posts nothing", async () => {
    const rigged = rig(() => undefined);
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "do it");
      const peer = await rigged.nextPeer();
      // Hold the handshake: the turn is still starting when the host cancels.
      const request = await peer.controlRequest("initialize");
      expect(await agent.cancelTurn(ROOM)).toBe(true);
      peer.send(initResponse(String(request.request_id)));
      await prompted;
      await promptedDone;
      expect(room.messages).toEqual([]);
      expect(peer.received.some((frame) => frame.type === "user")).toBe(false);
    } finally {
      await agent.stop();
    }
  });

  it("owns a late process stop failure after cancelling startup", async () => {
    const rigged = fakeClaudeProcesses();
    const closing = createDeferred<void>();
    const failure = new Error("late process stop failed");
    const claude = adapter(rigged, {
      logger: {
        ...makeLoggerSpy(),
        warn(event, context) {
          if (event === "claude_cli.late_close_failed" && context?.error === failure.message) {
            closing.resolve();
          }
        },
      },
      spawnProcess: async (options) => {
        const handle = await rigged.spawnProcess(options);
        return {
          ...handle,
          async stop() {
            await handle.stop();
            throw failure;
          },
        };
      },
    });
    const { agent, room } = await started(claude);
    try {
      const done = turnSettled(agent);
      const posted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      const init = await peer.controlRequest("initialize");
      expect(await agent.cancelTurn(ROOM)).toBe(true);
      await posted;
      await done;
      peer.send(initResponse(String(init.request_id)));
      await closing.promise;
      const { url } = mcpConfig(peer).mcpServers.band!;
      await expect(fetch(url)).rejects.toThrow();
    } finally {
      await agent.stop();
    }
  }, 5_000);

});
