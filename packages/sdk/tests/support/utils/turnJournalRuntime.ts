import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { BandError } from "@band-ai/rest-client";
import { onTestFinished } from "vitest";

import { GenericAdapter, type GenericAdapterHandler } from "../../../src/adapters/GenericAdapter";
import type { Preprocessor } from "../../../src/contracts/protocols";
import type { PlatformEvent } from "../../../src/platform/events";
import type { AgentEvent } from "../../../src/contracts/events";
import { PlatformRuntime } from "../../../src/runtime";
import { TurnJournal } from "../../../src/runtime/journal/TurnJournal";
import { RoomJournal } from "../../../src/runtime/journal/RoomJournal";
import type { ContactEventConfig, SessionConfig } from "../../../src/runtime/types";
import { AGENT_API_KEY, AGENT_ID, BandPlatform } from "../fakes/band/bandPlatform";
import { RecordLog } from "./recordLog";
import { IDENTITY, diskFull, interceptJournalAppends, openRoom, recordTypes, roomFile } from "./turnJournalSupport";

export const OWNER = "owner";
/** Not `ROOM` of `turnJournalSupport.ts`, whose id has characters a file name must escape. */
export const ROOM = "room-1";
export const OTHER_ROOM = "room-2";
export const MENTION = `@[[${AGENT_ID}]]`;
/** A stop that waits for nothing: the process is killed with its turn and marks in flight. */
export const KILL = 0;

export type Handler = GenericAdapterHandler;

/**
 * One process of the agent: a runtime on `platform` journaling to `journalDir`
 * under the platform's attested identity, or not journaling without one.
 * Stopped when the test ends, if it still runs.
 */
export async function startProcess(
  platform: BandPlatform,
  journalDir: string | undefined,
  handler: Handler,
  options: {
    sessionConfig?: Omit<SessionConfig, "journalDir">;
    contactConfig?: ContactEventConfig;
    withIdentity?: boolean;
    preprocessor?: Preprocessor<PlatformEvent>;
    adapter?: typeof GenericAdapter;
  } = {},
) {
  const { sessionConfig = {}, contactConfig, withIdentity = true, preprocessor, adapter: Adapter = GenericAdapter } = options;
  const handled: string[] = [];
  const events = new RecordLog<AgentEvent>();
  const runtime = new PlatformRuntime({
    agentId: AGENT_ID,
    apiKey: AGENT_API_KEY,
    linkOptions: platform.link,
    agentConfig: { autoSubscribeExistingRooms: true },
    ...(preprocessor !== undefined ? { preprocessor } : {}),
    sessionConfig:
      journalDir === undefined
        ? sessionConfig
        : {
            ...sessionConfig,
            journalDir,
            journalPlatformIdentity:
              sessionConfig.journalPlatformIdentity ?? (withIdentity ? IDENTITY : undefined),
          },
    ...(contactConfig ? { contactConfig } : {}),
  });
  runtime.observe((event) => {
    events.record(event);
  });
  onTestFinished(async () => {
    if (runtime.state.status === "running") await runtime.stop(KILL);
  });
  await runtime.start(
    new Adapter(async (args) => {
      handled.push(String(args.message.id));
      await handler(args);
    }),
  );
  return { runtime, handled, events };
}

export function journalFile(journalDir: string, roomId: string = ROOM): string {
  return roomFile(journalDir, IDENTITY, AGENT_ID, roomId);
}

export function journalRecords(journalDir: string, roomId: string = ROOM): Promise<string[]> {
  return recordTypes(journalFile(journalDir, roomId));
}

/** Band's answer when it may hold a post and cannot say. */
export function serviceUnavailable(): BandError {
  return new BandError({ statusCode: 503, body: { error: { code: "server_error", message: "Service unavailable", request_id: "req-1" } } });
}

/** Every post the platform was asked to make, whether or not it took it. */
export function posted(platform: BandPlatform): string[] {
  return platform.rest.deliveries.map((delivery) => delivery.content);
}

/** Seeds `roomId`'s journal with `unresolved` replies that never settled, owned by no process. */
export async function seedJournal(journalDir: string, roomId: string, unresolved: number): Promise<void> {
  const file = journalFile(journalDir, roomId);
  await mkdir(path.dirname(file), { recursive: true });
  const records = [
    { t: "header", v: 2, platformIdentity: IDENTITY, agentId: AGENT_ID, roomId, at: 1 },
    ...Array.from({ length: unresolved }, (_, i) => ({ t: "reply.intent", messageId: `m-${roomId}-${i}`, publicationId: `p-${roomId}-${i}`, at: 1 })),
  ];
  await writeFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
}

export const reported = (events: RecordLog<AgentEvent>) => events.entries.filter((event) => event.type === "delivery.unrecorded");

/** Fails, as a full disk does, every journal append whose line matches `matches`; restored when the test ends. */
export function failJournalAppends(matches: (line: string) => boolean): Promise<void> {
  return interceptJournalAppends((original, self, args) =>
    typeof args[0] === "string" && matches(args[0])
      ? Promise.reject(diskFull())
      : original.apply(self, args));
}

/** A turn that replies once. */
export const answers: Handler = async ({ tools }) => {
  await tools.sendMessage("answered", ["@owner"]);
};

/** One agent's journal seeded directly: what `seed` writes under the identity, owned by no process. */
export async function seedRoomRecords(journalDir: string, roomId: string, seed: (room: RoomJournal) => Promise<unknown> | unknown): Promise<void> {
  const journals = new TurnJournal(journalDir, AGENT_ID);
  const generation = await journals.activate(IDENTITY);
  const room = await openRoom(generation, roomId);
  await seed(room);
  await generation.close();
}
