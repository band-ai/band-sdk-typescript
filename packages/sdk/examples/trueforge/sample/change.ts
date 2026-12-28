/**
 * The change the demo hands off: two revisions of a small fix. Each revision's
 * id is a digest of its diff, and its results come from running the checks on
 * the patched file, so neither can drift from the change it describes.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const REVISION_LENGTH = 12;

export const REQUEST = "Retry-After handling is broken: a date in the header gives NaN. Pass condition: retryDelayMs accepts seconds and HTTP dates, and never returns a negative delay.";

type RetryDelay = (header: string, now?: number) => number;

const CHECKS: ReadonlyArray<{ name: string; passes: (retryDelayMs: RetryDelay) => boolean }> = [
  { name: "seconds", passes: (retryDelayMs) => retryDelayMs("30", NOW) === 30_000 },
  { name: "zero seconds", passes: (retryDelayMs) => retryDelayMs("0", NOW) === 0 },
  { name: "future date", passes: (retryDelayMs) => retryDelayMs("Thu, 01 Jan 2026 00:01:00 GMT", NOW) === 60_000 },
  { name: "past date is not negative", passes: (retryDelayMs) => retryDelayMs("Wed, 31 Dec 2025 23:59:00 GMT", NOW) === 0 },
];

export interface Revision {
  readonly id: string;
  readonly diff: string;
  /** What the checks said about this revision, naming it. */
  readonly results: string;
}

export async function loadRevision(name: "a" | "b"): Promise<Revision> {
  const diff = await readFile(new URL(`revision-${name}.diff`, import.meta.url), "utf8");
  const base = await readFile(new URL("base.mjs", import.meta.url), "utf8");
  const id = createHash("sha256").update(diff).digest("hex").slice(0, REVISION_LENGTH);
  const { retryDelayMs } = await import(`data:text/javascript,${encodeURIComponent(applyDiff(base, diff))}`) as { retryDelayMs: RetryDelay };
  const results = CHECKS.map((check) => `- ${check.name}: ${check.passes(retryDelayMs) ? "passed" : "FAILED"}`);
  return { id, diff, results: [`Test results for revision ${id}:`, ...results].join("\n") };
}

/** Applies a one-hunk unified diff that covers the whole file. */
function applyDiff(base: string, diff: string): string {
  const hunk = diff.split("\n").slice(3).filter(Boolean);
  const kept = hunk.filter((line) => !line.startsWith("+")).map((line) => line.slice(1));
  if (kept.join("\n") !== base.trimEnd()) throw new Error("The diff does not apply to the base file");
  return hunk.filter((line) => !line.startsWith("-")).map((line) => line.slice(1)).join("\n");
}
