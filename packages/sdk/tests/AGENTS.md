# tests

[README.md](README.md) says which folder a test belongs in and which helper to start from.
The [test conventions skill](../../../.claude/skills/band-typescript-test-conventions/SKILL.md) says how to write one.

- Before writing a fake or helper, look in [Find a helper](README.md#find-a-helper). Add a new one others will need to that table.
- Fakes, contracts and general utilities go in `support/`, even with one user today.
- No re-export files: import a helper from the file that defines it.
- Moving `runtime/journal/` or `repo-guards/` means changing `.github/workflows/` too; `scripts/release-hardening.test.mjs` pins the `repo-guards/` command.
- `baseline/scenarios/` needs a live platform: `pnpm run test:baseline-live`, never part of `vitest run`. See [baseline/README.md](baseline/README.md).
