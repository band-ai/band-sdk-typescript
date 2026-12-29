import { asNonEmptyString, asRecord } from "../../core/coercion";
import { findLatestTaskMetadata } from "../../converters/shared";
import type { TurnTools } from "../../core/turn";
import { customToolToOpenAISchema, type CustomToolDef } from "../../runtime/tools/customTools";
import type { DynamicToolSpec } from "./appServerProtocol";
import type { CodexAdapterConfig } from "./options";

/** A tool as offered to Codex; the schema is passed through as the tool defines it. */
export type OfferedTool = Omit<DynamicToolSpec, "inputSchema"> & { inputSchema: unknown };

export function threadStartParams(
  config: CodexAdapterConfig,
  systemPrompt: string | null,
  dynamicTools: OfferedTool[],
) {
  return {
    model: config.model ?? null,
    cwd: config.cwd ?? null,
    approvalPolicy: config.approvalPolicy ?? null,
    sandbox: config.sandboxMode ?? null,
    config: threadConfigOverrides(config),
    developerInstructions: systemPrompt,
    dynamicTools,
    experimentalRawEvents: false,
    persistExtendedHistory: true,
  };
}

export function threadResumeParams(
  threadId: string,
  config: CodexAdapterConfig,
  systemPrompt: string | null,
) {
  return {
    threadId,
    model: config.model ?? null,
    cwd: config.cwd ?? null,
    approvalPolicy: config.approvalPolicy ?? null,
    sandbox: config.sandboxMode ?? null,
    config: threadConfigOverrides(config),
    developerInstructions: systemPrompt,
    persistExtendedHistory: true,
  };
}

function threadConfigOverrides(config: CodexAdapterConfig): Record<string, unknown> | null {
  const overrides: Record<string, unknown> = {};

  if (config.skipGitRepoCheck !== undefined) {
    overrides.skip_git_repo_check = config.skipGitRepoCheck;
  }

  if (config.webSearchMode) {
    overrides.web_search = config.webSearchMode;
  }

  if (config.networkAccessEnabled !== undefined && config.sandboxMode === "workspace-write") {
    overrides.sandbox_workspace_write = {
      network_access: config.networkAccessEnabled,
    };
  }

  return Object.keys(overrides).length > 0 ? overrides : null;
}

/** Band's tools and the caller's custom ones, as Codex dynamic tools; the first of a name wins. */
export function dynamicToolSpecs(
  tools: TurnTools,
  customTools: CustomToolDef[],
  includeMemoryTools: boolean,
): OfferedTool[] {
  const specs: OfferedTool[] = [];
  const seen = new Set<string>();
  const schemas = [
    ...tools.getOpenAIToolSchemas({ includeMemory: includeMemoryTools }),
    ...customTools.map((tool) => customToolToOpenAISchema(tool)),
  ];

  for (const schema of schemas) {
    const record = asRecord(schema);
    const functionSchema = asRecord(record.function);
    const name = asNonEmptyString(functionSchema.name);
    if (!name || seen.has(name)) {
      continue;
    }

    specs.push({
      name,
      description: asNonEmptyString(functionSchema.description) ?? "",
      inputSchema: functionSchema.parameters ?? {
        type: "object",
        properties: {},
      },
    });
    seen.add(name);
  }

  return specs;
}

/** The thread an earlier session recorded in the room's history, if any. */
export function extractThreadIdFromHistory(
  raw: Array<Record<string, unknown>>,
): string | null {
  const metadata = findLatestTaskMetadata(
    raw,
    (entry) => typeof entry.codex_thread_id === "string" && entry.codex_thread_id.length > 0,
  );
  const threadId = metadata?.codex_thread_id;
  return typeof threadId === "string" && threadId.length > 0 ? threadId : null;
}
