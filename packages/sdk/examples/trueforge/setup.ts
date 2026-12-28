/**
 * Registers the two Band connectors and saves the two agents in TrueForge.
 * Safe to run again: it updates what it created before.
 *
 * Run from packages/sdk:
 *   pnpm exec tsx --env-file=examples/trueforge/.env examples/trueforge/setup.ts
 */
import { readFile } from "node:fs/promises";

import { TrueForge } from "@truefoundry/trueforge-sdk";

import { isDirectExecution } from "../../src/index";
import { print, requireEnv, ROLES, trueForgeName, type Role } from "./config";

const DEFAULT_BAND_URL = "http://band-trueforge";
/** Adding someone to a room shares its conversation with them. */
const INVITE_TOOL = "band_add_participant";

export interface SetupOptions {
  /** A model configured in TrueForge, as `provider/model`. */
  model: string;
  /** Where TrueForge reaches the Band process, without a port. */
  bandUrl: string;
  mcpTokens: Record<Role, string>;
  /** Pause before each invitation until the session's owner approves it in TrueForge. */
  approveInvites?: boolean;
}

export async function setUpRole(client: TrueForge, role: Role, { model, bandUrl, mcpTokens, approveInvites = false }: SetupOptions): Promise<void> {
  const name = trueForgeName(role);
  await client.settings.mcpServers.createOrUpdate({
    manifest: {
      type: "remote",
      name,
      description: `Band tools for the ${role}`,
      url: `${bandUrl}:${ROLES[role].port}/mcp`,
      auth: { type: "header", headers: { Authorization: `Bearer ${mcpTokens[role]}` } },
    },
  });

  const description = `The software factory's ${role}`;
  const manifest = {
    model: { type: "fixed" as const, name: model },
    instructions: await readFile(new URL(`instructions/${role}.md`, import.meta.url), "utf8"),
    // TrueForge asks before every tool that writes unless told which ones matter.
    mcpServers: [{ name, preload: true, requireApprovalForTools: approveInvites ? [INVITE_TOOL] : [] }],
  };
  const existing = await findAgent(client, name);
  if (existing) await client.agents.update(existing, { description, manifest });
  else await client.agents.create({ name, description, manifest });
}

async function findAgent(client: TrueForge, name: string): Promise<string | undefined> {
  for await (const agent of await client.agents.list()) {
    if (agent.name === name) return agent.id;
  }
  return undefined;
}

if (isDirectExecution(import.meta.url)) {
  const client = new TrueForge({ baseUrl: requireEnv("TRUEFORGE_BASE_URL"), token: process.env.TRUEFORGE_TOKEN });
  const options: SetupOptions = {
    model: requireEnv("TRUEFORGE_MODEL"),
    bandUrl: process.env.BAND_MCP_URL ?? DEFAULT_BAND_URL,
    mcpTokens: { implementer: requireEnv(ROLES.implementer.tokenVariable), reviewer: requireEnv(ROLES.reviewer.tokenVariable) },
    approveInvites: process.env.APPROVE_INVITES === "true",
  };
  for (const role of Object.keys(ROLES) as Role[]) {
    await setUpRole(client, role, options);
    print(`Saved ${trueForgeName(role)}`);
  }
}
