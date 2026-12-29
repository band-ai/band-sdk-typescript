import { realpathSync } from "node:fs";
import path from "node:path";

import type { Client, SessionNotification } from "@agentclientprotocol/sdk";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, vi } from "vitest";

import { ACPClientAdapter, type ACPClientAdapterOptions } from "../../src/adapters/acp";
import { MCP_SERVER_NAME, NO_REPLY_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { ValidationError } from "../../src/core/errors";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, failureEvents, MISSING_REPLY, reportedFailures } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { roomWorkspacePath, tmpRoot } from "../support/utils/tempWorkspace";
import { CLOSING_TEXT, TOOL_REPLY, describeTurnOutcomeContract, turnInput, type TurnScript, NO_REPLY_ARGS, TOOL_REPLY_ARGS, ACT_TOOL, ACT_ARGS } from "../support/contracts/turnOutcomeContract";
import { buildMockConnection } from "../support/fakes/agents/mockAcpConnection";
import { runAcpTurn } from "../support/utils/acpTurn";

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

    await runAcpTurn(adapter, { roomId, history: { roomToSession: { "room-restore": "session-restore" } } })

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

    await runAcpTurn(adapter, { roomId: "room-fresh" })

    expect(newSession.mock.calls[0]?.[0]).not.toHaveProperty("_meta")
    await adapter.stop()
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
