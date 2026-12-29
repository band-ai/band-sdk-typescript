import { describe, expect, it, vi } from "vitest";

import { ACPClientAdapter } from "../../src/adapters/acp";
import { BandACPClient } from "../../src/adapters/acp/client";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { requireAcpClient } from "../support/fakes/agents/mockAcpConnection";

describe("ACPClientAdapter", () => {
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
});
