import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { trackTurn } from "../../src/core/turn";

import {
  ClaudeSDKAdapter,
} from "../../src/adapters/claude-sdk/ClaudeSDKAdapter";
import { UnsupportedFeatureError } from "../../src/core/errors";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed, MISSING_REPLY, reportedFailures } from "../support/utils/failures";
import { MCP_SERVER_NAME, NO_REPLY_TOOL_NAME } from "../../src/contracts/toolSchemas";
import { createDeferred } from "../../src/core/deferred";
import { CLOSING_TEXT, turnInput, NO_REPLY_ARGS } from "../support/contracts/turnOutcomeContract";
import { closing, success } from "../support/fakes/agents/claudeSdkStream";
import { ROOM_ID, SENDER, callBandTool, callMcpTool, connectionTo, portable, startMessage, type McpResult } from "../support/utils/claudeSdkTurn";
import type { CustomToolDef } from "../../src/runtime/tools/customTools";

describe("ClaudeSDKAdapter", () => {
  describe("a turn's Band tool calls through the MCP bridge", () => {
    it("strips routing before strict validation, and transforms business inputs once", async () => {
      const transform = vi.fn((text: string) => `${text}!`);
      const handler = vi.fn((args) => args);
      const adapter = new ClaudeSDKAdapter({
        customTools: [portable({ name: " write_marker ", schema: z.strictObject({
          payload: z.strictObject({ text: z.string().transform(transform) }), count: z.number().default(2),
        }), handler })],
        queryFn: async function* ({ options }) {
          expect(options?.allowedTools).toContain("mcp__band__write_marker");
          const result = await callMcpTool(options, "write_marker", { room_id: ` ${ROOM_ID} `, payload: { text: "hello" } });
          expect(result.isError).toBeUndefined();
          expect(result.content).toEqual([{ type: "text", text: '{"payload":{"text":"hello!"},"count":2}' }]);
          const invalid = await callMcpTool(options, "write_marker", { room_id: ROOM_ID, payload: { text: 5 } });
          expect(invalid.isError).toBe(true);
          yield success("") as never;
        },
      });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await adapter.onEvent(turnInput(new FakeTools(), SENDER));
      expect(handler).toHaveBeenCalledOnce();
      expect(handler).toHaveBeenCalledWith({ payload: { text: "hello!" }, count: 2 });
      expect(transform).toHaveBeenCalledOnce();
    });

    it.each([
      { name: "loose", schema: z.looseObject({ title: z.string().describe("Marker title") }), expectedExtra: "important", titleSchema: { type: "string", description: "Marker title" } },
      { name: "catchall", schema: z.object({ title: z.string() }).catchall(z.string().transform((text) => `${text}!`)), expectedExtra: "important!", titleSchema: { type: "string" } },
    ])("preserves undeclared business arguments for a $name schema", async ({ schema, expectedExtra, titleSchema }) => {
      const handler = vi.fn((args) => args);
      const args = { title: "hello", extra: "important" };
      const expected = { ...args, extra: expectedExtra };
      const adapter = new ClaudeSDKAdapter({
        customTools: [portable({ schema, handler })],
        queryFn: async function* ({ options }) {
          const client = await connectionTo(options?.mcpServers?.[MCP_SERVER_NAME] as McpSdkServerConfigWithInstance);
          const advertised = await client.listTools();
          expect(advertised.tools.find((entry) => entry.name === "write_marker")).toMatchObject({
            inputSchema: { properties: { title: titleSchema }, required: ["title", "room_id"] },
          });
          const result = await callMcpTool(options, "write_marker", { room_id: ROOM_ID, ...args });
          expect(result.isError).toBeUndefined();
          expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
          yield success("") as never;
        },
      });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await adapter.onEvent(turnInput(new FakeTools(), SENDER));
      expect(handler).toHaveBeenCalledExactlyOnceWith(expected);
    });

    it.each([
      { name: "strict", schema: z.strictObject({ title: z.string() }), extra: "unexpected" },
      { name: "catchall", schema: z.object({ title: z.string() }).catchall(z.string()), extra: 42 },
    ])("rejects undeclared business arguments invalid for a $name schema", async ({ schema, extra }) => {
      const handler = vi.fn();
      const tools = new FakeTools();
      let result: McpResult | undefined;
      const adapter = new ClaudeSDKAdapter({
        customTools: [portable({ schema, handler })],
        queryFn: async function* ({ options }) {
          result = await callMcpTool(options, "write_marker", { room_id: ROOM_ID, title: "hello", extra });
          yield success("") as never;
        },
      });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await expectTurnFailed(adapter.onEvent(turnInput(tools, SENDER)));
      expect(result?.isError).toBe(true);
      expect(result?.content).toEqual([expect.objectContaining({ text: expect.stringContaining("Invalid arguments for write_marker") })]);
      expect(reportedFailures(tools.events)).toEqual([MISSING_REPLY]);
      expect(handler).not.toHaveBeenCalled();
    });

    it.each([{ count: 1.5 }, { count: 2, payload: { extra: true } }])("enforces the original business schema after approximate MCP validation: %j", async (args) => {
      const handler = vi.fn();
      const tools = new FakeTools();
      let result: McpResult | undefined;
      const adapter = new ClaudeSDKAdapter({ customTools: [portable({
        schema: z.object({ count: z.number().int(), payload: z.strictObject({}).optional() }), handler,
      })], queryFn: async function* ({ options }) {
        result = await callMcpTool(options, "write_marker", { room_id: ROOM_ID, ...args });
        yield success("") as never;
      } });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await expectTurnFailed(adapter.onEvent(turnInput(tools, SENDER)));
      expect(result?.isError).toBe(true);
      expect(result?.content).toEqual([expect.objectContaining({ text: expect.stringContaining("Invalid arguments for write_marker") })]);
      expect(reportedFailures(tools.events)).toEqual([MISSING_REPLY]);
      expect(handler).not.toHaveBeenCalled();
    });

    it.each(["act", "reply", "decline", "observe"] as const)("handles portable %s and final text", async (effect) => {
      const tools = new FakeTools();
      const adapter = new ClaudeSDKAdapter({ customTools: [portable({ effect })], queryFn: async function* ({ options }) {
        await callBandTool(options, "write_marker");
        yield* closing(CLOSING_TEXT);
      } });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await adapter.onEvent(turnInput(tools, SENDER));
      expect(tools.messages).toEqual(effect === "reply" || effect === "decline" ? [] : [CLOSING_TEXT]);
    });

    it.each([{ ok: false }, "Error: refused"])("serializes failed output %j without credit or transport error", async (output) => {
      const tools = new FakeTools();
      let result: McpResult | undefined;
      const adapter = new ClaudeSDKAdapter({ customTools: [portable({ handler: () => output })], queryFn: async function* ({ options }) {
        result = await callMcpTool(options, "write_marker", { room_id: ROOM_ID });
        yield success("") as never;
      } });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await expectTurnFailed(adapter.onEvent(turnInput(tools, SENDER)));
      expect(result?.isError).toBeUndefined();
      expect(result?.content).toEqual([{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }]);
      expect(reportedFailures(tools.events)).toEqual([MISSING_REPLY]);
    });

    it("reports a thrown handler in the MCP error channel without credit, then recovers", async () => {
      let calls = 0;
      const tools = new FakeTools();
      const results: McpResult[] = [];
      const adapter = new ClaudeSDKAdapter({ customTools: [portable({ handler: async () => {
        if (++calls === 1) throw new Error("write rejected");
        return false;
      } })], queryFn: async function* ({ options }) {
        results.push(await callMcpTool(options, "write_marker", { room_id: ROOM_ID }));
        yield success("") as never;
      } });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await expectTurnFailed(adapter.onEvent(turnInput(tools, SENDER)));
      expect(results[0]).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("write rejected") }] });
      expect(reportedFailures(tools.events)).toEqual([MISSING_REPLY]);
      await adapter.onEvent(turnInput(new FakeTools(), SENDER));
      expect(results).toHaveLength(2);
      expect(results[1]?.isError).toBeUndefined();
      expect(results[1]?.content).toEqual([{ type: "text", text: "false" }]);
      expect(calls).toBe(2);
    });

    it("preserves raw MCP registrations without giving their successful calls portable effect credit", async () => {
      let receivedArgs: Record<string, unknown> | undefined;
      const execute = vi.fn(async (args: Record<string, unknown>) => {
        receivedArgs = args;
        return { content: [{ type: "text" as const, text: "native result" }] };
      });
      const tools = new FakeTools();
      let result: McpResult | undefined;
      const adapter = new ClaudeSDKAdapter({
        customTools: [portable({ effect: "observe" })],
        additionalMcpTools: [{ name: "native", description: "native", inputSchema: { type: "object", properties: {}, required: [] }, execute }],
        queryFn: async function* ({ options }) {
          expect(options?.allowedTools).toEqual(expect.arrayContaining(["mcp__band__native", "mcp__band__write_marker"]));
          result = await callMcpTool(options, "native", { undeclared: "native input" });
          await callBandTool(options, "write_marker");
          yield success("") as never;
        },
      });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      await expectTurnFailed(adapter.onEvent(turnInput(tools, SENDER)));
      expect(result?.content).toEqual([{ type: "text", text: "native result" }]);
      expect(reportedFailures(tools.events)).toEqual([MISSING_REPLY]);
      expect(execute).toHaveBeenCalledOnce();
      expect(receivedArgs).toEqual({});
    });

    it("hands a host tool the turn's tools for the room it names, and refuses another room", async () => {
      const tools = new FakeTools();
      let result: McpResult | undefined;
      let otherRoom: McpResult | undefined;
      const adapter = new ClaudeSDKAdapter({
        additionalMcpTools: [{
          name: "mark_room",
          description: "Leave a marker event in this room.",
          inputSchema: { type: "object", properties: { room_id: { type: "string" } }, required: ["room_id"] },
          execute: async (args, roomTools) => {
            await roomTools!.sendEvent(`marker: ${String(args.room_id)}`, "thought");
            return { content: [{ type: "text", text: "marked" }] };
          },
        }],
        queryFn: async function* ({ options }) {
          result = await callMcpTool(options, "mark_room", { room_id: ROOM_ID });
          otherRoom = await callMcpTool(options, "mark_room", { room_id: "other-room" });
          await callBandTool(options, NO_REPLY_TOOL_NAME, NO_REPLY_ARGS);
          yield success("") as never;
        },
      });
      await adapter.onStarted("Agent", "desc");
      await adapter.onEvent(turnInput(tools, SENDER));
      expect(result?.isError).toBeUndefined();
      expect(otherRoom?.isError).toBe(true);
      expect(tools.events.map((event) => event.content).filter((content) => content.startsWith("marker:"))).toEqual([`marker: ${ROOM_ID}`]);
    });

    it("keeps a host tool that outlives its turn from writing into the room", async () => {
      const entered = createDeferred();
      const release = createDeferred();
      const finished = createDeferred<unknown>();
      const tools = trackTurn(new FakeTools());
      const adapter = new ClaudeSDKAdapter({
        additionalMcpTools: [{
          name: "slow_mark",
          description: "Leave a marker in this room after a slow lookup.",
          inputSchema: { type: "object", properties: { room_id: { type: "string" } }, required: ["room_id"] },
          execute: async (_args, roomTools) => {
            entered.resolve();
            await release.promise;
            try {
              await roomTools!.sendEvent("late marker", "thought");
              finished.resolve(null);
            } catch (error) {
              finished.resolve(error);
            }
            return { content: [{ type: "text", text: "marked" }] };
          },
        }],
        queryFn: async function* ({ options }) {
          void callMcpTool(options, "slow_mark", { room_id: ROOM_ID }).catch(() => undefined);
          const signal = options!.abortController!.signal;
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          throw Object.assign(new Error("Claude Code process aborted by user"), { name: "AbortError" });
          yield undefined as never;
        },
      });
      await adapter.onStarted("Agent", "desc");
      const turn = startMessage(adapter, tools);
      await entered.promise;
      await adapter.onCleanup(ROOM_ID);
      await turn;
      release.resolve();

      expect(await finished.promise).toBeInstanceOf(UnsupportedFeatureError);
      expect(tools.events.map((event) => event.content)).not.toContain("late marker");
    });

    it.each([false, true])("checks portable collisions only against active memory tools (enabled=%s)", async (enableMemoryTools) => {
      const adapter = new ClaudeSDKAdapter({ enableMemoryTools, customTools: [portable({ name: "band_store_memory" })], queryFn: async function* ({ options }) {
        await callBandTool(options, "band_store_memory");
        yield success("") as never;
      } });
      if (enableMemoryTools) await expect(adapter.onStarted("Agent", "description")).rejects.toThrow(/conflicts/);
      else {
        await adapter.onStarted("Agent", "description");
        await adapter.onEvent(turnInput(new FakeTools(), SENDER));
      }
    });

  });
});

