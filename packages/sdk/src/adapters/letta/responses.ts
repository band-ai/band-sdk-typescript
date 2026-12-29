import type { AdapterToolsProtocol } from "../../contracts/protocols";
import { asOptionalRecord } from "../../core/coercion";
import { withNativeActivity } from "../../runtime/turns/workingState";
import type { LettaResponse, LettaResponseMessage } from "./client";

export function extractAssistantText(messages: LettaResponseMessage[]): string | null {
  for (const msg of messages) {
    if (msg.message_type !== "assistant_message") {
      continue;
    }

    if (typeof msg.content === "string" && msg.content.trim().length > 0) {
      return msg.content.trim();
    }

    if (Array.isArray(msg.content)) {
      const text = msg.content
        .filter(
          (c): c is { text: string } =>
            typeof c === "object" && c !== null && "text" in c,
        )
        .map((c) => c.text)
        .join("");
      if (text.trim().length > 0) {
        return text.trim();
      }
    }
  }

  return null;
}

export interface ApprovalRequestMessage extends LettaResponseMessage {
  tool_call: NonNullable<LettaResponseMessage["tool_call"]>;
}

export function extractApprovalRequests(
  messages: LettaResponseMessage[],
): ApprovalRequestMessage[] {
  return messages.filter(
    (msg): msg is ApprovalRequestMessage =>
      msg.message_type === "approval_request_message" && msg.tool_call != null,
  );
}

export function extractReasoningMessages(
  messages: LettaResponseMessage[],
): string[] {
  return messages
    .filter(
      (msg) =>
        msg.message_type === "reasoning_message" &&
        typeof msg.reasoning === "string" &&
        msg.reasoning.trim().length > 0,
    )
    .map((msg) => msg.reasoning as string);
}

/** Folds a streamed Letta turn into a non-streamed response, reporting native tool activity as it arrives. */
export async function collectLettaStream(
  stream: AsyncIterable<unknown>,
  tools: AdapterToolsProtocol,
): Promise<LettaResponse> {
  const messages: LettaResponseMessage[] = [];
  let stopReason: string | undefined;
  let usage: Record<string, unknown> | undefined;
  await withNativeActivity(tools, new Set(), async (native) => {
    for await (const value of stream) {
      const event = asOptionalRecord(value);
      if (!event || typeof event.message_type !== "string") continue;
      switch (event.message_type) {
        case "error_message":
          throw new Error(typeof event.message === "string" ? event.message : "Letta stream failed");
        case "stop_reason":
          if (typeof event.stop_reason === "string") stopReason = event.stop_reason;
          break;
        case "usage_statistics":
          usage = event;
          break;
        case "ping":
          break;
        default: {
          const message = event as unknown as LettaResponseMessage;
          messages.push(message);
          if (message.message_type === "tool_call_message" && message.tool_call?.name) native.tool(message.tool_call.tool_call_id, message.tool_call.name);
          else if (message.message_type === "tool_return_message" && message.tool_call_id) native.end(message.tool_call_id);
        }
      }
    }
  });
  if (!stopReason) throw new Error("Letta stream ended without a stop reason");
  return { messages, stop_reason: { stop_reason: stopReason }, ...(usage ? { usage } : {}) };
}
