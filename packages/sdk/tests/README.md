# Test Layout

Put a test in the folder for the area it covers:

| Folder | Covers |
|---|---|
| `adapters/` | framework adapters and their converters |
| `runtime/` | agent, rooms, executions, tools; `runtime/journal/` also runs on macOS and Windows in CI |
| `platform/` | `BandLink`, WebSocket transport, subscriptions |
| `client/` | REST client |
| `mcp/`, `linear/`, `core/` | the matching `src/` folder; `core/` also holds `config` and `contracts` |
| `examples/` | the scripts in `packages/sdk/examples/` |
| `packaging/` | public exports, import boundaries, the built package |
| `brand-guards/` | repository-wide checks for old brand names; CI runs them on every PR |
| `flows/` | a whole agent against a fake Band platform |
| `support/` | shared helpers, fakes and contracts, with their own tests |
| `fixtures/` | recorded data and child programs |

CI runs `runtime/journal/` and `brand-guards/` by folder, so a test added there is picked up.

`tests/baseline/` is the live baseline suite: scenarios against the real Band
platform, fanned out across every adapter in its registry, with a scenario ×
adapter scorecard. See [`baseline/README.md`](baseline/README.md).
- `pnpm run test:baseline-live` runs the scenarios (`tests/baseline/scenarios/**`), which the
  default `vitest run` excludes. Scope a run with `-t <adapter|scenario>` or a scenario path, with
  no `--`. `BAND_E2E_INCLUDE_PENDING=1` also runs the adapters marked pending. Runs nightly and on
  manual dispatch via `.github/workflows/e2e.yml`.
- The toolkit's unit tests, including the `registry.test.ts` drift guard, run in the default
  `pnpm test`.

`tests/integration/` holds runnable scripts, excluded from the default `vitest run`
(none of its files end in `.test.ts`/`.spec.ts`, vitest's default include pattern):
- `pnpm build && npx tsx tests/integration/band-sdk-core-bundler.ts` — reads `dist/`, so build first; no secrets/network needed. Runs on every PR via `.github/workflows/ci.yml`'s `test` job.
- `BAND_TRUEFORGE_LIVE_URLS=<url>,<url> pnpm exec vitest run tests/adapters/trueforge-live.test.ts` — runs `TrueForgeAdapter` against two disposable TrueForge replicas; the file says what they need.
- `pnpm exec tsx tests/integration/activity-peer-compatibility.ts <claude-package> <letta-package> <opencode-package>` — compiles `fixtures/activityPeerContracts.ts` against extracted published packages. Minimum versions are Claude SDK 0.3.224, Letta 1.7.1 and OpenCode 1.3.0; the normal SDK typecheck checks the same fixture against installed peers.
- `support/liveHarness.ts` — shared live-platform plumbing (provisioning, reaping, env loading) for the baseline suite and `scripts/`.
