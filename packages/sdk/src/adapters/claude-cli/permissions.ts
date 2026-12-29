import type { AgentEventListener } from "../../contracts/events";
import { asErrorMessage } from "../../core/coercion";
import type { Logger } from "../../core/logger";
import type { McpToolRegistration, McpToolResult } from "../../mcp/registrations";
import type { NativeActivity } from "../../runtime/workingState";
import { CLAUDE_PERMISSION_TOOL } from "./command";
import { CLOSED_GENERATION, type Generation } from "./generation";
import type { ClaudeCliAdapterOptions, ClaudePermissionEndReason, ClaudePermissionPrompt } from "./options";
import {
  encodePermissionDecision,
  parsePermissionRequest,
  type ClaudePermissionDecision,
  type ClaudePermissionRequest,
} from "./protocol";

/** What answering a permission request needs from its room. */
export interface PermissionHost {
  roomId: string;
  /** Asks the host; without it every request is declined. */
  resolvePermission: ClaudeCliAdapterOptions["resolvePermission"];
  timeoutMs: number;
  observer: AgentEventListener;
  logger: Logger;
  /** The room's session when a request is asked. */
  sessionId: () => string | null;
  /** The turn holding the room when a request is asked, whose working state shows the wait. */
  activeTurn: () => { readonly native: NativeActivity } | undefined;
}

/** The callback the CLI asks when a tool use needs approval, on Band's server. */
export function permissionRegistration(generation: Generation, host: PermissionHost): McpToolRegistration {
  return {
    name: CLAUDE_PERMISSION_TOOL,
    description: "Answers the host's permission prompts. Not for the model.",
    inputSchema: {
      type: "object",
      properties: {
        tool_name: { type: "string", description: "The tool the CLI wants to use" },
        input: { type: "object", description: "The arguments it would use" },
        tool_use_id: { type: "string", description: "The tool use being approved" },
      },
      required: ["tool_name", "input", "tool_use_id"],
    },
    execute: (args) => decidePermission(generation, host, args),
  };
}

/**
 * One permission request, answered exactly once. A request the generation has
 * already answered — a retry, or a late ask after a cancel — is refused without
 * consulting the host, so Approve can never become a standing grant.
 */
async function decidePermission(generation: Generation, host: PermissionHost, args: Record<string, unknown>): Promise<McpToolResult> {
  const request = parsePermissionRequest(args);
  if (!request) {
    return refused("The permission request was malformed.");
  }
  if (generation.revoked || generation.settled.has(request.toolUseId)) {
    return refused(CLOSED_GENERATION);
  }
  generation.settled.add(request.toolUseId);
  const turn = host.activeTurn();
  if (turn) {
    host.observer({
      type: "approval.requested",
      roomId: host.roomId,
      toolCallId: request.toolUseId,
      toolName: request.toolName,
      options: [
        { optionId: "allow", name: "Approve once", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    turn.native.wait(request.toolUseId);
  }
  let decision: ClaudePermissionDecision;
  try {
    decision = await askHost(generation, host, request);
  } finally {
    if (turn) turn.native.endWait(request.toolUseId);
  }
  host.observer({
    type: "approval.resolved",
    roomId: host.roomId,
    toolCallId: request.toolUseId,
    outcome: decision.behavior === "allow" ? "selected" : "cancelled",
    ...(decision.behavior === "allow" ? { optionId: "allow" } : {}),
  });
  return encodePermissionDecision(decision);
}

/** The host's answer, bounded by the permission timeout and the turn's end; anything else denies. */
async function askHost(generation: Generation, host: PermissionHost, request: ClaudePermissionRequest): Promise<ClaudePermissionDecision> {
  const { resolvePermission } = host;
  if (!resolvePermission) {
    // No host to ask: a Band agent does not approve its own tool calls.
    return { behavior: "deny", message: "No permission handler is configured, so this request was declined." };
  }
  const controller = new AbortController();
  generation.permissions.add(controller);
  const end = (reason: ClaudePermissionEndReason): void => {
    if (!controller.signal.aborted) {
      generation.endReason = reason;
      controller.abort(reason);
    }
  };
  const timer = setTimeout(() => end("timeout"), host.timeoutMs);
  const abandoned = new Promise<undefined>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  const prompt: ClaudePermissionPrompt = { ...request, roomId: host.roomId, sessionId: host.sessionId() ?? "" };
  try {
    const answer = await Promise.race([
      Promise.resolve()
        .then(() => resolvePermission(prompt, controller.signal))
        .catch((error: unknown) => {
          host.logger.warn("claude_cli.resolve_permission_failed", { roomId: host.roomId, error: asErrorMessage(error) });
          return undefined;
        }),
      abandoned,
    ]);
    // An answer landing after the request was given up on cannot reopen it.
    if (controller.signal.aborted || generation.revoked) {
      return { behavior: "deny", message: "This turn no longer waits for that decision." };
    }
    const decision = answer ?? { behavior: "deny", message: "The permission request was answered with nothing usable." };
    end("settled");
    return decision;
  } finally {
    clearTimeout(timer);
    generation.permissions.delete(controller);
  }
}

/** A permission request that will not be considered: denied, and flagged to the CLI. */
function refused(message: string): McpToolResult {
  return { ...encodePermissionDecision({ behavior: "deny", message }), isError: true };
}
