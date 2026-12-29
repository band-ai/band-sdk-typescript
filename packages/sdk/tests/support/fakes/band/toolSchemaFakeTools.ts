import { FakeTools } from "./fakeTools";

export class ToolSchemaFakeTools extends FakeTools {
  public readonly toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  public override getOpenAIToolSchemas(): Array<Record<string, unknown>> {
    return [
      {
        type: "function",
        function: {
          name: "band_send_message",
          description: "Send a message to the room.",
          parameters: {
            type: "object",
            properties: {
              content: { type: "string" },
              mentions: {
                type: "array",
                items: { type: "string" },
              },
            },
            required: ["content", "mentions"],
          },
        },
      },
    ];
  }

  public override async executeToolCall(toolName: string, arguments_: Record<string, unknown>): Promise<unknown> {
    this.toolCalls.push({ name: toolName, args: arguments_ });
    return { ok: true, tool: toolName };
  }
}
