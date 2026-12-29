import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { trackTurn } from "../../src/core/turn";

import {
  ClaudeSDKAdapter,
  type ClaudeSDKQueryParams,
} from "../../src/adapters/claude-sdk/ClaudeSDKAdapter";
import { HistoryProvider } from "../../src/runtime/types";
import { DeliveryFailedError } from "../../src/core/deliveryFailedError";
import { RestFacade } from "../../src/client/rest/RestFacade";
import { AgentTools } from "../../src/runtime/tools/AgentTools";
import { FakeRestApi } from "../support/fakes/band/fakeRestApi";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { expectTurnFailed } from "../support/utils/failures";
import { makeRoster } from "../support/utils/messages";
import { SEND_MESSAGE_TOOL_NAME } from "../../src/contracts/toolSchemas";
import type { AdapterToolsProtocol, FrameworkAdapterInput } from "../../src/contracts/protocols";
import { createDeferred } from "../../src/core/deferred";
import { CLOSING_TEXT, turnInput } from "../support/contracts/turnOutcomeContract";
import { assistantText, closing, success } from "../support/fakes/agents/claudeSdkStream";
import { ROOM_ID, SENDER, TRANSPORT_CLOSED, callBandTool, callMcpTool, portable, startMessage } from "../support/utils/claudeSdkTurn";

