import { realpathSync } from "node:fs";
import path from "node:path";

import type { Client, SessionNotification } from "@agentclientprotocol/sdk";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  ACPClientAdapter,
  FAILURE_CODE_SESSION_CONFIG,
  type ACPClientAdapterOptions,
} from "../../src/adapters/acp";
import { BandACPClient } from "../../src/adapters/acp/client";
import { MCP_SERVER_NAME, NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { createDeferred } from "../../src/core/deferred";
import { DeliveryFailedError } from "../../src/core/deliveryFailedError";
import { ValidationError } from "../../src/core/errors";
import { BandMcpServer } from "../../src/mcp/server";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { CallHolds } from "../support/utils/callHolds";
import { expectTurnFailed, failureEvents, findFailureEvent, MISSING_REPLY, reportedFailures } from "../support/utils/failures";
import { SHORT_TURN_TIMEOUT_MS } from "../support/utils/hangingRequests";
import { makeLoggerSpy } from "../support/utils/loggerSpy";
import { expectMcpServerStopped } from "../support/utils/mcpServerStopped";
import { makeMessage } from "../support/utils/messages";
import { roomWorkspacePath, tmpRoot } from "../support/utils/tempWorkspace";
import { describeDeliveryContract } from "../support/contracts/deliveryContract";
import { CLOSING_TEXT, TOOL_REPLY, describeTurnOutcomeContract, turnInput, type TurnScript, NO_REPLY_ARGS, TOOL_REPLY_ARGS, ACT_TOOL, ACT_ARGS } from "../support/contracts/turnOutcomeContract";

function requireAcpClient(client: BandACPClient | null): BandACPClient {
  if (!client) {
    throw new Error("ACP connection factory did not receive a client")
  }
  return client
}

async function send(adapter: ACPClientAdapter, roomId = "room-1", history: Record<string, string> = {}): Promise<void> {
  await adapter.onStarted("Agent", "desc")
  await adapter.onMessage(
    makeMessage("hi", roomId),
    new FakeTools(),
    { roomToSession: history },
    null,
    null,
    { isSessionBootstrap: true, roomId },
  )
}

// A replayed transcript leads the prompt: the history section carries
// `earlierLine` ahead of the live message.
function expectReplayedBefore(promptText: string | undefined, earlierLine: string, liveText: string): void {
  expect(promptText).toContain("[Conversation History]")
  expect(promptText).toContain(earlierLine)
  expect(promptText!.indexOf(earlierLine)).toBeLessThan(promptText!.indexOf(liveText))
}

// Shared by the `resolveSessionMode` and `resolveSessionModel` test
// harnesses below: the connection-mock shape every ACP session actually
// exposes (signal/closed/initialize/authenticate/loadSession/
// resumeSession/newSession/prompt), parameterized by whichever
// extra RPC spies (setSessionMode, setSessionConfigOption) the calling
// block needs.
function buildMockConnection(spies: {
  agentCapabilities?: Record<string, unknown>;
  loadSession: () => Promise<Record<string, unknown>>;
  newSession: () => Promise<Record<string, unknown>>;
  prompt: (params: { sessionId: string }) => Promise<{ stopReason: string }>;
  extraRpcSpies?: Record<string, unknown>;
}) {
  const controller = new AbortController()
  return {
    connection: {
      signal: controller.signal,
      closed: new Promise<void>(() => undefined),
      initialize: vi.fn(async () => ({
        protocolVersion: 1,
        agentCapabilities: spies.agentCapabilities ?? { loadSession: true },
      })),
      authenticate: vi.fn(async () => ({})),
      loadSession: spies.loadSession,
      resumeSession: vi.fn(),
      newSession: spies.newSession,
      prompt: spies.prompt,
      ...spies.extraRpcSpies,
    } as never,
    stop: async () => {
      controller.abort()
    },
  }
}

describe("ACPClientAdapter", () => {
  it("restores ACP sessions, auto-injects MCP, and fans out ACP updates", async () => {
    let clientHandle: {
      sessionUpdate: (params: Record<string, unknown>) => Promise<void>;
      requestPermission: (params: Record<string, unknown>) => Promise<unknown>;
    } | null = null

    const initialize = vi.fn(async () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: {
          http: true,
        },
      },
    }))
    const authenticate = vi.fn(async () => ({}))
    const loadSession = vi.fn(async () => ({}))
    const newSession = vi.fn(async () => ({
      sessionId: "session-new",
    }))
    const promptTexts: string[] = []
    const prompt = vi.fn(async (params: { sessionId: string; prompt: Array<{ text?: string }> }) => {
      promptTexts.push(params.prompt[0]?.text ?? "")

      const permission = await clientHandle?.requestPermission({
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "call-2",
          title: "Edit config",
        },
        options: [{
          kind: "allow_once",
          name: "Allow once",
          optionId: "allow",
        }],
      })

      expect(permission).toEqual({
        outcome: {
          outcome: "selected",
          optionId: "allow",
        },
      })

      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: {
            type: "text",
            text: "thinking",
          },
        },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Lookup weather",
          kind: "fetch",
          status: "in_progress",
          rawInput: { city: "Vancouver" },
        },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "completed",
          rawOutput: "sunny",
        },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "plan",
          entries: [{
            content: "Check the weather",
            priority: "medium",
            status: "in_progress",
          }],
        },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "hello back",
          },
        },
      })

      return {
        stopReason: "end_turn",
      }
    })

    const root = tmpRoot()
    const adapter = new ACPClientAdapter({
      cwd: root,
      command: ["acp-agent"],
      authMethod: "api_key",
      connectionFactory: async (client) => {
        clientHandle = client as typeof clientHandle
        const controller = new AbortController()
        return {
          connection: {
            signal: controller.signal,
            closed: new Promise<void>(() => undefined),
            initialize,
            authenticate,
            loadSession,
            resumeSession: vi.fn(),
            newSession,
            prompt,
          } as never,
          stop: async () => {
            controller.abort()
          },
        }
      },
    })

    await adapter.onStarted("Parity Agent", "ACP parity test")

    const restoredTools = new FakeTools()
    await adapter.onMessage(
      makeMessage("continue existing", "room-restored"),
      restoredTools,
      {
        roomToSession: {
          "room-restored": "session-restored",
        },
      },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-restored" },
    )

    expect(initialize).toHaveBeenCalledTimes(1)
    expect(authenticate).toHaveBeenCalledWith({ methodId: "api_key" })
    expect(loadSession).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "session-restored",
      cwd: roomWorkspacePath(root, "room-restored"),
      mcpServers: expect.arrayContaining([
        expect.objectContaining({
          type: "http",
          name: "band",
          headers: [
            expect.objectContaining({
              name: "Authorization",
              value: expect.stringMatching(/^Bearer [0-9a-f]{64}$/),
            }),
          ],
        }),
      ]),
    }))
    expect(newSession).not.toHaveBeenCalled()
    expect(promptTexts[0]).not.toContain("[System Context]")
    expect(restoredTools.messages).toEqual(["hello back"])
    expect(restoredTools.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageType: "tool_call", content: "Permission requested: Edit config" }),
      expect.objectContaining({ messageType: "thought", content: "thinking" }),
      expect.objectContaining({ messageType: "tool_call", content: "Lookup weather" }),
      expect.objectContaining({ messageType: "tool_result", content: "sunny" }),
      expect.objectContaining({ messageType: "task", content: "Check the weather" }),
      expect.objectContaining({
        messageType: "task",
        metadata: expect.objectContaining({
          acp_client_session_id: "session-restored",
          acp_client_room_id: "room-restored",
        }),
      }),
    ]))

    const newRoomTools = new FakeTools()
    await adapter.onMessage(
      makeMessage("start fresh", "room-new"),
      newRoomTools,
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-new" },
    )
    await adapter.onMessage(
      makeMessage("follow up", "room-new"),
      newRoomTools,
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-new" },
    )

    expect(newSession).toHaveBeenCalledTimes(1)
    expect(promptTexts[1]).toContain("[System Context]")
    expect(promptTexts[2]).not.toContain("[System Context]")
  })

  it("runs restored and fresh sessions in the folder workspaceForRoom names for each room", async () => {
    const loadSessionCalls: Array<{ cwd?: string }> = []
    const newSessionCalls: Array<{ cwd?: string }> = []
    const factoryCwds: Array<string | undefined> = []
    const root = tmpRoot()
    const adapter = new ACPClientAdapter({
      command: ["acp-agent"],
      enableMcpTools: false,
      workspaceForRoom: (roomId) => path.join(root, "custom", roomId),
      connectionFactory: async (_client, options) => {
        factoryCwds.push(options.cwd)
        return buildMockConnection({
          agentCapabilities: { loadSession: true },
          loadSession: vi.fn(async (params?: { cwd?: string }) => {
            loadSessionCalls.push(params ?? {})
            return {}
          }),
          newSession: vi.fn(async (params?: { cwd?: string }) => {
            newSessionCalls.push(params ?? {})
            return { sessionId: "session-fresh" }
          }),
          prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
        })
      },
    })

    await adapter.onStarted("Agent", "desc")
    await adapter.onMessage(
      makeMessage("continue", "room-restore"),
      new FakeTools(),
      { roomToSession: { "room-restore": "session-restore" } },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-restore" },
    )
    await adapter.onMessage(
      makeMessage("start", "room-fresh"),
      new FakeTools(),
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-fresh" },
    )

    const restoreDir = path.join(realpathSync(root), "custom", "room-restore")
    const freshDir = path.join(realpathSync(root), "custom", "room-fresh")
    expect(loadSessionCalls[0]?.cwd).toBe(restoreDir)
    expect(newSessionCalls[0]?.cwd).toBe(freshDir)
    expect(factoryCwds).toEqual([restoreDir, freshDir])
    await adapter.stop()
  })

  it("puts each room in its own folder under cwd when workspaceForRoom is unset", async () => {
    const newSessionCalls: Array<{ cwd?: string }> = []
    const root = tmpRoot()
    const adapter = new ACPClientAdapter({
      command: ["acp-agent"],
      enableMcpTools: false,
      cwd: root,
      connectionFactory: async () => buildMockConnection({
        loadSession: vi.fn(),
        newSession: vi.fn(async (params?: { cwd?: string }) => {
          newSessionCalls.push(params ?? {})
          return { sessionId: "session-fresh" }
        }),
        prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
      }),
    })

    await adapter.onStarted("Agent", "desc")
    await adapter.onMessage(makeMessage("start", "room-a"), new FakeTools(), { roomToSession: {} }, null, null, { isSessionBootstrap: true, roomId: "room-a" })
    await adapter.onMessage(makeMessage("start", "room-b"), new FakeTools(), { roomToSession: {} }, null, null, { isSessionBootstrap: true, roomId: "room-b" })

    expect(newSessionCalls.map((call) => call.cwd)).toEqual([
      roomWorkspacePath(root, "room-a"),
      roomWorkspacePath(root, "room-b"),
    ])
    await adapter.stop()
  })

  it("rejects cwd together with workspaceForRoom when built", () => {
    expect(() => new ACPClientAdapter({
      command: ["acp-agent"],
      cwd: tmpRoot(),
      workspaceForRoom: (roomId) => `/workspaces/${roomId}`,
    })).toThrow("either cwd or workspaceForRoom")
  })

  it("rejects requireSessionMode without resolveSessionMode when built, since no mode could ever be selected", () => {
    const build = () => new ACPClientAdapter({ command: ["acp-agent"], requireSessionMode: true })
    expect(build).toThrow(ValidationError)
    expect(build).toThrow(/requireSessionMode.*resolveSessionMode/)
  })

  it.each([
    ["session/load", { loadSession: true }, "room-restore"],
    ["session/resume", { sessionCapabilities: { resume: {} } }, "room-restore"],
    ["session/new", { loadSession: true }, "room-fresh"],
  ] as const)("sends sessionMeta as _meta on %s", async (method, agentCapabilities, roomId) => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const record = (rpc: string) => vi.fn(async (params?: Record<string, unknown>) => {
      calls.push({ method: rpc, params: params ?? {} })
      return rpc === "session/new" ? { sessionId: "session-fresh" } : {}
    })
    const sessionMeta = { claudeCode: { options: { model: "opus", extraArgs: { verbose: null } } } }
    const adapter = new ACPClientAdapter({
      command: ["acp-agent"],
      enableMcpTools: false,
      cwd: tmpRoot(),
      sessionMeta,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities,
        loadSession: record("session/load"),
        newSession: record("session/new"),
        prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
        extraRpcSpies: { resumeSession: record("session/resume") },
      }),
    })

    await send(adapter, roomId, { "room-restore": "session-restore" })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe(method)
    expect(calls[0]?.params._meta).toEqual(sessionMeta)
    await adapter.stop()
  })

  it("sends no _meta when sessionMeta is unset", async () => {
    const newSession = vi.fn(async (_params?: Record<string, unknown>) => ({ sessionId: "session-fresh" }))
    const adapter = new ACPClientAdapter({
      command: ["acp-agent"],
      enableMcpTools: false,
      cwd: tmpRoot(),
      connectionFactory: async () => buildMockConnection({
        loadSession: vi.fn(),
        newSession,
        prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
      }),
    })

    await send(adapter, "room-fresh")

    expect(newSession.mock.calls[0]?.[0]).not.toHaveProperty("_meta")
    await adapter.stop()
  })

  it("seeds a replacement session's first prompt with replayed room history after a resume miss, excluding the trigger message", async () => {
    const loadSession = vi.fn(async () => {
      throw new Error("agent forgot this session")
    })
    let created = 0
    const newSession = vi.fn(async () => ({ sessionId: `session-fresh-${++created}` }))
    const promptTexts: string[] = []
    const prompt = vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
      promptTexts.push(params.prompt?.[0]?.text ?? "")
      return { stopReason: "end_turn" }
    })
    const logger = makeLoggerSpy()

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      logger,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession,
        newSession,
        prompt,
      }),
    })

    await adapter.onStarted("Agent", "desc")
    await adapter.onMessage(
      makeMessage("what's next?", "room-1"),
      new FakeTools(),
      {
        roomToSession: { "room-1": "session-lost" },
        replayMessages: [
          { id: "earlier-1", line: "[Alice]: please refactor the auth module" },
          { id: "earlier-2", line: "[Agent]: sure, starting now" },
          // The trigger message itself, already present in a mid-run
          // `getRawHistory()` snapshot — must be excluded from the replay,
          // not just left for the live section to also carry.
          { id: "msg-1", line: "[User]: what's next?" },
        ],
      },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )

    expect(loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-lost" }))
    expect(newSession).toHaveBeenCalledTimes(1)

    const promptText = promptTexts[0] ?? ""
    expect(promptText).toContain("[Conversation History]")
    expect(promptText).toContain("[Alice]: please refactor the auth module")
    expect(promptText).toContain("[Agent]: sure, starting now")
    // The trigger line was excluded — its formatted replay form never
    // appears, even though its raw content ("what's next?") does, once,
    // as the live message itself.
    expect(promptText).not.toContain("[User]: what's next?")

    const historyIdx = promptText.indexOf("[Conversation History]")
    const systemIdx = promptText.indexOf("[System Context]")
    expect(systemIdx).toBeGreaterThanOrEqual(0)
    expect(systemIdx).toBeLessThan(historyIdx)
    expect(promptText).toContain("already handled")
    expect(promptText).toContain("do not act on requests")
    const markerMatch = promptText.match(/\[New Message [0-9a-f]{8}\]/)
    expect(markerMatch).not.toBeNull()
    const marker = markerMatch![0]
    // The header sentence names the marker. The boundary is a later line of
    // its own, and the live message is the text immediately after it.
    expect(promptText.indexOf(marker)).toBeLessThan(promptText.lastIndexOf(marker))
    expect(promptText.slice(promptText.lastIndexOf(marker))).toBe(`${marker}\nwhat's next?`)
    expect(logger.warn).toHaveBeenCalledWith("acp_client.session_restore_failed", expect.objectContaining({ sessionId: "session-lost" }))
    expect(logger.warn).toHaveBeenCalledWith("acp_client.replay_armed", expect.objectContaining({ roomId: "room-1", previousSessionId: "session-lost" }))
    expect(logger.warn).toHaveBeenCalledWith("acp_client.replay_seed", expect.objectContaining({ roomId: "room-1", lineCount: 2 }))

    await adapter.onMessage(
      { ...makeMessage("and after that?", "room-1"), id: "msg-2" },
      new FakeTools(),
      {
        roomToSession: { "room-1": "session-fresh-1" },
        replayMessages: [
          { id: "earlier-1", line: "[Alice]: please refactor the auth module" },
          { id: "msg-2", line: "[User]: and after that?" },
        ],
      },
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    expect(promptTexts[1]).not.toContain("[Conversation History]")
    expect(promptTexts[1]).not.toContain("[New Message")
    expect(promptTexts[1]).toContain("and after that?")
  })

  it("does not let a stale turn's belated completion retire a newer turn's replay debt after onCleanup resets the room's lock", async () => {
    const loadSession = vi.fn(async () => {
      throw new Error("agent forgot this session")
    })
    let created = 0
    const newSession = vi.fn(async () => ({ sessionId: `session-fresh-${++created}` }))
    const promptTexts: string[] = []
    const pendingPrompts: Array<(stopReason: string) => void> = []
    const prompt = vi.fn((params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
      promptTexts.push(params.prompt?.[0]?.text ?? "")
      return new Promise<{ stopReason: string }>((resolve) => {
        pendingPrompts.push((stopReason) => resolve({ stopReason }))
      })
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession,
        newSession,
        prompt,
      }),
    })
    await adapter.onStarted("Agent", "desc")

    // T1: a resume miss arms room-1's replay debt and seeds session-fresh-1,
    // then hangs waiting on its prompt to be accepted.
    const t1 = adapter.onMessage(
      makeMessage("t1 trigger", "room-1"),
      new FakeTools(),
      { roomToSession: { "room-1": "session-lost-1" }, replayMessages: [] },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )
    await vi.waitFor(() => expect(pendingPrompts).toHaveLength(1))

    // A bounded teardown (e.g. `agent.stop`/`resetRoomSession` timing out
    // without awaiting T1) resets the room's turn lock while T1 is still
    // in flight, letting a new message start T2 concurrently instead of
    // queuing behind T1.
    await adapter.onCleanup("room-1")

    // T2: its own resume miss re-arms the same room-keyed debt, seeded with
    // T2's own history, then its prompt is rejected (not accepted).
    const t2 = adapter.onMessage(
      makeMessage("t2 trigger", "room-1"),
      new FakeTools(),
      {
        roomToSession: { "room-1": "session-lost-2" },
        replayMessages: [{ id: "t2-earlier", line: "[Alice]: T2's own preserved context" }],
      },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )
    await vi.waitFor(() => expect(pendingPrompts).toHaveLength(2))
    pendingPrompts[1]("cancelled")
    await expect(t2).rejects.toThrow("cancelled")

    // T1's prompt is now accepted, well after T2 re-armed the debt for its
    // own (different) session.
    pendingPrompts[0]("end_turn")
    await t1

    // T3 reuses T2's still-active session. If T1's belated completion had
    // wrongly retired T2's debt, T3 would fall back to its own (here,
    // deliberately impoverished) history instead of T2's preserved one.
    const t3 = adapter.onMessage(
      makeMessage("t3 trigger", "room-1"),
      new FakeTools(),
      { roomToSession: { "room-1": "session-fresh-2" }, replayMessages: [] },
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    await vi.waitFor(() => expect(pendingPrompts).toHaveLength(3))
    pendingPrompts[2]("end_turn")
    await t3

    expect(newSession).toHaveBeenCalledTimes(2)
    expect(promptTexts[2]).toContain("T2's own preserved context")
  })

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
    send(adapter).catch(() => undefined)
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    await adapter.stop()

    // `send` restarts the adapter; the room's next turn must run, not queue behind the first.
    await send(adapter)
  })

  it("never seeds a replay when the session restores successfully, even though replay history is available", async () => {
    const loadSession = vi.fn(async () => ({}))
    const newSession = vi.fn()
    const promptTexts: string[] = []
    const prompt = vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
      promptTexts.push(params.prompt?.[0]?.text ?? "")
      return { stopReason: "end_turn" }
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession,
        newSession,
        prompt,
      }),
    })

    await adapter.onStarted("Agent", "desc")
    await adapter.onMessage(
      makeMessage("what's next?", "room-1"),
      new FakeTools(),
      {
        roomToSession: { "room-1": "session-live" },
        replayMessages: [{ id: "earlier-1", line: "[Alice]: please refactor the auth module" }],
      },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )

    expect(newSession).not.toHaveBeenCalled()
    const promptText = promptTexts[0] ?? ""
    expect(promptText).not.toContain("[Conversation History]")
    expect(promptText).not.toContain("[New Message")
  })

  it("does not replay history on a room's first session, or when a resume miss has no earlier lines", async () => {
    const cases: Array<{ name: string; roomToSession: Record<string, string>; replayMessages?: Array<{ id: string; line: string }>; loadFails: boolean }> = [
      {
        name: "first session",
        roomToSession: {},
        replayMessages: [{ id: "earlier-1", line: "[Alice]: please refactor the auth module" }],
        loadFails: false,
      },
      {
        name: "resume miss, trigger only",
        roomToSession: { "room-1": "session-lost" },
        replayMessages: [{ id: "msg-1", line: "[User]: what's next?" }],
        loadFails: true,
      },
      {
        name: "resume miss, replay omitted",
        roomToSession: { "room-1": "session-lost" },
        loadFails: true,
      },
    ]

    for (const [index, entry] of cases.entries()) {
      const loadSession = vi.fn(async () => {
        if (entry.loadFails) {
          throw new Error("agent forgot this session")
        }
        return {}
      })
      const promptTexts: string[] = []
      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        enableMcpTools: false,
        connectionFactory: async () => buildMockConnection({
          agentCapabilities: { loadSession: true },
          loadSession,
          newSession: vi.fn(async () => ({ sessionId: `session-${index}` })),
          prompt: vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
            promptTexts.push(params.prompt?.[0]?.text ?? "")
            return { stopReason: "end_turn" }
          }),
        }),
      })
      await adapter.onStarted("Agent", "desc")
      await adapter.onMessage(
        makeMessage("what's next?", "room-1"),
        new FakeTools(),
        { roomToSession: entry.roomToSession, replayMessages: entry.replayMessages },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-1" },
      )
      const promptText = promptTexts[0] ?? ""
      expect(promptText, entry.name).not.toContain("[Conversation History]")
      expect(promptText, entry.name).not.toContain("[New Message")
      await adapter.stop()
    }
  })

  it("keeps the replay for the first prompt a replacement session actually accepts", async () => {
    const loadSession = vi.fn(async () => {
      throw new Error("agent forgot this session")
    })
    const newSession = vi.fn(async () => ({ sessionId: "session-fresh-1" }))
    const promptTexts: string[] = []
    let calls = 0
    const prompt = vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
      calls += 1
      promptTexts.push(params.prompt?.[0]?.text ?? "")
      if (calls === 1) {
        throw { code: -32603, message: "prompt rejected" }
      }
      return { stopReason: "end_turn" }
    })
    const history = {
      roomToSession: { "room-1": "session-lost" },
      replayMessages: [
        { id: "earlier-1", line: "[Alice]: please refactor the auth module" },
        { id: "earlier-2", line: "[Agent]: sure, starting now" },
      ],
    }
    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession,
        newSession,
        prompt,
      }),
    })
    await adapter.onStarted("Agent", "desc")
    await expect(adapter.onMessage(makeMessage("what's next?", "room-1"), new FakeTools(), history, null, null, { isSessionBootstrap: true, roomId: "room-1" })).rejects.toThrow("prompt rejected")
    await adapter.onMessage(
      { ...makeMessage("try again", "room-1"), id: "msg-2" },
      new FakeTools(),
      history,
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    // The rejected session is dropped, and its replacement still owes the replay.
    expect(newSession).toHaveBeenCalledTimes(2)
    expect(promptTexts[1]).toContain("[System Context]")
    expect(promptTexts[1]).toContain("[Conversation History]")
    expect(promptTexts[1]).toContain("[Alice]: please refactor the auth module")
  })

  it("seeds the session that replaces one abandoned before its replay prompt was accepted", async () => {
    const replayMessages = [
      { id: "earlier-1", line: "[Alice]: please refactor the auth module" },
      { id: "earlier-2", line: "[Agent]: sure, starting now" },
    ]
    const catalog = [{
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "opus",
      options: [
        { value: "opus", name: "Opus" },
        { value: "sonnet", name: "Sonnet" },
      ],
    }]

    const loadSession = vi.fn(async () => {
      throw new Error("agent forgot this session")
    })
    let created = 0
    const newSession = vi.fn(async () => ({
      sessionId: `session-fresh-${++created}`,
      configOptions: catalog,
    }))
    let configCalls = 0
    const setSessionConfigOption = vi.fn(async () => {
      configCalls += 1
      if (configCalls === 1) {
        throw new Error("config rejected")
      }
      return { configOptions: catalog.map((option) => ({ ...option, currentValue: "sonnet" })) }
    })
    const promptTexts: string[] = []
    const prompt = vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
      promptTexts.push(params.prompt?.[0]?.text ?? "")
      return { stopReason: "end_turn" }
    })
    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      resolveSessionConfig: async () => ({ model: "sonnet" }),
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession,
        newSession,
        prompt,
        extraRpcSpies: { setSessionConfigOption },
      }),
    })
    await adapter.onStarted("Agent", "desc")
    await expect(adapter.onMessage(
      makeMessage("what's next?", "room-1"),
      new FakeTools(),
      { roomToSession: { "room-1": "session-lost" }, replayMessages },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )).rejects.toThrow("config rejected")
    await adapter.onMessage(
      { ...makeMessage("try again", "room-1"), id: "msg-2" },
      new FakeTools(),
      { roomToSession: {}, replayMessages },
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    expect(newSession).toHaveBeenCalledTimes(2)
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(promptTexts[0] ?? "").toContain("[Conversation History]")
    expect(promptTexts[0] ?? "").toContain("[Alice]: please refactor the auth module")
    await adapter.stop()

    let timedOutCreated = 0
    const timedOutNewSession = vi.fn(async () => ({ sessionId: `session-timeout-${++timedOutCreated}` }))
    const timedOutTexts: string[] = []
    let timedOutCalls = 0
    const timedOutPrompt = vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
      timedOutCalls += 1
      timedOutTexts.push(params.prompt?.[0]?.text ?? "")
      if (timedOutCalls === 1) {
        return new Promise<{ stopReason: string }>(() => undefined)
      }
      return { stopReason: "end_turn" }
    })
    const timedOut = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      turnTimeoutMs: 30,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession: vi.fn(async () => {
          throw new Error("agent forgot this session")
        }),
        newSession: timedOutNewSession,
        prompt: timedOutPrompt,
      }),
    })
    await timedOut.onStarted("Agent", "desc")
    await expect(timedOut.onMessage(
      makeMessage("what's next?", "room-1"),
      new FakeTools(),
      { roomToSession: { "room-1": "session-lost" }, replayMessages },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )).rejects.toThrow("ACP turn timed out")
    await timedOut.onMessage(
      { ...makeMessage("try again", "room-1"), id: "msg-2" },
      new FakeTools(),
      { roomToSession: {}, replayMessages },
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    expect(timedOutNewSession).toHaveBeenCalledTimes(2)
    expect(timedOutTexts[1]).toContain("[Conversation History]")
    expect(timedOutTexts[1]).toContain("[Alice]: please refactor the auth module")
  })

  it("replays the bootstrap turn's own history when a second message arrives mid-restore", async () => {
    let releaseLoad: (error: Error) => void = () => undefined
    let markLoadEntered: () => void = () => undefined
    const loadEntered = new Promise<void>((resolve) => {
      markLoadEntered = resolve
    })
    const loadSession = vi.fn(() => {
      markLoadEntered()
      return new Promise<Record<string, unknown>>((_resolve, reject) => {
        releaseLoad = reject
      })
    })
    const promptTexts: string[] = []
    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession,
        newSession: vi.fn(async () => ({ sessionId: "session-fresh-1" })),
        prompt: vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
          promptTexts.push(params.prompt?.[0]?.text ?? "")
          return { stopReason: "end_turn" }
        }),
      }),
    })
    await adapter.onStarted("Agent", "desc")
    const first = adapter.onMessage(
      { ...makeMessage("bootstrap please", "room-1"), id: "msg-boot" },
      new FakeTools(),
      {
        roomToSession: { "room-1": "session-lost" },
        replayMessages: [
          { id: "old-1", line: "[Alice]: hydrated older line" },
          { id: "msg-boot", line: "[User]: bootstrap please" },
        ],
      },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )
    await loadEntered
    const second = adapter.onMessage(
      { ...makeMessage("second live text", "room-1"), id: "msg-2" },
      new FakeTools(),
      {
        roomToSession: {},
        replayMessages: [{ id: "msg-2", line: "[Bob]: second live text" }],
      },
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    await Promise.resolve()
    releaseLoad(new Error("agent forgot this session"))
    await first
    await second
    expect(promptTexts[0] ?? "").toContain("[Alice]: hydrated older line")
    expect(promptTexts[0] ?? "").not.toContain("[Bob]: second live text")
    expect(promptTexts[1] ?? "").toContain("second live text")
    expect(promptTexts[1] ?? "").not.toContain("[Conversation History]")
  })

  it("still replays after a rejected seeding prompt, on a fresh session instead of restoring the rejected one", async () => {
    let closeFirst: () => void = () => undefined
    let connections = 0
    let loads = 0
    const loadSession = vi.fn(async () => {
      loads += 1
      if (loads === 1) {
        throw new Error("agent forgot this session")
      }
      return {}
    })
    let created = 0
    const promptTexts: string[] = []
    let prompts = 0
    const replayMessages = [
      { id: "earlier-1", line: "[Alice]: please refactor the auth module" },
    ]
    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => {
        connections += 1
        const controller = new AbortController()
        let resolveClosed: () => void = () => undefined
        const closed = new Promise<void>((resolve) => {
          resolveClosed = resolve
        })
        if (connections === 1) {
          closeFirst = resolveClosed
        }
        return {
          connection: {
            signal: controller.signal,
            closed,
            initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } })),
            authenticate: vi.fn(async () => ({})),
            loadSession,
            resumeSession: vi.fn(),
            newSession: vi.fn(async () => ({ sessionId: `session-fresh-${++created}` })),
            prompt: vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
              prompts += 1
              promptTexts.push(params.prompt?.[0]?.text ?? "")
              if (prompts === 1) {
                throw new Error("prompt rejected")
              }
              return { stopReason: "end_turn" }
            }),
          } as never,
          stop: async () => controller.abort(),
        }
      },
    })
    await adapter.onStarted("Agent", "desc")
    await expect(adapter.onMessage(
      makeMessage("what's next?", "room-1"),
      new FakeTools(),
      { roomToSession: { "room-1": "session-lost" }, replayMessages },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )).rejects.toThrow("prompt rejected")
    closeFirst()
    await adapter.onMessage(
      { ...makeMessage("try again", "room-1"), id: "msg-2" },
      new FakeTools(),
      { roomToSession: {}, replayMessages },
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    expect(loads).toBe(1)
    expect(created).toBe(2)
    expect(promptTexts[1] ?? "").toContain("[Conversation History]")
    expect(promptTexts[1] ?? "").toContain("[Alice]: please refactor the auth module")
  })

  it("keeps the replay when a seeding prompt resolves as cancelled", async () => {
    const promptTexts: string[] = []
    let calls = 0
    const history = {
      roomToSession: { "room-1": "session-lost" },
      replayMessages: [{ id: "earlier-1", line: "[Alice]: please refactor the auth module" }],
    }
    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession: vi.fn(async () => {
          throw new Error("agent forgot this session")
        }),
        newSession: vi.fn(async () => ({ sessionId: "session-fresh-1" })),
        prompt: vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
          calls += 1
          promptTexts.push(params.prompt?.[0]?.text ?? "")
          return { stopReason: calls === 1 ? "cancelled" : "end_turn" }
        }),
      }),
    })
    await adapter.onStarted("Agent", "desc")
    await expect(adapter.onMessage(
      makeMessage("what's next?", "room-1"),
      new FakeTools(),
      history,
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )).rejects.toThrow("cancelled")
    await adapter.onMessage(
      { ...makeMessage("try again", "room-1"), id: "msg-2" },
      new FakeTools(),
      history,
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    expect(promptTexts[1]).toContain("[Conversation History]")
    expect(promptTexts[1]).toContain("[Alice]: please refactor the auth module")
  })

  it("keeps the hydrated transcript after a cancelled seed when the next turn's history is only local", async () => {
    const promptTexts: string[] = []
    let calls = 0
    const hydrated = {
      roomToSession: { "room-1": "session-lost" },
      replayMessages: [{ id: "earlier-1", line: "[Alice]: please refactor the auth module" }],
    }
    const localOnly = {
      roomToSession: { "room-1": "session-fresh-1" },
      replayMessages: [{ id: "msg-2", line: "[User]: try again" }],
    }
    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async () => buildMockConnection({
        agentCapabilities: { loadSession: true },
        loadSession: vi.fn(async () => {
          throw new Error("agent forgot this session")
        }),
        newSession: vi.fn(async () => ({ sessionId: "session-fresh-1" })),
        prompt: vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
          calls += 1
          promptTexts.push(params.prompt?.[0]?.text ?? "")
          return { stopReason: calls === 1 ? "cancelled" : "end_turn" }
        }),
      }),
    })
    await adapter.onStarted("Agent", "desc")
    await expect(adapter.onMessage(
      makeMessage("what's next?", "room-1"),
      new FakeTools(),
      hydrated,
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-1" },
    )).rejects.toThrow("cancelled")
    await adapter.onMessage(
      { ...makeMessage("try again", "room-1"), id: "msg-2" },
      new FakeTools(),
      localOnly,
      null,
      null,
      { isSessionBootstrap: false, roomId: "room-1" },
    )
    expect(promptTexts[1]).toContain("[Alice]: please refactor the auth module")
  })

  it("releasing one prompt does not drop a later prompt that reused the session id", async () => {
    const client = new BandACPClient(
      "room-1",
      async () => ({ outcome: { outcome: "cancelled" } }),
      {
        extensionHandler: {
          async extNotification() {
            return [{ chunkType: "plan", content: "kept", metadata: {}, streamed: false }]
          },
        },
      },
    )
    client.beginSession("s-a")
    const first = client.enterPromptSession("s-a")
    const second = client.enterPromptSession("s-a")
    first.release()
    await client.extNotification("vendor/meta", {})
    expect(client.getCollectedChunks("s-a").map((chunk) => chunk.content)).toEqual(["kept"])
    second.release()
  })

  it("coalesces adjacent streamed text chunks; leaves each tool_call_update frame its own event with its own reported status", async () => {
    let clientHandle: BandACPClient | null = null

    const prompt = vi.fn(async (params: { sessionId: string }) => {
      // Two text deltas in a row — the shape a streaming agent actually sends
      // for one reply, one delta per token or phrase.
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " world" } },
      })

      // A tool call reporting two frames sharing one tool_call_id: a failed
      // terminal frame, then a later frame that omits `status` entirely (a
      // legal ACP partial patch). `tool_result` isn't a streamed chunk type,
      // so each frame always pushes its own entry — the second's status can
      // never end up attached to the first's, unlike two adjacent text/
      // thought deltas.
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "failed",
          rawOutput: "boom",
        },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          rawOutput: "cleanup finished",
        },
      })

      // Text resumes after the tool call — a separate run, not merged with
      // the one before the tool_call_update boundary.
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All" } },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " done" } },
      })

      return { stopReason: "end_turn" }
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      connectionFactory: async (client) => {
        clientHandle = client as BandACPClient
        const controller = new AbortController()
        return {
          connection: {
            signal: controller.signal,
            closed: new Promise<void>(() => undefined),
            initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
            authenticate: vi.fn(async () => ({})),
            loadSession: vi.fn(),
            resumeSession: vi.fn(),
            newSession: vi.fn(async () => ({ sessionId: "session-coalesce" })),
            prompt,
          } as never,
          stop: async () => {
            controller.abort()
          },
        }
      },
    })

    await adapter.onStarted("Coalescing Agent", "ACP chunk coalescing test")

    const tools = new FakeTools()
    await adapter.onMessage(
      makeMessage("go", "room-coalesce"),
      tools,
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-coalesce" },
    )

    // Four streamed text deltas collapse into two runs, relayed as one answer;
    // the two tool_call_update frames stay two separate events.
    expect(tools.messages).toEqual(["Hello world\n\nAll done"])

    const toolResultEvents = tools.events.filter((event) => event.messageType === "tool_result")
    expect(toolResultEvents).toEqual([
      expect.objectContaining({
        content: "boom",
        metadata: expect.objectContaining({ tool_call_id: "call-1", status: "failed" }),
      }),
      expect.objectContaining({
        content: "cleanup finished",
        metadata: { tool_call_id: "call-1" },
      }),
    ])

    await adapter.onCleanup("room-coalesce")
    const client = requireAcpClient(clientHandle)
    await client.sessionUpdate({
      sessionId: "session-coalesce",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late output" } },
    })
    expect(client.getCollectedChunks("session-coalesce")).toEqual([])
  })

  it("coalesces a text run across an interleaved thought run, since a thought is not an action boundary", async () => {
    let clientHandle: {
      sessionUpdate: (params: Record<string, unknown>) => Promise<void>;
    } | null = null

    const prompt = vi.fn(async (params: { sessionId: string }) => {
      // Claude/Codex both stream visible reasoning interleaved with the
      // reply itself: text → thought → thought → text. The thought run
      // merges on its own (already posted separately as a "thought" event),
      // and — this is the regression this test guards — it must not fragment
      // the text run around it: both text deltas belong to one reply and
      // must still post as a single room message.
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me check that. " } },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " it over" } },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Here's the answer." } },
      })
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
            newSession: vi.fn(async () => ({ sessionId: "session-thought" })),
            prompt,
          } as never,
          stop: async () => {
            controller.abort()
          },
        }
      },
    })

    await adapter.onStarted("Thought Agent", "ACP thought coalescing test")

    const tools = new FakeTools()
    await adapter.onMessage(
      makeMessage("go", "room-thought"),
      tools,
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-thought" },
    )

    const thoughtEvents = tools.events.filter((event) => event.messageType === "thought")
    expect(thoughtEvents).toEqual([expect.objectContaining({ content: "Thinking it over" })])
    expect(tools.messages).toEqual(["Let me check that. Here's the answer."])
  })

  it("a non-streamed chunk closes every open streamed run, not just the one sharing its chunkType", async () => {
    const client = new BandACPClient("room-1", async () => ({ outcome: { outcome: "cancelled" } }))
    client.beginSession("session-x")

    // Both a text run and a thought run are open when the tool call lands —
    // it must close both, so the text/thought that follow start fresh runs
    // instead of silently gluing onto content from before the tool call.
    await client.sessionUpdate({
      sessionId: "session-x",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before" } },
    })
    await client.sessionUpdate({
      sessionId: "session-x",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking before" } },
    })
    await client.sessionUpdate({
      sessionId: "session-x",
      update: { sessionUpdate: "tool_call", toolCallId: "call-1", title: "search", rawInput: {} },
    })
    await client.sessionUpdate({
      sessionId: "session-x",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "After" } },
    })
    await client.sessionUpdate({
      sessionId: "session-x",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking after" } },
    })

    const chunks = client.getCollectedChunks("session-x")
    expect(chunks.map((chunk) => ({ chunkType: chunk.chunkType, content: chunk.content }))).toEqual([
      { chunkType: "text", content: "Before" },
      { chunkType: "thought", content: "Thinking before" },
      { chunkType: "tool_call", content: "search" },
      { chunkType: "text", content: "After" },
      { chunkType: "thought", content: "Thinking after" },
    ])
  })

  it("does not merge a streamed text chunk with an adjacent extension chunk sharing the same chunkType", async () => {
    const client = new BandACPClient(
      "room-1",
      async () => ({ outcome: { outcome: "cancelled" } }),
      {
        extensionHandler: {
          extNotification: async () => [{
            chunkType: "text",
            content: "[Task completed] done",
            metadata: {},
            streamed: false,
          }],
        },
      },
    )
    client.beginSession("session-x")

    await client.sessionUpdate({
      sessionId: "session-x",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Building your report" } },
    })
    await client.extNotification("vendor/task", { sessionId: "session-x", result: "done" })

    expect(client.getCollectedChunks("session-x").map((chunk) => chunk.content)).toEqual([
      "Building your report",
      "[Task completed] done",
    ])
  })

  it("does not merge an extension chunk with a streamed text chunk that follows it", async () => {
    const client = new BandACPClient(
      "room-1",
      async () => ({ outcome: { outcome: "cancelled" } }),
      {
        extensionHandler: {
          extNotification: async () => [{
            chunkType: "text",
            content: "[Task completed] done",
            metadata: {},
            streamed: false,
          }],
        },
      },
    )
    client.beginSession("session-x")

    await client.extNotification("vendor/task", { sessionId: "session-x", result: "done" })
    await client.sessionUpdate({
      sessionId: "session-x",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Starting the next step" } },
    })

    expect(client.getCollectedChunks("session-x").map((chunk) => chunk.content)).toEqual([
      "[Task completed] done",
      "Starting the next step",
    ])
  })

  it("routes extension chunks to their owning session without merging them into a streamed run", async () => {
    const extension = vi.fn(async (_method: string, _params: Record<string, unknown>, context: { sessionId: string | null }) => {
      expect(context).toEqual({ roomId: "room-1", sessionId: "session-x" })
      return [{
        chunkType: "plan" as const,
        content: "- [x] Read the file\n- [ ] Write the fix",
        metadata: {},
        streamed: false,
      }]
    })
    const client = new BandACPClient(
      "room-1",
      async () => ({ outcome: { outcome: "cancelled" } }),
      { extensionHandler: { extNotification: extension } },
    )
    client.beginSession("session-x")

    await client.sessionUpdate({
      sessionId: "session-x",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on it" } },
    })
    await client.extNotification("vendor/update_todos", {
      sessionId: "session-x",
      todos: [
        { content: "Read the file", completed: true },
        { content: "Write the fix", completed: false },
      ],
    })

    const chunks = client.getCollectedChunks("session-x")
    expect(chunks.map((chunk) => chunk.chunkType)).toEqual(["text", "plan"])
    expect(chunks[1].content).toBe("- [x] Read the file\n- [ ] Write the fix")
  })

  it("keeps vendor extensions inert unless an extension handler is configured", async () => {
    const client = new BandACPClient("room-1", async () => ({ outcome: { outcome: "cancelled" } }))

    await client.extNotification("vendor/update_todos", { sessionId: "session-x", todos: [{ content: "ignored" }] })

    expect(client.getCollectedChunks("session-x")).toEqual([])
  })

  it("routes extension methods with their session context and preserves the no-op fallback", async () => {
    const method = vi.fn(async (_name: string, _params: Record<string, unknown>, context: { sessionId: string | null }) => {
      expect(context).toEqual({ roomId: "room-1", sessionId: "session-x" })
      return { outcome: { type: "handled" } }
    })
    const client = new BandACPClient(
      "room-1",
      async () => ({ outcome: { outcome: "cancelled" } }),
      { extensionHandler: { extMethod: method } },
    )

    await expect(client.extMethod("vendor/decision", { session_id: "session-x" })).resolves.toEqual({
      outcome: { type: "handled" },
    })
    await expect(new BandACPClient("room-1", async () => ({ outcome: { outcome: "cancelled" } }))
      .extMethod("vendor/decision", {})).resolves.toEqual({})
  })

  describe("extension call attribution", () => {
    const PLAN = { chunkType: "plan" as const, content: "- [ ] step", metadata: {}, streamed: false }

    function attributingClient() {
      const contexts: unknown[] = []
      const client = new BandACPClient("room-1", async () => ({ outcome: { outcome: "cancelled" } }), {
        extensionHandler: {
          extMethod: async (_method, _params, context) => {
            contexts.push(context)
            return { handled: true }
          },
          extNotification: async (_method, _params, context) => {
            contexts.push(context)
            return [PLAN]
          },
        },
      })
      return { client, contexts }
    }

    it("gives a sessionless call the one prompt in flight, and its room", async () => {
      const { client, contexts } = attributingClient()
      client.beginSession("s-a")
      const prompt = client.enterPromptSession("s-a")

      await client.extMethod("vendor/ask", {})
      await client.extNotification("vendor/todos", {})
      prompt.release()

      expect(contexts).toEqual([{ roomId: "room-1", sessionId: "s-a" }, { roomId: "room-1", sessionId: "s-a" }])
      expect(client.getCollectedChunks("s-a").map((chunk) => chunk.content)).toEqual([PLAN.content])
    })

    it.each([
      { case: "no prompt is in flight", inFlight: [] },
      { case: "two prompts are in flight", inFlight: ["s-a", "s-b"] },
    ])("attributes a sessionless call to no session when $case, and drops its chunks", async ({ inFlight }) => {
      const { client, contexts } = attributingClient()
      client.beginSession("s-a")
      client.beginSession("s-b")
      for (const sessionId of inFlight) {
        client.enterPromptSession(sessionId)
      }

      await client.extMethod("vendor/ask", {})
      await client.extNotification("vendor/todos", {})

      expect(contexts).toEqual([{ roomId: "room-1", sessionId: null }, { roomId: "room-1", sessionId: null }])
      expect(client.getCollectedChunks()).toEqual([])
    })

    it("forwards nothing once retired", async () => {
      const { client, contexts } = attributingClient()
      client.beginSession("s-a")
      client.retire()

      await expect(client.extMethod("vendor/ask", { sessionId: "s-a" })).resolves.toEqual({})
      await client.extNotification("vendor/todos", { sessionId: "s-a" })
      await client.sessionUpdate({ sessionId: "s-a", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } } })

      expect(contexts).toEqual([])
      expect(client.getCollectedChunks("s-a")).toEqual([])
    })
  })

  it("BandACPClient.getCollectedChunks() with no sessionId coalesces each session independently, not across sessions", async () => {
    const client = new BandACPClient("room-1", async () => ({ outcome: { outcome: "cancelled" } }))
    client.beginSession("session-a")
    client.beginSession("session-b")

    await client.sessionUpdate({
      sessionId: "session-a",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A1" } },
    })
    await client.sessionUpdate({
      sessionId: "session-a",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A2" } },
    })
    await client.sessionUpdate({
      sessionId: "session-b",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B1" } },
    })

    expect(client.getCollectedChunks().map((chunk) => chunk.content)).toEqual(["A1A2", "B1"])
  })

  it("completes the turn without posting a blank event, when a tool update carries no output", async () => {
    let clientHandle: {
      sessionUpdate: (params: Record<string, unknown>) => Promise<void>;
      requestPermission: (params: Record<string, unknown>) => Promise<unknown>;
    } | null = null

    const initialize = vi.fn(async () => ({
      protocolVersion: 1,
      agentCapabilities: {
        mcpCapabilities: { http: true },
      },
    }))
    const newSession = vi.fn(async () => ({ sessionId: "session-blank-update" }))
    const prompt = vi.fn(async (params: { sessionId: string }) => {
      // A status-only update: no rawOutput and no content, the shape a tool
      // that reports completion without a result produces.
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "completed",
        },
      })
      await clientHandle?.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "done" },
        },
      })
      return { stopReason: "end_turn" }
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      connectionFactory: async (client) => {
        clientHandle = client as typeof clientHandle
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
            prompt,
          } as never,
          stop: async () => {
            controller.abort()
          },
        }
      },
    })

    await adapter.onStarted("Blank Update Agent", "ACP blank chunk test")

    const tools = new FakeTools()
    const sendEventSpy = vi.spyOn(tools, "sendEvent")

    await adapter.onMessage(
      makeMessage("run the tool", "room-blank-update"),
      tools,
      { roomToSession: {} },
      null,
      null,
      { isSessionBootstrap: true, roomId: "room-blank-update" },
    )

    // The blank status update must never even reach sendEvent — not just be
    // dropped once it gets there.
    expect(sendEventSpy.mock.calls.some(([content]) => content.trim().length === 0)).toBe(false)
    expect(tools.events.some((event) => event.messageType === "tool_result")).toBe(false)
    expect(tools.messages).toEqual(["done"])
    expect(tools.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ messageType: "task", content: "ACP client session" }),
    ]))
  })

  it("carries a room-context update to the agent, on a warm turn as well as a bootstrap one", async () => {
    const promptTexts: string[] = []
    const prompt = vi.fn(async (params: { sessionId: string; prompt: Array<{ text?: string }> }) => {
      promptTexts.push(params.prompt[0]?.text ?? "")
      return { stopReason: "end_turn" }
    })

    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      connectionFactory: async () => {
        const controller = new AbortController()
        return {
          connection: {
            signal: controller.signal,
            closed: new Promise<void>(() => undefined),
            initialize: vi.fn(async () => ({
              protocolVersion: 1,
              agentCapabilities: { mcpCapabilities: { http: true } },
            })),
            authenticate: vi.fn(async () => ({})),
            loadSession: vi.fn(),
            resumeSession: vi.fn(),
            newSession: vi.fn(async () => ({ sessionId: "session-room-context" })),
            prompt,
          } as never,
          stop: async () => {
            controller.abort()
          },
        }
      },
    })

    await adapter.onStarted("Room Context Agent", "ACP room context test")

    await adapter.onMessage(
      makeMessage("hello", "room-context"),
      new FakeTools(),
      { roomToSession: {} },
      "Alice joined the room.",
      null,
      { isSessionBootstrap: true, roomId: "room-context" },
    )
    await adapter.onMessage(
      makeMessage("still here?", "room-context"),
      new FakeTools(),
      { roomToSession: {} },
      "Bob joined the room.",
      null,
      { isSessionBootstrap: false, roomId: "room-context" },
    )

    expect(promptTexts[0]).toContain("[System]: Alice joined the room.")
    expect(promptTexts[1]).toContain("[System]: Bob joined the room.")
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

  it("selects only a mode advertised by the connected ACP harness", async () => {
    const setSessionMode = vi.fn(async () => ({}))
    const resolveSessionMode = vi.fn(async () => "plan")
    const adapter = new ACPClientAdapter({
      cwd: tmpRoot(),
      command: ["acp-agent"],
      enableMcpTools: false,
      resolveSessionMode,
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
            newSession: vi.fn(async () => ({
              sessionId: "session-modes",
              modes: {
                currentModeId: "ask",
                availableModes: [
                  { id: "ask", name: "Ask" },
                  { id: "plan", name: "Plan", description: "Plan before editing" },
                ],
              },
            })),
            setSessionMode,
            prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
          } as never,
          stop: async () => controller.abort(),
        }
      },
    })

    await adapter.onStarted("Agent", "desc")
    await adapter.onMessage(makeMessage("hi", "room-modes"), new FakeTools(), { roomToSession: {} }, null, null, {
      isSessionBootstrap: true,
      roomId: "room-modes",
    })

    expect(resolveSessionMode).toHaveBeenCalledWith({
      roomId: "room-modes",
      sessionId: "session-modes",
      currentModeId: "ask",
      modes: [
        { id: "ask", name: "Ask" },
        { id: "plan", name: "Plan", description: "Plan before editing" },
      ],
    }, expect.any(AbortSignal))
    expect(setSessionMode).toHaveBeenCalledWith({ sessionId: "session-modes", modeId: "plan" })
  })

  describe("resolvePermission (manual approval)", () => {
    // One allow-kind and one reject-kind option — the shape every case below
    // needs to distinguish "denied" from "cancelled" and to pick a specific id.
    const ASK_OPTIONS = [
      { kind: "allow_once", name: "Allow once", optionId: "allow" },
      { kind: "reject_once", name: "Deny", optionId: "deny" },
    ]

    const CANCELLED = { outcome: { outcome: "cancelled" } }
    const UNROUTABLE_WARNING = "cancelling a permission request that maps to no live room"

    type Ask = (sessionId: string, toolCallId?: string) => Promise<unknown>
    type Modes = { currentModeId: string; availableModes: Array<{ id: string; name: string }> }

    function isPermissionEvent(event: { metadata?: Record<string, unknown> }): boolean {
      return event.metadata?.permission_request === true
    }

    // Lets a `closed.finally` handler (and any microtask chain behind it) run
    // before the next assertion, without advancing any clock.
    function flush(): Promise<void> {
      return new Promise((resolve) => setImmediate(resolve))
    }

    // Shared harness: a scriptable subprocess whose `prompt` drives a real
    // `session/request_permission` round trip, plus the knobs the routing and
    // abandonment cases need — every spawned connection kept (a reconnect
    // exposes both generations) and closable on demand, a queue of session
    // ids, and a restore that can be made to fail.
    function buildHarness(input: {
      adapterOptions?: Partial<ACPClientAdapterOptions>;
      sessionIds?: string[];
      canRestore?: boolean;
      restoreFails?: boolean;
      modes?: Modes;
      onPrompt?: (turn: { sessionId: string; ask: Ask }) => Promise<void>;
    } = {}) {
      const sessionIds = [...(input.sessionIds ?? ["session-1"])]
      const connections: Array<{ ask: Ask; close: () => void }> = []
      let permissionResult: unknown

      const setSessionMode = vi.fn(async () => ({}))
      const newSession = vi.fn(async () => ({
        sessionId: sessionIds.shift() ?? "session-exhausted",
        ...(input.modes ? { modes: input.modes } : {}),
      }))
      const loadSession = vi.fn(async () => {
        if (input.restoreFails) {
          throw new Error("the agent no longer holds that session")
        }
        return input.modes ? { modes: input.modes } : {}
      })

      const onPrompt = input.onPrompt ?? (async ({ sessionId, ask }) => {
        permissionResult = await ask(sessionId)
      })
      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        // No real MCP backend needed for any permission scenario below —
        // disabling it keeps every case from spinning up a real HTTP server
        // (and its own housekeeping timers, which would otherwise pollute
        // `vi.getTimerCount()` assertions under fake timers).
        enableMcpTools: false,
        connectionFactory: async (client: Client) => {
          const controller = new AbortController()
          let markClosed: () => void = () => undefined
          const closed = new Promise<void>((resolve) => { markClosed = resolve })
          const close = (): void => {
            controller.abort()
            markClosed()
          }

          // Each room's process asks over its own connection, as a real agent does.
          const ask: Ask = (sessionId, toolCallId = "call-1") => (client as unknown as {
            requestPermission: (params: Record<string, unknown>) => Promise<unknown>;
          }).requestPermission({
            sessionId,
            toolCall: { toolCallId, title: "Edit file" },
            options: ASK_OPTIONS,
          })
          connections.push({ close, ask })
          const prompt = vi.fn(async (params: { sessionId: string }) => {
            await onPrompt({ sessionId: params.sessionId, ask })
            return { stopReason: "end_turn" }
          })

          return {
            connection: {
              signal: controller.signal,
              closed,
              initialize: vi.fn(async () => ({
                protocolVersion: 1,
                agentCapabilities: input.canRestore ? { loadSession: true } : {},
              })),
              authenticate: vi.fn(async () => ({})),
              loadSession,
              resumeSession: vi.fn(),
              newSession,
              setSessionMode,
              prompt,
            } as never,
            stop: async () => {
              close()
            },
          }
        },
        ...input.adapterOptions,
      } as never)

      return {
        adapter,
        connections,
        newSession,
        loadSession,
        setSessionMode,
        getPermissionResult: () => permissionResult,
        // Injects a request over the newest connection, the way a live agent
        // can at any moment — not only from inside a `prompt` call.
        ask: (sessionId: string, toolCallId?: string) =>
          connections[connections.length - 1].ask(sessionId, toolCallId),
      }
    }

    async function send(
      adapter: ACPClientAdapter,
      tools: FakeTools,
      roomId = "room-1",
      history: Record<string, string> = {},
    ): Promise<void> {
      await adapter.onStarted("Agent", "desc")
      await adapter.onMessage(
        makeMessage("hi", roomId),
        tools,
        { roomToSession: history },
        null,
        null,
        { isSessionBootstrap: true, roomId },
      )
    }

    it("(a) no resolvePermission ⇒ unchanged auto-allow", async () => {
      const { adapter, getPermissionResult } = buildHarness()
      await send(adapter, new FakeTools())
      expect(getPermissionResult()).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    })

    it("(b) resolvePermission resolving an allow-kind id is used", async () => {
      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: { resolvePermission: async () => "allow" },
      })
      await send(adapter, new FakeTools())
      expect(getPermissionResult()).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    })

    it("(c) resolvePermission that never resolves falls back to cancelled after permissionTimeoutMs", async () => {
      vi.useFakeTimers()
      try {
        // `resolveManually` registers its `setTimeout` synchronously, before
        // it ever invokes `resolvePermission` (which is deferred a
        // microtask via `Promise.resolve().then(...)`) — so waiting for
        // this signal guarantees the timer already exists before advancing
        // the fake clock. Without it, the timer can still be mid-registration
        // (several `await`s deep in `onStarted`/`onMessage`) when the clock
        // jumps, and gets scheduled to fire *after* the jump — hanging.
        let permissionRequested: () => void = () => undefined
        const requested = new Promise<void>((resolve) => { permissionRequested = resolve })
        const signals: AbortSignal[] = []

        const { adapter, getPermissionResult } = buildHarness({
          adapterOptions: {
            resolvePermission: async (_request, signal) => {
              signals.push(signal)
              permissionRequested()
              return new Promise<string | undefined>(() => undefined)
            },
            permissionTimeoutMs: 1_000,
          },
        })
        const onMessage = send(adapter, new FakeTools())
        await requested
        await vi.advanceTimersByTimeAsync(1_000)
        await onMessage
        expect(getPermissionResult()).toEqual(CANCELLED)
        expect(signals[0]?.reason).toBe("timeout")
      } finally {
        vi.useRealTimers()
      }
    })

    it("(d) resolvePermission rejecting falls back to cancelled and is logged, not thrown", async () => {
      const logger = makeLoggerSpy()
      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          resolvePermission: async () => {
            throw new Error("host UI call failed")
          },
          logger,
        },
      })
      await expect(send(adapter, new FakeTools())).resolves.toBeUndefined()
      expect(getPermissionResult()).toEqual({ outcome: { outcome: "cancelled" } })
      expect(logger.warn).toHaveBeenCalledWith(
        "resolvePermission threw; treating as no answer",
        expect.objectContaining({ error: expect.stringContaining("host UI call failed") }),
      )
    })

    it("(e) resolving before the timeout clears the pending timer", async () => {
      vi.useFakeTimers()
      try {
        const { adapter } = buildHarness({
          adapterOptions: {
            resolvePermission: async () => "allow",
            permissionTimeoutMs: 5_000,
          },
        })
        await send(adapter, new FakeTools())
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it("(f) resolvePermission resolving a reject-kind id is a real deny, not cancelled", async () => {
      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: { resolvePermission: async () => "deny" },
      })
      await send(adapter, new FakeTools())
      expect(getPermissionResult()).toEqual({ outcome: { outcome: "selected", optionId: "deny" } })
    })

    it("(g) an id absent from this request's own options falls back to cancelled, and warns", async () => {
      const logger = makeLoggerSpy()
      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: { resolvePermission: async () => "not-a-real-option", logger },
      })
      await send(adapter, new FakeTools())
      expect(getPermissionResult()).toEqual(CANCELLED)
      expect(logger.warn).toHaveBeenCalledWith(
        "resolvePermission chose an option this request does not offer",
        expect.objectContaining({ roomId: "room-1", chosenId: "not-a-real-option" }),
      )
    })

    it("(h) onCleanup(roomId) while a request for that room is pending resolves it cancelled immediately", async () => {
      let permissionRequested: () => void = () => undefined
      const requested = new Promise<void>((resolve) => { permissionRequested = resolve })
      const signals: AbortSignal[] = []

      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          resolvePermission: async (_request, signal) => {
            signals.push(signal)
            permissionRequested()
            return new Promise<string | undefined>(() => undefined) // hangs until cleanup cancels it
          },
          permissionTimeoutMs: 60_000,
        },
      })

      const onMessage = send(adapter, new FakeTools())
      await requested
      await adapter.onCleanup("room-1")
      // Leaving stops the room's process, which ends its turn as failed.
      await expectTurnFailed(onMessage)

      expect(getPermissionResult()).toEqual(CANCELLED)
      expect(signals[0]?.reason).toBe("room-closed")
    })

    it("(h) stop() with a pending request in any room resolves it cancelled immediately", async () => {
      let permissionRequested: () => void = () => undefined
      const requested = new Promise<void>((resolve) => { permissionRequested = resolve })
      const signals: AbortSignal[] = []

      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          resolvePermission: async (_request, signal) => {
            signals.push(signal)
            permissionRequested()
            return new Promise<string | undefined>(() => undefined)
          },
          permissionTimeoutMs: 60_000,
        },
      })

      const onMessage = send(adapter, new FakeTools())
      await requested
      await adapter.stop()
      await expectTurnFailed(onMessage)

      expect(getPermissionResult()).toEqual(CANCELLED)
      expect(signals[0]?.reason).toBe("adapter-stopped")
    })

    it("(i) resolvePermission resolving promptly to undefined (a dismissed popup) ⇒ cancelled, as no-answer not settled (ACR-005)", async () => {
      const signals: AbortSignal[] = []
      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          resolvePermission: async (_request, signal) => {
            signals.push(signal)
            return undefined
          },
        },
      })
      await send(adapter, new FakeTools())
      expect(getPermissionResult()).toEqual(CANCELLED)
      // This request ran its own course to a real (if unusable) outcome — it
      // was never externally torn down — so `settled` would misreport it as
      // "the consumer picked one of the offered options".
      expect(signals[0]?.reason).toBe("no-answer")
    })

    it("(x) a permission-requested event that fails to post forces cancellation, even when resolvePermission answers validly (ACR-005)", async () => {
      const logger = makeLoggerSpy()
      const signals: AbortSignal[] = []

      // Only the permission-requested event fails — everything else (the
      // final "ACP client session" event, any flushed chunks) must keep
      // working normally.
      class UnpostableRequestTools extends FakeTools {
        public override async sendEvent(
          content: string,
          messageType: string,
          metadata?: Record<string, unknown>,
        ): Promise<Record<string, unknown>> {
          if (metadata?.permission_request === true) {
            throw new Error("platform rejected the event")
          }
          return super.sendEvent(content, messageType, metadata)
        }
      }

      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          logger,
          resolvePermission: async (_request, signal) => {
            signals.push(signal)
            return "allow" // a real, valid answer — must still lose to the failed event.
          },
        },
      })

      await send(adapter, new UnpostableRequestTools())

      expect(getPermissionResult()).toEqual(CANCELLED)
      expect(signals[0]?.reason).toBe("no-answer")
      expect(logger.warn).toHaveBeenCalledWith(
        "failed to post the permission-requested event; cancelling the request",
        expect.objectContaining({ roomId: "room-1" }),
      )
    })

    it("(j) the permission-requested event fires before a slow resolver settles, with auto_allowed:false", async () => {
      let permissionRequested: () => void = () => undefined
      const requested = new Promise<void>((resolve) => { permissionRequested = resolve })
      let releasePermission: (value: string | undefined) => void = () => undefined
      const pending = new Promise<string | undefined>((resolve) => { releasePermission = resolve })

      const { adapter } = buildHarness({
        adapterOptions: {
          resolvePermission: async () => {
            permissionRequested()
            return pending
          },
        },
      })

      const tools = new FakeTools()
      const onMessage = send(adapter, tools)
      await requested

      expect(tools.events).toContainEqual(
        expect.objectContaining({
          messageType: "tool_call",
          content: "Permission requested: Edit file",
          metadata: expect.objectContaining({ auto_allowed: false }),
        }),
      )

      releasePermission("allow")
      await onMessage
    })

    it.each([0, -1, NaN])("(k) constructing with an invalid permissionTimeoutMs (%s) throws", (invalid) => {
      expect(() => new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        resolvePermission: async () => "allow",
        permissionTimeoutMs: invalid,
      })).toThrow(/permissionTimeoutMs must be a positive finite number/)
    })

    it("(l) resolvePermission throwing synchronously still falls back to cancelled, not an uncaught throw", async () => {
      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          resolvePermission: () => {
            throw new Error("sync boom")
          },
        },
      })
      await expect(send(adapter, new FakeTools())).resolves.toBeUndefined()
      expect(getPermissionResult()).toEqual(CANCELLED)
    })

    it("(m) onCleanup fired while the permission-requested event is still in flight still cancels promptly", async () => {
      // Regression guard for a real gap: the pending request used to be
      // tracked only once `resolveManually` itself ran, which is after
      // `tools.sendEvent(...)` resolves. A room torn down while that event
      // was still in flight found nothing to cancel and the request then
      // hung for the full timeout. `trackPending` now runs before
      // `sendEvent` is even called, so cancellation reaches it regardless
      // of when it lands relative to that call.
      let releaseSendEvent: () => void = () => undefined
      const sendEventGate = new Promise<void>((resolve) => { releaseSendEvent = resolve })
      let sendEventStarted: () => void = () => undefined
      const started = new Promise<void>((resolve) => { sendEventStarted = resolve })

      class DelayedTools extends FakeTools {
        public override async sendEvent(
          content: string,
          messageType: string,
          metadata?: Record<string, unknown>,
        ): Promise<Record<string, unknown>> {
          sendEventStarted()
          await sendEventGate
          return super.sendEvent(content, messageType, metadata)
        }
      }

      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          // Never actually invoked in this test — onCleanup below cancels the
          // request before resolveManually's race would ever call it — kept
          // async-and-hanging only so a regression (the old, buggy ordering)
          // fails by timing out rather than by a misleading assertion error.
          resolvePermission: async () => new Promise<string | undefined>(() => undefined),
          permissionTimeoutMs: 60_000,
        },
      })

      const onMessage = send(adapter, new DelayedTools())
      await started
      await adapter.onCleanup("room-1")
      releaseSendEvent()
      await expectTurnFailed(onMessage)

      expect(getPermissionResult()).toEqual(CANCELLED)
    })

    it("(n) an answered request reads as settled, not as abandoned", async () => {
      const signals: AbortSignal[] = []
      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          resolvePermission: async (_request, signal) => {
            signals.push(signal)
            return "allow"
          },
        },
      })

      await send(adapter, new FakeTools())

      expect(getPermissionResult()).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
      expect(signals[0]?.reason).toBe("settled")
    })

    it("(o) an answer arriving after the request was abandoned is discarded and warned about", async () => {
      const logger = makeLoggerSpy()
      let answer: (optionId: string) => void = () => undefined
      const answered = new Promise<string>((resolve) => { answer = resolve })
      let permissionRequested: () => void = () => undefined
      const requested = new Promise<void>((resolve) => { permissionRequested = resolve })

      const { adapter, getPermissionResult } = buildHarness({
        adapterOptions: {
          logger,
          resolvePermission: async () => {
            permissionRequested()
            return answered
          },
          permissionTimeoutMs: 60_000,
        },
      })

      const onMessage = send(adapter, new FakeTools())
      await requested
      await adapter.onCleanup("room-1")
      answer("allow")
      await expectTurnFailed(onMessage)
      await flush()

      expect(getPermissionResult()).toEqual(CANCELLED)
      expect(logger.warn).toHaveBeenCalledWith(
        "resolvePermission answered after the request was abandoned; discarding",
        expect.objectContaining({ roomId: "room-1", chosenId: "allow", reason: "room-closed" }),
      )
    })

    const ASK_MODES: Modes = {
      currentModeId: "auto",
      availableModes: [{ id: "auto", name: "auto" }, { id: "ask", name: "ask" }],
    }

    it("(p) routes a request that arrives before the turn's prompt, on a restored session", async () => {
      // The exact window the per-turn handler registration used to leave
      // open: the session already exists in the agent and the mode RPC is
      // still in flight, so a real `session/request_permission` can land
      // here. Injecting from inside `resolveSessionMode` reproduces that
      // moment without reaching into adapter internals.
      let injected: unknown
      let ask: Ask = async () => undefined

      const harness = buildHarness({
        canRestore: true,
        modes: ASK_MODES,
        adapterOptions: {
          resolvePermission: async () => "allow",
          resolveSessionMode: async ({ sessionId }) => {
            injected = await ask(sessionId)
            return "ask"
          },
        },
        onPrompt: async () => undefined,
      })
      ask = harness.ask

      await send(harness.adapter, new FakeTools(), "room-1", { "room-1": "session-restored" })

      expect(injected).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
      expect(harness.setSessionMode).toHaveBeenCalledWith({ sessionId: "session-restored", modeId: "ask" })
    })

    it("(q) cancels and warns about a request for a session it has never seen", async () => {
      const logger = makeLoggerSpy()
      const resolvePermission = vi.fn(async () => "allow")
      const harness = buildHarness({ adapterOptions: { logger, resolvePermission } })

      await send(harness.adapter, new FakeTools())
      resolvePermission.mockClear()

      expect(await harness.ask("session-nobody-knows")).toEqual(CANCELLED)
      expect(resolvePermission).not.toHaveBeenCalled()
      expect(logger.warn).toHaveBeenCalledWith(
        UNROUTABLE_WARNING,
        expect.objectContaining({ sessionId: "session-nobody-knows", sessionActive: false }),
      )
    })

    it("(r) refuses a request on a session whose connection dropped, without prompting anyone", async () => {
      const logger = makeLoggerSpy()
      const resolvePermission = vi.fn(async () => "allow")
      const harness = buildHarness({ adapterOptions: { logger, resolvePermission } })

      const tools = new FakeTools()
      await send(harness.adapter, tools)
      resolvePermission.mockClear()
      const eventsBefore = tools.events.length

      harness.connections[0].close()
      await flush()

      expect(await harness.ask("session-1")).toEqual(CANCELLED)
      expect(resolvePermission).not.toHaveBeenCalled()
      expect(tools.events).toHaveLength(eventsBefore)
      expect(logger.warn).toHaveBeenCalledWith(
        UNROUTABLE_WARNING,
        expect.objectContaining({ sessionId: "session-1", sessionActive: false }),
      )
    })

    it("(s) stops routing a room's previous session id once it has been replaced", async () => {
      const harness = buildHarness({
        sessionIds: ["session-1", "session-2"],
        adapterOptions: { resolvePermission: async () => "allow" },
      })

      const tools = new FakeTools()
      await send(harness.adapter, tools)
      harness.connections[0].close()
      await flush()
      await send(harness.adapter, tools)

      expect(harness.newSession).toHaveBeenCalledTimes(2)
      expect(await harness.ask("session-2")).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
      expect(await harness.ask("session-1")).toEqual(CANCELLED)
    })

    it("(t) gives each room its own tools and roomId, on its own connection", async () => {
      const seen: Array<{ roomId: string; sessionId: string }> = []
      const harness = buildHarness({
        sessionIds: ["session-a", "session-b"],
        adapterOptions: {
          resolvePermission: async (request) => {
            seen.push({ roomId: request.roomId, sessionId: request.sessionId })
            return "allow"
          },
        },
      })

      const roomA = new FakeTools()
      const roomB = new FakeTools()
      await send(harness.adapter, roomA, "room-a")
      await send(harness.adapter, roomB, "room-b")

      expect(harness.connections).toHaveLength(2)
      expect(seen).toEqual([
        { roomId: "room-a", sessionId: "session-a" },
        { roomId: "room-b", sessionId: "session-b" },
      ])
      expect(roomA.events.filter(isPermissionEvent)).toHaveLength(1)
      expect(roomB.events.filter(isPermissionEvent)).toHaveLength(1)
    })

    it("(u) restores only its own room's session from history that lists other rooms", async () => {
      const logger = makeLoggerSpy()
      const harness = buildHarness({
        canRestore: true,
        adapterOptions: { logger, resolvePermission: async () => "allow" },
      })

      const tools = new FakeTools()
      // Room 2 listed first, so picking any entry but this room's own fails.
      await send(harness.adapter, tools, "room-1", {
        "room-2": "room-2-session",
        "room-1": "room-1-session",
      })

      expect(harness.loadSession).toHaveBeenCalledTimes(1)
      expect(harness.loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "room-1-session" }))
      // Room 2's session belongs to room 2's own process, so this one cannot route it.
      expect(await harness.ask("room-2-session")).toEqual(CANCELLED)
      expect(await harness.ask("room-1-session")).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    })

    it("(v) establishes one session when a room's first two turns run concurrently", async () => {
      const harness = buildHarness({
        sessionIds: ["session-1", "session-2"],
        adapterOptions: { resolvePermission: async () => "allow" },
      })

      await harness.adapter.onStarted("Agent", "desc")
      const tools = new FakeTools()
      const turn = (): Promise<void> => harness.adapter.onMessage(
        makeMessage("hi", "room-1"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-1" },
      )
      await Promise.all([turn(), turn()])

      expect(harness.newSession).toHaveBeenCalledTimes(1)
      expect(await harness.ask("session-1")).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
    })

    it("(w) keeps two rooms answering their own permissions across approve, deny, a drop, and a reconnect", async () => {
      // Deliberately on real timers with a long permission timeout: nothing
      // here may depend on a clock advancing, so a request that stops being
      // answered promptly fails this test by exhausting the test timeout.
      const logger = makeLoggerSpy()
      const script = ["allow", "deny", "drop", "allow", "allow"]
      const resolvedRooms: string[] = []
      const outcomes: unknown[] = []
      const droppedSignals: AbortSignal[] = []
      let dropConnection: () => void = () => undefined
      let injectDuringModeSetup: (() => Promise<void>) | null = null
      let injectedOnLiveSession: unknown
      let injectedOnDeadSession: unknown

      const harness = buildHarness({
        sessionIds: ["session-a1", "session-b1", "session-a2"],
        canRestore: true,
        restoreFails: true,
        modes: ASK_MODES,
        adapterOptions: {
          logger,
          permissionTimeoutMs: 60_000,
          resolveSessionMode: async () => {
            const inject = injectDuringModeSetup
            injectDuringModeSetup = null
            await inject?.()
            return "ask"
          },
          resolvePermission: async (request, signal) => {
            resolvedRooms.push(request.roomId)
            const step = script.shift()
            if (step !== "drop") {
              return step
            }

            droppedSignals.push(signal)
            dropConnection()
            return new Promise<string | undefined>(() => undefined)
          },
        },
        onPrompt: async ({ sessionId, ask }) => {
          outcomes.push(await ask(sessionId))
        },
      })
      dropConnection = () => harness.connections[0].close()

      const roomA = new FakeTools()
      const roomB = new FakeTools()

      await send(harness.adapter, roomA, "room-a")
      await send(harness.adapter, roomB, "room-b")
      // The drop closes room A's connection under its prompt.
      await expectTurnFailed(send(harness.adapter, roomA, "room-a"))
      await flush()

      injectDuringModeSetup = async () => {
        injectedOnLiveSession = await harness.ask("session-a2")
        injectedOnDeadSession = await harness.ask("session-a1")
      }
      await send(harness.adapter, roomA, "room-a")

      expect(outcomes).toEqual([
        { outcome: { outcome: "selected", optionId: "allow" } },
        { outcome: { outcome: "selected", optionId: "deny" } },
        CANCELLED,
        { outcome: { outcome: "selected", optionId: "allow" } },
      ])
      expect(droppedSignals[0]?.reason).toBe("connection-lost")

      // The reconnect: restore is refused by the agent, so a fresh session
      // replaces the dead one and is configured before its first prompt.
      expect(harness.loadSession).toHaveBeenCalledTimes(1)
      expect(harness.newSession).toHaveBeenCalledTimes(3)
      expect(harness.setSessionMode).toHaveBeenCalledWith({ sessionId: "session-a2", modeId: "ask" })
      expect(injectedOnLiveSession).toEqual({ outcome: { outcome: "selected", optionId: "allow" } })
      expect(injectedOnDeadSession).toEqual(CANCELLED)
      expect(logger.warn).toHaveBeenCalledWith(
        UNROUTABLE_WARNING,
        expect.objectContaining({ sessionId: "session-a1" }),
      )

      // Isolation: every request was attributed to the room that owns its
      // session, and room B never saw one of room A's.
      expect(resolvedRooms).toEqual(["room-a", "room-b", "room-a", "room-a", "room-a"])
      expect(roomA.events.filter(isPermissionEvent)).toHaveLength(4)
      expect(roomB.events.filter(isPermissionEvent)).toHaveLength(1)
    })
  })

  describe("resolveSessionMode", () => {
    // Shared harness: a connection whose newSession/loadSession return a
    // given `modes` state, a `setSessionMode` spy, and (opt-in) a `prompt`
    // that raises one real permission request — the same request/response
    // shape a live Claude/Codex session actually sends, so the "mode gets
    // set, then a real ask/allow round trip happens" test below exercises
    // the real flow this feature exists for, not just the RPC call in
    // isolation.
    function buildHarness(input: {
      adapterOptions?: Partial<ACPClientAdapterOptions>;
      agentCapabilities?: Record<string, unknown>;
      newSessionModes?: { currentModeId: string; availableModes?: Array<{ id: string; name: string }> };
      loadSessionModes?: { currentModeId: string; availableModes?: Array<{ id: string; name: string }> };
      raisePermissionRequest?: boolean;
      prompt?: (params: { sessionId: string }, client: Client) => Promise<{ stopReason: string }>;
    } = {}) {
      let clientHandle: Client | undefined
      let permissionResult: unknown

      const setSessionMode = vi.fn(async () => ({}))
      let created = 0
      const newSession = vi.fn(async () => ({
        sessionId: `session-${++created}`,
        ...(input.newSessionModes ? { modes: input.newSessionModes } : {}),
      }))
      const loadSession = vi.fn(async () => ({
        ...(input.loadSessionModes ? { modes: input.loadSessionModes } : {}),
      }))
      const resumeSession = vi.fn()
      const closeRequested = createDeferred()
      const closeSession = vi.fn(async (_params: { sessionId: string }) => ({}))
      const promptTexts: string[] = []
      const prompt = vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
        promptTexts.push(params.prompt?.[0]?.text ?? "")
        if (input.prompt && clientHandle) {
          return input.prompt(params, clientHandle)
        }
        if (input.raisePermissionRequest) {
          permissionResult = await clientHandle?.requestPermission({
            sessionId: params.sessionId,
            toolCall: { toolCallId: "call-1", title: "Edit file" },
            options: [
              { kind: "allow_once", name: "Allow once", optionId: "allow" },
              { kind: "reject_once", name: "Deny", optionId: "deny" },
            ],
          })
        }
        return { stopReason: "end_turn" }
      })

      let spawns = 0
      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        enableMcpTools: false,
        connectionFactory: async (client: Client) => {
          spawns += 1
          clientHandle = client
          const controller = new AbortController()
          const closed = createDeferred()
          return {
            connection: {
              signal: controller.signal,
              closed: closed.promise,
              initialize: vi.fn(async () => ({
                protocolVersion: 1,
                agentCapabilities: input.agentCapabilities ?? { loadSession: true },
              })),
              authenticate: vi.fn(async () => ({})),
              loadSession,
              resumeSession,
              newSession,
              setSessionMode,
              closeSession: (params: { sessionId: string }) => {
                const response = closeSession(params)
                closeRequested.resolve()
                return Promise.race([
                  response,
                  closed.promise.then(() => { throw new Error("ACP connection closed") }),
                ])
              },
              prompt,
            } as never,
            stop: async () => {
              controller.abort()
              closed.resolve()
            },
          }
        },
        ...input.adapterOptions,
      } as never)

      return { adapter, setSessionMode, loadSession, newSession, closeSession, closeRequested: closeRequested.promise, prompt, promptTexts, spawns: () => spawns, getPermissionResult: () => permissionResult }
    }

    async function send(adapter: ACPClientAdapter, roomId = "room-1", history: Record<string, string> = {}): Promise<void> {
      await adapter.onStarted("Agent", "desc")
      await adapter.onMessage(
        makeMessage("hi", roomId),
        new FakeTools(),
        { roomToSession: history },
        null,
        null,
        { isSessionBootstrap: true, roomId },
      )
    }

    it.each(["allow", "deny"] as const)("switching into ask mode surfaces a real %s decision on the next tool call", async (pick) => {
      const { adapter, setSessionMode, getPermissionResult } = buildHarness({
        adapterOptions: { resolveSessionMode: async () => "default", resolvePermission: async () => pick },
        newSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }, { id: "default", name: "default" }] },
        raisePermissionRequest: true,
      })
      await send(adapter)
      expect(setSessionMode).toHaveBeenCalledWith({ sessionId: "session-1", modeId: "default" })
      expect(getPermissionResult()).toEqual({ outcome: { outcome: "selected", optionId: pick } })
    })

    it("does nothing when resolveSessionMode is unset, regardless of what the session advertises", async () => {
      const { adapter, setSessionMode } = buildHarness({
        newSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }, { id: "default", name: "default" }] },
      })
      await send(adapter)
      expect(setSessionMode).not.toHaveBeenCalled()
    })

    it("does nothing, and never calls the resolver, when the backend advertises no modes at all", async () => {
      const logger = makeLoggerSpy()
      const resolveSessionMode = vi.fn(async () => "default")
      const { adapter, setSessionMode } = buildHarness({
        adapterOptions: { resolveSessionMode, logger },
      })
      await send(adapter)
      expect(resolveSessionMode).not.toHaveBeenCalled()
      expect(setSessionMode).not.toHaveBeenCalled()
      // Not advertising modes at all is expected and silent; advertising
      // modes but missing the resolved one (below) is not.
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it("warns, but does not throw, when the resolved mode id isn't advertised", async () => {
      const logger = makeLoggerSpy()
      const { adapter, setSessionMode } = buildHarness({
        adapterOptions: { resolveSessionMode: async () => "default", logger },
        newSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }] },
      })
      await expect(send(adapter)).resolves.toBeUndefined()
      expect(setSessionMode).not.toHaveBeenCalled()
      expect(logger.warn).toHaveBeenCalledWith(
        "resolveSessionMode selected a mode id this session does not advertise",
        expect.objectContaining({ selectedModeId: "default" }),
      )
    })

    it("does not surface an unhandled rejection when the logger's own warn() is async and rejects", async () => {
      // `Logger.warn` is typed to return `void`, but TS's void-return
      // bivariance lets an `async` implementation satisfy it — safeWarn's
      // try/catch alone would only catch a synchronous throw, not this.
      // Deliberately a plain function, not `vi.fn()`: vitest's mock wrapper
      // attaches its own handler to track `mock.results`, which incidentally
      // marks the rejection "handled" and would hide a regression here.
      const unhandled: unknown[] = []
      const onUnhandledRejection = (reason: unknown): void => {
        unhandled.push(reason)
      }
      process.on("unhandledRejection", onUnhandledRejection)

      try {
        const logger = {
          ...makeLoggerSpy(),
          warn: async () => {
            throw new Error("logging sink is down")
          },
        }
        const { adapter } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "default", logger },
          newSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }] },
        })

        await expect(send(adapter)).resolves.toBeUndefined()
        // Give the rejected `warn()` promise a turn to surface as an
        // `unhandledRejection` if safeWarn didn't actually catch it.
        await new Promise((resolve) => setImmediate(resolve))

        expect(unhandled).toEqual([])
      } finally {
        process.off("unhandledRejection", onUnhandledRejection)
      }
    })

    it("is a no-op when the session is already in the resolved mode", async () => {
      const { adapter, setSessionMode } = buildHarness({
        adapterOptions: { resolveSessionMode: async () => "default" },
        newSessionModes: { currentModeId: "default", availableModes: [{ id: "default", name: "default" }] },
      })
      await send(adapter)
      expect(setSessionMode).not.toHaveBeenCalled()
    })

    describe("closing sessions after prompt failure", () => {
      function buildPromptHarness(close: boolean, adapterOptions?: Partial<ACPClientAdapterOptions>) {
        const harness = buildHarness({
          adapterOptions,
          agentCapabilities: close ? { sessionCapabilities: { close: {} } } : {},
          prompt: async ({ sessionId }, client) => {
            await client.sessionUpdate({
              sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply from ${sessionId}` } },
            })
            return { stopReason: "end_turn" }
          },
        })
        onTestFinished(() => harness.adapter.stop())
        return harness
      }

      function messageTurn(adapter: ACPClientAdapter, tools: FakeTools, attempt: number) {
        return adapter.onMessage(
          { ...makeMessage("hi"), id: `msg-${attempt}` },
          tools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: attempt === 1, roomId: "room-1" },
        )
      }

      async function expectRejectedPrompt(adapter: ACPClientAdapter, attempt = 1) {
        const tools = new FakeTools()
        await expectTurnFailed(messageTurn(adapter, tools, attempt))
        expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({ code: "-32603" })
      }

      async function expectReply(adapter: ACPClientAdapter, attempt: number, sessionId: string) {
        const tools = new FakeTools()
        await messageTurn(adapter, tools, attempt)
        expect(tools.messages).toEqual([expect.stringContaining(`Reply from ${sessionId}`)])
      }

      it.each([true, false])("closes a rejected first prompt's session only with close capability (%s)", async (close) => {
        const { adapter, prompt, closeSession, closeRequested, newSession } = buildPromptHarness(close)
        prompt.mockRejectedValueOnce({ code: -32603, message: "rejected" })
        await adapter.onStarted("Agent", "desc")

        await expectRejectedPrompt(adapter)
        if (close) {
          await closeRequested
          expect(closeSession).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-1" })
        }

        await expectReply(adapter, 2, "session-2")
        expect(newSession).toHaveBeenCalledTimes(2)
        expect(closeSession.mock.calls).toEqual(close ? [[{ sessionId: "session-1" }]] : [])
      })

      it("retires the connection without closing the session when the first prompt times out", async () => {
        vi.useFakeTimers()
        try {
          const { adapter, prompt, closeSession, spawns } = buildPromptHarness(true, { turnTimeoutMs: SHORT_TURN_TIMEOUT_MS })
          const promptRequested = createDeferred()
          prompt.mockImplementationOnce(() => {
            promptRequested.resolve()
            return new Promise(() => undefined)
          })
          await adapter.onStarted("Agent", "desc")

          const failed = expectTurnFailed(messageTurn(adapter, new FakeTools(), 1))
          await promptRequested.promise
          await vi.advanceTimersByTimeAsync(SHORT_TURN_TIMEOUT_MS)
          await failed

          await expectReply(adapter, 2, "session-2")
          expect(spawns()).toBe(2)
          expect(closeSession).not.toHaveBeenCalled()
        } finally {
          vi.useRealTimers()
        }
      })

      it("keeps the same session open when a later prompt is rejected", async () => {
        const { adapter, prompt, newSession, closeSession } = buildPromptHarness(true)
        await adapter.onStarted("Agent", "desc")

        await expectReply(adapter, 1, "session-1")
        prompt.mockRejectedValueOnce({ code: -32603, message: "rejected" })
        await expectRejectedPrompt(adapter, 2)
        await expectReply(adapter, 3, "session-1")

        expect(newSession).toHaveBeenCalledTimes(1)
        expect(closeSession).not.toHaveBeenCalled()
      })

      it("reports a rejected first prompt before a hung close times out and keeps the connection", async () => {
        vi.useFakeTimers()
        try {
          const logger = makeLoggerSpy()
          const { adapter, prompt, closeSession, closeRequested, spawns } = buildPromptHarness(true, { logger })
          prompt.mockRejectedValueOnce({ code: -32603, message: "rejected" })
          closeSession.mockImplementationOnce(() => new Promise(() => undefined))
          await adapter.onStarted("Agent", "desc")

          await expectRejectedPrompt(adapter)
          expect(closeSession).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-1" })
          await closeRequested
          expect(logger.warn).not.toHaveBeenCalledWith("acp_client.session_close_failed", expect.anything())
          await expectReply(adapter, 2, "session-2")

          await vi.advanceTimersToNextTimerAsync()
          expect(logger.warn).toHaveBeenCalledWith(
            "acp_client.session_close_failed",
            expect.objectContaining({ sessionId: "session-1", error: expect.stringContaining("did not respond within") }),
          )
          await expectReply(adapter, 3, "session-2")
          expect(spawns()).toBe(1)
        } finally {
          vi.useRealTimers()
        }
      })

      it("does not warn when stopping the adapter cuts a pending close short", async () => {
        const logger = makeLoggerSpy()
        const { adapter, prompt, closeSession, closeRequested } = buildPromptHarness(true, { logger })
        prompt.mockRejectedValueOnce({ code: -32603, message: "rejected" })
        closeSession.mockImplementationOnce(() => new Promise(() => undefined))
        await adapter.onStarted("Agent", "desc")

        await expectRejectedPrompt(adapter)
        expect(closeSession).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-1" })
        await closeRequested
        await adapter.stop()

        expect(logger.warn).not.toHaveBeenCalledWith("acp_client.session_close_failed", expect.anything())
      })
    })

    describe("with requireSessionMode", () => {
      const MODES = { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }, { id: "default", name: "default" }] }

      it("closes exactly once after a cancelled turn's mode switch is rejected", async () => {
        const switchRequested = createDeferred()
        const rejectSwitch = createDeferred()
        const lateFailure = createDeferred()
        const logger = makeLoggerSpy()
        logger.warn.mockImplementation((message: string) => {
          if (message === "acp_client.cancelled_turn_wait_failed") lateFailure.resolve()
        })
        const { adapter, setSessionMode, closeRequested, closeSession, prompt } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "default", requireSessionMode: true, logger },
          agentCapabilities: { sessionCapabilities: { close: {} } },
          newSessionModes: MODES,
        })
        onTestFinished(() => adapter.stop())
        setSessionMode.mockImplementationOnce(async () => {
          switchRequested.resolve()
          await rejectSwitch.promise
          throw { code: -32602, message: "Invalid params" }
        })

        const first = send(adapter)
        await switchRequested.promise
        expect(await adapter.cancelTurn("room-1")).toBe(true)
        await first
        expect(prompt).not.toHaveBeenCalled()
        rejectSwitch.resolve()
        await closeRequested
        await lateFailure.promise
        await send(adapter)

        expect(prompt.mock.calls.map(([params]) => params.sessionId)).toEqual(["session-2"])
        expect(closeSession).toHaveBeenCalledExactlyOnceWith({ sessionId: "session-1" })
      })

      async function failedTurn(adapter: ACPClientAdapter, roomToSession: Record<string, string> = {}) {
        const tools = new FakeTools()
        await adapter.onStarted("Agent", "desc")
        await expectTurnFailed(adapter.onMessage(
          makeMessage("hi", "room-1"),
          tools,
          { roomToSession },
          null,
          null,
          { isSessionBootstrap: true, roomId: "room-1" },
        ))
        return findFailureEvent(tools)?.metadata?.failure as { code?: string; detail?: Record<string, unknown> } | undefined
      }

      it("closes each session a required mode failed on, agent-side, so retries leave none behind", async () => {
        const { adapter, newSession, closeSession, prompt } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "plan", requireSessionMode: true },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
          newSessionModes: MODES,
        })

        for (let attempt = 0; attempt < 3; attempt++) {
          expect(await failedTurn(adapter)).toMatchObject({ code: FAILURE_CODE_SESSION_CONFIG })
        }

        expect(newSession).toHaveBeenCalledTimes(3)
        expect(closeSession).toHaveBeenCalledTimes(3)
        expect(closeSession.mock.calls.map(([params]) => params)).toEqual([
          { sessionId: "session-1" },
          { sessionId: "session-2" },
          { sessionId: "session-3" },
        ])
        expect(prompt).not.toHaveBeenCalled()
      })

      it("closes a restored session a required mode failed on", async () => {
        const { adapter, newSession, closeSession, prompt } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "plan", requireSessionMode: true },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
          loadSessionModes: MODES,
        })

        await failedTurn(adapter, { "room-1": "session-restored" })

        expect(newSession).not.toHaveBeenCalled()
        expect(closeSession).toHaveBeenCalledWith({ sessionId: "session-restored" })
        expect(prompt).not.toHaveBeenCalled()
      })

      it("replays the room's history into the session that replaces a restored one the agent returned without modes", async () => {
        const { adapter, loadSession, newSession, promptTexts } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "auto", requireSessionMode: true },
          newSessionModes: MODES,
        })
        const earlierLine = "[Alice]: please refactor the auth module"
        const roomToSession = { "room-1": "session-restored" }

        await adapter.onStarted("Agent", "desc")
        await expectTurnFailed(adapter.onMessage(
          makeMessage("hi", "room-1"),
          new FakeTools(),
          { roomToSession, replayMessages: [{ id: "earlier-1", line: earlierLine }] },
          null,
          null,
          { isSessionBootstrap: true, roomId: "room-1" },
        ))
        await adapter.onMessage(
          { ...makeMessage("try again", "room-1"), id: "msg-2" },
          new FakeTools(),
          { roomToSession, replayMessages: [{ id: "msg-2", line: "[User]: try again" }] },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-1" },
        )

        expect(loadSession).toHaveBeenCalledTimes(1)
        expect(newSession).toHaveBeenCalledTimes(1)
        expect(promptTexts).toHaveLength(1)
        expectReplayedBefore(promptTexts[0], earlierLine, "try again")
      })

      it("does not ask an agent that cannot close sessions to close one", async () => {
        const { adapter, closeSession } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "plan", requireSessionMode: true },
          newSessionModes: MODES,
        })

        expect(await failedTurn(adapter)).toMatchObject({ code: FAILURE_CODE_SESSION_CONFIG })
        expect(closeSession).not.toHaveBeenCalled()
      })

      it("reports the mode failure, not the close failure, when closing the session also fails", async () => {
        const logger = makeLoggerSpy()
        const { adapter, closeSession, prompt } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "plan", requireSessionMode: true, logger },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
          newSessionModes: MODES,
        })
        closeSession.mockRejectedValueOnce(new Error("close refused"))

        const failure = await failedTurn(adapter)

        expect(failure).toMatchObject({ code: FAILURE_CODE_SESSION_CONFIG })
        expect(failure?.detail).toMatchObject({ optionId: "mode", selectedValue: "plan" })
        expect(closeSession).toHaveBeenCalledTimes(1)
        expect(logger.warn).toHaveBeenCalledWith(
          "acp_client.session_close_failed",
          expect.objectContaining({ sessionId: "session-1", error: expect.stringContaining("close refused") }),
        )
        expect(prompt).not.toHaveBeenCalled()
      })

      it("applies the mode before the session's first prompt, and prompts only once the switch is done", async () => {
        let releaseSwitch: () => void = () => undefined
        let switchRequested: () => void = () => undefined
        const requested = new Promise<void>((resolve) => { switchRequested = resolve })
        const { adapter, setSessionMode, prompt } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "default", requireSessionMode: true },
          newSessionModes: MODES,
        })
        setSessionMode.mockImplementationOnce(() => {
          switchRequested()
          return new Promise((resolve) => { releaseSwitch = () => resolve({}) })
        })

        const sent = send(adapter)
        await requested
        expect(prompt).not.toHaveBeenCalled()
        releaseSwitch()
        await sent

        expect(setSessionMode).toHaveBeenCalledWith({ sessionId: "session-1", modeId: "default" })
        expect(prompt).toHaveBeenCalledTimes(1)
      })

      const failures: Array<[
        string,
        { currentModeId: string; availableModes: Array<{ id: string; name: string }> } | undefined,
        () => Promise<string | undefined>,
      ]> = [
        ["the agent offers no modes", undefined, async () => "default"],
        ["the agent offers an empty list", { currentModeId: "auto", availableModes: [] }, async () => "default"],
        ["the selected mode is not offered", MODES, async () => "plan"],
        ["no mode is selected", MODES, async () => undefined],
        ["the selection hook throws", MODES, async () => { throw new Error("policy service down") }],
      ]
      it.each(failures)("fails the turn, and never prompts, when %s", async (_case, newSessionModes, resolveSessionMode) => {
        const { adapter, setSessionMode, prompt } = buildHarness({
          adapterOptions: { resolveSessionMode, requireSessionMode: true },
          ...(newSessionModes === undefined ? {} : { newSessionModes }),
        })

        const failure = await failedTurn(adapter)

        expect(failure).toMatchObject({ code: FAILURE_CODE_SESSION_CONFIG })
        expect(failure?.detail).toMatchObject({ sessionId: "session-1", optionId: "mode" })
        expect(setSessionMode).not.toHaveBeenCalled()
        expect(prompt).not.toHaveBeenCalled()
      })

      it("fails the turn, and never prompts, when the agent refuses the switch; the session is closed and the process kept", async () => {
        const { adapter, setSessionMode, closeSession, prompt, spawns } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "default", requireSessionMode: true },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
          newSessionModes: MODES,
        })
        setSessionMode.mockRejectedValueOnce({ code: -32602, message: "Invalid params" })

        const failure = await failedTurn(adapter)

        expect(failure?.detail).toMatchObject({ optionId: "mode", selectedValue: "default" })
        expect(prompt).not.toHaveBeenCalled()
        expect(closeSession).toHaveBeenCalledWith({ sessionId: "session-1" })

        await send(adapter)
        expect(spawns()).toBe(1)
      })

      it("retires the process instead of closing the session when the mode switch fails at the transport", async () => {
        const { adapter, setSessionMode, closeSession, spawns } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "default", requireSessionMode: true },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
          newSessionModes: MODES,
        })
        setSessionMode.mockRejectedValueOnce(new Error("write EPIPE"))

        expect(await failedTurn(adapter)).toMatchObject({ code: FAILURE_CODE_SESSION_CONFIG })
        expect(closeSession).not.toHaveBeenCalled()

        await send(adapter)
        expect(spawns()).toBe(2)
      })

      it("reports the mode failure once, not a timeout, when the agent never answers the close", async () => {
        vi.useFakeTimers()
        try {
          let closeRequested: () => void = () => undefined
          const requested = new Promise<void>((resolve) => { closeRequested = resolve })
          const logger = makeLoggerSpy()
          const { adapter, closeSession } = buildHarness({
            adapterOptions: { resolveSessionMode: async () => "plan", requireSessionMode: true, logger },
            agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
            newSessionModes: MODES,
          })
          closeSession.mockImplementationOnce(() => {
            closeRequested()
            return new Promise(() => undefined)
          })

          const failing = failedTurn(adapter)
          await requested
          await vi.advanceTimersByTimeAsync(10_000)
          const failure = await failing

          expect(failure?.detail).toMatchObject({ optionId: "mode", selectedValue: "plan" })
          expect(logger.warn).toHaveBeenCalledWith(
            "acp_client.session_close_failed",
            expect.objectContaining({ sessionId: "session-1", error: expect.stringContaining("did not respond within") }),
          )
        } finally {
          vi.useRealTimers()
        }
      })

      it("is satisfied by a session already in the selected mode", async () => {
        const { adapter, setSessionMode, prompt } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "auto", requireSessionMode: true },
          newSessionModes: MODES,
        })
        await send(adapter)
        expect(setSessionMode).not.toHaveBeenCalled()
        expect(prompt).toHaveBeenCalledTimes(1)
      })
    })

    it("logs a warning and leaves the session usable when setSessionMode itself rejects", async () => {
      const logger = makeLoggerSpy()
      const { adapter, setSessionMode } = buildHarness({
        adapterOptions: { resolveSessionMode: async () => "default", logger },
        newSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }, { id: "default", name: "default" }] },
      })
      setSessionMode.mockRejectedValueOnce(new Error("agent rejected the mode switch"))

      await expect(send(adapter)).resolves.toBeUndefined()
      expect(logger.warn).toHaveBeenCalledWith(
        "failed to switch session into the selected mode",
        expect.objectContaining({ error: expect.stringContaining("agent rejected the mode switch") }),
      )
    })

    it("re-applies the resolved mode on a restored session, not just a freshly created one", async () => {
      const { adapter, setSessionMode, loadSession } = buildHarness({
        adapterOptions: { resolveSessionMode: async () => "default" },
        loadSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }, { id: "default", name: "default" }] },
      })
      await send(adapter, "room-restored", { "room-restored": "session-restored" })
      expect(loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-restored" }))
      expect(setSessionMode).toHaveBeenCalledWith({ sessionId: "session-restored", modeId: "default" })
    })

    // The ACP client does not runtime-validate an agent's JSON-RPC response
    // (see `dist/acp.js` — `newSession`/`loadSession`/`resumeSession`
    // just return the raw parsed result), so the two cases below model
    // non-conforming responses that `SessionModeState`'s type promises can't
    // happen but nothing actually prevents.
    it("does not throw when the agent's modes response omits availableModes", async () => {
      const { adapter, setSessionMode } = buildHarness({
        adapterOptions: { resolveSessionMode: async () => "default" },
        newSessionModes: { currentModeId: "auto" },
      })

      await expect(send(adapter)).resolves.toBeUndefined()
      expect(setSessionMode).not.toHaveBeenCalled()
    })

    it("treats a resumed session as restored even when the agent's response carries no modes at all", async () => {
      // The installed ACP SDK's own `resumeSession` has no `?? {}`
      // fallback the way its `loadSession` does, so resolving to `undefined`
      // on success is a real possibility here, not just a hypothetical.
      const { adapter, newSession } = buildHarness({
        agentCapabilities: { sessionCapabilities: { resume: true } },
      })

      await expect(send(adapter, "room-restored", { "room-restored": "session-restored" })).resolves.toBeUndefined()
      expect(newSession).not.toHaveBeenCalled()
    })

    it("applies the resolved mode only once per session, not on every subsequent message", async () => {
      // The `activeSessions` fast path in `getOrCreateSession` is what makes
      // this establishment-only, not per-turn — a regression that moved the
      // call so it re-runs every message would add a `setSessionMode` round
      // trip (and any of its failure-warning noise) to every single turn.
      const { adapter, setSessionMode } = buildHarness({
        adapterOptions: { resolveSessionMode: async () => "default" },
        newSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }, { id: "default", name: "default" }] },
      })
      await send(adapter)
      await send(adapter)
      expect(setSessionMode).toHaveBeenCalledTimes(1)
    })

    it("warns instead of hanging forever when setSessionMode never responds", async () => {
      // The installed ACP SDK's `sendRequest` has no timeout of its own — an
      // agent that never answers `session/set_mode` would otherwise stall
      // this room's turn indefinitely.
      vi.useFakeTimers()
      try {
        let setSessionModeCalled: () => void = () => undefined
        const called = new Promise<void>((resolve) => { setSessionModeCalled = resolve })

        const logger = makeLoggerSpy()
        const { adapter, setSessionMode } = buildHarness({
          adapterOptions: { resolveSessionMode: async () => "default", logger },
          newSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }, { id: "default", name: "default" }] },
        })
        setSessionMode.mockImplementationOnce(() => {
          setSessionModeCalled()
          return new Promise(() => undefined)
        })

        const onMessage = send(adapter)
        await called
        await vi.advanceTimersByTimeAsync(10_000)
        await onMessage

        expect(logger.warn).toHaveBeenCalledWith(
          "failed to switch session into the selected mode",
          expect.objectContaining({ error: expect.stringContaining("did not respond within") }),
        )
      } finally {
        vi.useRealTimers()
      }
    })
  })

  describe("failure reporting", () => {
    function buildFailureHarness(input: {
      turnTimeoutMs?: number;
      prompt: ReturnType<typeof vi.fn>;
      newSession?: ReturnType<typeof vi.fn>;
      loadSession?: ReturnType<typeof vi.fn>;
      stopProcess?: () => Promise<void>;
    }) {
      // One client per spawned process, in spawn order.
      const clients: BandACPClient[] = []
      const stopProcess = vi.fn(input.stopProcess ?? (async () => undefined))
      const loadSession = input.loadSession ?? vi.fn(async () => ({}))
      const newSession = input.newSession ?? vi.fn(async () => ({ sessionId: "session-1" }))

      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        enableMcpTools: false,
        turnTimeoutMs: input.turnTimeoutMs,
        connectionFactory: async (client) => {
          clients.push(client as unknown as BandACPClient)
          const controller = new AbortController()
          return {
            connection: {
              signal: controller.signal,
              closed: new Promise<void>(() => undefined),
              initialize: vi.fn(async () => ({
                protocolVersion: 1,
                agentCapabilities: { loadSession: true },
              })),
              authenticate: vi.fn(async () => ({})),
              loadSession,
              resumeSession: vi.fn(),
              newSession,
              prompt: input.prompt,
            } as never,
            stop: async () => {
              controller.abort()
              await stopProcess()
            },
          }
        },
      })

      return { adapter, clients, stopProcess, loadSession, newSession, getClient: () => requireAcpClient(clients.at(-1) ?? null) }
    }

    describeDeliveryContract([{
      path: "ACP flushed reply chunk",
      turn: async (tools) => {
        const { adapter, getClient } = buildFailureHarness({
          prompt: vi.fn(async (params: { sessionId: string }) => {
            await getClient().sessionUpdate({
              sessionId: params.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final answer" } },
            })
            return { stopReason: "end_turn" }
          }),
        })
        await adapter.onStarted("Agent", "desc")
        await adapter.onMessage(
          makeMessage("question", "room-delivery"),
          tools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-delivery" },
        )
      },
    }])

    it("reports a structured failure, carrying the provider's stop reason, without throwing a raw error", async () => {
      const { adapter } = buildFailureHarness({
        prompt: vi.fn(async () => ({ stopReason: "refusal" })),
      })
      await adapter.onStarted("Agent", "desc")

      const tools = new FakeTools()
      await expectTurnFailed(adapter.onMessage(
        makeMessage("question", "room-refusal"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-refusal" },
      ))

      expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
        provider: "acp",
        code: "refusal",
        message: "ACP turn ended with stop reason: refusal.",
      })
    })

    it("reports a structured failure when the prompt call itself rejects", async () => {
      const promptError = new Error("agent process crashed")
      const { adapter } = buildFailureHarness({
        prompt: vi.fn(async () => {
          throw promptError
        }),
      })
      await adapter.onStarted("Agent", "desc")

      const tools = new FakeTools()
      await expectTurnFailed(adapter.onMessage(
        makeMessage("question", "room-crash"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-crash" },
      ))

      expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
        provider: "acp",
        message: "agent process crashed",
      })
    })

    it("a fake connection.prompt rejecting with a wire-shaped error reaches sendFailure with code, message, and detail populated", async () => {
      const { adapter } = buildFailureHarness({
        prompt: vi.fn(async () => {
          throw { code: 42, message: "quota exceeded", data: { retryAfterMs: 5000 } }
        }),
      })
      await adapter.onStarted("Agent", "desc")

      const tools = new FakeTools()
      await expectTurnFailed(adapter.onMessage(
        makeMessage("question", "room-jsonrpc"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-jsonrpc" },
      ))

      expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
        provider: "acp",
        code: "42",
        message: "quota exceeded",
        detail: { retryAfterMs: 5000 },
      })
    })

    it("does not redeliver an already-flushed chunk when a later step of the same turn fails", async () => {
      const { adapter, getClient } = buildFailureHarness({
        prompt: vi.fn(async (params: { sessionId: string }) => {
          await getClient().sessionUpdate({
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final answer" } },
          })
          return { stopReason: "end_turn" }
        }),
      })
      await adapter.onStarted("Agent", "desc")

      // Fails the "ACP client session" task event posted right after the
      // success-path flush already delivered the chunk above, landing in
      // `runTurn`'s catch — which used to flush again from the same
      // (non-draining) buffer and post the same reply twice.
      const tools = new FakeTools({ failOn: ["sendEvent"] })
      await expectTurnFailed(adapter.onMessage(
        makeMessage("question", "room-double-flush"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-double-flush" },
      ))

      expect(tools.messages).toEqual(["final answer"])
    })

    it("on a turn timeout: flushes output streamed so far, stops the room's process, and runs the next turn on a fresh process and session", async () => {
      vi.useFakeTimers()
      try {
        const prompt = vi.fn()
        const { adapter, clients, stopProcess, loadSession, newSession, getClient } = buildFailureHarness({
          turnTimeoutMs: 1_000,
          prompt,
        })
        prompt.mockImplementationOnce(async (params: { sessionId: string }) => {
          await getClient().sessionUpdate({
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial-before-timeout" } },
          })
          // Never settles — the real agent is still working when the turn
          // gives up waiting on it.
          return new Promise(() => undefined)
        })
        prompt.mockImplementation(async () => ({ stopReason: "end_turn" }))

        await adapter.onStarted("Agent", "desc")

        const tools = new FakeTools()
        const turn = adapter.onMessage(
          makeMessage("question", "room-timeout"),
          tools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-timeout" },
        )
        // A safety net only -- `expectTurnFailed` below attaches the real
        // assertion separately. Without this, the rejection below (once the
        // timer fires) has no handler yet during the `advanceTimersByTimeAsync`
        // tick that produces it, which Node flags as unhandled even though
        // `expectTurnFailed` handles it moments later.
        turn.catch(() => undefined)

        await vi.advanceTimersByTimeAsync(1_000)
        await expectTurnFailed(turn)

        // Partial output the agent had already streamed still reaches the
        // room instead of being silently discarded.
        expect(tools.messages).toEqual(["partial-before-timeout"])
        expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
          provider: "acp",
          code: "timeout",
        })
        // The process that stopped answering is stopped, not left running.
        expect(stopProcess).toHaveBeenCalledTimes(1)

        // No prompt was ever accepted on session-1, so the next turn opens a
        // fresh session on a fresh process instead of restoring it.
        const nextTools = new FakeTools()
        await adapter.onMessage(
          makeMessage("follow up", "room-timeout"),
          nextTools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-timeout" },
        )
        expect(clients).toHaveLength(2)
        expect(loadSession).not.toHaveBeenCalled()
        expect(newSession).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it("a stray notification from a timed-out turn's process cannot contaminate the next turn's reply, since the next turn runs on a fresh process", async () => {
      vi.useFakeTimers()
      try {
        const prompt = vi.fn()
        const newSession = vi.fn()
          .mockResolvedValueOnce({ sessionId: "session-1" })
          .mockResolvedValueOnce({ sessionId: "session-2" })
        const { adapter, clients, loadSession } = buildFailureHarness({
          turnTimeoutMs: 1_000,
          prompt,
          newSession,
        })
        prompt.mockImplementationOnce(() => new Promise(() => undefined))

        await adapter.onStarted("Agent", "desc")

        const tools = new FakeTools()
        const turn = adapter.onMessage(
          makeMessage("question", "room-stray"),
          tools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-stray" },
        )
        turn.catch(() => undefined)
        await vi.advanceTimersByTimeAsync(1_000)
        await expectTurnFailed(turn)

        // The next turn runs session-2 on a new process and streams its own
        // content; the old process, still dying, sends a straggler for the
        // timed-out session in between.
        prompt.mockImplementationOnce(async (params: { sessionId: string }) => {
          await clients[0]!.sessionUpdate({
            sessionId: "session-1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STALE-FROM-ABANDONED-TURN " } },
          })
          await clients[1]!.sessionUpdate({
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "real-turn-2-answer" } },
          })
          return { stopReason: "end_turn" }
        })

        const nextTools = new FakeTools()
        await adapter.onMessage(
          makeMessage("follow up", "room-stray"),
          nextTools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-stray" },
        )

        expect(loadSession).not.toHaveBeenCalled()
        expect(nextTools.messages).toEqual(["real-turn-2-answer"])
      } finally {
        vi.useRealTimers()
      }
    })

    describe("when a turn fails", () => {
      type PromptParams = { sessionId: string; prompt: Array<{ text: string }> }
      const REPLAY = [{ id: "earlier-1", line: "[Alice]: please refactor the auth module" }]

      function ask(adapter: ACPClientAdapter, content: string, tools = new FakeTools()): Promise<void> {
        return adapter.onMessage(
          { ...makeMessage(content, "room-1"), id: content },
          tools,
          { roomToSession: {}, replayMessages: REPLAY },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-1" },
        )
      }

      function lastPrompt(prompt: ReturnType<typeof vi.fn>): PromptParams {
        return (prompt.mock.calls.at(-1) as [PromptParams])[0]
      }

      function lastPromptText(prompt: ReturnType<typeof vi.fn>): string {
        return lastPrompt(prompt).prompt[0]!.text
      }

      async function timeOut(adapter: ACPClientAdapter, prompt: ReturnType<typeof vi.fn>): Promise<void> {
        prompt.mockImplementationOnce(() => new Promise(() => undefined))
        const turn = ask(adapter, "hangs")
        turn.catch(() => undefined)
        await vi.advanceTimersByTimeAsync(1_000)
        await expectTurnFailed(turn)
      }

      it("restores a session that had answered on a fresh process after a timeout", async () => {
        vi.useFakeTimers()
        try {
          const prompt = vi.fn(async () => ({ stopReason: "end_turn" }))
          const { adapter, clients, stopProcess, loadSession, newSession } = buildFailureHarness({ turnTimeoutMs: 1_000, prompt })
          await adapter.onStarted("Agent", "desc")
          await ask(adapter, "first")

          await timeOut(adapter, prompt)
          await ask(adapter, "after")

          expect(stopProcess).toHaveBeenCalledTimes(1)
          expect(clients).toHaveLength(2)
          expect(newSession).toHaveBeenCalledTimes(1)
          expect(loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-1" }))
          expect(lastPromptText(prompt)).not.toContain("[System Context]")
          expect(lastPromptText(prompt)).not.toContain("[Conversation History]")
        } finally {
          vi.useRealTimers()
        }
      })

      it("replays the room's history into a fresh session when the new process cannot restore it", async () => {
        vi.useFakeTimers()
        try {
          const prompt = vi.fn(async () => ({ stopReason: "end_turn" }))
          const newSession = vi.fn()
            .mockResolvedValueOnce({ sessionId: "session-1" })
            .mockResolvedValueOnce({ sessionId: "session-2" })
          const loadSession = vi.fn(async () => {
            throw new Error("agent forgot this session")
          })
          const { adapter, clients } = buildFailureHarness({ turnTimeoutMs: 1_000, prompt, newSession, loadSession })
          await adapter.onStarted("Agent", "desc")
          await ask(adapter, "first")

          await timeOut(adapter, prompt)
          await ask(adapter, "after")

          expect(clients).toHaveLength(2)
          expect(loadSession).toHaveBeenCalledTimes(1)
          expect(lastPrompt(prompt).sessionId).toBe("session-2")
          expect(lastPromptText(prompt)).toContain("[Conversation History]")
          expect(lastPromptText(prompt)).toContain("[Alice]: please refactor the auth module")
        } finally {
          vi.useRealTimers()
        }
      })

      it("keeps the process after the agent's own error response, and seeds a new session when none had answered", async () => {
        const prompt = vi.fn(async () => ({ stopReason: "end_turn" }))
        prompt.mockRejectedValueOnce({ code: -32000, message: "rate limited" })
        const { adapter, clients, stopProcess, newSession } = buildFailureHarness({ prompt })
        await adapter.onStarted("Agent", "desc")

        const tools = new FakeTools()
        await expectTurnFailed(ask(adapter, "first", tools))
        await ask(adapter, "again")

        expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({ code: "-32000", message: "rate limited" })
        expect(stopProcess).not.toHaveBeenCalled()
        expect(clients).toHaveLength(1)
        expect(newSession).toHaveBeenCalledTimes(2)
        expect(lastPromptText(prompt)).toContain("[System Context]")
      })

      it("keeps the process and session when only posting the reply failed", async () => {
        const prompt = vi.fn()
        const { adapter, clients, stopProcess, newSession, getClient } = buildFailureHarness({ prompt })
        prompt.mockImplementation(async (params: PromptParams) => {
          await getClient().sessionUpdate({
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
          })
          return { stopReason: "end_turn" }
        })
        await adapter.onStarted("Agent", "desc")

        await expect(ask(adapter, "first", new FakeTools({ failOn: ["sendMessage"] }))).rejects.toBeInstanceOf(DeliveryFailedError)
        const next = new FakeTools()
        await ask(adapter, "again", next)

        expect(stopProcess).not.toHaveBeenCalled()
        expect(clients).toHaveLength(1)
        expect(newSession).toHaveBeenCalledTimes(1)
        expect(next.messages).toEqual(["answer"])
      })
    })

    it("does not wedge the room forever on a timed-out process that never finishes stopping", async () => {
      vi.useFakeTimers()
      try {
        const prompt = vi.fn()
        const { adapter } = buildFailureHarness({
          turnTimeoutMs: 1_000,
          prompt,
          stopProcess: () => new Promise(() => undefined),
        })
        prompt.mockImplementationOnce(() => new Promise(() => undefined))
        prompt.mockImplementation(async () => ({ stopReason: "end_turn" }))

        await adapter.onStarted("Agent", "desc")

        const tools = new FakeTools()
        const turn = adapter.onMessage(
          makeMessage("question", "room-wedge"),
          tools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-wedge" },
        )
        turn.catch(() => undefined)
        await vi.advanceTimersByTimeAsync(1_000)

        // The timed-out turn itself still fails promptly -- it does not wait
        // for the process to stop, which this test deliberately never does.
        await expectTurnFailed(turn)

        // Nor does the room stay wedged: a follow-up turn on the same room
        // completes normally instead of hanging behind the unfinished stop.
        const nextTools = new FakeTools()
        await adapter.onMessage(
          makeMessage("follow up", "room-wedge"),
          nextTools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-wedge" },
        )
        expect(nextTools.messages).toEqual([])
        expect(findFailureEvent(nextTools)).toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
    })

    it.each([0, -1, NaN])("constructing with an invalid turnTimeoutMs (%s) throws", (invalid) => {
      expect(() => new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        turnTimeoutMs: invalid,
      })).toThrow(/turnTimeoutMs must be a positive number or Infinity/)
    })

    it("constructing with a turnTimeoutMs beyond setTimeout's max delay throws", () => {
      expect(() => new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        turnTimeoutMs: 2_147_483_648,
      })).toThrow(/turnTimeoutMs must be Infinity or at most 2147483647/)
    })

    it("accepts Infinity as an explicit, unbounded turnTimeoutMs", () => {
      expect(() => new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        turnTimeoutMs: Infinity,
      })).not.toThrow()
    })

    it("constructing with a non-number turnTimeoutMs throws instead of silently disabling the timeout", () => {
      expect(() => new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        turnTimeoutMs: "3000" as unknown as number,
      })).toThrow(/turnTimeoutMs must be a positive number or Infinity/)
    })

    it("still stops the timed-out process when flushing its partial output fails to deliver", async () => {
      vi.useFakeTimers()
      try {
        const prompt = vi.fn()
        const { adapter, stopProcess, loadSession, newSession, getClient } = buildFailureHarness({
          turnTimeoutMs: 1_000,
          prompt,
        })
        prompt.mockImplementationOnce(async (params: { sessionId: string }) => {
          await getClient().sessionUpdate({
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial-before-timeout" } },
          })
          return new Promise(() => undefined)
        })
        prompt.mockImplementation(async () => ({ stopReason: "end_turn" }))

        await adapter.onStarted("Agent", "desc")

        const tools = new FakeTools({ failOn: ["sendMessage"] })
        const turn = adapter.onMessage(
          makeMessage("question", "room-timeout-flush-fail"),
          tools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-timeout-flush-fail" },
        )
        turn.catch(() => undefined)
        await vi.advanceTimersByTimeAsync(1_000)
        await expect(turn).rejects.toBeTruthy()
        expect(stopProcess).toHaveBeenCalledTimes(1)

        const nextTools = new FakeTools()
        await adapter.onMessage(
          makeMessage("follow up", "room-timeout-flush-fail"),
          nextTools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-timeout-flush-fail" },
        )
        expect(loadSession).not.toHaveBeenCalled()
        expect(newSession).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it("a stale generation's timeout does not reset a replacement that reused the same session id", async () => {
      let attempt = 0
      let client2: BandACPClient | null = null
      let resolveClosed!: () => void
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve
      })
      const stalePromptStarted = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
      const replPromptStarted = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
      const releaseReplacement = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
      const newSession = vi.fn(async () => ({ sessionId: "session-persist" }))

      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        enableMcpTools: false,
        turnTimeoutMs: 250,
        connectionFactory: async (client) => {
          attempt += 1
          const controller = new AbortController()
          if (attempt === 1) {
            return {
              connection: {
                signal: controller.signal,
                closed,
                initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
                authenticate: vi.fn(async () => ({})),
                loadSession: vi.fn(async () => ({})),
                resumeSession: vi.fn(),
                newSession,
                prompt: vi.fn(async () => {
                  stalePromptStarted.resolve()
                  return new Promise(() => undefined)
                }),
              } as never,
              stop: async () => {
                controller.abort()
              },
            }
          }
          client2 = client as unknown as BandACPClient
          return {
            connection: {
              signal: controller.signal,
              closed: new Promise<void>(() => undefined),
              initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
              authenticate: vi.fn(async () => ({})),
              loadSession: vi.fn(async () => ({})),
              resumeSession: vi.fn(),
              newSession,
              prompt: vi.fn(async (params: { sessionId: string }) => {
                replPromptStarted.resolve()
                await client2!.sessionUpdate({
                  sessionId: params.sessionId,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLACEMENT-OUTPUT" } },
                })
                await releaseReplacement.promise
                return { stopReason: "end_turn" }
              }),
            } as never,
            stop: async () => {
              controller.abort()
            },
          }
        },
      })

      await adapter.onStarted("Agent", "desc")
      const staleTools = new FakeTools()
      const staleTurn = adapter.onMessage(
        makeMessage("hello", "room-race"),
        staleTools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-race" },
      )
      staleTurn.catch(() => undefined)
      await stalePromptStarted.promise
      await adapter.onCleanup("room-race")
      resolveClosed()
      await new Promise((resolve) => setTimeout(resolve, 10))

      const replTools = new FakeTools()
      const replTurn = adapter.onMessage(
        makeMessage("replacement", "room-race"),
        replTools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-race" },
      )
      await replPromptStarted.promise
      await expectTurnFailed(staleTurn)

      releaseReplacement.resolve()
      await replTurn
      expect(replTools.messages).toEqual(["REPLACEMENT-OUTPUT"])

      const thirdTools = new FakeTools()
      await adapter.onMessage(
        makeMessage("third", "room-race"),
        thirdTools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: false, roomId: "room-race" },
      )
      expect(newSession).toHaveBeenCalledTimes(2)
      await adapter.stop()
    })

    it("a stale generation's permission request is cancelled and never delivered to a same-id replacement room", async () => {
      let attempt = 0
      let client1: BandACPClient | null = null
      let resolveClosed!: () => void
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve
      })
      const stalePromptStarted = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
      const replPromptStarted = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
      const releaseReplacement = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
      const resolvedRooms: string[] = []
      const newSession = vi.fn(async () => ({ sessionId: "session-persist" }))
      const permissionParams = {
        sessionId: "session-persist",
        toolCall: { toolCallId: "call-stale", title: "Edit config" },
        options: [{ kind: "allow_once" as const, name: "Allow once", optionId: "allow" }],
      }

      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        enableMcpTools: false,
        resolvePermission: async (request) => {
          resolvedRooms.push(request.roomId)
          return "allow"
        },
        connectionFactory: async (client) => {
          attempt += 1
          const controller = new AbortController()
          if (attempt === 1) {
            client1 = client as unknown as BandACPClient
            return {
              connection: {
                signal: controller.signal,
                closed,
                initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
                authenticate: vi.fn(async () => ({})),
                loadSession: vi.fn(async () => ({})),
                resumeSession: vi.fn(),
                newSession,
                prompt: vi.fn(async () => {
                  stalePromptStarted.resolve()
                  return new Promise(() => undefined)
                }),
              } as never,
              stop: async () => {
                controller.abort()
              },
            }
          }
          return {
            connection: {
              signal: controller.signal,
              closed: new Promise<void>(() => undefined),
              initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
              authenticate: vi.fn(async () => ({})),
              loadSession: vi.fn(async () => ({})),
              resumeSession: vi.fn(),
              newSession,
              prompt: vi.fn(async () => {
                replPromptStarted.resolve()
                await releaseReplacement.promise
                return { stopReason: "end_turn" }
              }),
            } as never,
            stop: async () => {
              controller.abort()
            },
          }
        },
      })

      await adapter.onStarted("Agent", "desc")
      const staleTools = new FakeTools()
      const staleTurn = adapter.onMessage(
        makeMessage("hello", "room-perm-race"),
        staleTools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-perm-race" },
      )
      staleTurn.catch(() => undefined)
      await stalePromptStarted.promise
      await adapter.onCleanup("room-perm-race")
      resolveClosed()
      await new Promise((resolve) => setTimeout(resolve, 10))

      const replTools = new FakeTools()
      const replTurn = adapter.onMessage(
        makeMessage("replacement", "room-perm-race"),
        replTools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-perm-race" },
      )
      await replPromptStarted.promise

      const stalePermission = await client1!.requestPermission(permissionParams)
      expect(stalePermission).toEqual({ outcome: { outcome: "cancelled" } })
      expect(replTools.events.filter((event) => event.metadata?.permission_request === true)).toEqual([])
      expect(resolvedRooms).toEqual([])

      releaseReplacement.resolve()
      await replTurn
      await adapter.stop()
    })

    it("takeCollectedChunks does not resurrect a buffer deleted by onCleanup", async () => {
      let clientHandle: BandACPClient | null = null
      const promptStarted = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
      const promptGate = (() => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r }); return { promise, resolve } })()
      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        enableMcpTools: false,
        connectionFactory: async (client) => {
          clientHandle = client as unknown as BandACPClient
          const controller = new AbortController()
          return {
            connection: {
              signal: controller.signal,
              closed: new Promise<void>(() => undefined),
              initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: {} })),
              authenticate: vi.fn(async () => ({})),
              loadSession: vi.fn(async () => ({})),
              resumeSession: vi.fn(),
              newSession: vi.fn(async () => ({ sessionId: "session-1" })),
              prompt: vi.fn(async (params: { sessionId: string }) => {
                await clientHandle!.sessionUpdate({
                  sessionId: params.sessionId,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "in-flight" } },
                })
                promptStarted.resolve()
                await promptGate.promise
                return { stopReason: "end_turn" }
              }),
            } as never,
            stop: async () => {
              controller.abort()
            },
          }
        },
      })
      await adapter.onStarted("Agent", "desc")
      const tools = new FakeTools()
      const turn = adapter.onMessage(
        makeMessage("hello", "room-cleanup-inflight"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-cleanup-inflight" },
      )
      await promptStarted.promise
      await adapter.onCleanup("room-cleanup-inflight")
      promptGate.resolve()
      await turn.catch(() => undefined)
      await clientHandle!.sessionUpdate({
        sessionId: "session-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late-after-cleanup" } },
      })
      expect(clientHandle!.takeCollectedChunks("session-1")).toEqual([])
      await adapter.stop()
    })
  })

  describe("resolveSessionModel", () => {
    // Shared harness: a connection whose newSession/loadSession return a
    // given `configOptions` catalog and a `setSessionConfigOption` spy — the
    // model-hook analog of the `resolveSessionMode` harness above. Also
    // accepts `newSessionModes` and exposes `setSessionMode`, so a test
    // exercising both hooks together doesn't need its own hand-rolled mock.
    function buildHarness(input: {
      adapterOptions?: Partial<ACPClientAdapterOptions>;
      agentCapabilities?: Record<string, unknown>;
      newSessionModes?: { currentModeId: string; availableModes?: Array<{ id: string; name: string }> };
      newSessionConfigOptions?: Array<Record<string, unknown>>;
      loadSessionConfigOptions?: Array<Record<string, unknown>>;
    } = {}) {
      const setSessionMode = vi.fn(async () => ({}))
      const setSessionConfigOption = vi.fn(async (_params?: unknown) => ({ configOptions: [] as Array<Record<string, unknown>> }))
      const newSession = vi.fn(async () => ({
        sessionId: "session-1",
        ...(input.newSessionModes ? { modes: input.newSessionModes } : {}),
        ...(input.newSessionConfigOptions ? { configOptions: input.newSessionConfigOptions } : {}),
      }))
      const loadSession = vi.fn(async () => ({
        ...(input.loadSessionConfigOptions ? { configOptions: input.loadSessionConfigOptions } : {}),
      }))
      const closeSession = vi.fn(async (_params: { sessionId: string }) => ({}))
      const promptTexts: string[] = []
      const prompt = vi.fn(async (params: { sessionId: string; prompt?: Array<{ text?: string }> }) => {
        promptTexts.push(params.prompt?.[0]?.text ?? "")
        return { stopReason: "end_turn" }
      })

      let spawns = 0
      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        enableMcpTools: false,
        connectionFactory: async () => {
          spawns += 1
          return buildMockConnection({
            ...(input.agentCapabilities ? { agentCapabilities: input.agentCapabilities } : {}),
            loadSession,
            newSession,
            prompt,
            extraRpcSpies: { setSessionMode, setSessionConfigOption, closeSession },
          })
        },
        ...input.adapterOptions,
      } as never)

      return { adapter, setSessionMode, setSessionConfigOption, closeSession, loadSession, newSession, promptTexts, spawns: () => spawns }
    }

    // Shaped like the "model" config option real Claude/Codex ACP agents
    // advertise (see `test/unit/acpAgentContract.test.ts` in band-plugin-vsc).
    function modelConfigOption(overrides: Partial<{
      id: string;
      category: string | null;
      currentValue: string;
      options: Array<Record<string, unknown>>;
    }> = {}) {
      return {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "opus",
        options: [
          { value: "opus", name: "Opus" },
          { value: "sonnet", name: "Sonnet" },
        ],
        ...overrides,
      }
    }

    it("selects an advertised model", async () => {
      const resolveSessionModel = vi.fn(async () => "sonnet")
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel },
        newSessionConfigOptions: [modelConfigOption()],
      })
      await send(adapter)
      expect(resolveSessionModel).toHaveBeenCalledWith(
        expect.objectContaining({
          models: [{ value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }],
        }),
        expect.anything(),
      )
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("applies selections from the live generic config catalog", async () => {
      const initialCatalog = [
        modelConfigOption(),
        {
          id: "reasoning",
          name: "Reasoning effort",
          category: "reasoning_effort",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ]
      const resolveSessionConfig = vi.fn(async () => ({ model: "sonnet", reasoning: "high" }))
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionConfig },
        newSessionConfigOptions: initialCatalog,
      })
      setSessionConfigOption.mockImplementation(async (params: unknown) => {
        const { configId, value } = params as { configId: string; value: string }
        return {
          configOptions: initialCatalog.map((option) => (
            option.id === configId ? { ...option, currentValue: value } : option
          )),
        }
      })

      await send(adapter)

      expect(resolveSessionConfig).toHaveBeenCalledWith({
        roomId: "room-1",
        sessionId: "session-1",
        configOptions: expect.arrayContaining([
          expect.objectContaining({ id: "model" }),
          expect.objectContaining({ id: "reasoning" }),
        ]),
      }, expect.any(AbortSignal))
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "reasoning", value: "high" })
    })

    it("revalidates later selections against each setSessionConfigOption response catalog", async () => {
      const initialCatalog = [
        modelConfigOption({
          options: [
            { value: "opus", name: "Opus" },
            { value: "sonnet", name: "Sonnet" },
            { value: "auto", name: "Auto" },
          ],
        }),
        {
          id: "reasoning_effort",
          name: "Reasoning",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ]
      const afterAuto = [modelConfigOption({
        currentValue: "auto",
        options: [
          { value: "opus", name: "Opus" },
          { value: "sonnet", name: "Sonnet" },
          { value: "auto", name: "Auto" },
        ],
      })]
      const resolveSessionConfig = vi.fn(async () => ({ model: "auto", reasoning_effort: "high" }))
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionConfig },
        newSessionConfigOptions: initialCatalog,
      })
      setSessionConfigOption.mockImplementationOnce(async () => ({ configOptions: afterAuto }))

      const tools = new FakeTools()
      await adapter.onStarted("Agent", "desc")
      await expectTurnFailed(adapter.onMessage(
        makeMessage("hi", "room-1"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-1" },
      ))
      expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
        provider: "acp",
        code: FAILURE_CODE_SESSION_CONFIG,
      })
      expect((findFailureEvent(tools)?.metadata?.failure as { detail?: unknown } | undefined)?.detail).toMatchObject({
        sessionId: "session-1",
        optionId: "reasoning_effort",
        selectedValue: "high",
      })
      expect(setSessionConfigOption).toHaveBeenCalledTimes(1)
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "auto" })
    })

    it("reports a structured configuration failure when Copilot rejects effort after model=auto, keeping the process but not the half-configured session", async () => {
      const catalog = [
        modelConfigOption({
          options: [
            { value: "opus", name: "Opus" },
            { value: "auto", name: "Auto" },
          ],
        }),
        {
          id: "reasoning_effort",
          name: "Reasoning",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ]
      const resolveSessionConfig = vi.fn()
        .mockResolvedValueOnce({ model: "auto", reasoning_effort: "high" })
        .mockResolvedValue(undefined)
      const { adapter, setSessionConfigOption, closeSession, newSession, spawns } = buildHarness({
        adapterOptions: { resolveSessionConfig },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
        newSessionConfigOptions: catalog,
      })
      setSessionConfigOption
        .mockImplementationOnce(async () => ({
          configOptions: catalog.map((option) => (
            option.id === "model" ? { ...option, currentValue: "auto" } : option
          )),
        }))
        .mockRejectedValueOnce({ code: -32602, message: "Invalid params" })

      const tools = new FakeTools()
      await adapter.onStarted("Agent", "desc")
      await expectTurnFailed(adapter.onMessage(
        makeMessage("hi", "room-1"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-1" },
      ))
      expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
        provider: "acp",
        code: "-32602",
        message: "Invalid params",
      })
      expect((findFailureEvent(tools)?.metadata?.failure as { detail?: unknown } | undefined)?.detail).toMatchObject({
        optionId: "reasoning_effort",
        selectedValue: "high",
      })

      // The agent answered, so its process is kept; the session it left
      // half-configured is closed agent-side and replaced.
      expect(closeSession).toHaveBeenCalledWith({ sessionId: "session-1" })
      await send(adapter)
      expect(spawns()).toBe(1)
      expect(newSession).toHaveBeenCalledTimes(2)
    })

    it("does not restore a session again after configuring its restore failed", async () => {
      const resolveSessionConfig = vi.fn()
        .mockResolvedValueOnce({ model: "sonnet" })
        .mockResolvedValue(undefined)
      const { adapter, setSessionConfigOption, loadSession, newSession } = buildHarness({
        adapterOptions: { resolveSessionConfig },
        loadSessionConfigOptions: [modelConfigOption()],
      })
      setSessionConfigOption.mockRejectedValueOnce({ code: -32602, message: "Invalid params" })
      const turn = (isSessionBootstrap: boolean): Promise<void> => adapter.onMessage(
        makeMessage("hi", "room-1"),
        new FakeTools(),
        { roomToSession: { "room-1": "session-old" } },
        null,
        null,
        { isSessionBootstrap, roomId: "room-1" },
      )

      await adapter.onStarted("Agent", "desc")
      await expectTurnFailed(turn(true))
      await turn(false)

      expect(loadSession).toHaveBeenCalledTimes(1)
      expect(newSession).toHaveBeenCalledTimes(1)
    })

    describe("replays the room's history into the session that replaces a restored one whose configuration failed", () => {
      const EARLIER_LINE = "[Alice]: please refactor the auth module"
      const bootstrapHistory = {
        roomToSession: { "room-1": "session-old" },
        replayMessages: [{ id: "earlier-1", line: EARLIER_LINE }],
      }
      // What the room's next turn sees locally: it never carries the earlier lines.
      const nextHistory = {
        roomToSession: { "room-1": "session-1" },
        replayMessages: [{ id: "msg-2", line: "[User]: try again" }],
      }
      // A bootstrap that hydrated nothing, as after a restart that lost the transcript.
      const emptyBootstrapHistory = { ...bootstrapHistory, replayMessages: [] }
      const nextMessage = { ...makeMessage("try again", "room-1"), id: "msg-2" }

      function bootstrapTurn(adapter: ACPClientAdapter, history = bootstrapHistory): Promise<void> {
        return adapter.onMessage(
          makeMessage("hi", "room-1"),
          new FakeTools(),
          history,
          null,
          null,
          { isSessionBootstrap: true, roomId: "room-1" },
        )
      }

      function nextTurn(adapter: ACPClientAdapter): Promise<void> {
        return adapter.onMessage(
          nextMessage,
          new FakeTools(),
          nextHistory,
          null,
          null,
          { isSessionBootstrap: false, roomId: "room-1" },
        )
      }

      it("when the agent rejects a selected option", async () => {
        const resolveSessionConfig = vi.fn()
          .mockResolvedValueOnce({ model: "sonnet" })
          .mockResolvedValue(undefined)
        const { adapter, setSessionConfigOption, loadSession, newSession, promptTexts } = buildHarness({
          adapterOptions: { resolveSessionConfig },
          loadSessionConfigOptions: [modelConfigOption()],
        })
        setSessionConfigOption.mockRejectedValueOnce({ code: -32602, message: "Invalid params" })

        await adapter.onStarted("Agent", "desc")
        await expectTurnFailed(bootstrapTurn(adapter))
        await nextTurn(adapter)
        await nextTurn(adapter)

        expect(loadSession).toHaveBeenCalledTimes(1)
        expect(newSession).toHaveBeenCalledTimes(1)
        expectReplayedBefore(promptTexts[0], EARLIER_LINE, "try again")
        // The accepted prompt paid the debt: the next turn is an ordinary one.
        expect(promptTexts).toHaveLength(2)
        expect(promptTexts[1]).not.toContain("[Conversation History]")
      })

      it("keeping the first transcript when the restore fails to configure again before any replay", async () => {
        const resolveSessionConfig = vi.fn()
          .mockResolvedValueOnce({ model: "sonnet" })
          .mockResolvedValueOnce({ model: "sonnet" })
          .mockResolvedValue(undefined)
        const { adapter, setSessionConfigOption, loadSession, newSession, promptTexts } = buildHarness({
          adapterOptions: { resolveSessionConfig },
          loadSessionConfigOptions: [modelConfigOption()],
        })
        setSessionConfigOption
          .mockRejectedValueOnce({ code: -32602, message: "Invalid params" })
          .mockRejectedValueOnce({ code: -32602, message: "Invalid params" })

        await adapter.onStarted("Agent", "desc")
        await expectTurnFailed(bootstrapTurn(adapter))
        await expectTurnFailed(bootstrapTurn(adapter, emptyBootstrapHistory))
        await nextTurn(adapter)

        expect(loadSession).toHaveBeenCalledTimes(2)
        expect(newSession).toHaveBeenCalledTimes(1)
        expect(promptTexts).toHaveLength(1)
        expectReplayedBefore(promptTexts[0], EARLIER_LINE, "try again")
      })

      it("when the turn was cancelled and its configuration failed in the background", async () => {
        // The first configuration picks a model once released, which the agent rejects.
        const asked = createDeferred()
        const release = createDeferred()
        const resolveSessionConfig = vi.fn()
          .mockImplementationOnce(async () => {
            asked.resolve()
            await release.promise
            return { model: "sonnet" }
          })
          .mockResolvedValue(undefined)
        const logger = makeLoggerSpy()
        const lateFailure = createDeferred()
        logger.warn.mockImplementation((message: string) => {
          if (message === "acp_client.cancelled_turn_wait_failed") lateFailure.resolve()
        })
        const { adapter, setSessionConfigOption, loadSession, newSession, promptTexts } = buildHarness({
          adapterOptions: { resolveSessionConfig, logger },
          loadSessionConfigOptions: [modelConfigOption()],
        })
        setSessionConfigOption.mockRejectedValueOnce({ code: -32602, message: "Invalid params" })

        await adapter.onStarted("Agent", "desc")
        const first = bootstrapTurn(adapter)
        await asked.promise
        expect(await adapter.cancelTurn("room-1")).toBe(true)
        await first
        release.resolve()
        await lateFailure.promise
        await nextTurn(adapter)

        expect(loadSession).toHaveBeenCalledTimes(1)
        expect(newSession).toHaveBeenCalledTimes(1)
        expect(promptTexts).toHaveLength(1)
        expectReplayedBefore(promptTexts[0], EARLIER_LINE, "try again")
      })
    })

    it("applies Copilot effort first then model=auto when the returned catalog drops effort", async () => {
      const withEffort = [
        modelConfigOption({
          options: [
            { value: "opus", name: "Opus" },
            { value: "auto", name: "Auto" },
          ],
        }),
        {
          id: "reasoning_effort",
          name: "Reasoning",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ]
      const afterEffort = withEffort.map((option) => (
        option.id === "reasoning_effort" ? { ...option, currentValue: "high" } : option
      ))
      const afterAuto = [modelConfigOption({
        currentValue: "auto",
        options: [
          { value: "opus", name: "Opus" },
          { value: "auto", name: "Auto" },
        ],
      })]
      const resolveSessionConfig = vi.fn(async () => ({ reasoning_effort: "high", model: "auto" }))
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionConfig },
        newSessionConfigOptions: withEffort,
      })
      setSessionConfigOption
        .mockImplementationOnce(async () => ({ configOptions: afterEffort }))
        .mockImplementationOnce(async () => ({ configOptions: afterAuto }))

      await send(adapter)
      expect(setSessionConfigOption.mock.calls.map((call: unknown[]) => call[0])).toEqual([
        { sessionId: "session-1", configId: "reasoning_effort", value: "high" },
        { sessionId: "session-1", configId: "model", value: "auto" },
      ])
    })

    it("fails closed when a selected config id disappears from the returned catalog", async () => {
      const initialCatalog = [
        modelConfigOption(),
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ]
      const resolveSessionConfig = vi.fn(async () => ({ model: "sonnet", thinking: "on" }))
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionConfig },
        newSessionConfigOptions: initialCatalog,
      })
      setSessionConfigOption.mockImplementationOnce(async () => ({
        configOptions: [modelConfigOption({ currentValue: "sonnet" })],
      }))

      const tools = new FakeTools()
      await adapter.onStarted("Agent", "desc")
      await expectTurnFailed(adapter.onMessage(
        makeMessage("hi", "room-1"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-1" },
      ))
      expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
        provider: "acp",
        code: FAILURE_CODE_SESSION_CONFIG,
      })
      expect((findFailureEvent(tools)?.metadata?.failure as { detail?: unknown } | undefined)?.detail).toMatchObject({
        sessionId: "session-1",
        optionId: "thinking",
        selectedValue: "on",
      })
    })

    it("retires a connection after config apply times out so the next turn starts on a fresh process and session", async () => {
      vi.useFakeTimers()
      try {
        let setSessionConfigOptionCalled: () => void = () => undefined
        const called = new Promise<void>((resolve) => { setSessionConfigOptionCalled = resolve })
        const resolveSessionConfig = vi.fn(async () => ({ model: "sonnet" }))
        const { adapter, setSessionConfigOption, newSession, spawns } = buildHarness({
          adapterOptions: { resolveSessionConfig },
          newSessionConfigOptions: [modelConfigOption()],
        })
        setSessionConfigOption.mockImplementationOnce(() => {
          setSessionConfigOptionCalled()
          return new Promise(() => undefined)
        })

        const tools = new FakeTools()
        await adapter.onStarted("Agent", "desc")
        const turn = adapter.onMessage(
          makeMessage("hi", "room-1"),
          tools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: true, roomId: "room-1" },
        )
        turn.catch(() => undefined)
        await called
        await vi.advanceTimersByTimeAsync(10_000)
        await expectTurnFailed(turn)
        expect(findFailureEvent(tools)?.metadata?.failure).toMatchObject({
          provider: "acp",
          code: FAILURE_CODE_SESSION_CONFIG,
        })
        expect((findFailureEvent(tools)?.metadata?.failure as { detail?: unknown } | undefined)?.detail).toMatchObject({
          sessionId: "session-1",
          optionId: "model",
          selectedValue: "sonnet",
        })
        await send(adapter)
        expect(spawns()).toBe(2)
        expect(newSession).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it("keeps another room's turn running when a config timeout retires one room's connection (INT-1388)", async () => {
      vi.useFakeTimers()
      try {
        let promptStarted: () => void = () => undefined
        const promptStartedPromise = new Promise<void>((resolve) => { promptStarted = resolve })
        let finishRoomB: () => void = () => undefined
        const roomBFinished = new Promise<{ stopReason: string }>((resolve) => { finishRoomB = () => resolve({ stopReason: "end_turn" }) })
        let configApplyStarted: () => void = () => undefined
        const configApplyStartedPromise = new Promise<void>((resolve) => { configApplyStarted = resolve })
        let nextSession = 0
        const prompt = vi.fn(async (params: { sessionId: string }) => {
          if (params.sessionId === "session-b") {
            promptStarted()
            return roomBFinished
          }
          return { stopReason: "end_turn" }
        })
        const setSessionConfigOption = vi.fn(() => {
          configApplyStarted()
          return new Promise<never>(() => undefined)
        })
        const adapter = new ACPClientAdapter({
          cwd: tmpRoot(),
          command: ["acp-agent"],
          enableMcpTools: false,
          resolveSessionConfig: async ({ roomId }: { roomId: string }) => roomId === "room-a" ? { model: "sonnet" } : undefined,
          connectionFactory: async () => buildMockConnection({
            loadSession: vi.fn(async () => ({})),
            newSession: vi.fn(async () => {
              nextSession++
              return nextSession === 1
                ? { sessionId: "session-b" }
                : { sessionId: "session-a", configOptions: [modelConfigOption()] }
            }),
            prompt,
            extraRpcSpies: { setSessionConfigOption },
          }),
        } as never)

        await adapter.onStarted("Agent", "desc")
        const roomB = adapter.onMessage(
          makeMessage("keep working", "room-b"), new FakeTools(), { roomToSession: {} }, null, null,
          { isSessionBootstrap: true, roomId: "room-b" },
        )
        roomB.catch(() => undefined)
        await promptStartedPromise

        const roomA = adapter.onMessage(
          makeMessage("configure", "room-a"), new FakeTools(), { roomToSession: {} }, null, null,
          { isSessionBootstrap: true, roomId: "room-a" },
        )
        roomA.catch(() => undefined)
        await configApplyStartedPromise
        await vi.advanceTimersByTimeAsync(10_000)

        await expectTurnFailed(roomA)
        finishRoomB()
        await expect(roomB).resolves.toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
    })

    it("brings a room that left during a config timeout back on a fresh session", async () => {
      vi.useFakeTimers()
      try {
        let setSessionConfigOptionCalled: () => void = () => undefined
        const called = new Promise<void>((resolve) => { setSessionConfigOptionCalled = resolve })
        const resolveSessionConfig = vi.fn(async () => ({ model: "sonnet" }))
        const { adapter, setSessionConfigOption, newSession } = buildHarness({
          adapterOptions: { resolveSessionConfig },
          newSessionConfigOptions: [modelConfigOption()],
        })
        setSessionConfigOption.mockImplementationOnce(() => {
          setSessionConfigOptionCalled()
          return new Promise(() => undefined)
        })

        const tools = new FakeTools()
        await adapter.onStarted("Agent", "desc")
        const turn = adapter.onMessage(
          makeMessage("hi", "room-1"),
          tools,
          { roomToSession: {} },
          null,
          null,
          { isSessionBootstrap: true, roomId: "room-1" },
        )
        turn.catch(() => undefined)
        await called
        await adapter.onCleanup("room-1")
        await vi.advanceTimersByTimeAsync(10_000)
        await expectTurnFailed(turn)

        await send(adapter)
        expect(newSession).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it("after a config failure, the next turn establishes a fresh session instead of reusing the half-configured one", async () => {
      const initialCatalog = [
        modelConfigOption(),
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ]
      const resolveSessionConfig = vi.fn(async () => ({ model: "sonnet", thinking: "on" }))
      const { adapter, setSessionConfigOption, newSession } = buildHarness({
        adapterOptions: { resolveSessionConfig },
        newSessionConfigOptions: initialCatalog,
      })
      setSessionConfigOption
        .mockImplementationOnce(async () => ({
          configOptions: [modelConfigOption({ currentValue: "sonnet" })],
        }))
        .mockImplementation(async (params: unknown) => {
          const { configId, value } = params as { configId: string; value: string }
          return {
            configOptions: initialCatalog.map((option) => (
              option.id === configId ? { ...option, currentValue: value } : option
            )),
          }
        })

      const tools = new FakeTools()
      await adapter.onStarted("Agent", "desc")
      await expectTurnFailed(adapter.onMessage(
        makeMessage("hi", "room-1"),
        tools,
        { roomToSession: {} },
        null,
        null,
        { isSessionBootstrap: true, roomId: "room-1" },
      ))

      resolveSessionConfig.mockReset()
      resolveSessionConfig.mockImplementation(async () => ({ model: "sonnet" }) as never)
      newSession.mockImplementationOnce(async () => ({
        sessionId: "session-2",
        configOptions: [modelConfigOption()],
      }))

      await send(adapter)
      expect(newSession).toHaveBeenCalledTimes(2)
      expect(setSessionConfigOption).toHaveBeenLastCalledWith({
        sessionId: "session-2",
        configId: "model",
        value: "sonnet",
      })
    })

    it("does nothing when resolveSessionModel is unset, regardless of what's advertised", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        newSessionConfigOptions: [modelConfigOption()],
      })
      await send(adapter)
      expect(setSessionConfigOption).not.toHaveBeenCalled()
    })

    it("does nothing, and never calls the resolver, when the backend advertises no configOptions at all", async () => {
      const logger = makeLoggerSpy()
      const resolveSessionModel = vi.fn(async () => "sonnet")
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel, logger },
      })
      await send(adapter)
      expect(resolveSessionModel).not.toHaveBeenCalled()
      expect(setSessionConfigOption).not.toHaveBeenCalled()
      // Not advertising configOptions at all is expected and silent;
      // advertising them but missing the resolved one (below) is not.
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it("does nothing, and never calls the resolver, when configOptions has no model-categorized/keyed entry", async () => {
      const resolveSessionModel = vi.fn(async () => "sonnet")
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel },
        newSessionConfigOptions: [
          { id: "reasoning", name: "Reasoning", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }] },
        ],
      })
      await send(adapter)
      expect(resolveSessionModel).not.toHaveBeenCalled()
      expect(setSessionConfigOption).not.toHaveBeenCalled()
    })

    it("warns, but does not throw, when the resolved model id isn't advertised", async () => {
      const logger = makeLoggerSpy()
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "gpt-9", logger },
        newSessionConfigOptions: [modelConfigOption()],
      })
      await expect(send(adapter)).resolves.toBeUndefined()
      expect(setSessionConfigOption).not.toHaveBeenCalled()
      expect(logger.warn).toHaveBeenCalledWith(
        "resolveSessionModel selected a model id this session does not advertise",
        expect.objectContaining({ selectedModelId: "gpt-9" }),
      )
    })

    it("is a no-op when the session is already using the resolved model", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "opus" },
        newSessionConfigOptions: [modelConfigOption({ currentValue: "opus" })],
      })
      await send(adapter)
      expect(setSessionConfigOption).not.toHaveBeenCalled()
    })

    it("logs a warning and leaves the session usable when setSessionConfigOption itself rejects", async () => {
      const logger = makeLoggerSpy()
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet", logger },
        newSessionConfigOptions: [modelConfigOption()],
      })
      setSessionConfigOption.mockRejectedValueOnce(new Error("agent rejected the model switch"))

      await expect(send(adapter)).resolves.toBeUndefined()
      expect(logger.warn).toHaveBeenCalledWith(
        "failed to switch session into the selected model",
        expect.objectContaining({ error: expect.stringContaining("agent rejected the model switch") }),
      )
    })

    it("re-applies the resolved model on a restored session, not just a freshly created one", async () => {
      const { adapter, setSessionConfigOption, loadSession } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        loadSessionConfigOptions: [modelConfigOption()],
      })
      await send(adapter, "room-restored", { "room-restored": "session-restored" })
      expect(loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-restored" }))
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-restored", configId: "model", value: "sonnet" })
    })

    // The ACP client does not runtime-validate an agent's JSON-RPC response,
    // so this models a non-conforming response that `SessionConfigSelect`'s
    // type promises can't happen but nothing actually prevents.
    it("does not throw when the matched config option's options field is missing", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "opus" },
        ],
      })
      await expect(send(adapter)).resolves.toBeUndefined()
      expect(setSessionConfigOption).not.toHaveBeenCalled()
    })

    it("flattens a grouped options shape and applies a selection from within a group", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [modelConfigOption({
          options: [
            { group: "anthropic", name: "Anthropic", options: [{ value: "opus", name: "Opus" }, { value: "sonnet", name: "Sonnet" }] },
          ],
        })],
      })
      await send(adapter)
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("applies the resolved model only once per session, not on every subsequent message", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [modelConfigOption()],
      })
      await send(adapter)
      await send(adapter)
      expect(setSessionConfigOption).toHaveBeenCalledTimes(1)
    })

    it("warns instead of hanging forever when setSessionConfigOption never responds", async () => {
      vi.useFakeTimers()
      try {
        let setSessionConfigOptionCalled: () => void = () => undefined
        const called = new Promise<void>((resolve) => { setSessionConfigOptionCalled = resolve })

        const logger = makeLoggerSpy()
        const { adapter, setSessionConfigOption } = buildHarness({
          adapterOptions: { resolveSessionModel: async () => "sonnet", logger },
          newSessionConfigOptions: [modelConfigOption()],
        })
        setSessionConfigOption.mockImplementationOnce(() => {
          setSessionConfigOptionCalled()
          return new Promise(() => undefined)
        })

        const onMessage = send(adapter)
        await called
        await vi.advanceTimersByTimeAsync(10_000)
        await onMessage

        expect(logger.warn).toHaveBeenCalledWith(
          "failed to switch session into the selected model",
          expect.objectContaining({ error: expect.stringContaining("did not respond within") }),
        )
      } finally {
        vi.useRealTimers()
      }
    })

    it("resolveSessionMode and resolveSessionModel configured together on the same session don't interfere with each other", async () => {
      const { adapter, setSessionMode, setSessionConfigOption } = buildHarness({
        adapterOptions: {
          resolveSessionMode: async () => "default",
          resolveSessionModel: async () => "sonnet",
        },
        newSessionModes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "auto" }, { id: "default", name: "default" }] },
        newSessionConfigOptions: [modelConfigOption()],
      })

      await send(adapter)
      expect(setSessionMode).toHaveBeenCalledWith({ sessionId: "session-1", modeId: "default" })
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("resolves promptly instead of hanging the full timeout when the connection signal starts already aborted", async () => {
      const preAbortedController = new AbortController()
      preAbortedController.abort()
      const setSessionConfigOption = vi.fn(async (_params?: unknown) => ({ configOptions: [] as Array<Record<string, unknown>> }))
      const newSession = vi.fn(async () => ({
        sessionId: "session-1",
        configOptions: [modelConfigOption()],
      }))
      const adapter = new ACPClientAdapter({
        cwd: tmpRoot(),
        command: ["acp-agent"],
        enableMcpTools: false,
        resolveSessionModel: () => new Promise<string | undefined>(() => undefined),
        connectionFactory: async () => ({
          connection: {
            signal: preAbortedController.signal,
            closed: new Promise<void>(() => undefined),
            initialize: vi.fn(async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } })),
            authenticate: vi.fn(async () => ({})),
            loadSession: vi.fn(async () => ({})),
            resumeSession: vi.fn(),
            newSession,
            setSessionMode: vi.fn(async () => ({})),
            setSessionConfigOption,
            prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
          } as never,
          stop: async () => undefined,
        }),
      })

      const timedOut = Symbol("timed-out")
      const winner = await Promise.race([
        send(adapter).then(() => "resolved" as const),
        new Promise((resolve) => setTimeout(() => resolve(timedOut), 50)),
      ])
      expect(winner).toBe("resolved")
    })

    it("warns but does not call setSessionConfigOption when resolveSessionModel throws", async () => {
      const logger = makeLoggerSpy()
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: {
          resolveSessionModel: async () => { throw new Error("boom") },
          logger,
        },
        newSessionConfigOptions: [modelConfigOption()],
      })
      await expect(send(adapter)).resolves.toBeUndefined()
      expect(setSessionConfigOption).not.toHaveBeenCalled()
      expect(logger.warn).toHaveBeenCalledWith(
        "resolveSessionModel threw; preserving the harness default",
        expect.objectContaining({ error: expect.stringContaining("boom") }),
      )
    })

    it("warns when resolveSessionModel answers after the request was already abandoned to the timeout", async () => {
      let resolveLate: (value: string) => void = () => undefined
      const logger = makeLoggerSpy()
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: {
          resolveSessionModel: () => new Promise<string | undefined>((resolve) => { resolveLate = resolve }),
          logger,
          permissionTimeoutMs: 20,
        },
        newSessionConfigOptions: [modelConfigOption()],
      })

      await send(adapter)
      expect(setSessionConfigOption).not.toHaveBeenCalled()

      resolveLate("sonnet")
      await new Promise((resolve) => setTimeout(resolve, 10))

      expect(logger.warn).toHaveBeenCalledWith(
        "resolveSessionModel answered after the request was abandoned; discarding",
        { chosenId: "sonnet" },
      )
    })

    it("detects the model option by id when category is missing", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [modelConfigOption({ category: null })],
      })
      await send(adapter)
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("prefers the entry actually categorized \"model\" over one merely keyed id:\"model\"", async () => {
      const resolveSessionModel = vi.fn(async () => "sonnet")
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel },
        newSessionConfigOptions: [
          { id: "model", name: "Thought level", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
          modelConfigOption({ id: "primary_model" }),
        ],
      })
      await send(adapter)
      expect(resolveSessionModel).toHaveBeenCalledWith(
        expect.objectContaining({ currentModelId: "opus" }),
        expect.anything(),
      )
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "primary_model", value: "sonnet" })
    })

    it("does not throw when the options array contains a non-object entry", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [modelConfigOption({
          // `null` is dropped by the `!entry` half of the guard; the bare
          // string is dropped by its `typeof entry !== "object"` half —
          // covering both halves, since a plain object-record check alone
          // wouldn't exercise the second.
          options: [null as unknown as Record<string, unknown>, "not-an-object" as unknown as Record<string, unknown>, { value: "sonnet", name: "Sonnet" }],
        })],
      })
      await expect(send(adapter)).resolves.toBeUndefined()
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("skips a malformed top-level configOptions entry and still finds the real model option", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [null as unknown as Record<string, unknown>, modelConfigOption()],
      })
      await expect(send(adapter)).resolves.toBeUndefined()
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("drops a group entry whose own options field is not an array", async () => {
      const resolveSessionModel = vi.fn(async () => "sonnet")
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel },
        newSessionConfigOptions: [modelConfigOption({
          options: [
            { group: "bad", name: "Bad", options: "not-an-array" },
            { group: "anthropic", name: "Anthropic", options: [{ value: "sonnet", name: "Sonnet" }] },
          ],
        })],
      })
      await send(adapter)
      expect(resolveSessionModel).toHaveBeenCalledWith(
        expect.objectContaining({ models: [{ value: "sonnet", name: "Sonnet" }] }),
        expect.anything(),
      )
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("does not throw when a group entry omits its own options field", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [modelConfigOption({
          options: [
            { group: "empty", name: "Empty" },
            { group: "anthropic", name: "Anthropic", options: [{ value: "sonnet", name: "Sonnet" }] },
          ],
        })],
      })
      await expect(send(adapter)).resolves.toBeUndefined()
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })
  })
});

/** What a scripted ACP agent does during one prompt. */
interface AgentTurn {
  /** Streams `text` as the agent's message. */
  say(text: string): Promise<void>;
  /** Streams one session update, such as a tool call the agent ran itself. */
  update(update: SessionNotification["update"]): Promise<void>;
  /** Calls a Band tool on the session's own Band MCP server, as the agent process does. */
  callBand(name: string, args: Record<string, unknown>): Promise<void>;
}

interface BandMcpAccess {
  url: string;
  authorization: string;
}

async function callBandTool(access: BandMcpAccess | undefined, name: string, args: Record<string, unknown>): Promise<void> {
  if (!access) {
    throw new Error("The session was offered no Band MCP server")
  }
  const transport = new StreamableHTTPClientTransport(new URL(access.url), {
    requestInit: { headers: { authorization: access.authorization } },
  })
  const client = new McpClient({ name: "scripted-agent", version: "1.0.0" })
  await client.connect(transport)
  try {
    const result = await client.callTool({ name, arguments: args })
    if (result.isError) {
      throw new Error(`Band tool ${name} failed: ${JSON.stringify(result.content)}`)
    }
  } finally {
    await transport.close()
  }
}

/** An adapter on a fake ACP agent that runs `script` for every prompt. */
function scriptedAgent(
  script: (agent: AgentTurn) => Promise<void>,
  options: Partial<ACPClientAdapterOptions> = {},
): ACPClientAdapter {
  let acpClient: Client | null = null
  let band: BandMcpAccess | undefined
  return new ACPClientAdapter({
    cwd: tmpRoot(),
    command: ["acp-agent"],
    ...options,
    connectionFactory: async (client) => {
      acpClient = client
      return buildMockConnection({
        agentCapabilities: { mcpCapabilities: { http: true } },
        loadSession: vi.fn(),
        newSession: async (params?: { mcpServers: Array<{ name: string; url: string; headers: Array<{ value: string }> }> }) => {
          const server = params?.mcpServers.find((entry) => entry.name === MCP_SERVER_NAME)
          band = server && { url: server.url, authorization: server.headers[0]!.value }
          return { sessionId: "session-1" }
        },
        prompt: async ({ sessionId }) => {
          const update = async (next: SessionNotification["update"]) => {
            await acpClient!.sessionUpdate({ sessionId, update: next })
          }
          await script({
            update,
            say: (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
            callBand: (name, args) => callBandTool(band, name, args),
          })
          return { stopReason: "end_turn" }
        },
      })
    },
  })
}

/** Runs one judged turn on `tools` through the adapter's `onEvent`, then stops the adapter. */
async function judgedTurn(adapter: ACPClientAdapter, tools: FakeTools): Promise<void> {
  await adapter.onStarted("Agent", "desc")
  try {
    await adapter.onEvent(turnInput(tools))
  } finally {
    await adapter.stop()
  }
}

const CONTRACT_TURNS: Record<TurnScript, (agent: AgentTurn) => Promise<void>> = {
  decline: async (agent) => {
    await agent.callBand(NO_REPLY_TOOL_NAME, NO_REPLY_ARGS)
    await agent.say(CLOSING_TEXT)
  },
  toolReply: async (agent) => {
    await agent.callBand(SEND_MESSAGE_TOOL_NAME, TOOL_REPLY_ARGS)
    await agent.say(CLOSING_TEXT)
  },
  act: (agent) => agent.callBand(ACT_TOOL, ACT_ARGS),
  finalText: (agent) => agent.say(CLOSING_TEXT),
  nothing: async () => undefined,
}

describe("ACPClientAdapter turn outcome", () => {
  describeTurnOutcomeContract([{
    adapter: "ACPClientAdapter (shared by Copilot and Omp)",
    turn: (script, tools) => judgedTurn(scriptedAgent(CONTRACT_TURNS[script]), tools),
  }])

  it("relays the text on both sides of a tool call as one answer, in order", async () => {
    const tools = new FakeTools()
    await judgedTurn(scriptedAgent(async (agent) => {
      await agent.say("Let me check.")
      await agent.update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "Read notes.md", status: "completed" })
      await agent.say("The notes say yes.")
    }), tools)

    expect(tools.messages).toEqual(["Let me check.\n\nThe notes say yes."])
    expect(failureEvents(tools)).toEqual([])
  })

  it("routes each turn's Band MCP calls to that turn's own tools", async () => {
    const adapter = scriptedAgent((agent) => agent.callBand(SEND_MESSAGE_TOOL_NAME, TOOL_REPLY_ARGS))
    const turns = [new FakeTools(), new FakeTools()]
    const calls = turns.map((tools) => vi.spyOn(tools, "executeToolCall"))

    await adapter.onStarted("Agent", "desc")
    try {
      // One process and backend serve both turns; the second's reply must land on its own turn.
      for (const tools of turns) {
        await adapter.onEvent(turnInput(tools))
      }
    } finally {
      await adapter.stop()
    }

    expect(calls.map((call) => call.mock.calls.length)).toEqual([1, 1])
    expect(turns.flatMap((tools) => failureEvents(tools))).toEqual([])
  })

  it("records nothing from the stream while its own Band backend serves the tools", async () => {
    // The backend records every call that reaches it; a stream entry alone is no reply.
    const tools = new FakeTools()
    await expectTurnFailed(judgedTurn(scriptedAgent((agent) => agent.update({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: `${MCP_SERVER_NAME}-${SEND_MESSAGE_TOOL_NAME}`,
      status: "completed",
    })), tools))

    expect(reportedFailures(tools.events)).toEqual([MISSING_REPLY])
  })

  describe("with Band tools served by another process (enableMcpTools: false)", () => {
    const external = { enableMcpTools: false }

    it.each<[string, SessionNotification["update"][]]>([
      ["Copilot's prefixed title", [{
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: `${MCP_SERVER_NAME}-${SEND_MESSAGE_TOOL_NAME}`,
        status: "completed",
      }]],
      ["codex-acp's MCP invocation, completed by a later update", [{
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "Send a message",
        status: "in_progress",
        rawInput: { server: MCP_SERVER_NAME, tool: SEND_MESSAGE_TOOL_NAME, arguments: { content: TOOL_REPLY, mentions: ["@user"] } },
      }, {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        status: "completed",
      }]],
    ])("completes a turn that replied through %s, without relaying its closing text", async (_shape, updates) => {
      const tools = new FakeTools()
      await judgedTurn(scriptedAgent(async (agent) => {
        for (const update of updates) {
          await agent.update(update)
        }
        await agent.say(CLOSING_TEXT)
      }, external), tools)

      expect(failureEvents(tools)).toEqual([])
      expect(tools.messages).toEqual([])
    })

    it("reports a turn whose only Band reply failed", async () => {
      const tools = new FakeTools()
      await expectTurnFailed(judgedTurn(scriptedAgent((agent) => agent.update({
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: `${MCP_SERVER_NAME}-${SEND_MESSAGE_TOOL_NAME}`,
        status: "failed",
      }), external), tools))

      expect(reportedFailures(tools.events)).toEqual([MISSING_REPLY])
      expect(tools.messages).toEqual([])
    })

    it("relays the closing text when a failed Band reply carried a content-only progress update", async () => {
      const tools = new FakeTools()
      await judgedTurn(scriptedAgent(async (agent) => {
        await agent.update({
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Send a message",
          status: "in_progress",
          rawInput: { server: MCP_SERVER_NAME, tool: SEND_MESSAGE_TOOL_NAME, arguments: { content: TOOL_REPLY, mentions: ["@user"] } },
        })
        // A status-less update leaves the call's status as it was.
        await agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", content: [{ type: "content", content: { type: "text", text: "sending..." } }] })
        await agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "failed" })
        await agent.say(CLOSING_TEXT)
      }, external), tools)

      expect(tools.messages).toEqual([CLOSING_TEXT])
      expect(failureEvents(tools)).toEqual([])
    })

    it("records a Band reply that Cursor names only in a later update", async () => {
      const tools = new FakeTools()
      await judgedTurn(scriptedAgent(async (agent) => {
        await agent.update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "MCP: tool", status: "pending", rawInput: {} })
        await agent.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          title: `${MCP_SERVER_NAME}: ${SEND_MESSAGE_TOOL_NAME}`,
          rawInput: { providerIdentifier: MCP_SERVER_NAME, toolName: SEND_MESSAGE_TOOL_NAME, args: TOOL_REPLY_ARGS },
        })
        await agent.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" })
        await agent.say(CLOSING_TEXT)
      }, external), tools)

      expect(tools.messages).toEqual([])
      expect(failureEvents(tools)).toEqual([])
    })
  })
})

describe("ACPClientAdapter configuration", () => {
  it("rejects a missing or blank command when built", () => {
    expect(() => new ACPClientAdapter({ cwd: tmpRoot(),} as never)).toThrow("requires a command")
    expect(() => new ACPClientAdapter({ cwd: tmpRoot(), command: [" "] })).toThrow("requires a command")
  })
})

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
      const turn = send(adapter).catch(() => undefined)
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
