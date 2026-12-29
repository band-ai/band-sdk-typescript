# tests

[README.md](README.md) says which folder a test belongs in and which helper to start from.
The [test conventions skill](../../../.claude/skills/band-typescript-test-conventions/SKILL.md) says how to write one.

- Before writing a fake or helper, pick one from [Find a helper](README.md#find-a-helper). Add a new shared one to that table.
- Fakes, contracts and general utilities go in `support/`, even with one user today. A helper that only makes sense for one folder's tests sits there.
- One concern per helper file, and no re-export file: import a helper from the file that defines it.
- `fixtures/` holds recorded data, its loader and typed contracts. A program a test starts goes in `support/child-programs/`.
- CI runs `runtime/journal/` and `repo-guards/` by folder. Moving either means changing `.github/workflows/` too; `scripts/release-hardening.test.mjs` pins the `repo-guards/` command.
- `baseline/scenarios/` needs a live platform: `pnpm run test:baseline-live`, never part of `vitest run`. See [baseline/README.md](baseline/README.md).
