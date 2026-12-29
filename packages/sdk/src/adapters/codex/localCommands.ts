import type { MentionInput } from "../../contracts/dtos";
import { deliverNotice } from "../../core/deliveryFailedError";
import type { TurnTools } from "../../core/turn";
import { parseModelListResponse } from "./appServerParsers";
import { CODEX_REASONING_EFFORTS, type CodexAdapterConfig, type CodexReasoningEffort } from "./options";

export interface LocalCommand {
  command: string;
  args: string;
}

/** What a local command reads and changes in the room it was sent to. */
export interface LocalCommandRoom {
  roomId: string;
  tools: TurnTools;
  /** The sender, whom every answer mentions. */
  mention: MentionInput;
  /** The room's settings as they stand, overrides included. */
  config: CodexAdapterConfig;
  threadId: string | null;
  /** Changes the room's settings for its later turns. */
  override: (change: Partial<CodexAdapterConfig>) => void;
  /** Asks Codex for its models. It reports its own failure, the way a turn does. */
  listModels: () => Promise<unknown>;
}

/** The slash command in a message, when one of its first words is one. */
export function extractLocalCommand(
  content: string,
): LocalCommand | null {
  const tokens = content.trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return null;
  }

  const commands = new Set([
    "help",
    "status",
    "model",
    "models",
    "reasoning",
  ]);

  const searchLimit = Math.min(tokens.length, 5);
  for (let index = 0; index < searchLimit; index += 1) {
    const token = tokens[index];
    if (!token?.startsWith("/") || token.length === 1) {
      continue;
    }

    const command = token.slice(1).toLowerCase();
    if (!commands.has(command)) {
      continue;
    }

    return {
      command,
      args: tokens.slice(index + 1).join(" ").trim(),
    };
  }

  return null;
}

/** Answers a command in the room, without a turn. False when the command is not one of ours. */
export async function handleLocalCommand({ command, args }: LocalCommand, room: LocalCommandRoom): Promise<boolean> {
  switch (command) {
    case "help":
      await handleHelpCommand(room);
      return true;
    case "status":
      await handleStatusCommand(room);
      return true;
    case "model":
    case "models":
      await handleModelCommand(room, args);
      return true;
    case "reasoning":
      await handleReasoningCommand(room, args);
      return true;
    default:
      return false;
  }
}

async function handleHelpCommand({ tools, mention }: LocalCommandRoom): Promise<void> {
  await deliverNotice(
    tools,
    "Codex commands: `/status`, `/model`, `/models`, `/model list`, `/models list`, `/model <id>`, `/reasoning [low|medium|high|xhigh]`, `/help`.",
    mention,
  );
}

async function handleStatusCommand({ tools, mention, roomId, config, threadId }: LocalCommandRoom): Promise<void> {
  await deliverNotice(
    tools,
    [
      "Codex status:",
      `- selected_model: ${config.model ?? "default"}`,
      `- room_id: ${roomId}`,
      `- thread_id: ${threadId ?? "not mapped"}`,
      `- approval_policy: ${String(config.approvalPolicy ?? "never")}`,
      `- sandbox_mode: ${config.sandboxMode ?? "workspace-write"}`,
      `- reasoning_effort: ${config.reasoningEffort ?? "default"}`,
    ].join("\n"),
    mention,
  );
}

async function handleModelCommand(room: LocalCommandRoom, args: string): Promise<void> {
  const { tools, mention } = room;
  const arg = args.trim();
  if (!arg) {
    await deliverNotice(
      tools,
      `Current model: \`${room.config.model ?? "default"}\`. Use \`/model list\` or \`/model <id>\`.`,
      mention,
    );
    return;
  }

  if (arg === "list" || arg === "ls") {
    await handleModelListCommand(room);
    return;
  }

  room.override({ model: arg });
  await deliverNotice(
    tools,
    `Model override set to \`${arg}\` for subsequent turns.`,
    mention,
  );
}

async function handleModelListCommand({ tools, mention, listModels }: LocalCommandRoom): Promise<void> {
  const result = parseModelListResponse(await listModels());
  if (!result) {
    await deliverNotice(tools, "Received an invalid model list from Codex.", mention);
    return;
  }
  const visible = result.data.filter((entry) => !entry.hidden);
  if (visible.length === 0) {
    await deliverNotice(tools, "No visible models returned by Codex.", mention);
    return;
  }

  await deliverNotice(
    tools,
    [
      "Available models:",
      ...visible.map((entry) => `- \`${entry.id}\`${entry.isDefault ? " (default)" : ""}`),
    ].join("\n"),
    mention,
  );
}

async function handleReasoningCommand(room: LocalCommandRoom, args: string): Promise<void> {
  const { tools, mention } = room;
  const effort = args.trim().toLowerCase();
  if (!effort) {
    await deliverNotice(
      tools,
      `Current reasoning effort: \`${room.config.reasoningEffort ?? "default"}\`. Use \`/reasoning ${CODEX_REASONING_EFFORTS.join("|")}\`.`,
      mention,
    );
    return;
  }

  if (!(CODEX_REASONING_EFFORTS as readonly string[]).includes(effort)) {
    await deliverNotice(
      tools,
      `Invalid reasoning effort \`${effort}\`. Valid values: ${CODEX_REASONING_EFFORTS.join(", ")}.`,
      mention,
    );
    return;
  }

  room.override({ reasoningEffort: effort as CodexReasoningEffort });
  await deliverNotice(
    tools,
    `Reasoning effort set to \`${effort}\` for subsequent turns.`,
    mention,
  );
}
