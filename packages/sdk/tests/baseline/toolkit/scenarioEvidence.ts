import type { AgentIdentity } from "./agents";
import { withTimeout } from "../../../src/adapters/shared/withTimeout";
import { failureEvidence } from "./failureEvidence";
import { history, MESSAGE_TYPE, readToolCalls, readToolResults, type CapturedMessage } from "./observeMessages";
import { currentProviderTrace } from "./providerDiagnostics";
import type { Room } from "./rooms";

const HISTORY_CAPTURE_TIMEOUT_MS = 2_000;

/** Durable results are collected before assertions; a failure also keeps the captured frames and the agent's own context. */
export function scenarioEvidence(room: Room, agent: AgentIdentity) {
  const providerTrace = currentProviderTrace();
  let messages: CapturedMessage[] | undefined;
  let extra: unknown;
  const read = async () => {
    messages = await history(room);
    const fromAgent = messages.filter((message) => message.senderId === agent.id);
    return {
      messages,
      calls: readToolCalls(fromAgent.filter((message) => message.messageType === MESSAGE_TYPE.ToolCall), { includeMemory: true }),
      results: readToolResults(fromAgent.filter((message) => message.messageType === MESSAGE_TYPE.ToolResult)),
      replies: fromAgent.filter((message) => message.messageType === MESSAGE_TYPE.Text),
    };
  };
  const durableHistory = async () => {
    try {
      if (!messages) await withTimeout(read(), HISTORY_CAPTURE_TIMEOUT_MS, "durable history capture timed out");
      return { messages };
    } catch (error) {
      return { historyError: error };
    }
  };
  // The first page of what the agent itself can rehydrate. A recall that missed a message absent from it is the platform's.
  const agentContext = () =>
    withTimeout(agent.rest.getChatContext({ chatId: room.id }), HISTORY_CAPTURE_TIMEOUT_MS, "agent context capture timed out")
      .then((page) => ({ agentContext: page.data }), (error: unknown) => ({ agentContextError: error }));
  const evidence = failureEvidence(async () => {
    const [durable, context] = await Promise.all([durableHistory(), agentContext()]);
    return { roomId: room.id, agentId: agent.id, extra, providerTrace,
      frames: room.messages.entries, deliveryUpdates: room.deliveryUpdates.entries, ...context, ...durable };
  }, [agent.apiKey]);
  return { ...evidence, read, record: (value: unknown) => { extra = value; } };
}
