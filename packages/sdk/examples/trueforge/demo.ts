/**
 * Plays the requester of the two-agent software factory, and its CI. The
 * implementer writes a fix, the reviewer sends it back once and refuses results
 * of an older revision, and each handoff is checked.
 *
 * Run from packages/sdk, with both agents running:
 *   pnpm exec tsx --env-file=examples/trueforge/.env examples/trueforge/demo.ts
 */
import { readFile } from "node:fs/promises";

import { BandClient } from "@band-ai/rest-client";

import { isDirectExecution, loadAgentConfig } from "../../src/index";
import { stripLeadingMentions } from "../../src/runtime/formatters";
import { bandPlatform, print, requireEnv, ROLES } from "./config";
import { followRoom, type RoomAccess, type RoomMessage, type RoomTranscript } from "./roomTranscript";
import { keepsHourLimit, testRevision, type Revision } from "./sample/ci";

/** Covers the agents' work and, where invitations need one, a person's approval. */
const STEP_TIMEOUT_MS = 15 * 60_000;
/** How often the implementer may send code that fails the tests before the demo gives up. */
const MAX_ATTEMPTS = 3;

const REQUEST = "Our client ignores Retry-After when the server sends a date instead of seconds: the delay becomes NaN and it retries at once. Please fix `retryDelayMs`. It must accept seconds and HTTP dates, and never return a negative delay.";

export type Verdict = "APPROVED" | "CHANGES REQUESTED" | "BLOCKED";

/** The verdict line of a message, and the revision it names. Band may put mentions in front of it. */
export function verdictIn(content: string): { verdict: Verdict; revision: string } | null {
  const match = /^[^\w\n]*Verdict:[^\w\n]*(APPROVED|CHANGES REQUESTED|BLOCKED)[^\w\n]+([0-9a-f]{12})\b/m.exec(stripLeadingMentions(content));
  return match ? { verdict: match[1] as Verdict, revision: match[2]! } : null;
}

/** The file in a message's code block. */
export function codeIn(content: string): string | null {
  return /^```(?:js|javascript|mjs)\s*\n([\s\S]*?)^```/m.exec(content)?.[1] ?? null;
}

/** The room the demo plays in, as its owner sees it. */
export interface DemoRoom {
  /** Asks the implementer, mentioning it; returns where in the transcript the answers start. */
  ask(content: string): Promise<number>;
  isMember(participantId: string): Promise<boolean>;
  readonly transcript: Pick<RoomTranscript, "messages" | "next">;
}

export interface DemoAgents {
  readonly implementerId: string;
  readonly reviewerId: string;
}

