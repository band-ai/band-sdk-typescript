import { asOptionalRecord, toWireString } from "../../core/coercion";
import type {
  CommandExecutionItem,
  ContextCompactionItem,
  FileChangeItem,
  ImageViewItem,
  McpToolCallItem,
  PlanItem,
  ReasoningItem,
  ReviewModeItem,
  ThreadItem,
  WebSearchItem,
} from "./appServerProtocol";

type ToolLikeItem =
  | CommandExecutionItem
  | FileChangeItem
  | McpToolCallItem
  | WebSearchItem
  | ImageViewItem
  | { type: "collabAgentToolCall"; tool: string; prompt: string | null; agents?: unknown; result?: unknown };

type ThoughtLikeItem =
  | ReasoningItem
  | PlanItem
  | ContextCompactionItem
  | ReviewModeItem;

export function isToolLikeItem(item: ThreadItem): item is ToolLikeItem {
  return [
    "commandExecution",
    "fileChange",
    "mcpToolCall",
    "webSearch",
    "imageView",
    "collabAgentToolCall",
  ].includes(item.type);
}

/** The activity name of a tool item; it needs only the item's identity, so it is valid before the item completes. */
export function toolItemName(item: ToolLikeItem): string {
  switch (item.type) {
    case "commandExecution": return "exec";
    case "fileChange": return "file_edit";
    case "mcpToolCall": return `mcp:${item.server}/${item.tool}`;
    case "webSearch": return "web_search";
    case "imageView": return "view_image";
    default: return `collab:${item.tool}`;
  }
}

export function isThoughtLikeItem(item: ThreadItem): item is ThoughtLikeItem {
  return [
    "reasoning",
    "plan",
    "contextCompaction",
    "enteredReviewMode",
    "exitedReviewMode",
  ].includes(item.type);
}

export function extractToolItem(item: ToolLikeItem): [string, Record<string, unknown>, string] {
  const name = toolItemName(item);
  if (item.type === "commandExecution") {
    const args = {
      command: item.command,
      cwd: item.cwd,
    };
    const outputParts: string[] = [];
    if (item.aggregatedOutput) {
      outputParts.push(item.aggregatedOutput);
    }
    if (item.exitCode !== null) {
      outputParts.push(`exit_code=${item.exitCode}`);
    }
    return [name, args, outputParts.join("\n") || item.status];
  }

  if (item.type === "fileChange") {
    return [
      name,
      { files: item.changes.map((change) => change.path) },
      item.status,
    ];
  }

  if (item.type === "mcpToolCall") {
    const args = asOptionalRecord(item.arguments) ?? {};
    const output = item.result ?? item.error ?? "completed";
    return [name, args, toWireString(output)];
  }

  if (item.type === "webSearch") {
    return [name, { query: item.query }, toWireString(item.action ?? "completed")];
  }

  if (item.type === "imageView") {
    return [name, { path: item.path }, "viewed"];
  }

  return [
    name,
    {
      ...(item.prompt ? { prompt: item.prompt } : {}),
      ...(item.agents ? { agents: item.agents } : {}),
    },
    toWireString(item.result ?? "completed"),
  ];
}

export function extractThoughtText(item: ThoughtLikeItem): string | null {
  if (item.type === "reasoning") {
    const summary = item.summary
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .join("\n");
    if (summary) {
      return summary;
    }

    const content = item.content
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .join("\n");
    return content || null;
  }

  if (item.type === "plan") {
    return item.text || "(plan)";
  }

  if (item.type === "contextCompaction") {
    return "Context compaction performed";
  }

  return item.text ?? item.review ?? `Review mode: ${item.type}`;
}
