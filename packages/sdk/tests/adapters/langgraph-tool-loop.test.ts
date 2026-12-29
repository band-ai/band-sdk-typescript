/**
 * The built-in graph's tool loop on the installed `@langchain/langgraph`: a
 * real `createReactAgent` runs the adapter's tools against a scripted chat
 * model, so LangGraph itself decides when the run ends.
 */
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { tool } from "@langchain/core/tools";
import { Command, MemorySaver } from "@langchain/langgraph";
import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { LangGraphAdapter, type LangGraphAdapterOptions } from "../../src/adapters/langgraph";
import type { CustomToolDef } from "../../src/runtime/tools/customTools";
import { failureMessages, recordingRoom } from "../support/fakes/band/recordingRoom";
import { calls, decline, describeToolRoundContract, done, send, type ScriptedCall, type ScriptedStep } from "../support/contracts/toolRoundContract";
import { expectTurnFailed } from "../support/utils/failures";
import { makeMessage } from "../support/utils/messages";
import { NO_REPLY_TOOL_NAME } from "../../src/contracts/toolSchemas";
import type { TurnTools } from "../../src/core/turn";
import { turnInput } from "../support/contracts/turnOutcomeContract";

/** One model answer: tool calls, possibly with side text, or text alone. */
type Answer = { calls: ScriptedCall[]; text?: string } | { text: string };

/** A chat model that answers its n-th request (from 1) with `script(n)`, recording what each request saw. */
class ScriptedChatModel extends BaseChatModel {
  public readonly inputs: string[][] = [];

  public constructor(private readonly script: (request: number) => Answer) {
    super({});
  }

  public get requests(): number {
    return this.inputs.length;
  }

  public _llmType(): string {
    return "scripted";
  }

  public override bindTools(): this {
    return this;
  }

  public async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.inputs.push(messages.map((message) => message.getType()));
    const answer = this.script(this.requests);
    const message = new AIMessage({
      content: answer.text ?? "",
      tool_calls: "calls" in answer
        ? answer.calls.map((call, index) => ({ id: `call-${this.requests}-${index}`, name: call.name, args: call.args }))
        : [],
    });
    return { generations: [{ text: answer.text ?? "", message }] };
  }
}

async function runTurn(script: (request: number) => Answer, options: Omit<LangGraphAdapterOptions, "llm"> = {}, room = recordingRoom()) {
  const model = new ScriptedChatModel(script);
  const adapter = new LangGraphAdapter({ ...options, llm: model });
  await adapter.onStarted("helper", "assistant");
  const turn = adapter.onEvent(turnInput(room.tools, makeMessage("Remember: my dog is named Pixel.")));
  return { model, room, turn };
}

const contractRun = (options: Omit<LangGraphAdapterOptions, "llm">) =>
  async (script: (request: number) => ScriptedStep, customTools: CustomToolDef[]) => {
    const { model, room, turn } = await runTurn(script, { ...options, customTools });
    await turn;
    return { requests: model.requests, messages: room.messages.map((message) => message.content), failures: failureMessages(room.events) };
  };

describeToolRoundContract("LangGraphAdapter (built-in graph, streamed events)", contractRun({}));
describeToolRoundContract("LangGraphAdapter (built-in graph, invoke)", contractRun({ emitExecutionEvents: false }));

/** An `additionalTools` tool that always throws. */
const lookup: ScriptedCall = { name: "lookup", args: {} };
const flakyLookup = tool(async () => {
  throw new Error("lookup failed");
}, { name: "lookup", description: "Look something up.", schema: z.object({}) });

