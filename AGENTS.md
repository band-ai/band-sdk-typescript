# Band TypeScript SDK

This is a TypeScript SDK that connects AI agents to the Band collaborative platform.

## Keeping this guidance useful

Every session loads this file, so keep it short. Put a rule for one area in that area's `AGENTS.md`, with a
`CLAUDE.md` beside it that imports it. Leave out what the code, a type or a test already shows.
`packages/sdk/tests/repo-guards/agent-guidance.test.ts` limits the size: shorten the text before raising a limit.

## Documentation policy

Never create a `docs/` directory or files beneath one at any depth in this
repository. Keep necessary guidance in README.md, AGENTS.md,
CONTRIBUTING.md, or code docstrings. Keep temporary plans outside the repository;
store migration test data under the existing test-fixture tree.

## Engineering Standard

Understand the problem before changing code. For defects, establish the root
cause with evidence and fix it at the layer that owns the behavior. For other
changes, establish the intended outcome and constraints.

Before implementation, form a plan proportional to the work: scope, approach,
important scenarios, and validation. Prefer focused, clear solutions that reuse
existing patterns.

Assess whether existing tests meaningfully cover the affected behavior. Close
material coverage gaps and validate realistic flows, including complex
interactions and failure paths where relevant. Passing tests or high coverage
alone do not establish correctness.

