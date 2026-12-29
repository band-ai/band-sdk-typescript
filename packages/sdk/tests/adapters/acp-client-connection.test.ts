import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, vi } from "vitest";

import { ACPClientAdapter } from "../../src/adapters/acp";
import { BandMcpServer } from "../../src/mcp/server";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { CallHolds } from "../support/utils/callHolds";
import { expectTurnFailed } from "../support/utils/failures";
import { SHORT_TURN_TIMEOUT_MS } from "../support/utils/hangingRequests";
import { expectMcpServerStopped } from "../support/utils/mcpServerStopped";
import { makeMessage } from "../support/utils/messages";
import { roomWorkspacePath, tmpRoot } from "../support/utils/tempWorkspace";
import { buildMockConnection } from "../support/fakes/agents/mockAcpConnection";
import { runAcpTurn } from "../support/utils/acpTurn";

describe("ACPClientAdapter", () => {
  it("brings a room that left mid-prompt back on a new process that restores its session", async () => {
    const loadSession = vi.fn(async () => ({}))
    const newSession = vi.fn(async () => ({ sessionId: "session-fresh" }))
    const pendingPrompts: Array<(stopReason: string) => void> = []
    const prompt = vi.fn(() => new Promise<{ stopReason: string }>((resolve) => {
      pendingPrompts.push((stopReason) => resolve({ stopReason }))
    }))
    const stops: number[] = []
    let connections = 0

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => {
        const connection = ++connections
        const handle = buildMockConnection({
          agentCapabilities: { loadSession: true },
          loadSession,
          newSession,
          prompt,
        })
        return { ...handle, stop: async () => { stops.push(connection); await handle.stop() } }
      },
    })
    await adapter.onStarted("Agent", "desc")

    // T3 establishes a fresh session and hangs on its prompt.
    const t3 = adapter.onMessage(
      makeMessage("t3", "room-1"),
      new FakeTools(),
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )
    await vi.waitFor(() => expect(pendingPrompts).toHaveLength(1))
    expect(newSession).toHaveBeenCalledTimes(1)

    // A bounded teardown fires while T3's prompt is still outstanding.
    await adapter.onCleanup("room-1")

    // T4, a later bootstrap for the same room, believes (per persisted
    // history) that "session-fresh" is still its session and would
    // normally try to restore it.
    const t4 = adapter.onMessage(
      makeMessage("t4", "room-1"),
      new FakeTools(),
      { roomToSession: { "room-1": "session-fresh" } },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )
    await vi.waitFor(() => expect(pendingPrompts).toHaveLength(2))
    pendingPrompts[1]("end_turn")
    await t4

    // T3's process was stopped, so T4 runs on its own and can safely
    // restore the session: nothing else writes into its new client.
    expect(stops).toEqual([1])
    expect(connections).toBe(2)
    expect(loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-fresh" }))
    expect(newSession).toHaveBeenCalledTimes(1)

    pendingPrompts[0]("end_turn")
    await t3
  })

  it("frees every room on stop(), so a turn still in flight can't block the room after a restart", async () => {
    const prompt = vi.fn(async () => ({ stopReason: "end_turn" }))
    prompt.mockImplementationOnce(() => new Promise(() => undefined))
    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => buildMockConnection({
        loadSession: vi.fn(),
        newSession: async () => ({ sessionId: "session-1" }),
        prompt,
      }),
    })

    // The first turn hangs on its prompt, and nothing in stop() settles it.
    runAcpTurn(adapter).catch(() => undefined)
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    await adapter.stop()

    // `runAcpTurn` restarts the adapter; the room's next turn must run, not queue behind the first.
    await runAcpTurn(adapter)
  })

  it("fails loudly instead of guessing when the agent advertises no MCP transport", async () => {
    const initialize = vi.fn(async () => ({
      protocolVersion: 1,
      agentCapabilities: {
        mcpCapabilities: {},
      },
    }))
    const newSession = vi.fn(async () => ({
      sessionId: "session-untransported",
    }))

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      connectionFactory: async () => {
        const controller = new AbortController()
        return {
          connection: {
            signal: controller.signal,
            closed: new Promise<void>(() => undefined),
            initialize,
            authenticate: vi.fn(async () => ({})),
            loadSession: vi.fn(),
            resumeSession: vi.fn(),
            newSession,
            prompt: vi.fn(),
          } as never,
          stop: async () => {
            controller.abort()
          },
        }
      },
    })

    await adapter.onStarted("No Transport Agent", "ACP fallback test")

    await expect(adapter.onMessage(
      makeMessage("hello", "room-untransported"),
      new FakeTools(),
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-untransported" },
    )).rejects.toThrow(/does not advertise MCP transport support/)

    expect(newSession).not.toHaveBeenCalled()
  })

  // Cursor's `agent acp` never answers `authenticate` without a valid credential.
  it("fails a turn whose agent never answers authenticate, and stops the agent", async () => {
    vi.useFakeTimers()
    try {
      const authenticate = vi.fn(() => new Promise<never>(() => undefined))
      const stop = vi.fn(async () => undefined)
      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        authMethod: "cursor_login",
        connectionFactory: async () => ({
          connection: {
            signal: new AbortController().signal,
            closed: new Promise<void>(() => undefined),
            initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
            authenticate,
          } as never,
          stop,
        }),
      })
      await adapter.onStarted("Agent", "desc")

      const turn = expect(adapter.onMessage(
        makeMessage("hi", "room-1"),
        new FakeTools(),
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-1" },
      )).rejects.toThrow("ACP authenticate (cursor_login) did not respond within 30000ms")
      await vi.waitFor(() => expect(authenticate).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(30_000)
      await turn
      expect(stop).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("gives each room its own MCP backend and token, pinned to that room's tools", async () => {
    const backends = new Map<string, { url: string; token: string }>()
    const tools = { "room-a": new FakeTools(), "room-b": new FakeTools() }
    const calls = {
      "room-a": vi.spyOn(tools["room-a"], "executeToolCall"),
      "room-b": vi.spyOn(tools["room-b"], "executeToolCall"),
    }
    const root = tmpRoot()
    const adapter = new ACPClientAdapter({
      cwd: root,
      command: ["acp-agent"],
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { mcpCapabilities: { http: true } },
        loadSession: vi.fn(),
        newSession: vi.fn(async (params?: { cwd: string; mcpServers: Array<{ url: string; headers: Array<{ value: string }> }> }) => {
          const server = params!.mcpServers[0]!
          backends.set(params!.cwd, { url: server.url, token: server.headers[0]!.value })
          return { sessionId: "session-1" }
        }),
        prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
      }),
    })

    await adapter.onStarted("Agent", "desc")
    await Promise.all((["room-a", "room-b"] as const).map((roomId) => adapter.onMessage(
      makeMessage("hello", roomId),
      tools[roomId],
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId },
    )))

    const roomA = backends.get(roomWorkspacePath(root, "room-a"))!
    const roomB = backends.get(roomWorkspacePath(root, "room-b"))!
    expect(roomA.url).not.toEqual(roomB.url)
    expect(roomA.token).not.toEqual(roomB.token)

    const transport = new StreamableHTTPClientTransport(new URL(roomA.url), {
      requestInit: { headers: { authorization: roomA.token } },
    })
    const client = new McpClient({ name: "room-a-agent", version: "1.0.0" })
    await client.connect(transport)
    try {
      // The model never names the room: no tool takes a room_id.
      const { tools: listed } = await client.listTools()
      expect(listed.length).toBeGreaterThan(0)
      expect(listed.filter((tool) => "room_id" in (tool.inputSchema.properties ?? {}))).toEqual([])

      const result = await client.callTool({ name: "band_get_participants", arguments: {} })
      expect(result.isError).toBeFalsy()
      expect(calls["room-a"]).toHaveBeenCalledWith("band_get_participants", {})
      expect(calls["room-b"]).not.toHaveBeenCalled()
    } finally {
      await transport.close()
      await adapter.stop()
    }
  })

  describe("Band access per process", () => {
    type BandAccess = { url: string; token: string }

    // A real MCP backend per process; `exit` ends the newest one on its own.
    function buildAccessHarness(prompt: () => Promise<{ stopReason: string }>) {
      const backends: BandAccess[] = []
      // Whether each process's Band access was already revoked when it was told to stop.
      const accessWhenStopped: Array<"open" | "revoked"> = []
      let exit: () => Promise<void> = async () => undefined
      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        turnTimeoutMs: SHORT_TURN_TIMEOUT_MS,
        connectionFactory: async () => {
          const handle = buildMockConnection({
            agentCapabilities: { mcpCapabilities: { http: true } },
            loadSession: vi.fn(),
            newSession: vi.fn(async (params?: { mcpServers: Array<{ url: string; headers: Array<{ value: string }> }> }) => {
              const server = params!.mcpServers[0]!
              backends.push({ url: server.url, token: server.headers[0]!.value })
              return { sessionId: "session-1" }
            }),
            prompt,
          })
          // Each process opens one session, so its backend lands at this index.
          const own = backends.length
          let markClosed: () => void = () => undefined
          const closed = new Promise<void>((resolve) => { markClosed = resolve })
          const stop = async (): Promise<void> => {
            accessWhenStopped.push(await bandAccess(backends[own]!))
            await handle.stop()
          }
          exit = async () => {
            await handle.stop()
            markClosed()
          }
          return { connection: { ...(handle.connection as object), closed } as never, stop }
        },
      })
      return { adapter, backends, accessWhenStopped, exit: () => exit() }
    }

    async function participants({ url, token }: BandAccess) {
      const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: token } } })
      const client = new McpClient({ name: "agent", version: "1.0.0" })
      await client.connect(transport)
      try {
        return await client.callTool({ name: "band_get_participants", arguments: {} })
      } finally {
        await transport.close()
      }
    }

    function bandAccess(access: BandAccess): Promise<"open" | "revoked"> {
      return participants(access).then(() => "open", () => "revoked")
    }

    function turn(adapter: ACPClientAdapter): Promise<void> {
      return adapter.onMessage(
        makeMessage("hello", "room-1"),
        new FakeTools(),
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-1" },
      )
    }

    it("revokes a retired process's Band access before stopping it, and gives its replacement a new token", async () => {
      const prompt = vi.fn(async () => ({ stopReason: "end_turn" }))
      prompt.mockImplementationOnce(() => new Promise(() => undefined))
      const { adapter, backends, accessWhenStopped } = buildAccessHarness(prompt)

      try {
        await adapter.onStarted("Agent", "desc")
        await expectTurnFailed(turn(adapter))
        await turn(adapter)

        const [retired, current] = backends
        expect(current!.token).not.toEqual(retired!.token)
        await expect(participants(retired!)).rejects.toThrow()
        expect((await participants(current!)).isError).toBeFalsy()
        await expect.poll(() => accessWhenStopped).toEqual(["revoked"])
      } finally {
        await adapter.stop()
      }
    })

    it("revokes the Band access of a process that exits on its own", async () => {
      const { adapter, backends, exit } = buildAccessHarness(vi.fn(async () => ({ stopReason: "end_turn" })))

      try {
        await adapter.onStarted("Agent", "desc")
        await turn(adapter)
        const [exited] = backends
        await exit()

        await expect.poll(() => bandAccess(exited!)).toBe("revoked")
        await turn(adapter)
        expect(backends[1]!.token).not.toEqual(exited!.token)
      } finally {
        await adapter.stop()
      }
    })
  })

  it("does not let a stale, failed session establishment evict a newer one still in flight for the same room", async () => {
    // Regression guard: `getOrCreateSession`'s in-flight guard used to clear
    // whatever promise was stored for a room, not specifically the one that
    // just settled. A room torn down (`onCleanup`) while its establishment
    // was still pending, then re-entered before that stale promise resolves,
    // could have the stale settle's `finally` evict the *newer* promise from
    // the map — reopening the exact duplicate-establishment race the guard
    // exists to close.
    let firstStarted: () => void = () => undefined
    const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve })
    let rejectFirst: (error: Error) => void = () => undefined
    const firstGate = new Promise<{ sessionId: string }>((_resolve, reject) => { rejectFirst = reject })

    let secondStarted: () => void = () => undefined
    const secondStartedPromise = new Promise<void>((resolve) => { secondStarted = resolve })
    let resolveSecond: (value: { sessionId: string }) => void = () => undefined
    const secondGate = new Promise<{ sessionId: string }>((resolve) => { resolveSecond = resolve })

    const newSession = vi.fn()
      .mockImplementationOnce(async () => { firstStarted(); return firstGate })
      .mockImplementationOnce(async () => { secondStarted(); return secondGate })
      .mockImplementation(async () => ({ sessionId: "session-should-not-happen" }))

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => {
        const controller = new AbortController()
        return {
          connection: {
            signal: controller.signal,
            closed: new Promise<void>(() => undefined),
            initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
            authenticate: vi.fn(async () => ({})),
            loadSession: vi.fn(),
            resumeSession: vi.fn(),
            newSession,
            prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
          } as never,
          stop: async () => controller.abort(),
        }
      },
    })

    await adapter.onStarted("Agent", "desc")
    const turn = (): Promise<void> => adapter.onMessage(
      makeMessage("hi", "room-1"),
      new FakeTools(),
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )

    const turn1 = turn()
    await firstStartedPromise
    // Tears down the room while turn1's establishment is still pending —
    // this is what clears the in-flight guard's entry for "room-1" without
    // touching turn1's own promise.
    await adapter.onCleanup("room-1")

    const turn2 = turn()
    await secondStartedPromise // turn2's establishment is now the one stored in the guard.

    rejectFirst(new Error("agent process died mid-establishment"))
    await expect(turn1).rejects.toThrow("agent process died mid-establishment")

    // While turn2 is still pending, a third turn must reuse it rather than
    // starting its own — the failure above must not have evicted it.
    const turn3 = turn()

    resolveSecond({ sessionId: "session-second" })
    await turn2
    await turn3

    expect(newSession).toHaveBeenCalledTimes(2)
  })

  it("never lets two concurrent turns for one room interleave their chunk collection (ACR-001)", async () => {
    // Regression guard: before per-room turn serialization, `onMessage` ran
    // `resetChunks → prompt → flushChunks` with no lock at all. A second
    // turn for the same room, entering while the first was still mid-prompt,
    // could `resetChunks` the shared session buffer out from under the first
    // turn's still-in-progress collection — losing its output entirely (or,
    // as here, replaying the second turn's own output a second time).
    let clientHandle: { sessionUpdate: (params: Record<string, unknown>) => Promise<void> } | null = null
    let releaseFirstPrompt: () => void = () => undefined
    const firstPromptGate = new Promise<void>((resolve) => { releaseFirstPrompt = resolve })
    let firstPromptStarted: () => void = () => undefined
    const firstPromptStartedPromise = new Promise<void>((resolve) => { firstPromptStarted = resolve })
    let promptCount = 0

    const prompt = vi.fn(async (params: { sessionId: string }) => {
      const isFirst = promptCount === 0
      promptCount += 1
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: isFirst ? "first-response" : "second-response" },
        },
      })
      if (isFirst) {
        firstPromptStarted()
        await firstPromptGate
      }
      return { stopReason: "end_turn" }
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async (client) => {
        clientHandle = client as unknown as typeof clientHandle
        const controller = new AbortController()
        return {
          connection: {
            signal: controller.signal,
            closed: new Promise<void>(() => undefined),
            initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
            authenticate: vi.fn(async () => ({})),
            loadSession: vi.fn(),
            resumeSession: vi.fn(),
            newSession: vi.fn(async () => ({ sessionId: "session-1" })),
            prompt,
          } as never,
          stop: async () => controller.abort(),
        }
      },
    })

    await adapter.onStarted("Agent", "desc")
    const tools = new FakeTools()

    const turn1 = adapter.onMessage(
      makeMessage("first message", "room-1"),
      tools,
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )
    await firstPromptStartedPromise

    const turn2 = adapter.onMessage(
      makeMessage("second message", "room-1"),
      tools,
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    // Gives a regressed (unlocked) turn2 room to race ahead of turn1 before
    // it's released, without depending on any real clock.
    await new Promise((resolve) => setImmediate(resolve))
    releaseFirstPrompt()

    await turn1
    await turn2

    expect(tools.messages).toEqual(["first-response", "second-response"])
  })

  it("fails a session establishment instead of hanging forever, when the connection closes mid-establishment (ACR-002a)", async () => {
    // The installed ACP SDK's `sendRequest` never rejects a pending call when
    // its connection closes, so `newSession` here is built to hang forever —
    // exactly what a real dead subprocess looks like. Without racing it
    // against `connection.closed`, this turn would never settle at all.
    let markClosed: () => void = () => undefined
    const closed = new Promise<void>((resolve) => { markClosed = resolve })
    const newSession = vi.fn(() => new Promise<never>(() => undefined))

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => ({
        connection: {
          signal: new AbortController().signal,
          closed,
          initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
          authenticate: vi.fn(async () => ({})),
          loadSession: vi.fn(),
          resumeSession: vi.fn(),
          newSession,
          prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
        } as never,
        stop: async () => undefined,
      }),
    })

    await adapter.onStarted("Agent", "desc")
    const onMessage = adapter.onMessage(
      makeMessage("hi", "room-1"),
      new FakeTools(),
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )

    markClosed()
    await expect(onMessage).rejects.toThrow("ACP connection closed while a session operation was still in flight")
  })

  it("refuses to let a superseded establishment re-link a room that has already moved on to a fresher session (ACR-002b)", async () => {
    let resolveFirst: (value: { sessionId: string }) => void = () => undefined
    const firstGate = new Promise<{ sessionId: string }>((resolve) => { resolveFirst = resolve })
    let firstStarted: () => void = () => undefined
    const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve })

    const newSession = vi.fn()
      .mockImplementationOnce(async () => { firstStarted(); return firstGate })
      .mockImplementationOnce(async () => ({ sessionId: "session-fresh" }))
      .mockImplementation(async () => ({ sessionId: "session-should-not-happen" }))

    const promptedSessionIds: string[] = []
    const prompt = vi.fn(async (params: { sessionId: string }) => {
      promptedSessionIds.push(params.sessionId)
      return { stopReason: "end_turn" }
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => {
        const controller = new AbortController()
        return {
          connection: {
            signal: controller.signal,
            closed: new Promise<void>(() => undefined),
            initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
            authenticate: vi.fn(async () => ({})),
            loadSession: vi.fn(),
            resumeSession: vi.fn(),
            newSession,
            prompt,
          } as never,
          stop: async () => controller.abort(),
        }
      },
    })

    await adapter.onStarted("Agent", "desc")
    const turn = (): Promise<void> => adapter.onMessage(
      makeMessage("hi", "room-1"),
      new FakeTools(),
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )

    const turn1 = turn()
    await firstStartedPromise
    // The room moves on (torn down and re-entered) before turn1's
    // establishment ever resolves — this bumps the room's generation, so
    // turn1 no longer belongs to it.
    await adapter.onCleanup("room-1")

    const turn2 = turn()
    await turn2

    // turn1's establishment finally resolves, long after the room moved on —
    // it must be rejected, not silently re-link the room onto its session.
    resolveFirst({ sessionId: "session-stale" })
    await expect(turn1).rejects.toThrow(/superseded/)

    // A third turn must still find the room routed to the fresh session from
    // turn2, not to turn1's stale one and not establishing yet another.
    await turn()

    expect(newSession).toHaveBeenCalledTimes(2)
    expect(promptedSessionIds).toEqual(["session-fresh", "session-fresh"])
  })

  it("lets two rooms' processes issue the same session id, each room keeping its own (ACR-003)", async () => {
    const newSession = vi.fn(async () => ({ sessionId: "session-shared" }))
    let connections = 0
    const promptedSessionIds: string[] = []
    const prompt = vi.fn(async (params: { sessionId: string }) => {
      promptedSessionIds.push(params.sessionId)
      return { stopReason: "end_turn" }
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => {
        connections++
        const controller = new AbortController()
        return {
          connection: {
            signal: controller.signal,
            closed: new Promise<void>(() => undefined),
            initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
            authenticate: vi.fn(async () => ({})),
            loadSession: vi.fn(),
            resumeSession: vi.fn(),
            newSession,
            prompt,
          } as never,
          stop: async () => controller.abort(),
        }
      },
    })

    await adapter.onStarted("Agent", "desc")

    await adapter.onMessage(
      makeMessage("hi from room A", "room-a"),
      new FakeTools(),
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-a" },
    )

    await adapter.onMessage(
      makeMessage("hi from room B", "room-b"),
      new FakeTools(),
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-b" },
    )

    // Each id lives in its own room's process, so neither prompt ran on the
    // other room's session.
    expect(connections).toBe(2)
    expect(promptedSessionIds).toEqual(["session-shared", "session-shared"])
    await adapter.stop()
  })
});

describe("ACPClientAdapter MCP backend lifecycle", () => {
  it("stops a backend that finishes starting after stop()", async () => {
    // Holds the real `start` open until `stop()` has fully returned.
    const startHolds = new CallHolds<[]>()
    const heldStart = startHolds.hold(() => true)
    let boundPort: number | null = null
    const realStart = BandMcpServer.prototype.start
    const startSpy = vi.spyOn(BandMcpServer.prototype, "start").mockImplementation(async function (this: BandMcpServer) {
      await startHolds.pass()
      await realStart.call(this)
      boundPort = this.port
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { mcpCapabilities: { http: true } },
        loadSession: vi.fn(async () => ({})),
        newSession: vi.fn(async () => ({ sessionId: "session-1" })),
        prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
      }),
    })
    try {
      const turn = runAcpTurn(adapter).catch(() => undefined)
      await heldStart.sending

      await adapter.stop()
      heldStart.release()
      await turn

      expect(boundPort).toEqual(expect.any(Number))
      await expectMcpServerStopped(`http://127.0.0.1:${boundPort}`)
    } finally {
      startSpy.mockRestore()
      await adapter.stop()
    }
  })
})
