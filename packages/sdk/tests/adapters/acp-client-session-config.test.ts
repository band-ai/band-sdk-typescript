import { describe, expect, it, vi } from "vitest";

import { ACPClientAdapter, FAILURE_CODE_SESSION_CONFIG, type ACPClientAdapterOptions } from "../../src/adapters/acp";
import { createDeferred } from "../../src/core/deferred";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, findFailureEvent } from "../support/utils/failures";
import { makeLoggerSpy } from "../support/utils/loggerSpy";
import { makeMessage } from "../support/utils/messages";
import { tmpRoot } from "../support/utils/tempWorkspace";
import { buildMockConnection } from "../support/fakes/agents/mockAcpConnection";
import { expectReplayedBefore, runAcpTurn } from "../support/utils/acpTurn";

describe("ACPClientAdapter", () => {
  describe("resolveSessionModel", () => {
    // Shared harness: a connection whose newSession/loadSession return a
    // given `configOptions` catalog and a `setSessionConfigOption` spy — the
    // model-hook analog of the `resolveSessionMode` harness in `acp-client-session-mode.test.ts`. Also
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
      await runAcpTurn(adapter)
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

      await runAcpTurn(adapter)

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
      await runAcpTurn(adapter)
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

      await runAcpTurn(adapter)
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
        await runAcpTurn(adapter)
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

        await runAcpTurn(adapter)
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

      await runAcpTurn(adapter)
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
      await runAcpTurn(adapter)
      expect(setSessionConfigOption).not.toHaveBeenCalled()
    })

    it("does nothing, and never calls the resolver, when the backend advertises no configOptions at all", async () => {
      const logger = makeLoggerSpy()
      const resolveSessionModel = vi.fn(async () => "sonnet")
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel, logger },
      })
      await runAcpTurn(adapter)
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
      await runAcpTurn(adapter)
      expect(resolveSessionModel).not.toHaveBeenCalled()
      expect(setSessionConfigOption).not.toHaveBeenCalled()
    })

    it("warns, but does not throw, when the resolved model id isn't advertised", async () => {
      const logger = makeLoggerSpy()
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "gpt-9", logger },
        newSessionConfigOptions: [modelConfigOption()],
      })
      await expect(runAcpTurn(adapter)).resolves.toBeUndefined()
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
      await runAcpTurn(adapter)
      expect(setSessionConfigOption).not.toHaveBeenCalled()
    })

    it("logs a warning and leaves the session usable when setSessionConfigOption itself rejects", async () => {
      const logger = makeLoggerSpy()
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet", logger },
        newSessionConfigOptions: [modelConfigOption()],
      })
      setSessionConfigOption.mockRejectedValueOnce(new Error("agent rejected the model switch"))

      await expect(runAcpTurn(adapter)).resolves.toBeUndefined()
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
      await runAcpTurn(adapter, { roomId: "room-restored", history: { roomToSession: { "room-restored": "session-restored" } } })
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
      await expect(runAcpTurn(adapter)).resolves.toBeUndefined()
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
      await runAcpTurn(adapter)
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("applies the resolved model only once per session, not on every subsequent message", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [modelConfigOption()],
      })
      await runAcpTurn(adapter)
      await runAcpTurn(adapter)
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

        const onMessage = runAcpTurn(adapter)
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

      await runAcpTurn(adapter)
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
        runAcpTurn(adapter).then(() => "resolved" as const),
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
      await expect(runAcpTurn(adapter)).resolves.toBeUndefined()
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

      await runAcpTurn(adapter)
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
      await runAcpTurn(adapter)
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
      await runAcpTurn(adapter)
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
      await expect(runAcpTurn(adapter)).resolves.toBeUndefined()
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })

    it("skips a malformed top-level configOptions entry and still finds the real model option", async () => {
      const { adapter, setSessionConfigOption } = buildHarness({
        adapterOptions: { resolveSessionModel: async () => "sonnet" },
        newSessionConfigOptions: [null as unknown as Record<string, unknown>, modelConfigOption()],
      })
      await expect(runAcpTurn(adapter)).resolves.toBeUndefined()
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
      await runAcpTurn(adapter)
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
      await expect(runAcpTurn(adapter)).resolves.toBeUndefined()
      expect(setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "session-1", configId: "model", value: "sonnet" })
    })
  })
});
