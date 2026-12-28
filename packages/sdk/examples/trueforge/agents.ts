/**
 * Runs the implementer and the reviewer, two saved TrueForge agents, in Band.
 *
 * Run from packages/sdk:
 *   pnpm exec tsx --env-file=examples/trueforge/.env examples/trueforge/agents.ts
 */
import { readFile } from "node:fs/promises";

import { Agent, TrueForgeAdapter, isDirectExecution, loadAgentConfig } from "../../src/index";
import type { Logger } from "../../src/core";
import { bandPlatform, exampleLogger, print, requireEnv, ROLES, trueForgeName, type Role } from "./config";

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

/** Prints what the agent does, one line an event. */
function printActivity(role: Role, agent: Agent): void {
  agent.observe((event) => {
    if (event.type === "link.connected") print(`${role}: connected to Band`);
    if (event.type === "link.disconnected") print(`${role}: disconnected from Band (${event.reason})`);
    if (event.type === "turn.started") print(`${role}: working on a message in room ${event.roomId}`);
    if (event.type === "turn.completed") print(`${role}: done`);
    if (event.type === "turn.failed") print(`${role}: failed: ${event.error}`);
  });
}

if (isDirectExecution(import.meta.url)) {
  const baseUrl = requireEnv("TRUEFORGE_BASE_URL");
  const logger = exampleLogger();
  const agents = (Object.keys(ROLES) as Role[]).map((role) => {
    const saved = loadAgentConfig(ROLES[role].configKey, process.env.BAND_AGENT_CONFIG);
    const config = saved.wsUrl || saved.restUrl ? saved : { ...saved, ...bandPlatform() };
    const agent = createTrueForgeAgent(role, config, {
      baseUrl,
      mcpToken: requireEnv(ROLES[role].tokenVariable),
      mcpHost: process.env.BAND_MCP_HOST,
      tokenFile: process.env.TRUEFORGE_TOKEN_FILE,
      journalDir: process.env.BAND_JOURNAL_DIR,
      withTasks: process.env.BAND_TASKS === "true",
      logger,
    });
    printActivity(role, agent);
    return agent;
  });
  await Promise.all(agents.map((agent) => agent.run()));
}
