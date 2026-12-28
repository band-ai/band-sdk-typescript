import { ConsoleLogger, ValidationError, type Logger } from "../../src/core";
import { DEFAULT_WS_URL, deriveDefaultRestUrl } from "../../src/platform/BandLink";

/** The two saved agents, and the port each one's Band tools are served on. */
export const ROLES = {
  implementer: { configKey: "trueforge_implementer", port: 8788, tokenVariable: "IMPLEMENTER_MCP_TOKEN" },
  reviewer: { configKey: "trueforge_reviewer", port: 8789, tokenVariable: "REVIEWER_MCP_TOKEN" },
} as const;

export type Role = keyof typeof ROLES;

/** The name of a role's connector, and of its saved agent, in TrueForge. */
export function trueForgeName(role: Role): string {
  return `band-${role}`;
}

export function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new ValidationError(`Set ${name}`);
  return value;
}

export function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** The Band platform both the agents and the demo use, unless `agent_config.yaml` names another for an agent. */
export function bandPlatform(): { wsUrl: string; restUrl: string } {
  const wsUrl = process.env.BAND_WS_URL?.trim() || DEFAULT_WS_URL;
  return { wsUrl, restUrl: process.env.BAND_REST_URL?.trim() || deriveDefaultRestUrl(wsUrl) };
}

/** Logs only what needs attention, unless `LOG_LEVEL=debug`. */
export function exampleLogger(): Logger {
  const logger = new ConsoleLogger();
  if (process.env.LOG_LEVEL?.toLowerCase() === "debug") return logger;
  const ignore = (): void => undefined;
  return { debug: ignore, info: ignore, warn: logger.warn.bind(logger), error: logger.error.bind(logger) };
}
