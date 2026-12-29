import { UnsupportedFeatureError } from "../../core/errors";

export interface LettaResponseMessage {
  id?: string;
  date?: string;
  message_type: string;
  content?: string | Array<{ text: string }>;
  reasoning?: string;
  tool_call?: {
    name: string;
    arguments: string;
    tool_call_id: string;
  };
  tool_return?: string;
  status?: string;
  tool_call_id?: string;
}

export interface LettaResponse {
  messages: LettaResponseMessage[];
  stop_reason: { stop_reason: string };
  usage?: Record<string, unknown>;
}

export interface LettaAgentCreateParams {
  name?: string;
  model?: string;
  embedding?: string;
  system?: string;
  memory_blocks?: Array<{ label: string; value: string }>;
  tools?: string[];
  include_base_tools?: boolean;
  context_window_limit?: number;
}

export interface LettaToolReturn {
  status: "success" | "error";
  tool_call_id: string;
  tool_return: string;
}

export interface LettaToolReturnCreate {
  type: "tool_return";
  tool_returns: LettaToolReturn[];
}

export interface LettaMessageCreateParams {
  messages?: Array<
    | { role: string; content: string; tool_call_id?: string }
    | LettaToolReturnCreate
  >;
  input?: string;
  client_tools?: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }>;
  max_steps?: number;
}

export interface LettaRequestOptions {
  signal?: AbortSignal | null;
}

export interface LettaClientLike {
  agents: {
    create(
      params: LettaAgentCreateParams,
      options?: LettaRequestOptions,
    ): Promise<{ id: string }>;
    delete?(agentId: string): Promise<void>;
    messages: {
      create(
        agentId: string,
        params: LettaMessageCreateParams,
        options?: LettaRequestOptions,
      ): Promise<LettaResponse>;
      createStream?(
        agentId: string,
        params: LettaMessageCreateParams,
        options?: LettaRequestOptions,
      ): Promise<AsyncIterable<unknown>>;
    };
  };
}

export type LettaClientFactory = () => Promise<LettaClientLike>;

type LettaClientCtor = typeof import("@letta-ai/letta-client/client").Letta;
type CreateParams = import("@letta-ai/letta-client/resources/agents/messages").MessageCreateParamsNonStreaming;

/** Loads the optional Letta SDK and adapts it to the client surface the adapter uses. */
export async function loadLettaClientFactory(config: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<LettaClientFactory> {
  const module: unknown = await import("@letta-ai/letta-client").catch((error: unknown) => {
    throw new UnsupportedFeatureError(
      `LettaAdapter requires optional dependency @letta-ai/letta-client. Install it with "pnpm add @letta-ai/letta-client". (${error instanceof Error ? error.message : String(error)})`,
    );
  });

  const loaded = module as { default?: LettaClientCtor; Letta?: LettaClientCtor };
  const LettaCtor = loaded.default ?? loaded.Letta;
  if (!LettaCtor) {
    throw new UnsupportedFeatureError(
      'LettaAdapter requires optional dependency @letta-ai/letta-client. Install it with "pnpm add @letta-ai/letta-client".',
    );
  }

  return async () => {
    const client = new LettaCtor({
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
    });
    return {
      agents: {
        create: async (params, options) => await client.agents.create(params, options),
        delete: async (id) => { await client.agents.delete(id); },
        messages: {
          // Keep the injected client contract; the SDK's role literals are narrower.
          create: async (id, params, options) => await client.agents.messages.create(id, params as CreateParams, options) as unknown as LettaResponse,
          createStream: async (id, params, options) => await client.agents.messages.create(id, {
            ...params as CreateParams, streaming: true, stream_tokens: false,
          }, options),
        },
      },
    };
  };
}
