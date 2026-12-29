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

/** The guides Codex loads for work beside `path`: that one and every guide above it. */
const loadedWith = (path: string): string[] =>
  guides.filter((guide) => guide === GUIDE || path.startsWith(`${posix.dirname(guide)}/`));

interface Link {
  file: string;
  anchor?: string;
}

/** The repository files and headings `path` links to, relative to the repository root. */
function links(path: string): Link[] {
  return [...read(path).matchAll(/\]\(([^)#\s]*)(?:#([^)]*))?\)/g)]
    .filter(([, target]) => !/^[a-z]+:/.test(target!))
    .map(([, target, anchor]) => ({ file: target ? posix.join(posix.dirname(path), target) : path, anchor }));
}

/** GitHub's anchors for the headings of a Markdown file. */
const anchors = (path: string): string[] =>
  [...read(path).matchAll(/^#+ (.+)$/gm)].map(([, heading]) =>
    heading!.trim().toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, "").replaceAll(" ", "-"));

/** The paths in the "Go to" column of the root guide's lookup table; `<name>` stands for any folder. */
const lookupPaths = [...read(GUIDE).matchAll(/^\| [^|]+ \| (`[^|]+`) \|/gm)]
  .flatMap(([, cell]) => [...cell!.matchAll(/`([^`<]+)/g)].map(([, path]) => path!))
  .filter((path) => path.includes("/"));

describe("agent guidance", () => {
  it("finds the root guide and the area guides (sanity)", () => {
    expect(guides).toContain(GUIDE);
    expect(areaGuides).not.toHaveLength(0);
  });

  it("keeps the root guide short", () => {
    expect(size(GUIDE)).toBeLessThanOrEqual(ROOT_LIMIT_BYTES);
  });

  it.each(areaGuides)("%s fits with the guides above it in what Codex loads", (path) => {
    expect(loadedWith(path).reduce((total, guide) => total + size(guide), 0)).toBeLessThanOrEqual(COMBINED_LIMIT_BYTES);
  });

  it.each(areaGuides)("%s is linked from the root guide", (path) => {
    expect(links(GUIDE).map(({ file }) => file)).toContain(path);
  });

  it.each(guides)("%s is loaded by Claude Code through the CLAUDE.md beside it", (path) => {
    expect(read(posix.join(posix.dirname(path), "CLAUDE.md")).trim()).toBe(`@${GUIDE}`);
  });

  it.each(guides)("%s links only to files and headings that exist", (path) => {
    const broken = links(path).filter(({ file, anchor }) =>
      !existsSync(join(REPO_ROOT, file)) || (anchor !== undefined && !anchors(file).includes(anchor)));
    expect(broken).toEqual([]);
  });

  it("points the lookup table at paths that exist", () => {
    expect(lookupPaths).toContain("packages/sdk/src/runtime/");
    expect(lookupPaths.filter((path) => !existsSync(join(REPO_ROOT, path)))).toEqual([]);
  });
});
