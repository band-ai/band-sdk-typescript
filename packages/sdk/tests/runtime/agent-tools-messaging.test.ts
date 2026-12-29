import { describe, expect, it } from "vitest";
import { AgentFailure } from "@band-ai/band-sdk-core";

import { RestFacade } from "../../src/client/rest/RestFacade";
import { isToolExecutorError, toLegacyToolExecutorErrorMessage } from "../../src/contracts/protocols";
import { ValidationError } from "../../src/core/errors";
import { AgentTools } from "../../src/runtime/tools/AgentTools";
import { SeededRestApi } from "../support/fakes/band/seededRestApi";

describe("AgentTools messages and events", () => {
  it("validates event message type", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
    });

    await expect(tools.sendEvent("hello", "message_created")).rejects.toBeInstanceOf(ValidationError);
  });

  it("sendFailure posts an error event whose metadata nests the failure under `failure`", async () => {
    const calls: Array<{ chatId: string; content: string; messageType: string; metadata?: Record<string, unknown> }> = [];
    class RecordingRestApi extends SeededRestApi {
      public override async createChatEvent(
        chatId: string,
        payload: { content: string; messageType: string; metadata?: Record<string, unknown> },
      ): ReturnType<SeededRestApi["createChatEvent"]> {
        calls.push({ chatId, content: payload.content, messageType: payload.messageType, metadata: payload.metadata });
        return { ok: true };
      }
    }

    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new RecordingRestApi() }),
    });

    await tools.sendFailure(new AgentFailure("acp", "agent went away", "timeout", { raw: true }));

    expect(calls).toEqual([{
      chatId: "room-1",
      content: "agent went away",
      messageType: "error",
      metadata: { failure: { provider: "acp", message: "agent went away", code: "timeout", detail: { raw: true } } },
    }]);
  });

  it("sendFailure resolves {ok:false} instead of throwing when the underlying post fails", async () => {
    class FailingRestApi extends SeededRestApi {
      public override async createChatEvent(): ReturnType<SeededRestApi["createChatEvent"]> {
        throw new Error("network down");
      }
    }

    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new FailingRestApi() }),
    });

    await expect(
      tools.sendFailure(new AgentFailure("acp", "agent went away")),
    ).resolves.toMatchObject({ ok: false, status: "failed", message: "network down" });
  });

  it("reports a failed chat event instead of throwing, unlike a failed message", async () => {
    class FailingRestApi extends SeededRestApi {
      public override async createChatEvent(): ReturnType<SeededRestApi["createChatEvent"]> {
        throw new Error("network down");
      }

      public override async createChatMessage(): ReturnType<SeededRestApi["createChatMessage"]> {
        throw new Error("network down");
      }
    }

    const warnings: Array<[string, Record<string, unknown> | undefined]> = [];
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new FailingRestApi() }),
      logger: {
        debug: () => {},
        info: () => {},
        warn: (message, context) => warnings.push([message, context]),
        error: () => {},
      },
    });

    await expect(tools.sendEvent("hello", "task")).resolves.toEqual({
      ok: false,
      status: "failed",
      message: "network down",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toBe("chat event send failed");

    await expect(tools.sendMessage("hello")).rejects.toThrow("network down");
  });

  it("still absorbs a failed chat event when the caller-supplied logger itself throws", async () => {
    class FailingRestApi extends SeededRestApi {
      public override async createChatEvent(): ReturnType<SeededRestApi["createChatEvent"]> {
        throw new Error("network down");
      }
    }

    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new FailingRestApi() }),
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {
          throw new Error("logger is broken");
        },
        error: () => {},
      },
    });

    await expect(tools.sendEvent("hello", "task")).resolves.toEqual({
      ok: false,
      status: "failed",
      message: "network down",
    });
  });

  it("wraps a failed send_event as a ToolExecutorError instead of reporting success", async () => {
    class FailingRestApi extends SeededRestApi {
      public override async createChatEvent(): ReturnType<SeededRestApi["createChatEvent"]> {
        throw new Error("network down");
      }
    }

    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new FailingRestApi() }),
    });

    const result = await tools.executeToolCall("band_send_event", {
      content: "hello",
      message_type: "task",
    });
    expect(isToolExecutorError(result)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolExecutionError",
      toolName: "band_send_event",
      message: "network down",
    });
    expect(toLegacyToolExecutorErrorMessage(result)).toContain("Error executing band_send_event");
  });

  it("validates send_message requires content field", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
    });

    const result = await tools.executeToolCall("band_send_message", {
      mentions: ["@jane"],
    });
    expect(isToolExecutorError(result)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_send_message",
    });
    expect(toLegacyToolExecutorErrorMessage(result)).toContain("Invalid arguments for band_send_message");
    expect(toLegacyToolExecutorErrorMessage(result)).toContain("content: Field required");
  });

  it("validates send_event rejects invalid message_type", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
    });

    const result = await tools.executeToolCall("band_send_event", {
      content: "hello",
      message_type: "invalid_type",
    });
    expect(isToolExecutorError(result)).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      errorType: "ToolArgumentsValidationError",
      toolName: "band_send_event",
    });
    expect(toLegacyToolExecutorErrorMessage(result)).toContain("Invalid arguments for band_send_event");
    expect(toLegacyToolExecutorErrorMessage(result)).toContain("message_type: Invalid value");
  });
});