describe("LangGraph built-in tool loop", () => {
  it.each([false, true])("observes a nested Band decline in an opaque tool (failed sibling: %s)", async (failedSibling) => {
    let activeTools: TurnTools;
    class CapturingAdapter extends LangGraphAdapter {
      public override async onMessage(...args: Parameters<LangGraphAdapter["onMessage"]>): Promise<void> {
        activeTools = args[1];
        return super.onMessage(...args);
      }
    }
    const nested = tool(async () => {
      await activeTools.executeToolCall(NO_REPLY_TOOL_NAME, { reason: "nested" });
      return "handled";
    }, { name: "nested", description: "Decline through Band", schema: z.object({}) });
    const model = new ScriptedChatModel((request) => request === 1
      ? calls({ name: "nested", args: {} }, ...(failedSibling ? [lookup] : []))
      : calls(decline));
    const adapter = new CapturingAdapter({ llm: model, additionalTools: [nested, flakyLookup] });
    const room = recordingRoom();
    await adapter.onEvent(turnInput(room.tools));
    expect(model.requests).toBe(failedSibling ? 2 : 1);
    expect(failureMessages(room.events)).toEqual([]);
  });

  it("reports every call of the round that declines before it ends, even over a slow network", async () => {
    const { model, room, turn } = await runTurn(() => calls(send, decline), {}, recordingRoom({ latencyMs: 20 }));
    await turn;

    expect(model.requests).toBe(1);
    const reported = (type: string) => room.events
      .filter((event) => event.messageType === type)
      .map((event) => (JSON.parse(event.content) as { tool_call_id: string }).tool_call_id);
    expect(reported("tool_call")).toHaveLength(2);
    expect(new Set(reported("tool_result"))).toEqual(new Set(reported("tool_call")));
  });

  it("asks the model again when an additional tool beside the decline threw", async () => {
    const { model, room, turn } = await runTurn(
      (request) => request === 1 ? calls(lookup, decline) : request === 2 ? calls(send) : done,
      { additionalTools: [flakyLookup] },
    );
    await turn;

    expect(model.requests).toBe(3);
    expect(room.messages.map((message) => message.content)).toEqual(["Noted."]);
    expect(failureMessages(room.events)).toEqual([]);
  });

  it.each([
    ["record", (messages: ToolMessage[]) => ({ messages })],
    ["tuple", (messages: ToolMessage[]): [string, unknown][] => [["messages", messages]]],
  ])("asks the model again when an additional tool beside the decline reported an error through a %s-form Command", async (_form, update) => {
    const failingCommand = tool(async (_args: Record<string, never>, config: { toolCall?: { id?: string } }) => new Command({
      update: update([new ToolMessage({ status: "error", content: "lookup failed", tool_call_id: config.toolCall?.id ?? "" })]),
    }), { name: "lookup", description: "Look something up.", schema: z.object({}) });
    const { model, turn } = await runTurn((request) => request === 1 ? calls(lookup, decline) : done, { additionalTools: [failingCommand] });
    await turn;

    expect(model.requests).toBe(2);
  });

  it("ends at a later round that only declines, once an additional tool's throw is behind it", async () => {
    const { model, room, turn } = await runTurn((request) => request === 1 ? calls(lookup) : calls(decline), { additionalTools: [flakyLookup] });
    await turn;

    expect(model.requests).toBe(2);
    expect(room.messages).toEqual([]);
    expect(failureMessages(room.events)).toEqual([]);
  });

  it("still sees a throw when a later tool in its round appends a message of its own", async () => {
    const handoff = tool(async (_args: Record<string, never>, config: { toolCall?: { id?: string } }) => new Command({
      update: { messages: [
        new ToolMessage({ content: "Handed off.", tool_call_id: config.toolCall?.id ?? "" }),
        new AIMessage("Handing this to the billing agent."),
      ] },
    }), { name: "handoff", description: "Hand the conversation off.", schema: z.object({}) });
    const { model, turn } = await runTurn(
      (request) => request === 1 ? calls(lookup, decline, { name: "handoff", args: {} }) : done,
      { additionalTools: [flakyLookup, handoff] },
    );
    await turn;

    expect(model.requests).toBe(2);
  });

  it("never relays the side text of a round whose custom decline failed", async () => {
    const skip: CustomToolDef = { name: "skip_turn", schema: z.object({}), effect: "decline", handler: () => ({ ok: false, message: "refused" }) };
    const { model, room, turn } = await runTurn(
      (request) => request === 1 ? { calls: [{ name: "skip_turn", args: {} }], text: "I'll stay out of this one." } : calls(decline),
      { customTools: [skip] },
    );
    await turn;

    expect(model.requests).toBe(2);
    expect(room.messages).toEqual([]);
    expect(failureMessages(room.events)).toEqual([]);
  });

  it("keeps a checkpointed room's history whole after a decline, so its next turn runs normally", async () => {
    const model = new ScriptedChatModel((request) => request === 1 ? calls(decline) : { text: "Pixel it is." });
    const adapter = new LangGraphAdapter({ llm: model, checkpointer: new MemorySaver() });
    await adapter.onStarted("helper", "assistant");
    const room = recordingRoom();

    await adapter.onEvent(turnInput(room.tools, makeMessage("FYI: the walk is at noon.")));
    expect(model.requests).toBe(1);

    await adapter.onEvent({ ...turnInput(room.tools, { ...makeMessage("What is my dog called?"), id: "msg-2" }), isSessionBootstrap: false });

    expect(model.requests).toBe(2);
    expect(model.inputs[1]?.slice(-3)).toEqual(["ai", "tool", "human"]);
    expect(room.messages.map((message) => message.content)).toEqual(["Pixel it is."]);
    expect(failureMessages(room.events)).toEqual([]);
  });

  it.each([
    [{ recursionLimit: 7 }, 7],
    [{}, 50],
  ])("stops a runaway loop at recursionLimit (%o)", async (options, limit) => {
    const { room, turn } = await runTurn(() => calls(send), options);
    await expectTurnFailed(turn);

    expect(failureMessages(room.events)).toEqual([expect.stringContaining(`Recursion limit of ${limit} reached`)]);
  });

  // Three steps a round: the last round's tools step is the limit's last, so ending the run needs one more.
  it.each([3, 6, 51])("ends a decline in the last round recursionLimit %i allows", async (recursionLimit) => {
    const lastRound = recursionLimit / 3;
    const { model, room, turn } = await runTurn((request) => request < lastRound ? calls(send) : calls(decline), { recursionLimit });
    await turn;

    expect(model.requests).toBe(lastRound);
    expect(failureMessages(room.events)).toEqual([]);
  });

  it.each([
    ["an additional tool that threw", lookup],
    ["a tool the model invented", { name: "invented", args: {} }],
  ])("fails a turn whose last allowed round failed %s beside the decline", async (_label, failing) => {
    const { model, room, turn } = await runTurn(() => calls(failing, decline), { additionalTools: [flakyLookup], recursionLimit: 3 });
    await expectTurnFailed(turn);

    expect(model.requests).toBe(1);
    expect(failureMessages(room.events)).toEqual([expect.stringContaining("Recursion limit of 3 reached")]);
  });

  it.each([
    { name: "keeps the graph's own limit", ownLimit: 5, options: {}, limit: 5 },
    { name: "passes an explicit recursionLimit", ownLimit: undefined, options: { recursionLimit: 7 }, limit: 7 },
  ])("$name to a graphFactory graph", async ({ ownLimit, options, limit }) => {
    const model = new ScriptedChatModel(() => calls(send));
    const graphFactory = (tools: unknown[]) => createReactAgent({ llm: model, tools: tools as never }).withConfig({ recursionLimit: ownLimit });
    const adapter = new LangGraphAdapter({ ...options, graphFactory });
    await adapter.onStarted("helper", "assistant");
    const room = recordingRoom();
    await expectTurnFailed(adapter.onEvent(turnInput(room.tools)));

    expect(failureMessages(room.events)).toEqual([expect.stringContaining(`Recursion limit of ${limit} reached`)]);
  });

  it("fails a graphFactory graph's turn that hits its recursion limit, even after a decline", async () => {
    const model = new ScriptedChatModel(() => calls(decline));
    const adapter = new LangGraphAdapter({ recursionLimit: 3, graphFactory: (tools) => createReactAgent({ llm: model, tools: tools as never }) });
    await adapter.onStarted("helper", "assistant");
    const room = recordingRoom();
    await expectTurnFailed(adapter.onEvent(turnInput(room.tools)));

    expect(failureMessages(room.events)).toEqual([expect.stringContaining("Recursion limit of 3 reached")]);
  });

  it("leaves a graphFactory graph's loop to the graph", async () => {
    const model = new ScriptedChatModel((request) => request === 1 ? calls(decline) : done);
    const adapter = new LangGraphAdapter({ graphFactory: (tools) => createReactAgent({ llm: model, tools: tools as never }) });
    await adapter.onStarted("helper", "assistant");
    const room = recordingRoom();
    await adapter.onEvent(turnInput(room.tools));

    expect(model.requests).toBe(2);
    expect(room.messages).toEqual([]);
    expect(failureMessages(room.events)).toEqual([]);
  });
});
