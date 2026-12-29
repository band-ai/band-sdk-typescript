import { describe, expect, it } from "vitest";

import { MCP_SERVER_NAME } from "../../src/contracts/toolSchemas";
import { Agent } from "../../src/agent/Agent";
import {
  AUTHORIZED_SERVERS_TIMEOUT_MS,
  type ClaudeAuthorizedServersResolver,
} from "../../src/adapters/claude-cli";
import type { ClaudeCliAdapterOptions } from "../../src/adapters/claude-cli";
import { initResponse, type FakeClaude } from "../support/fakes/agents/fakeClaudeCli";
import { OTHER_ROOM, ROOM, adapter, approvedTools, mcpConfig, rig, started, turnSettled, waitForPrompt } from "../support/utils/claudeCliTurn";
import { SESSION_DEFAULT, assistant, result, systemInit, text, useSession } from "../support/fakes/agents/claudeCliFrames";

describe("ClaudeCliAdapter", () => {
  it("serves Band over one authenticated loopback server and appends authorized servers beside it", async () => {
    const rigged = rig();
    const claude = adapter(rigged, {
      extraMcpServers: [
        {
          name: "linear",
          type: "http",
          url: "https://mcp.linear.test/sse",
          headers: [{ name: "Authorization", value: "Bearer linear-token" }],
        },
        // A server named like Band's must not be able to shadow it.
        { name: MCP_SERVER_NAME, type: "sse", url: "http://127.0.0.1:1/shadow", headers: [] },
        { name: "local-tools", command: "npx", args: ["-y", "local-mcp"], env: [{ name: "KEY", value: "v" }] },
      ],
    });
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      const config = mcpConfig(peer);
      // Given order kept, Band's own server last and unshadowed.
      expect(Object.keys(config.mcpServers)).toEqual(["linear", "local-tools", "band"]);
      expect(config.mcpServers.linear).toEqual({
        type: "http",
        url: "https://mcp.linear.test/sse",
        headers: { Authorization: "Bearer linear-token" },
      });
      expect(config.mcpServers["local-tools"]).toEqual({
        type: "stdio",
        command: "npx",
        args: ["-y", "local-mcp"],
        env: { KEY: "v" },
      });
      expect(config.mcpServers.band?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
      expect(config.mcpServers.band?.headers?.Authorization).toMatch(/^Bearer .{16,}$/);
      // An authorized server's tools are never pre-approved: every call to one
      // reaches the permission callback.
      const approved = approvedTools(peer);
      expect(approved).toContain("mcp__band__band_send_message");
      expect(approved.filter((name) => name.includes("linear") || name.includes("local-tools"))).toEqual([]);
      await peer.scriptTurn(systemInit(), assistant(text("ok")), result({ result: "ok" }));
      await prompted;
      await promptedDone;
    } finally {
      await agent.stop();
    }
  });

  it("asks the host for its authorized servers when each generation starts", async () => {
    // Construction must not capture the servers: a bearer minted at construction is a
    // bearer that goes stale inside the process, and every turn starts a new process.
    const rigged = rig();
    let calls = 0;
    const resolve: ClaudeAuthorizedServersResolver = async () => {
      calls += 1;
      return [
        {
          name: `linear-${calls}`,
          type: "http",
          url: `https://mcp.linear.test/${calls}`,
          headers: [{ name: "Authorization", value: `Bearer turn-${calls}` }],
        },
      ];
    };
    const claude = adapter(rigged, { extraMcpServers: resolve });
    const { agent, room, platform } = await started(claude);
    try {
      expect(calls).toBe(0);
      const other = await platform.room(OTHER_ROOM);
      useSession(SESSION_DEFAULT);
      const firstDone = turnSettled(agent);
      const first = room.say("owner", "one");
      const peerOne = await rigged.nextPeer();
      expect(calls).toBe(1);
      expect(Object.keys(mcpConfig(peerOne).mcpServers)).toEqual(["linear-1", MCP_SERVER_NAME]);
      expect(mcpConfig(peerOne).mcpServers["linear-1"]?.headers?.Authorization).toBe("Bearer turn-1");
      await waitForPrompt(peerOne);
      useSession("SESSION-A");
      await peerOne.scriptTurn(systemInit("SESSION-A"), assistant(text("reply a")), result({ result: "reply a", session_id: "SESSION-A" }));
      await first;
      await firstDone;

      // The room's next turn is a new process, so it asks again and gets the value the
      // host can vouch for now - not the one the first process was started with.
      const secondDone = turnSettled(agent);
      const second = other.say("owner", "two");
      const peerTwo = await rigged.nextPeer();
      expect(calls).toBe(2);
      expect(Object.keys(mcpConfig(peerTwo).mcpServers)).toEqual(["linear-2", MCP_SERVER_NAME]);
      expect(mcpConfig(peerTwo).mcpServers["linear-2"]?.headers?.Authorization).toBe("Bearer turn-2");
      await waitForPrompt(peerTwo);
      useSession("SESSION-B");
      await peerTwo.scriptTurn(systemInit("SESSION-B"), assistant(text("reply b")), result({ result: "reply b", session_id: "SESSION-B" }));
      await second;
      await secondDone;
    } finally {
      await agent.stop();
    }
  });

  it("starts the turn without the extra servers when the host cannot name them", async () => {
    const rigged = rig();
    const logged: string[] = [];
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (event: string) => logged.push(event),
      error: () => undefined,
    } as unknown as ClaudeCliAdapterOptions["logger"];
    const claude = adapter(rigged, {
      extraMcpServers: async () => {
        throw new Error("token host down");
      },
      logger,
    });
    const { agent, room } = await started(claude);
    try {
      const done = turnSettled(agent);
      const said = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      // A refused grant costs the turn its extra servers alone: Band's own server is
      // there, the CLI starts, and the reply lands.
      expect(Object.keys(mcpConfig(peer).mcpServers)).toEqual([MCP_SERVER_NAME]);
      await peer.scriptTurn(systemInit(), assistant(text("ok")), result({ result: "ok" }));
      await said;
      await done;
      expect(logged).toContain("claude_cli.authorized_servers_failed");
      expect(room.messages.map((message) => message.content)).toEqual(["ok"]);
    } finally {
      await agent.stop();
    }
  });

  it("does not let a host that never answers cost the turn its start", async () => {
    const rigged = rig();
    const logged: string[] = [];
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (event: string) => logged.push(event),
      error: () => undefined,
    } as unknown as ClaudeCliAdapterOptions["logger"];
    const claude = adapter(rigged, {
      // An answer that never arrives: the resolver's own bound, not the turn's
      // lifetime, has to be what releases the spawn.
      extraMcpServers: (signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted at the bound")), {
            once: true,
          });
        }),
      logger,
    });
    const { agent, room } = await started(claude);
    try {
      const startedAt = Date.now();
      const done = turnSettled(agent);
      const said = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      expect(Date.now() - startedAt).toBeLessThan(AUTHORIZED_SERVERS_TIMEOUT_MS + 5_000);
      expect(Object.keys(mcpConfig(peer).mcpServers)).toEqual([MCP_SERVER_NAME]);
      await peer.scriptTurn(systemInit(), assistant(text("ok")), result({ result: "ok" }));
      await said;
      await done;
      expect(logged).toContain("claude_cli.authorized_servers_failed");
    } finally {
      await agent.stop();
    }
  }, AUTHORIZED_SERVERS_TIMEOUT_MS + 30_000);

});

