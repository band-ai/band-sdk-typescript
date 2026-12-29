import { realpathSync } from "node:fs";
import path from "node:path";

import { ACPClientAdapter } from "../acp";
import { assertPermissionTimeoutMs } from "../shared/permissionTimeout";
import { defaultWorkspaceRoot } from "../shared/roomWorkspace";
import { CURSOR_TRUST_WORKSPACE_FLAG, CursorRoomAgent, DEFAULT_CURSOR_ACP_COMMAND, type CursorACPAdapterOptions, type CursorDecisionSettings } from "./CursorRoomAgent";

/**
 * Runs Cursor's ACP agent, one process per room. Approvals, questions and
 * plans are answered in the room that asked, with `/cursor` commands.
 */
export class CursorACPAdapter extends ACPClientAdapter {
  protected readonly provider = "cursor-acp";
  private readonly settings: CursorDecisionSettings;
  /** Where the default layout keeps room folders, or `null` when the operator chose the command or the folders. */
  private readonly ownWorkspaceRoot: string | null;

  public constructor(options: CursorACPAdapterOptions = {}) {
    validateOptions(options);
    const env = cursorEnv(options);
    super({
      ...options,
      env,
      command: options.command ?? [...DEFAULT_CURSOR_ACP_COMMAND],
      // A key or token already authenticates the CLI; ACP `cursor_login` is the interactive
      // login, which never answers on a headless runner (https://cursor.com/docs/cli/acp).
      authMethod: hasCredential(env) ? null : CURSOR_LOGIN,
    });
    this.settings = options;
    this.ownWorkspaceRoot = options.command || options.workspaceForRoom ? null : defaultWorkspaceRoot(options.cwd);
  }

  protected override createRoom(roomId: string, workspace: string): CursorRoomAgent {
    const room = this.roomAgentOptions(roomId, workspace);
    const command = this.isOwnWorkspace(roomId, workspace) ? [...room.command, CURSOR_TRUST_WORKSPACE_FLAG] : room.command;
    return new CursorRoomAgent({ ...room, command }, this.settings);
  }

  /**
   * Whether `workspace` is the folder this adapter keeps for the room, which nobody could trust by
   * hand. A folder the operator named, or linked into the default layout, may hold someone's
   * Cursor configuration, so trusting it is their call.
   */
  private isOwnWorkspace(roomId: string, workspace: string): boolean {
    if (this.ownWorkspaceRoot === null) return false;
    // `workspace` is a real path, so only a link inside the layout makes the two differ.
    const { dir: cwd, base: directory } = path.parse(this.ownWorkspaceRoot);
    return workspace === path.join(realpathSync(cwd), directory, roomId);
  }
}

const CURSOR_LOGIN = "cursor_login";
const CREDENTIAL_ENV = ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"] as const;

/** Whether the agent process, which inherits `process.env`, starts with a credential. */
function hasCredential(env: Record<string, string> | undefined): boolean {
  const effective = { ...process.env, ...env };
  return CREDENTIAL_ENV.some((name) => Boolean(effective[name]));
}

function cursorEnv(options: CursorACPAdapterOptions): Record<string, string> | undefined {
  const env = { ...options.env };
  if (options.apiKey) env.CURSOR_API_KEY ??= options.apiKey;
  if (options.authToken) env.CURSOR_AUTH_TOKEN ??= options.authToken;
  return Object.keys(env).length > 0 ? env : undefined;
}

function validateOptions(options: CursorACPAdapterOptions): void {
  if (options.apiKey && options.authToken) throw new Error("set either apiKey or authToken, not both");
  if (Array.isArray(options.command) && options.command.length === 0) throw new Error("Cursor ACP command must not be empty");
  if (options.decisionTimeoutMs !== undefined && (!Number.isFinite(options.decisionTimeoutMs) || options.decisionTimeoutMs <= 0)) throw new Error("decisionTimeoutMs must be a positive finite number");
  if (options.maxPendingDecisions !== undefined && (!Number.isInteger(options.maxPendingDecisions) || options.maxPendingDecisions <= 0)) throw new Error("maxPendingDecisions must be a positive integer");
  // Every Cursor room resolves permissions, but per room, so the ACP check cannot see it.
  assertPermissionTimeoutMs(options.permissionTimeoutMs);
}
