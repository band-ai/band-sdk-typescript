import type { BandToolName } from "@band-ai/band-sdk-core";

import type { ToolCallEndStatus } from "../../contracts/events";
import { mcpToolSpelling, resolveBandToolName } from "../../contracts/toolSchemas";
import type { Turn } from "../../core/turn";
import type { NativeActivity } from "../../runtime/turns/workingState";
import { asOptionalRecord } from "../../core/coercion";
import type { CollectedChunk } from "./types";

// A call is pending until it reports otherwise, and ends on one of the other two.
export const PENDING = "pending";
const COMPLETED = "completed" satisfies ToolCallEndStatus;
const FAILED = "failed" satisfies ToolCallEndStatus;

export function isTerminalToolStatus(status: unknown): status is ToolCallEndStatus {
  return status === COMPLETED || status === FAILED;
}

// The `rawInput` keys each runtime reports an MCP call under, as (server,
// tool, arguments): codex-acp, then Cursor.
const MCP_INVOCATION_KEYS = [
  ["server", "tool", "arguments"],
  ["providerIdentifier", "toolName", "args"],
] as const;

/**
 * The name a tool call invoked: its MCP invocation spelled `<server>-<tool>`,
 * read from its raw input, or else its title, which some runtimes use only as
 * a display string.
 */
export function acpToolCallName(rawInput: unknown, title: string): string {
  return mcpInvocationName(rawInput) ?? title;
}

/** The MCP tool a call's arguments name as `{ server, tool }`, spelled as MCP exposes it. */
export function mcpInvocationName(rawInput: unknown): string | undefined {
  const input = asOptionalRecord(rawInput);
  if (!input) {
    return undefined;
  }
  const inputKeys = Object.keys(input);
  for (const keys of MCP_INVOCATION_KEYS) {
    const [server, tool] = [input[keys[0]], input[keys[1]]];
    const matches = inputKeys.length === keys.length && keys.every((key) => Object.hasOwn(input, key));
    if (matches && typeof server === "string" && typeof tool === "string") {
      return mcpToolSpelling(server, tool);
    }
  }
  return undefined;
}

/**
 * The Band tool a chunk names: a `tool_call`, or a `tool_result` that revises
 * the call's title or input. Cursor opens an MCP call as "MCP: tool" and names
 * it only in a later update.
 */
function namedBandTool(chunk: CollectedChunk): BandToolName | undefined {
  if (chunk.chunkType === "tool_call") {
    return resolveBandToolName(acpToolCallName(chunk.metadata.raw_input, chunk.content));
  }
  const { raw_input: rawInput, title } = chunk.metadata;
  if (chunk.chunkType !== "tool_result" || (rawInput === undefined && typeof title !== "string")) {
    return undefined;
  }
  return resolveBandToolName(acpToolCallName(rawInput, typeof title === "string" ? title : ""));
}

export function toolCallId(chunk: CollectedChunk): string | undefined {
  const id = chunk.metadata.tool_call_id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * Records on `turn` each Band tool call in one turn's chunks that completed,
 * for Band tools that ran in another process. A call completes on its own
 * `tool_call` chunk, or on a `tool_result` with the same non-empty id.
 */
export function recordBandToolCalls(chunks: readonly CollectedChunk[], turn: Turn): void {
  const calls = new Map<string, BandToolName>();
  for (const chunk of chunks) {
    const id = toolCallId(chunk);
    const named = namedBandTool(chunk);
    if (named && id) {
      calls.set(id, named);
    }
    const tool = chunk.chunkType === "tool_call" ? named : id && calls.get(id);
    if (tool && chunk.metadata.status === COMPLETED) {
      turn.recordTool(tool);
    }
  }
}

/**
 * Reports a runtime's own tool calls by id, and ends each on its terminal status.
 * With `bandToolsAreLocal`, a call that names a Band tool is skipped from then on, whichever frame names it:
 * Band executes it and reports itself, and the runtime may name it only in a later update.
 */
export function observeNativeToolCalls(native: NativeActivity, bandToolsAreLocal: boolean): (chunk: CollectedChunk) => void {
  const calls = new Map<string, { terminal: boolean; local: boolean }>();
  return (chunk) => {
    const id = toolCallId(chunk);
    if (!id) return;
    const previous = calls.get(id);
    if (previous?.terminal) return;
    const terminal = isTerminalToolStatus(chunk.metadata.status);
    const local = previous?.local || (bandToolsAreLocal && namedBandTool(chunk) !== undefined);
    calls.set(id, { terminal, local });
    if (local) {
      native.end(id); // a call first reported by kind, then named, stops being a native tool
      return;
    }
    if (terminal) native.end(id);
    else native.tool(id, nativeToolName(chunk));
  };
}

/**
 * ACP titles can contain commands; only structured tool names or categories are public detail.
 * Posted Band activity keeps this narrower rule; local observe uses `observedToolName`.
 */
function nativeToolName(chunk: CollectedChunk): string {
  const kind = typeof chunk.metadata.kind === "string" ? chunk.metadata.kind : "";
  return mcpInvocationName(chunk.metadata.raw_input) ?? kind;
}
