import { isFailedToolOutput, type AdapterToolsProtocol } from "../../contracts/protocols";
import { asErrorMessage, toWireString } from "../../core/coercion";
import type { Logger } from "../../core/logger";
import type { LettaToolReturn, LettaToolReturnCreate } from "./client";
import type { ApprovalRequestMessage } from "./responses";

export interface LettaClientTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function toClientTools(
  toolSchemas: Array<Record<string, unknown>>,
): LettaClientTool[] {
  const result: LettaClientTool[] = [];

  for (const schema of toolSchemas) {
    if (schema.type !== "function") {
      continue;
    }

    const fn = schema.function as
      | {
          name?: string;
          description?: string;
          parameters?: Record<string, unknown>;
        }
      | undefined;

    if (!fn?.name) {
      continue;
    }

    result.push({
      name: fn.name,
      description: fn.description ?? "",
      parameters: fn.parameters ?? { type: "object", properties: {} },
    });
  }

  return result;
}

/** Runs the tool calls Letta asked the client to approve, side by side, and returns each one's result. */
export async function executeToolCalls(
  approvals: ApprovalRequestMessage[],
  tools: AdapterToolsProtocol,
  logger: Logger,
): Promise<LettaToolReturnCreate> {
  const executions = approvals.map(async (approval) => {
    const { name, arguments: argsJson, tool_call_id } = approval.tool_call;
    try {
      const args = safeParseToolArgs(argsJson, logger);
      const result = await tools.executeToolCall(name, args);
      // Band tools report most failures as a returned error, not a throw.
      return {
        status: isFailedToolOutput(result) ? ("error" as const) : ("success" as const),
        tool_call_id,
        tool_return: toWireString(result),
      };
    } catch (error) {
      logger.warn("Letta client tool execution failed", {
        tool: name,
        tool_call_id,
        error,
      });
      return {
        status: "error" as const,
        tool_call_id,
        tool_return: toWireString(asErrorMessage(error)),
      };
    }
  });

  const settled = await Promise.allSettled(executions);
  const toolReturns: LettaToolReturn[] = settled.map((result, index) => {
    if (result.status === "fulfilled") {
      return result.value;
    }
    // Should not happen — each execution already catches internally —
    // but handle defensively to avoid dropping tool results.
    const toolCallId = approvals[index].tool_call.tool_call_id;
    return {
      status: "error" as const,
      tool_call_id: toolCallId,
      tool_return: toWireString(asErrorMessage(result.reason)),
    };
  });

  return { type: "tool_return", tool_returns: toolReturns };
}

function safeParseToolArgs(
  json: string,
  logger: Logger,
): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    logger.warn(
      "Letta tool_call arguments parsed but not an object, wrapping as { raw }",
      { parsed },
    );
    return { raw: parsed };
  } catch {
    const message = `Letta tool_call arguments are not valid JSON: ${json.slice(0, 200)}`;
    logger.warn(message, { json: json.slice(0, 200) });
    throw new Error(message);
  }
}