describe("ClaudeSDKAdapter", () => {
  describe("a turn's Band tool calls through the MCP bridge", () => {
    /** Real Band tools over a fake REST API, recording every message that reaches the room. */
    function recordingRoomTools(): { tools: AgentTools; posted: string[] } {
      const posted: string[] = [];
      const api = new FakeRestApi({
        createChatMessage: async (_roomId, message) => {
          posted.push(message.content);
          return {};
        },
      });
      const roster = makeRoster([{ id: SENDER.senderId, handle: "@user", name: "User", type: "User" }]);
      return { tools: new AgentTools({ roomId: ROOM_ID, rest: new RestFacade({ api }), roster }), posted };
    }

    function roomTurn(tools: AdapterToolsProtocol): FrameworkAdapterInput {
      return {
        message: SENDER,
        tools,
        history: new HistoryProvider([]),
        participantsMessage: null,
        contactsMessage: null,
        isSessionBootstrap: false,
        roomId: ROOM_ID,
      };
    }

    it("routes only to active rooms and preserves the room-id trust boundary", async () => {
      const bothStarted = createDeferred();
      const release = createDeferred();
      const handler = vi.fn(() => "done");
      let queries = 0;
      const optionsByRoom = new Map<string, ClaudeSDKQueryParams["options"]>();
      const adapter = new ClaudeSDKAdapter({ customTools: [portable({ handler })], queryFn: async function* (params) {
        optionsByRoom.set(params.prompt.includes('room_id="first"') ? "first" : "second", params.options);
        if (++queries === 2) bothStarted.resolve();
        await release.promise;
        yield success("") as never;
      } });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      const first = trackTurn(new FakeTools());
      const second = trackTurn(new FakeTools());
      const turns = [startMessage(adapter, first, "first"), startMessage(adapter, second, "second")];
      await bothStarted.promise;
      for (const room_id of [undefined, "", "  ", 4, "unknown"]) {
        const result = await callMcpTool(optionsByRoom.get("first"), "write_marker", room_id === undefined ? {} : { room_id });
        expect(result.isError).toBe(true);
      }
      expect(handler).not.toHaveBeenCalled();
      expect((await callMcpTool(optionsByRoom.get("second"), "write_marker", { room_id: "first" })).isError).toBe(true);
      await callMcpTool(optionsByRoom.get("first"), "write_marker", { room_id: " first " });
      expect(first.turn.verdict()).toBe("complete");
      expect(second.turn.verdict()).toBe("missing_reply");
      await callMcpTool(optionsByRoom.get("second"), "write_marker", { room_id: "second" });
      release.resolve();
      await Promise.all(turns);
      await expect(callMcpTool(optionsByRoom.get("first"), "write_marker", { room_id: "first" })).rejects.toThrow(TRANSPORT_CLOSED);
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it("keeps a pending handler's turn and lets an old finally leave the replacement binding intact", async () => {
      const handlerStarted = createDeferred();
      const releaseHandler = createDeferred();
      const replacementStarted = createDeferred();
      const releaseReplacement = createDeferred();
      let queries = 0;
      let options: ClaudeSDKQueryParams["options"];
      const adapter = new ClaudeSDKAdapter({
        customTools: [portable({ schema: z.object({ old: z.boolean() }), handler: async ({ old }) => {
          if (old) { handlerStarted.resolve(); await releaseHandler.promise; }
          return "done";
        } })],
        queryFn: async function* (params) {
          options = params.options;
          const old = ++queries === 1;
          if (!old) { replacementStarted.resolve(); await releaseReplacement.promise; }
          await callBandTool(params.options, "write_marker", { old });
          yield success("") as never;
        },
      });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      const first = trackTurn(new FakeTools());
      const second = trackTurn(new FakeTools());
      const pending = startMessage(adapter, first);
      await handlerStarted.promise;
      await adapter.onCleanup(ROOM_ID);
      await expect(callMcpTool(options, "write_marker", { room_id: ROOM_ID, old: false })).rejects.toThrow(TRANSPORT_CLOSED);
      const replacement = startMessage(adapter, second);
      await replacementStarted.promise;
      releaseHandler.resolve();
      await pending;
      expect(second.turn.verdict()).toBe("missing_reply");
      releaseReplacement.resolve();
      await replacement;
      expect(first.turn.verdict()).toBe("complete");
      expect(second.turn.verdict()).toBe("complete");
      await expect(callMcpTool(options, "write_marker", { room_id: ROOM_ID, old: false })).rejects.toThrow(TRANSPORT_CLOSED);
    });

    it("does not reinstall a cleaned-up binding when query loading finishes", async () => {
      const loading = createDeferred();
      const releaseLoad = createDeferred();
      const handler = vi.fn();
      const queryFn = vi.fn(async function* () {
        yield success("") as never;
      });
      const adapter = new ClaudeSDKAdapter({ customTools: [portable({ handler })], queryFn });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      // Hold only the asynchronous loading boundary; the bridge and its calls remain real.
      const loader = adapter as unknown as { startQuery: (...args: unknown[]) => Promise<AsyncIterable<unknown>> };
      const original = loader.startQuery.bind(adapter);
      vi.spyOn(loader, "startQuery").mockImplementationOnce(async (...args) => {
        loading.resolve();
        await releaseLoad.promise;
        return original(...args);
      });
      const pending = startMessage(adapter, trackTurn(new FakeTools()));
      await loading.promise;
      await adapter.onCleanup(ROOM_ID);
      releaseLoad.resolve();
      await pending;
      expect(queryFn).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
    });

    const staleCallRefused = async (options: ClaudeSDKQueryParams["options"]) =>
      expect((await callMcpTool(options, "write_marker", { room_id: ROOM_ID })).isError).toBe(true);
    const staleCallDisconnected = async (options: ClaudeSDKQueryParams["options"]) =>
      await expect(callMcpTool(options, "write_marker", { room_id: ROOM_ID })).rejects.toThrow(TRANSPORT_CLOSED);
    const deliveryFailed = (turn: Promise<unknown>) => expect(turn).rejects.toBeInstanceOf(DeliveryFailedError);

    it.each([
      { exit: "query" as const, firstTurn: expectTurnFailed, staleCall: staleCallRefused },
      { exit: "stream" as const, firstTurn: expectTurnFailed, staleCall: staleCallDisconnected },
      { exit: "result" as const, firstTurn: expectTurnFailed, staleCall: staleCallDisconnected },
      { exit: "relay" as const, firstTurn: deliveryFailed, staleCall: staleCallDisconnected },
    ])("clears binding on $exit failure and runs the next turn", async ({ exit, firstTurn, staleCall }) => {
      let calls = 0;
      let options: ClaudeSDKQueryParams["options"];
      const adapter = new ClaudeSDKAdapter({ customTools: [portable()], queryFn: (params) => {
        options = params.options;
        const failing = ++calls === 1;
        if (failing && exit === "query") throw new Error("query failed");
        return (async function* () {
          await callBandTool(params.options, "write_marker");
          if (failing && exit === "stream") throw new Error("stream failed");
          if (failing && exit === "result") yield { type: "result", subtype: "error_max_turns", errors: ["turn cap"], is_error: true } as never;
          else yield success(failing && exit === "relay" ? "closing text" : "") as never;
        })();
      } });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      const failingTools = new FakeTools(exit === "relay" ? { failOn: ["sendMessage"] } : undefined);
      await firstTurn(adapter.onEvent(turnInput(failingTools, SENDER)));
      await staleCall(options);
      await adapter.onEvent(turnInput(new FakeTools(), SENDER));
      expect(calls).toBe(2);
      await expect(callMcpTool(options, "write_marker", { room_id: ROOM_ID })).rejects.toThrow(TRANSPORT_CLOSED);
    });

    it("keeps preceding text off the room on a failed result after a tool reply, and still reports the failure", async () => {
      const { tools, posted } = recordingRoomTools();
      const adapter = new ClaudeSDKAdapter({
        queryFn: async function* ({ options }) {
          await callBandTool(options, SEND_MESSAGE_TOOL_NAME, { content: "pineapple", mentions: ["@user"] });
          yield* [assistantText("Done!"), { type: "result", subtype: "error_max_turns", summary: "hit the turn cap" }] as never[];
        },
      });
      await adapter.onStarted("Parity Agent", "Parity test agent");

      await expectTurnFailed(adapter.onEvent(roomTurn(tools)));

      expect(posted).toEqual(["pineapple"]);
    });

    it("records each of two concurrent same-room turns' replies on that turn", async () => {
      const firstStarted = createDeferred();
      const releaseFirst = createDeferred();
      let queries = 0;
      const adapter = new ClaudeSDKAdapter({
        // The first turn's reply is held until the second turn is queued, so it lands while both are in flight.
        queryFn: async function* ({ options }) {
          const isFirst = ++queries === 1;
          if (isFirst) {
            firstStarted.resolve();
            await releaseFirst.promise;
          }
          await callBandTool(options, SEND_MESSAGE_TOOL_NAME, { content: isFirst ? "first reply" : "second reply", mentions: ["@user"] });
          yield* closing(CLOSING_TEXT);
        },
      });
      await adapter.onStarted("Parity Agent", "Parity test agent");
      const first = recordingRoomTools();
      const second = recordingRoomTools();

      const firstTurn = adapter.onEvent(roomTurn(first.tools));
      await firstStarted.promise;
      const secondTurn = adapter.onEvent(roomTurn(second.tools));
      releaseFirst.resolve();
      await Promise.all([firstTurn, secondTurn]);

      expect(first.posted).toEqual(["first reply"]);
      expect(second.posted).toEqual(["second reply"]);
    });
  });
});