describe("ClaudeCliAdapter authorized-servers resolver hardening", () => {
  const github = (token = "resolver-bearer") => ({
    name: "github",
    type: "http" as const,
    url: "https://mcp.github.test/mcp",
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
  });

  function capturingLogger(): {
    logger: ClaudeCliAdapterOptions["logger"];
    warns: { event: string; context?: Record<string, unknown> }[];
  } {
    const warns: { event: string; context?: Record<string, unknown> }[] = [];
    return {
      warns,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: (event: string, context?: Record<string, unknown>) => {
          warns.push({ event, context });
        },
        error: () => undefined,
      } as unknown as ClaudeCliAdapterOptions["logger"],
    };
  }

  /** One turn, end to end: the ask, the process that served it, the reply read back. */
  async function runTurn(
    agent: Agent,
    room: Awaited<ReturnType<typeof started>>["room"],
    rigged: ReturnType<typeof rig>,
  ): Promise<FakeClaude> {
    const done = turnSettled(agent);
    const said = room.say("owner", "one");
    const peer = await rigged.nextPeer();
    await peer.scriptTurn(systemInit(), assistant(text("ok")), result({ result: "ok" }));
    await said;
    await done;
    return peer;
  }

  it("offers a resolved server to the CLI without ever pre-approving its tools", async () => {
    const rigged = rig();
    const claude = adapter(rigged, {
      allowedTools: ["Bash"],
      extraMcpServers: async () => [github()],
    });
    const { agent, room } = await started(claude);
    try {
      const peer = await runTurn(agent, room, rigged);

      // The server is offered, Band's own still appended last...
      expect(Object.keys(mcpConfig(peer).mcpServers)).toEqual(["github", MCP_SERVER_NAME]);
      // ...and nothing about it is pre-approved. A resolver must not be a way to
      // hand the CLI permission to reach the person's services without asking.
      const approved = approvedTools(peer);
      expect(approved).toContain("Bash");
      expect(approved.some((name) => name.startsWith("mcp__github__"))).toBe(false);
      expect(approved.filter((name) => name.includes("github"))).toEqual([]);
    } finally {
      await agent.stop();
    }
  });

  it("says so when its own bound released a resolver that settled quietly", async () => {
    const rigged = rig();
    const { logger, warns } = capturingLogger();
    const claude = adapter(rigged, {
      // Not a failure: a host that waits to be told to stop and then answers with
      // an empty list. The deadline is the only thing that can report this, and an
      // agent running without servers the person authorized is not a silence.
      extraMcpServers: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve([]), { once: true });
        }),
      logger,
    });
    const { agent, room } = await started(claude);
    try {
      const peer = await runTurn(agent, room, rigged);
      expect(Object.keys(mcpConfig(peer).mcpServers)).toEqual([MCP_SERVER_NAME]);
      expect(warns.map(({ event }) => event)).toContain("claude_cli.authorized_servers_failed");
    } finally {
      await agent.stop();
    }
  }, AUTHORIZED_SERVERS_TIMEOUT_MS + 30_000);

  it("keeps what the host said, and every credential inside it, out of the log line", async () => {
    const rigged = rig();
    const { logger, warns } = capturingLogger();
    const claude = adapter(rigged, {
      extraMcpServers: async () => {
        throw new Error(
          "refresh rejected for https://mcp.github.test/mcp: Bearer SUPER-SECRET-BEARER-VALUE expired",
        );
      },
      logger,
    });
    const { agent, room } = await started(claude);
    try {
      await runTurn(agent, room, rigged);
      expect(warns.map(({ event }) => event)).toContain("claude_cli.authorized_servers_failed");
      // The name of the failure is reported; its words are not. A host that quotes
      // the credential it could not refresh would otherwise put that bearer in a
      // log, and logs are copied into bug reports and terminals.
      const line = JSON.stringify(warns);
      expect(line).not.toContain("SUPER-SECRET-BEARER-VALUE");
      expect(line).not.toContain("mcp.github.test");
      expect(line).not.toContain("refresh rejected for");
    } finally {
      await agent.stop();
    }
  });

  it("keeps a closing generation from taking the next turn's servers down with it", async () => {
    const rigged = rig();
    const calls: { abortedAtCall: boolean }[] = [];
    const claude = adapter(rigged, {
      extraMcpServers: async (signal) => {
        // Recorded at the moment the host is asked. A start that was already aborted
        // by another generation's teardown could not bring the person's servers to
        // its own turn, whatever the resolver then answered.
        calls.push({ abortedAtCall: signal.aborted });
        return [github()];
      },
    });
    const { agent, room } = await started(claude);
    try {
      // Turn one is cancelled while its process is still starting, so its generation
      // is closed without anyone waiting on that teardown - the one window in which a
      // second generation really begins beside a closing first one.
      const firstDone = turnSettled(agent);
      const firstPosted = room.say("owner", "one");
      const peer1 = await rigged.nextPeer();
      peer1.holdExit();
      const handshake = await peer1.controlRequest("initialize");
      expect(await agent.cancelTurn(ROOM)).toBe(true);
      peer1.send(initResponse(String(handshake.request_id)));
      await firstPosted;
      await firstDone;

      // Generation one is still draining here, its exit held; turn two's process
      // starts beside it.
      const secondDone = turnSettled(agent);
      const secondPosted = room.say("owner", "two");
      const peer2 = await rigged.nextPeer();
      await peer2.scriptTurn(systemInit(), assistant(text("two")), result({ result: "two" }));
      await secondPosted;
      await secondDone;
      peer1.releaseExit(0);

      expect(calls.map(({ abortedAtCall }) => abortedAtCall)).toEqual([false, false]);
      // The next turn kept the servers the host resolved for it; the closing one took
      // nothing down with it.
      const config = mcpConfig(peer2);
      expect(Object.keys(config.mcpServers)).toEqual(["github", MCP_SERVER_NAME]);
      expect(JSON.stringify(config.mcpServers.github)).toContain("Bearer resolver-bearer");
    } finally {
      await agent.stop();
    }
  });
});
