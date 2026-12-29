import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

import { DEFAULT_WORKSPACE_DIRECTORY } from "../../../src/adapters/shared/roomWorkspace";

/**
 * A fresh directory for an adapter's `cwd`, removed when the current test
 * finishes, so per-room workspaces never land inside the repo.
 */
export function tmpRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "band-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The real path of a room's default workspace under `root` (macOS maps tmp under `/private`). */
export function roomWorkspacePath(root: string, roomId: string): string {
  return path.join(realpathSync(root), DEFAULT_WORKSPACE_DIRECTORY, roomId);
}
