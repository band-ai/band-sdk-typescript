import {
  isStructuredToolFailure,
  isToolExecutorError,
  toLegacyToolExecutorErrorMessage,
} from "../../contracts/protocols";
import { SEND_EVENT_TOOL_NAME, SEND_MESSAGE_TOOL_NAME } from "../../contracts/toolSchemas";
import { asErrorMessage, asOptionalRecord, toWireString } from "../../core/coercion";
import type { Logger } from "../../core/logger";
import type { TurnTools } from "../../core/turn";
import {
  CustomToolExecutionError,
  CustomToolValidationError,
  type CustomToolDef,
  executeCustomTool,
  findCustomToolInIndex,
} from "../../runtime/tools/customTools";
import type { CodexClientLike, CodexRpcEvent } from "./appServerClient";
import { parseDynamicToolCallParams } from "./appServerParsers";
import { safeSendEvent } from "./roomEvents";

const SILENT_REPORTING_TOOLS = new Set([
  SEND_MESSAGE_TOOL_NAME,
  SEND_EVENT_TOOL_NAME,
]);

/** Answers one request the app-server makes mid-turn: runs a tool call, declines an approval, refuses the rest. */
export async function handleServerRequest(input: {
  client: CodexClientLike;
  tools: TurnTools;
  roomId: string;
  threadId: string;
  turnId: string;
  event: CodexRpcEvent & { kind: "request" };
  enableExecutionReporting: boolean;
  customToolIndex: Map<string, CustomToolDef>;
  logger: Logger;
}): Promise<void> {
  const { client, tools, event, logger } = input;
  const requestParams = asOptionalRecord(event.params);
  if (requestParams?.threadId !== input.threadId || requestParams?.turnId !== input.turnId) {
    // Best-effort: a failed refuse must not take down the active turn, whose
    // event loop reports any throw from here as a turn failure; the stale call is already skipped.
    try {
      await client.respondError(event.id, -32602, "Server request does not belong to the active turn");
    } catch (error) {
      logger.warn("codex_adapter.stale_server_request_reply_failed", {
        roomId: input.roomId,
        threadId: input.threadId,
        turnId: input.turnId,
        requestThreadId: requestParams?.threadId,
        requestTurnId: requestParams?.turnId,
        requestId: event.id,
        error,
      });
    }
    return;
  }

  if (event.method === "item/tool/call") {
    const params = parseDynamicToolCallParams(event.params);
    if (!params) {
      await client.respondError(event.id, -32602, "Invalid params for item/tool/call");
      return;
    }
    const toolName = params.tool;
    const callId = params.callId;
    const arguments_ = params.arguments;
    const shouldReport = input.enableExecutionReporting && !SILENT_REPORTING_TOOLS.has(toolName);

    if (shouldReport) {
      await safeSendEvent(tools, logger, JSON.stringify({
        name: toolName,
        args: arguments_,
        tool_call_id: callId,
      }), "tool_call");
    }

    try {
      const customTool = findCustomToolInIndex(input.customToolIndex, toolName);
      let output: unknown;
      if (customTool) {
        try {
          output = await executeCustomTool(customTool, arguments_, tools.turn, tools);
        } catch (error) {
          output = normalizeCustomToolError(toolName, error);
        }
      } else {
        output = await tools.executeToolCall(toolName, arguments_);
      }

      const isError = isCodexToolOutputError(output);
      const responseText = renderCodexToolOutput(output);

      await client.respond(event.id, {
        contentItems: [
          {
            type: "inputText",
            text: responseText,
          },
        ],
        success: !isError,
      });

      if (shouldReport) {
        await safeSendEvent(tools, logger, JSON.stringify({
          name: toolName,
          output,
          tool_call_id: callId,
        }), "tool_result");
      }

      return;
    } catch (error) {
      const output = {
        ok: false,
        errorType: "ToolExecutionUnhandledError",
        message: asErrorMessage(error),
        toolName,
      };
      const errorText = renderCodexToolOutput(output);
      await client.respond(event.id, {
        contentItems: [
          {
            type: "inputText",
            text: errorText,
          },
        ],
        success: false,
      });

      if (shouldReport) {
        await safeSendEvent(tools, logger, JSON.stringify({
          name: toolName,
          output,
          tool_call_id: callId,
        }), "tool_result");
      }

      return;
    }
  }

  if (event.method === "item/commandExecution/requestApproval") {
    await client.respond(event.id, { decision: "decline" });
    return;
  }

  if (event.method === "item/fileChange/requestApproval") {
    await client.respond(event.id, { decision: "decline" });
    return;
  }

  await client.respondError(event.id, -32601, `Unhandled server request: ${event.method}`);
}

function isCodexToolOutputError(value: unknown): boolean {
  return isToolExecutorError(value) || isStructuredToolFailure(value);
}

function renderCodexToolOutput(value: unknown): string {
  if (isToolExecutorError(value)) {
    return toLegacyToolExecutorErrorMessage(value) ?? value.message;
  }

  if (isStructuredToolFailure(value)) {
    return `Error: ${value.message}`;
  }

  return toWireString(value);
}

function normalizeCustomToolError(
  toolName: string,
  error: unknown,
): {
  ok: false;
  errorType: string;
  message: string;
  toolName: string;
} {
  if (error instanceof CustomToolValidationError || error instanceof CustomToolExecutionError) {
    return {
      ok: false,
      errorType: error.name,
      message: error.message,
      toolName: error.toolName,
    };
  }

  return {
    ok: false,
    errorType: "CustomToolUnknownError",
    message: asErrorMessage(error),
    toolName,
  };
}