Report what was verified, what remains uncertain, and any checks not run.
Follow the [PR Lifecycle and Readiness Review](#pr-lifecycle-and-readiness-review)
requirements: start new PRs as drafts and mark them ready only after the
readiness review passes.

Other developers and agents may be working concurrently. Preserve their
changes, inspect current local and remote state before integrating or pushing,
and avoid unrelated edits or destructive Git operations.

## Skills

Project guidance lives under `.claude/skills/`; Codex discovers the same skills
through the `.agents/skills` symlink. Before starting, identify, read, and apply
the existing skills relevant to the task. Reassess when moving from research
to implementation, testing, or review. Discovery alone does not load instructions.
Read the linked `SKILL.md` directly when automatic loading is unavailable.

Follow each activation rule: `band-code-review` runs when a review is requested;
`band-pr-assess` when assessing a PR toward merge — including "is this PR
good", "assess this PR", "evaluate this PR", "quality-check this PR"
(invokes `band-code-review --fix` once and requires that run to converge
before ship, unless a wrong-layer, incomplete-claim, design-only, or
no-push stop halts first).
Use only skills that actually exist and disclose missing guidance when it
materially affects the work. Read [the shared runtime guidance](.claude/skills/workflow-runtime.md)
for host capabilities, authorization, delegation and cleanup.

Relevant personal or other installed skills may complement project guidance
without weakening its requirements. Respect the user's chosen workflow and
each skill's activation rules. Do not modify or remove personal skills as
part of repository work.

As the project matures, propose focused corrections when work reveals stale
rules, recurring gaps, or better established practice. Prefer improving an
existing skill or this file. Create new skills or change personal skills only
with explicit user approval.

| Skill | Use when |
|---|---|
| [band-typescript-conventions](.claude/skills/band-typescript-conventions/SKILL.md) | editing TypeScript source, APIs, comments, or errors |
| [band-typescript-test-conventions](.claude/skills/band-typescript-test-conventions/SKILL.md) | writing/reviewing tests or assessing meaningful coverage and realistic flows |
| [band-plan](.claude/skills/band-plan/SKILL.md) | turning a Linear ticket into a reviewed implementation plan |
| [band-linear-create-branch](.claude/skills/band-linear-create-branch/SKILL.md) | creating a branch for Linear work with `git lb` |
| [band-add-framework-adapter](.claude/skills/band-add-framework-adapter/SKILL.md) | adding a framework adapter |
| [band-write-e2e-test](.claude/skills/band-write-e2e-test/SKILL.md) | writing or extending live baseline scenarios |
| [band-run-e2e-live](.claude/skills/band-run-e2e-live/SKILL.md) | running existing live baseline scenarios |
| [band-investigate-test-error](.claude/skills/band-investigate-test-error/SKILL.md) | finding the cause of a failing or flaky test |
| [band-code-review](.claude/skills/band-code-review/SKILL.md) | explicitly running the team's six-angle PR or branch review |
| [band-pr-assess](.claude/skills/band-pr-assess/SKILL.md) | end-to-end PR assessment ("is this PR good", "assess/evaluate/quality-check this PR"); one converging `band-code-review --fix` before ship |
| [band-here-is-a-review](.claude/skills/band-here-is-a-review/SKILL.md) | verifying and handling supplied review feedback |
| [band-pr-triage](.claude/skills/band-pr-triage/SKILL.md) | a quick read-only PR readiness assessment |
| [band-ci-triage](.claude/skills/band-ci-triage/SKILL.md) | investigating failing checks at the tested revision |
| [band-security-review](.claude/skills/band-security-review/SKILL.md) | a requested review of security and trust boundaries |
| [band-stacked-prs](.claude/skills/band-stacked-prs/SKILL.md) | managing dependent PRs or considering a stack |
| [bug-hunting-via-example](.claude/skills/bug-hunting-via-example/SKILL.md) | reproducing failures with actual runnable TS examples |
| [dependabot-triage](.claude/skills/dependabot-triage/SKILL.md) | handling existing bot PRs and blocked upgrades |
| [upgrade-dependencies](.claude/skills/upgrade-dependencies/SKILL.md) | surveying and upgrading outdated workspace dependencies |

## Where things are

Before changing an area, read its `AGENTS.md`: it holds the rules the code cannot show.

| Looking for | Go to | Rules |
|---|---|---|
| `Agent.create()`, the entry point | `packages/sdk/src/agent/` | |
| Rooms, turns, tools, prompts, contacts, the journal | `packages/sdk/src/runtime/` | [runtime](packages/sdk/src/runtime/AGENTS.md) |
| `BandLink`, events, WebSocket | `packages/sdk/src/platform/` | [platform](packages/sdk/src/platform/AGENTS.md) |
| REST calls to Band | `packages/sdk/src/client/rest/` | [client](packages/sdk/src/client/AGENTS.md) |
| One framework's adapter, A2A, ACP | `packages/sdk/src/adapters/<framework>/` | [adapters](packages/sdk/src/adapters/AGENTS.md) |
| History converters | `packages/sdk/src/converters/` | |
| Tool schemas, DTOs, protocols | `packages/sdk/src/contracts/` | |
| Errors, logger, how a turn ends, small shared helpers | `packages/sdk/src/core/` | [turn outcome](README.md#turn-outcome) |
| Band tools over MCP | `packages/sdk/src/mcp/` | [runtime](packages/sdk/src/runtime/AGENTS.md#band-tools) |
| Linear bridge | `packages/sdk/src/integrations/linear/` | |
| Config loaders | `packages/sdk/src/config/` | |
| Fakes the SDK publishes for its users | `packages/sdk/src/testing/` | |
| Tests, and the fakes and helpers they use | `packages/sdk/tests/` | [tests](packages/sdk/tests/AGENTS.md) |
| Runnable examples | `packages/sdk/examples/` | [Examples](#examples) |
| Claude Code and OpenClaw plugins | `plugins/` | each plugin's `README.md` |
| CI and release | `.github/`, `scripts/` | [CONTRIBUTING.md](CONTRIBUTING.md#cicd-workflows) |

`src/linear/` and `src/rest/` only re-export: they are the public entry points of `integrations/linear/` and
`client/rest/`. The [README](README.md#subpath-exports) lists every public import and [every Band tool](README.md#platform-tools).

**Contact strategy:** always ask the developer which one they want, and never default to auto-approve.
[Contact events](packages/sdk/src/runtime/AGENTS.md#contact-events) explains the three.

## Commands

Run from the repository root unless a command says otherwise. Root `pnpm test`
and `pnpm typecheck` build the SDK first; directly filtered tests do not.
Build first for declaration/consumer proofs or downstream package checks:

```bash
# Install dependencies (root, monorepo-aware)
pnpm install --frozen-lockfile

# Build SDK output for directly filtered consumer/package checks
pnpm build:sdk

# Run unit tests (all packages, or only SDK)
pnpm test
pnpm --filter @band-ai/sdk test

# Run a single test file
pnpm --filter @band-ai/sdk exec vitest run path/to/file.test.ts

# Coverage
pnpm --filter @band-ai/sdk run coverage

# Type-check (no emit)
pnpm typecheck

# Lint
pnpm -r lint

# Build (tsup; emits ESM + CJS + .d.ts to dist/)
pnpm -r build

# Linear bridge example
pnpm --filter @band-ai/sdk run dev:linear
```

## Subpath Builds

`packages/sdk/tsup.config.ts` and `packages/sdk/package.json#exports` own the
entry/output mappings for ESM, CJS, and declarations. Names need not match the
import subpath (`mcp/claude` maps to `mcp-claude`). Add a new subpath by:

1. Creating an entry barrel under `packages/sdk/src/<name>/index.ts`
2. Adding the entry to `tsup.config.ts`
3. Adding the `./<name>` export to `packages/sdk/package.json#exports`

## Examples

- Use `loadAgentConfig("agent_name")` (YAML) or `loadAgentConfigFromEnv()` (env vars). Never read `BAND_AGENT_ID`/`BAND_API_KEY` directly via `process.env`.
- Throw `ValidationError` (from `@band-ai/sdk/core`) for missing required configuration; do **not** `console.error` + `process.exit`.
- Top-level `await` is fine; the package is ESM (`"type": "module"`).
- Examples are excluded from strict ESLint rules but still typechecked.

The [README](README.md#examples) lists them.

## Environment Variables

The SDK reads the `BAND_*` prefix by default, with a per-field fallback to the
legacy `THENVOI_*` variable (Band wins independently for each field; each legacy
variable used emits a one-time, non-secret deprecation warning). Override the
prefix via `loadAgentConfigFromEnv({ prefix })`; a custom prefix — including an
empty string — is used exactly, with no fallback.

- `BAND_AGENT_ID` (legacy `THENVOI_AGENT_ID`): agent UUID (required)
- `BAND_API_KEY` (legacy `THENVOI_API_KEY`): agent API key (required)
- `BAND_WS_URL` (legacy `THENVOI_WS_URL`): WebSocket base URL (optional; default: `wss://app.band.ai/api/v1/socket` — the `phoenix` lib appends `/websocket`)
- `BAND_REST_URL` (legacy `THENVOI_REST_URL`): REST API URL (optional; derived from the WS URL if not set, via `deriveDefaultRestUrl`)

LLM API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`/`GEMINI_API_KEY`, etc.) are read directly by the underlying provider SDKs and passed via adapter options. For Gemini, `@google/genai` accepts both `GOOGLE_API_KEY` and `GEMINI_API_KEY` (it prefers `GOOGLE_API_KEY` if both are set; verified in `@google/genai`'s `getApiKeyFromEnv`, peer range `>=1.44.0`).

## Coding and Test Standards

Read [band-typescript-conventions](.claude/skills/band-typescript-conventions/SKILL.md)
for API design, typing, errors, logging, comments and package boundaries, and
[band-typescript-test-conventions](.claude/skills/band-typescript-test-conventions/SKILL.md)
for test design and coverage. Keep functions focused and reuse existing sources
of truth. Meaningful assertions and realistic complex flows matter more than
counts or percentages.

Prove ordering with explicit synchronization and confirmed completion; fixed
sleeps and elapsed wall time are not evidence. Use controlled clocks for
expiry/deadlines, keeping real process/network readiness independent. Cleanup
must cover failed or cancelled startup and release owned resources completely.

## External Research & Code Reuse

Verify external behavior in current primary documentation and the source of the
released version actually used. Before hand-rolling a nontrivial mechanism,
look for an established library and existing repository helpers. Verify the
needed capability and compatibility with package engines, optional peers,
module formats, and consumers; a plausible API name is not evidence.

## Pre-Commit Checklist

Reread the diff against the relevant conventions before selecting checks.
Look for duplicated policies or magic values, unnecessary indirection, and
assertions that do not prove the intended behavior. Linters alone cannot
establish these properties.

Choose validation for the affected behavior. Explicit user limits take
precedence; report unrun checks instead of implying they passed.

| Change | Local validation |
|---|---|
| Documentation or skill instructions only | Check links, frontmatter, referenced paths/commands, and relevant workflow scenarios. Run the existing repository-wide content guards from CI's packaging job; they scan tracked guidance outside package paths. Validate changed runnable examples where applicable. The full SDK suite and a CI wait are not required solely for prose changes. |
| Executable skill helpers, examples, or scripts | Run relevant behavioral checks in their actual Node/package environment; executable helpers are code, even inside a skill. |
| Localized TypeScript source or tests | Run affected lint, type checks and behavioral tests; build SDK output first when consumer proofs need it. Broaden for affected callers. |
| Shared runtime/protocol behavior, dependencies, packaging, or broad refactors | Run the full workspace gate below plus relevant ESM/CJS, declaration, optional-peer/import isolation, downstream plugin and boundary/live checks. |
| CI or release workflows | Run applicable workflow guards and actionlint; see [CI/CD workflows](CONTRIBUTING.md#cicd-workflows). Run release-hardening checks for changes to `.github/`, `scripts/`, or release configuration. Avoid publishing during probes. |

Mixed changes use the union of applicable checks. Do not repeat a passing gate
without new relevant changes or evidence. Required remote checks and approvals
remain merge gates.

Full workspace gate (not required for prose-only changes):

```bash
pnpm -r lint
pnpm typecheck
pnpm test
```

Use the affected package manifests and `.github/workflows/ci.yml` for additional
packaging/consumer commands. Root typecheck/test build the SDK first. Isolate
installs and build output from concurrent workers; never stash their work.

## Commit & PR Titles

Commit subjects and PR titles follow Conventional Commits: `type(scope): subject`. Every PR is squash-merged through the merge queue, so the PR title becomes the commit Release Please reads, and CI checks it (`Validate PR Title`).

- Allowed `type` and `scope` values are the `types:` and `scopes:` lists in `.github/workflows/pr-title.yml`. That file is the single source of truth. Read it before writing a title, and use only the values it lists.
- The scope is optional. If no listed scope fits, omit it (`fix: …`). Never invent one from a directory, class, or module name.
- The subject, the text after `type(scope): `, is at most 80 characters.
- Mark a breaking change with `!` after the scope: `feat(adapters)!: …`.

## Pull Request Descriptions

Use only **Why**, **What**, and **Scope** sections. Explain the problem, final
behavior and boundaries for a reviewer without chat context. Keep the body
current; avoid appended checklists, progress logs or a testing section. Record
validation and unresolved failures in the linked Linear issue or an evidence
attachment linked from the PR. A Linear ticket is not required for every
ordinary branch; follow `CONTRIBUTING.md` and use the branch skill for Linear work.

## PR Lifecycle and Readiness Review

Open new PRs as **drafts**. A draft is the place to share work in progress,
seek early design feedback, and expose unfinished validation. Mark it ready
for review only after the developer's readiness review passes. Ready means
the author has completed the engineering work and considers it fit for peer
review; it does not mean peers have approved it or that it is mergeable.

The readiness review checks the actual diff and relevant existing tests:

- **Problem understood:** a bug has a supported root-cause explanation and
  failure scenario; a feature has a clear underlying need and design rationale.
  Do not invent a root cause for documentation or mechanical changes.
- **Solution planned:** the approach, owning layer, scope, compatibility, and
  expected scenarios were considered before implementation. A small change
  may need a short explanation; complex or cross-component work needs a
  written plan. Reconcile the final implementation with that plan.
- **Implementation complete:** the diff solves the cause or need at its
  authoritative boundary, is focused and maintainable, and has no known
  blocking defects or unfinished in-scope work hidden as follow-ups.
- **Coverage meaningful:** apply the test-conventions skill's "Coverage and
  realistic flows" guidance. Map important scenarios to assertions, include
  relevant complex interactions and failure/recovery paths, and close material
  in-scope gaps. Passing tests and coverage percentages alone are insufficient.
- **Validation evidenced:** the applicable author checks from the Pre-Commit
  Checklist passed for the implementation being reviewed. Record the reviewed
  head, checks and outcomes, scenario coverage, and material limitations in
  the linked Linear issue or evidence attachment. Reuse earlier results only
  when subsequent changes do not affect what they prove. Keep the PR body in
  the existing Why / What / Scope format.

If a criterion fails or required author validation is blocked or unrun, keep
the PR in draft and state what remains. Do not replace evidence with a
checklist assertion. After substantive changes or a newly discovered blocking
defect, reassess readiness and return the PR to draft when the criteria no
longer hold; an ordinary reviewer suggestion alone does not invalidate it.

This repo starts its main CI jobs on `ready_for_review`, so green CI is not a
prerequisite for leaving draft. Applicable author validation must still pass;
CI pending after promotion is not a claimed pass and all required checks and
approvals remain merge gates. If an essential scenario can only be validated
in CI, use an authorized draft-compatible run or keep the PR in draft.

This review is an author responsibility, not a requirement to invoke the full
publishing code-review skill. A cheap PR triage verdict cannot substitute for
it. Agents should use `gh pr create --draft` when PR creation is authorized;
promote with `gh pr ready <pr>` only after the review passes and the task
authorizes that transition. Do not change unrelated PRs' stages or treat
readiness as permission to merge. See the
[GitHub stage documentation](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/changing-the-stage-of-a-pull-request).
