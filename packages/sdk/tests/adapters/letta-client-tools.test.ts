import { describe, expect, it } from "vitest";

import { LettaAdapter, type LettaClientLike, type LettaMessageCreateParams, type LettaResponse } from "../../src/adapters/letta";
import { FakeTools } from "../support/fakes/band/fakeTools";
import { makeMessage } from "../support/utils/messages";

/** A Letta server that records each message request and answers with `response`. */
function recordingClient(response: LettaResponse): { client: LettaClientLike; requests: LettaMessageCreateParams[] } {
  const requests: LettaMessageCreateParams[] = [];
  const client: LettaClientLike = {
    agents: {
      create: async () => ({ id: "letta-agent" }),
      messages: {
        create: async (_agentId, params) => {
          requests.push(params);
          return response;
        },
      },
    },
  };
  return { client, requests };
}

class SchemaTools extends FakeTools {
  public constructor(private readonly schemas: Array<Record<string, unknown>>) {
    super();
  }

  public override getOpenAIToolSchemas(): Array<Record<string, unknown>> {
    return this.schemas;
  }
}

async function turn(client: LettaClientLike, tools: FakeTools): Promise<void> {
  const adapter = new LettaAdapter({ clientFactory: async () => client });
  await adapter.onStarted("Agent", "desc");
  await adapter.onMessage(makeMessage("hello"), tools, [], null, null, { isSessionBootstrap: false, roomId: "room-1" });
}

describe("Letta client tools", () => {
  it("offers Letta only the function tools that have a name, with empty parameters where none are given", async () => {
    const { client, requests } = recordingClient({
      messages: [{ message_type: "assistant_message", content: "hi" }],
      stop_reason: { stop_reason: "end_turn" },
    });
    const tools = new SchemaTools([
      { type: "function", function: { name: "band_lookup_peers", description: "Find peers", parameters: { type: "object", properties: { page: { type: "number" } } } } },
      { type: "function", function: { name: "band_get_participants" } },
      { type: "function", function: { description: "nameless" } },
      { type: "retrieval" },
    ]);

    await turn(client, tools);

    expect(requests.map((request) => request.client_tools)).toEqual([[
      { name: "band_lookup_peers", description: "Find peers", parameters: { type: "object", properties: { page: { type: "number" } } } },
      { name: "band_get_participants", description: "", parameters: { type: "object", properties: {} } },
    ]]);
  });

  it("relays an answer Letta sends as text blocks, skipping a blank message before it", async () => {
    const { client } = recordingClient({
      messages: [
        { message_type: "assistant_message", content: "   " },
        { message_type: "assistant_message", content: [{ text: "All " }, { text: "done." }] },
      ],
      stop_reason: { stop_reason: "end_turn" },
    });
    const tools = new FakeTools();

    await turn(client, tools);

    expect(tools.messages).toEqual(["All done."]);
  });
});
