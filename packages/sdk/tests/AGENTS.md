# tests

[README.md](README.md) says which folder a test belongs in and which helper to start from.
The [test conventions skill](../../../.claude/skills/band-typescript-test-conventions/SKILL.md) says how to write one.

- Before writing a fake or helper, pick one from [Find a helper](README.md#find-a-helper). Add a new shared one to that table.
- A helper only one folder needs sits in that folder. Move it to `support/` when a second folder needs it.
- One concern per helper file, and no re-export file: import a helper from the file that defines it.
- `fixtures/` holds recorded data only. A program a test starts goes in `support/child-programs/`.
- CI runs `runtime/journal/` and `repo-guards/` by folder. Moving either means changing `.github/workflows/` too.
- `baseline/scenarios/` needs a live platform: `pnpm run test:baseline-live`, never part of `vitest run`. See [baseline/README.md](baseline/README.md).
