/**
 * Runs the implementer and the reviewer, two saved TrueForge agents, in Band.
 *
 * Run from packages/sdk:
 *   pnpm exec tsx examples/trueforge/agents.ts
 */
import { readFile } from "node:fs/promises";

import { Agent, TrueForgeAdapter, isDirectExecution, loadAgentConfig } from "../../src/index";
import { ConsoleLogger, type Logger } from "../../src/core";
import { requireEnv, ROLES, trueForgeName, type Role } from "./config";

export interface TrueForgeAgentOptions {
  baseUrl: string;
  mcpToken: string;
  mcpHost?: string;
  /** Holds the TrueForge login token. Read on every request, so another process can renew it. */
  tokenFile?: string;
  journalDir?: string;
  /** Offer the room's shared task board, where Band has it enabled. */
  withTasks?: boolean;
  logger?: Logger;
}

export function createTrueForgeAgent(role: Role, config: ReturnType<typeof loadAgentConfig>, options: TrueForgeAgentOptions): Agent {
  const { tokenFile, withTasks = false } = options;
  return Agent.create({
    adapter: new TrueForgeAdapter({
      baseUrl: options.baseUrl,
      agent: trueForgeName(role),
      bandAgentId: config.agentId,
      token: tokenFile === undefined ? undefined : async () => (await readFile(tokenFile, "utf8")).trim(),
      mcp: { connector: trueForgeName(role), authToken: options.mcpToken, host: options.mcpHost, port: ROLES[role].port },
      enableTaskTools: withTasks,
      logger: options.logger,
    }),
    config,
    logger: options.logger,
    linkOptions: { capabilities: { tasks: withTasks } },
    sessionConfig: { journalDir: options.journalDir },
  });
}

if (isDirectExecution(import.meta.url)) {
  const baseUrl = requireEnv("TRUEFORGE_BASE_URL");
  const agents = (Object.keys(ROLES) as Role[]).map((role) =>
    createTrueForgeAgent(role, loadAgentConfig(ROLES[role].configKey, process.env.BAND_AGENT_CONFIG), {
      baseUrl,
      mcpToken: requireEnv(ROLES[role].tokenVariable),
      mcpHost: process.env.BAND_MCP_HOST,
      tokenFile: process.env.TRUEFORGE_TOKEN_FILE,
      journalDir: process.env.BAND_JOURNAL_DIR,
      withTasks: process.env.BAND_TASKS === "true",
      logger: new ConsoleLogger(),
    }),
  );
  await Promise.all(agents.map((agent) => agent.run()));
}
