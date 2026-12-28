import { ValidationError } from "../../src/core";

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
