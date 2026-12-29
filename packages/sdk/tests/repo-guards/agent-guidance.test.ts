/**
 * Agents load the root AGENTS.md in every session, and features tend to add to it. These limits
 * make growth a decision: shorten the guidance first, and raise a limit only on purpose.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(__dirname, "../../../..");
const GUIDE = "AGENTS.md";
const ROOT_LIMIT_BYTES = 22_000;
/** Codex stops adding guides once the root and nested files together reach 32 KiB (`project_doc_max_bytes`). */
const COMBINED_LIMIT_BYTES = 32 * 1024;

const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");
const size = (path: string): number => Buffer.byteLength(read(path));

/** Every AGENTS.md in the working tree that Git does not ignore. */
const guides = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", GUIDE, `**/${GUIDE}`], { cwd: REPO_ROOT, encoding: "utf8" })
  .split("\n")
  .filter((path) => path && existsSync(join(REPO_ROOT, path)));
const areaGuides = guides.filter((path) => path !== GUIDE);

/** The files `path` links to, relative to the repository root, without web links and anchors. */
function linkedFiles(path: string): string[] {
  return [...read(path).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
    .map(([, target]) => target!)
    .filter((target) => !/^[a-z]+:/.test(target))
    .map((target) => posix.join(posix.dirname(path), target));
}

describe("agent guidance", () => {
  it("finds the root guide and the area guides (sanity)", () => {
    expect(guides).toContain(GUIDE);
    expect(areaGuides).not.toHaveLength(0);
  });

  it("keeps the root guide short", () => {
    expect(size(GUIDE)).toBeLessThanOrEqual(ROOT_LIMIT_BYTES);
  });

  it.each(areaGuides)("%s fits with the root guide in what Codex loads", (path) => {
    expect(size(GUIDE) + size(path)).toBeLessThanOrEqual(COMBINED_LIMIT_BYTES);
  });

  it.each(areaGuides)("%s is linked from the root guide", (path) => {
    expect(linkedFiles(GUIDE)).toContain(path);
  });

  it.each(guides)("%s is loaded by Claude Code through the CLAUDE.md beside it", (path) => {
    expect(read(posix.join(posix.dirname(path), "CLAUDE.md")).trim()).toBe(`@${GUIDE}`);
  });

  it.each(guides)("%s links only to files that exist", (path) => {
    expect(linkedFiles(path).filter((target) => !existsSync(join(REPO_ROOT, target)))).toEqual([]);
  });
});