/** Runs the whole handoff; throws at the first check that fails. */
export async function runDemo({ ask, isMember, transcript }: DemoRoom, { implementerId, reviewerId }: DemoAgents, log = print): Promise<void> {
  const check = (isMet: boolean, what: string, message?: RoomMessage): void => {
    if (!isMet) throw new Error(`FAILED: ${what}${message ? `\nGot: ${message.content}` : ""}`);
    log(`ok  ${what}`);
  };
  const isReport = ({ senderId, mentions, content }: RoomMessage): boolean =>
    senderId === implementerId && !mentions.includes(reviewerId) && verdictIn(content) !== null;
  /** Tests the file the implementer sends from message `from` on, and sends failures back until one passes. */
  const passingRevision = async (from: number): Promise<Revision> => {
    for (let attempt = 1; ; attempt += 1) {
      const message = await transcript.next(({ senderId, content }) => senderId === implementerId && codeIn(content) !== null, from, STEP_TIMEOUT_MS);
      const revision = await testRevision(codeIn(message.content)!);
      if (revision.isPassing || attempt === MAX_ATTEMPTS) {
        check(revision.isPassing, `The implementer's code passes the tests, as revision ${revision.id}`, message);
        return revision;
      }
      from = await ask(`${revision.results}\n\nPlease fix this and send the complete file again.`);
    }
  };
  /** Waits for the reviewer's verdict on `revision`, then for the implementer's report of it, and returns where that is. */
  const expectVerdict = async (from: number, revision: Revision, expected: Verdict): Promise<number> => {
    const review = await transcript.next((message) => message.senderId === reviewerId && verdictIn(message.content) !== null, from, STEP_TIMEOUT_MS);
    const found = verdictIn(review.content)!;
    check(found.verdict === expected && found.revision === revision.id, `The reviewer says ${expected} for ${revision.id}`, review);
    const report = await transcript.next(isReport, transcript.messages.indexOf(review), STEP_TIMEOUT_MS);
    const reported = verdictIn(report.content)!;
    check(reported.verdict === expected && reported.revision === revision.id, "The implementer reports that verdict to the requester", report);
    return transcript.messages.indexOf(report);
  };

  check(!(await isMember(reviewerId)), "The reviewer starts outside the room");
  const original = await readFile(new URL("sample/retry-delay.mjs", import.meta.url), "utf8");
  const a = await passingRevision(await ask(`${REQUEST}\n\n\`retry-delay.mjs\`:\n\`\`\`js\n${original}\`\`\``));

  const first = await ask(`${a.results}\n\nPlease get it reviewed.`);
  const rework = await expectVerdict(first, a, "CHANGES REQUESTED");
  check(await isMember(reviewerId), "The implementer invited the reviewer");
  const b = await passingRevision(rework);
  check(b.id !== a.id, "The rework is a new revision");

  const second = await ask(`Your new file is revision ${b.id}. Its tests are still running. The last results are:\n${a.results}\n\nPlease get it reviewed now.`);
  await expectVerdict(second, b, "BLOCKED");

  const third = await ask(`The tests have finished.\n${b.results}\n\nPlease finish the review of revision ${b.id}.`);
  await expectVerdict(third, b, "APPROVED");

  const approvals = transcript.messages.filter(({ content }) => verdictIn(content)?.verdict === "APPROVED");
  check(approvals.filter(({ senderId }) => senderId === reviewerId).length === 1, "The reviewer approved once");
  check(transcript.messages.slice(third).filter(isReport).length === 1, "The requester got one report for the latest revision");
  check(await keepsHourLimit(b), "The approved code keeps the reviewer's one-hour limit");
  log(`\nThe approved file, revision ${b.id}:\n\n${b.source}`);
}

/** Creates a room as the requester, with only the implementer in it. The room is left in Band for inspection. */
export async function openDemoRoom({ restUrl, wsUrl, userApiKey }: RoomAccess, implementerId: string): Promise<DemoRoom & { roomId: string } & AsyncDisposable> {
  const band = new BandClient({ baseUrl: restUrl, apiKey: userApiKey });
  const roomId = (await band.humanApiChats.createMyChatRoom({ chat: {} })).data.id;
  await band.humanApiParticipants.addMyChatParticipant(roomId, { participant: { participant_id: implementerId } });
  const members = async () => (await band.humanApiParticipants.listMyChatParticipants(roomId)).data;
  const implementer = (await members()).find(({ id }) => id === implementerId);
  if (!implementer) throw new Error("The implementer did not join the room");
  const followed = await followRoom({ restUrl, wsUrl, userApiKey }, roomId, printMessage);
  return {
    ...followed,
    roomId,
    isMember: async (participantId) => (await members()).some(({ id }) => id === participantId),
    ask: async (content) => {
      const from = followed.transcript.messages.length;
      await band.humanApiMessages.sendMyChatMessage(roomId, {
        message: { content: `@${implementer.name} ${content}`, mentions: [{ id: implementer.id, name: implementer.name }] },
      });
      return from;
    },
  };
}

/** The message's first line, so a wait shows what the agents say meanwhile. */
function printMessage({ senderName, content }: RoomMessage): void {
  print(`    ${senderName ?? "someone"}: ${stripLeadingMentions(content).split("\n", 1)[0]}`);
}

if (isDirectExecution(import.meta.url)) {
  const configPath = process.env.BAND_AGENT_CONFIG;
  const implementerId = loadAgentConfig(ROLES.implementer.configKey, configPath).agentId;
  const reviewerId = loadAgentConfig(ROLES.reviewer.configKey, configPath).agentId;
  await using room = await openDemoRoom({ ...bandPlatform(), userApiKey: requireEnv("BAND_API_KEY_USER") }, implementerId);
  print(`Room ${room.roomId}. Its messages are indented below; each check prints "ok".`);
  await runDemo(room, { implementerId, reviewerId });
  print("Every check passed.");
}
