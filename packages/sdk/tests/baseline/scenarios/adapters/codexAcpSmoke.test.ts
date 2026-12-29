/**
 * A locally installed `codex-acp` driven through the generic ACP client, off
 * the platform: a real ACP subprocess, one session reused across two prompts,
 * and each answer sent through the auto-injected Band MCP tools.
 *
 * Opt-in via `RUN_CODEX_ACP_E2E=1` (see baseline README). The baseline vitest
 * config excludes this file unless that flag is set.
 */
import { describe, expect, it } from "vitest";

import { ACPClientAdapter } from "../../../../src/adapters/acp";
import { ACP_SESSION_EVENT } from "../../../../src/converters/acp-client";
import { SEND_MESSAGE_TOOL_NAME } from "../../../../src/contracts/toolSchemas";
import { FakeAgentTools } from "../../../../src/testing";
import { makeMessage } from "../../../support/utils/messages";
import { tmpRoot } from "../../../support/utils/tempWorkspace";
import { MESSAGE_TYPE } from "../../toolkit/observeMessages";
import { CATEGORY, FLAG_ON, scenarioId } from "../../toolkit/registry";

const SCENARIO = scenarioId(CATEGORY.adapters, "codexAcpSmoke");
const OPT_IN_ENV = "RUN_CODEX_ACP_E2E";
const CODEX_ACP_COMMAND = ["codex-acp"];
/** Codex may answer a simple question in plain text, so each turn asks for the tool. */
const ANSWER_WITH_TOOL = `Send just the number to @user by calling ${SEND_MESSAGE_TOOL_NAME}.`;
/** Two turns on one session, each with the one answer it must send. */
const TURNS = [
  { question: `What is 2 + 2? ${ANSWER_WITH_TOOL}`, answer: "4" },
  { question: `What is 3 + 3? ${ANSWER_WITH_TOOL}`, answer: "6" },
];
const ROOM_ID = "codex-acp-smoke-room";

async function ask(adapter: ACPClientAdapter, tools: FakeAgentTools, question: string, isSessionBootstrap: boolean) {
  await adapter.onMessage(makeMessage(question, ROOM_ID), tools, { roomToSession: {} }, null, null, {
    isSessionBootstrap,
    roomId: ROOM_ID,
  });
}

describe(SCENARIO, () => {
  it("reuses one ACP session and answers through the Band MCP tools", async () => {
    expect(process.env[OPT_IN_ENV], `set ${OPT_IN_ENV}=${FLAG_ON} to run against a local codex-acp`).toBe(FLAG_ON);

    const adapter = new ACPClientAdapter({ cwd: tmpRoot(), command: CODEX_ACP_COMMAND, enableMcpTools: true });
    await using _stopped = { [Symbol.asyncDispose]: () => adapter.stop().catch(() => undefined) };
    const tools = new FakeAgentTools();

    await adapter.onStarted("ACP Smoke Agent", "Smoke-test agent for codex-acp");
    for (const [index, { question }] of TURNS.entries()) {
      await ask(adapter, tools, question, index === 0);
    }

    const sent = tools.toolCalls
      .filter(({ toolName }) => toolName === SEND_MESSAGE_TOOL_NAME)
      .map((call) => call.arguments.content);
    expect(sent).toEqual(TURNS.map(({ answer }) => answer));
    const sessionIds = tools.eventsSent
      .filter((event) => event.messageType === MESSAGE_TYPE.Task)
      .map((event) => event.metadata?.[ACP_SESSION_EVENT.sessionIdKey])
      .filter((id) => typeof id === "string");
    expect(sessionIds.length).toBeGreaterThanOrEqual(TURNS.length);
    expect(new Set(sessionIds).size, "one reused ACP session").toBe(1);
  });
});
