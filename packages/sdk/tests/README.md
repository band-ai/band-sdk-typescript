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
| `repo-guards/` | repository-wide checks: old brand names, and the size and links of agent guidance |
| `flows/` | a whole agent against a fake Band platform |
| `support/` | fakes, contracts and test utilities, see [Find a helper](#find-a-helper) |
| `fixtures/` | recorded data, its loader, and typed contracts; nothing a test starts |

CI runs `runtime/journal/` and `repo-guards/` by folder, so a test added there is picked up.

## Find a helper

`support/` is split by what a helper is. A helper that only makes sense for one
folder's tests sits in that folder, as in `examples/support/`.

| Folder | Holds |
|---|---|
| `support/fakes/band/` | stand-ins for the Band platform |
| `support/fakes/agents/` | stand-ins for agent CLIs, servers and models |
| `support/contracts/` | test suites several adapters must pass |
| `support/child-programs/` | programs a test starts as a separate process |
| `support/utils/` | small helpers, one concern per file |
| `support/live-report/` | the reporter for live runs |

The common ones. If yours is not here, look through the folder above before writing one.

| You need | Start from (under `support/`) |
|---|---|
| A whole agent on a fake Band | `BandPlatform` in `fakes/band/bandPlatform.ts` |
| The tools an adapter's turn receives | `FakeTools` in `fakes/band/fakeTools.ts` |
| Adapter tools with a `band_send_message` schema, recording the calls run | `ToolSchemaFakeTools` in `fakes/band/toolSchemaFakeTools.ts` |
| The real `AgentTools`, recording what is posted | `recordingRoom()` in `fakes/band/recordingRoom.ts` |
| An OpenCode agent in a room on a fake Band, with its own fake server | `opencodeRoom()` in `utils/opencodeRoom.ts` |
| A REST API that answers what you say | `FakeRestApi` in `fakes/band/fakeRestApi.ts` |
| A REST API seeded with people, contacts and memories | `SeededRestApi` in `fakes/band/seededRestApi.ts` |
| To assert the exact REST request a tool sends | `SpyRestApi` in `fakes/band/spyRestApi.ts` |
| The real REST client over a fake `fetch` | `buildFakeRestAdapter()` in `fakes/band/fakeRestAdapter.ts` |
| A WebSocket transport without a network | `FakeTransport` in `fakes/band/fakeTransport.ts` |
| The `phoenix` package's `Socket` and `Channel` under the real transport | `FakeSocket`, `FakeChannel` in `fakes/band/fakePhoenixSocket.ts`, loaded with `await vi.hoisted(() => import(...))` |
| A real WebSocket server speaking Phoenix | `FakePhoenixPeer` in `fakes/band/fakePhoenixPeer.ts` |
| A Band tools server with no URL to give an agent | `addresslessMcpBackend()` in `fakes/band/addresslessMcpBackend.ts` |
| Band's message endpoints under the real client | `FakeBandRoom` in `fakes/band/fakeBandRoom.ts` |
| An ACP agent in the test process | `inMemoryAgent()` in `fakes/agents/inMemoryAcpAgent.ts` |
| An editor connected to an `ACPServer` over stdio pipes | `connectEditor()` in `fakes/agents/acpEditor.ts` |
| A Codex app-server that runs one scripted turn | `codexCompleting()` in `fakes/agents/scriptedCodex.ts` |
| An ACP connection made of spies | `buildMockConnection()` in `fakes/agents/mockAcpConnection.ts` |
| A Codex app-server that plays one scripted turn | `ScriptedCodexClient` in `fakes/agents/scriptedCodexClient.ts` |
| Claude CLI, Cursor, OMP, OpenCode, TrueForge or Google ADK | `fakes/agents/fake<Name>.ts` |
| The frames a Claude CLI turn streams | `systemInit()`, `assistant()`, `result()` in `fakes/agents/claudeCliFrames.ts` |
| A Claude CLI agent on a fake Band, and its turn's Band MCP server | `started()`, `callBand()` in `utils/claudeCliTurn.ts` |
| The messages a Claude SDK query streams | `streamFrom()`, `assistantText()`, `success()` in `fakes/agents/claudeSdkStream.ts` |
| A Claude SDK turn's Band MCP server, called as Claude Code would | `callBandTool()`, `startMessage()` in `utils/claudeSdkTurn.ts` |
| A Codex app-server client that replays scripted events | `FakeCodexClient` in `fakes/agents/fakeCodexClient.ts` |
| The events a Codex turn streams | `scriptedTurnEvents()` in `fakes/agents/codexTurnEvents.ts` |
| A Letta client that replays scripted responses | `FakeLettaClient`, `assistantResponse()` in `fakes/agents/fakeLettaClient.ts` |
| Gemini replies | `geminiResponse()` in `fakes/agents/geminiResponses.ts` |
| A tool-calling model that records its requests | `CaptureToolCallingModel` in `fakes/agents/captureToolCallingModel.ts` |
| To check that a turn ends correctly | `describeTurnOutcomeContract()` in `contracts/turnOutcomeContract.ts` |
| To check that a failed post is reported | `describeDeliveryContract()` in `contracts/deliveryContract.ts` |
| To check a tool-calling loop | `describeToolRoundContract()` in `contracts/toolRoundContract.ts` |
| To wait for something to happen | `RecordLog` in `utils/recordLog.ts` |
| To hold a call and order a race | `CallHolds` in `utils/callHolds.ts` |
| A message, mention or roster | `utils/messages.ts` |
| To assert a failed turn | `utils/failures.ts` |
| A request that hangs until aborted | `utils/hangingRequests.ts` |
| The activity an agent reported | `utils/activityReports.ts` |
| A server on a free local port | `listenOnLoopback()` in `utils/loopback.ts` |
| To compile a consumer against the built SDK | `utils/compileProof.ts` |
| A temporary folder | `tmpRoot()` in `utils/tempWorkspace.ts` |
| A spy logger | `makeLoggerSpy()` in `utils/loggerSpy.ts` |
| Turn-journal files and faults | `utils/turnJournalSupport.ts` |
| A journaling agent on a fake Band: start it, seed and read its room journal | `startProcess()`, `journalRecords()` in `utils/turnJournalRuntime.ts` |
| Recorded provider traffic | `../fixtures/claudeCaptures.ts`, `../fixtures/providerTraces.ts` |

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
- `pnpm exec tsx tests/integration/activity-peer-compatibility.ts <claude-package> <letta-package> <opencode-package>` — compiles `tests/fixtures/activityPeerContracts.ts` against extracted published packages. Minimum versions are Claude SDK 0.3.224, Letta 1.7.1 and OpenCode 1.3.0; the normal SDK typecheck checks the same fixture against installed peers.
- `integration/support/liveHarness.ts` — shared live-platform plumbing (provisioning, reaping, env loading) for the baseline suite and `scripts/`.
