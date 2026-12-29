import type {
  LettaClientLike,
  LettaRequestOptions,
  LettaResponse,
  LettaMessageCreateParams,
} from "../../../../src/adapters/letta/LettaAdapter";

export class FakeLettaClient implements LettaClientLike {
  public agentCreateCount = 0;
  public agentDeleteCount = 0;
  public readonly messageCreateCalls: Array<{
    agentId: string;
    params: LettaMessageCreateParams;
  }> = [];
  public responseBatches: LettaResponse[] = [];

  public readonly agents: LettaClientLike["agents"] = {
    create: async (_params: Record<string, unknown>, _options?: LettaRequestOptions) => {
      this.agentCreateCount += 1;
      return { id: `letta-agent-${this.agentCreateCount}` };
    },
    delete: async (_agentId: string) => {
      this.agentDeleteCount += 1;
    },
    messages: {
      create: async (
        agentId: string,
        params: LettaMessageCreateParams,
        _options?: LettaRequestOptions,
      ): Promise<LettaResponse> => {
        this.messageCreateCalls.push({ agentId, params });
        const next = this.responseBatches.shift();
        if (!next) {
          return {
            messages: [],
            stop_reason: { stop_reason: "end_turn" },
          };
        }
        return next;
      },
    },
  };
}

export function assistantResponse(content: string): LettaResponse {
  return {
    messages: [
      {
        id: "msg-1",
        message_type: "assistant_message",
        content,
      },
    ],
    stop_reason: { stop_reason: "end_turn" },
  };
}

export function approvalResponse(
  toolName: string,
  args: Record<string, unknown>,
  toolCallId = "tc-1",
): LettaResponse {
  return {
    messages: [
      {
        id: "msg-1",
        message_type: "approval_request_message",
        tool_call: {
          name: toolName,
          arguments: JSON.stringify(args),
          tool_call_id: toolCallId,
        },
      },
    ],
    stop_reason: { stop_reason: "requires_approval" },
  };
}

export function reasoningResponse(reasoning: string, content: string): LettaResponse {
  return {
    messages: [
      {
        id: "msg-1",
        message_type: "reasoning_message",
        reasoning,
      },
      {
        id: "msg-2",
        message_type: "assistant_message",
        content,
      },
    ],
    stop_reason: { stop_reason: "end_turn" },
  };
}

export const END_TURN: LettaResponse = { messages: [], stop_reason: { stop_reason: "end_turn" } };
