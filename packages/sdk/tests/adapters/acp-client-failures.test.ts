import { describe, expect, it, vi } from "vitest";

import { ACPClientAdapter } from "../../src/adapters/acp";
import { BandACPClient } from "../../src/adapters/acp/client";
import { DeliveryFailedError } from "../../src/core/deliveryFailedError";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, findFailureEvent } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { describeDeliveryContract } from "../support/contracts/deliveryContract";
import { requireAcpClient } from "../support/fakes/agents/mockAcpConnection";

describe("ACPClientAdapter", () => {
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
});