describe("Claude portable configuration", () => {
  const def: CustomToolDef = { name: "portable", schema: z.object({}), handler: vi.fn(), effect: "act" };
  it.each([
    [{ ...def, name: " " }],
    [def, { ...def, name: " portable " }],
    [{ ...def, effect: "bad" } as unknown as CustomToolDef],
    [{ ...def, schema: z.object({ room_id: z.string() }) }],
  ])("rejects invalid definitions before execution", (...customTools) => {
    expect(() => new ClaudeSDKAdapter({ customTools })).toThrow();
    expect(def.handler).not.toHaveBeenCalled();
  });
  it("rejects portable tools with disabled MCP, but preserves empty/native-only options", () => {
    expect(() => new ClaudeSDKAdapter({ customTools: [def], enableMcpTools: false })).toThrow(/enableMcpTools/);
    expect(() => new ClaudeSDKAdapter({ customTools: [], enableMcpTools: false })).not.toThrow();
  });
  it.each(["band_send_message", "native"])("rejects portable collision with active %s", async (name) => {
    const queryFn = vi.fn();
    const adapter = new ClaudeSDKAdapter({ customTools: [{ ...def, name }], queryFn, additionalMcpTools: [{
      name: "native", description: "native tool", inputSchema: { type: "object", properties: {}, required: [] }, execute: async () => ({ content: [] }),
    }] });
    await expect(adapter.onStarted("Agent", "description")).rejects.toThrow(/conflicts/);
    expect(queryFn).not.toHaveBeenCalled();
  });
});
