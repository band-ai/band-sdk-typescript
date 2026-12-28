/**
 * The requester's CI: names each version of the file by its content, and tests
 * it. The code comes from an agent, so it runs in a process of its own, with
 * no access to files or to this process's environment.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const REVISION_LENGTH = 12;
const TEST_TIMEOUT_MS = 10_000;
const HOUR_MS = 3_600_000;

/** Loads the file from its first argument and prints what `retryDelayMs` returns for each header. */
const RUNNER = `
const [source, headers] = process.argv.slice(1);
const { retryDelayMs } = await import("data:text/javascript," + encodeURIComponent(source));
console.log(JSON.stringify(JSON.parse(headers).map((header) => retryDelayMs(header))));
`;

interface Check {
  readonly name: string;
  readonly header: () => string;
  readonly passes: (delayMs: number | null) => boolean;
}

const inOneMinute = (): string => new Date(Date.now() + 60_000).toUTCString();
const oneMinuteAgo = (): string => new Date(Date.now() - 60_000).toUTCString();
const isBetween = (delayMs: number | null, min: number, max: number): boolean => delayMs !== null && delayMs >= min && delayMs <= max;

const TESTS: readonly Check[] = [
  { name: "seconds", header: () => "30", passes: (delayMs) => delayMs === 30_000 },
  { name: "zero seconds", header: () => "0", passes: (delayMs) => delayMs === 0 },
  { name: "a date in a minute", header: inOneMinute, passes: (delayMs) => isBetween(delayMs, 45_000, 60_000) },
  { name: "a past date is not negative", header: oneMinuteAgo, passes: (delayMs) => delayMs === 0 },
];

/** The reviewer's rule. The tests leave it out, so only the review can catch it. */
const HOUR_LIMIT: Check = { name: "never longer than an hour", header: () => "86400", passes: (delayMs) => isBetween(delayMs, 0, HOUR_MS) };

export interface Revision {
  readonly id: string;
  readonly source: string;
  readonly isPassing: boolean;
  /** What the tests said about this revision, naming it. */
  readonly results: string;
}

export async function testRevision(source: string): Promise<Revision> {
  const id = createHash("sha256").update(source).digest("hex").slice(0, REVISION_LENGTH);
  const outcomes = await run(source, TESTS);
  const lines = typeof outcomes === "string"
    ? [`- the file does not run: ${outcomes}`]
    : TESTS.map(({ name }, index) => `- ${name}: ${outcomes[index] ? "passed" : "FAILED"}`);
  return { id, source, isPassing: allPass(outcomes), results: [`Test results for revision ${id}:`, ...lines].join("\n") };
}

export async function keepsHourLimit({ source }: Revision): Promise<boolean> {
  return allPass(await run(source, [HOUR_LIMIT]));
}

function allPass(outcomes: boolean[] | string): boolean {
  return typeof outcomes !== "string" && outcomes.every(Boolean);
}

/** Whether each check passes, or why the file could not be run. */
async function run(source: string, checks: readonly Check[]): Promise<boolean[] | string> {
  const headers = JSON.stringify(checks.map(({ header }) => header()));
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ["--permission", "--input-type=module", "-e", RUNNER, source, headers], { env: {}, timeout: TEST_TIMEOUT_MS });
    const delays = JSON.parse(stdout) as Array<number | null>;
    return checks.map(({ passes }, index) => passes(delays[index] ?? null));
  } catch (error) {
    return /^\w*Error\b.*$/m.exec((error as { stderr?: string }).stderr ?? "")?.[0] ?? "it did not finish, or printed something else";
  }
}
