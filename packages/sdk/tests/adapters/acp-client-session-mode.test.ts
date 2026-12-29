import type { Client } from "@agentclientprotocol/sdk";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ACPClientAdapter, FAILURE_CODE_SESSION_CONFIG, type ACPClientAdapterOptions } from "../../src/adapters/acp";
import { createDeferred } from "../../src/core/deferred";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, findFailureEvent } from "../support/utils/failures";
import { SHORT_TURN_TIMEOUT_MS } from "../support/utils/hangingRequests";
import { makeLoggerSpy } from "../support/utils/loggerSpy";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { expectReplayedBefore } from "../support/utils/acpTurn";

describe("ACPClientAdapter", () => {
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
      // bivariance lets an `async` implementation satisfy it — `resolveLogger`'s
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
        // `unhandledRejection` if `resolveLogger` didn't actually catch it.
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
});
