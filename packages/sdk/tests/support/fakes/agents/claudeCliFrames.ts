import { onTestFinished } from "vitest";

/** The session the frames below name. One process runs one session, so a test
 * that names its own sets it before building that turn's frames. */
export const SESSION_DEFAULT = "SESSION-1";
export let SESSION = SESSION_DEFAULT;

const restoreDefault = () => {
  SESSION = SESSION_DEFAULT;
};

/** Names the session for the rest of the calling test, which puts the default
 * back when it ends: the next test starts from it however Vitest shares this
 * module between files. */
export const useSession = (sessionId: string) => {
  SESSION = sessionId;
  onTestFinished(restoreDefault);
};

export const systemInit = (sessionId = SESSION) => ({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  tools: ["Bash"],
  mcp_servers: [{ name: "band", status: "connected", source: "dynamic" }],
  capabilities: [],
});

export const assistant = (...blocks: Array<Record<string, unknown>>) => ({
  type: "assistant",
  message: { role: "assistant", content: blocks },
  parent_tool_use_id: null,
  session_id: SESSION,
});

export const text = (value: string) => ({ type: "text", text: value });
export const toolUse = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id, name, input });
export const toolResult = (id: string, value: string, isError = false) => ({
  type: "tool_result",
  tool_use_id: id,
  content: value,
  ...(isError ? { is_error: true } : {}),
});
export const userFrame = (...blocks: Array<Record<string, unknown>>) => ({
  type: "user",
  message: { role: "user", content: blocks },
  parent_tool_use_id: null,
  session_id: SESSION,
});
export const result = (over: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 1,
  terminal_reason: "completed",
  result: "done",
  session_id: SESSION,
  errors: [],
  permission_denials: [],
  ...over,
});
