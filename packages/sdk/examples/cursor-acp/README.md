# Cursor ACP Examples for Band

`CursorACPAdapter` runs Cursor CLI's documented `agent acp` backend over stdio.

## Prerequisites

1. Install and authenticate Cursor CLI with `agent login`, or provide `CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN` through the adapter environment.
2. Configure a Band agent named `cursor_acp_agent` in `agent_config.yaml`.

Run the basic example from `packages/sdk/`:

```bash
pnpm exec tsx examples/cursor-acp/01_basic_agent.ts
```

By default each room runs in a directory the adapter keeps for it, which nobody can trust by hand, so the adapter starts Cursor there with `agent acp --trust`. The flag trusts that workspace only; it is not `--force`, which allows commands. Cursor remembers the trust for the folder and everything under it. Without the flag Cursor refuses the session with "Workspace Trust Required", so these setups need a decision from you:

- A custom `command` is run as given, so add `--trust` to it.
- With `workspaceForRoom`, or a room folder you linked to another directory, the adapter leaves the flag out, because those folders are yours and may carry their own Cursor configuration. Trust each folder by running `agent` in it once, or pass a `command` that includes `--trust`.

Cursor questions, plans, and permissions require room approval by default. Use the `/cursor decisions` command to list pending requests, then answer, accept/reject, select, or deny with the token shown in the room. A decision nobody answers within `decisionTimeoutMs` is cancelled, and the requester is told it timed out.

Pass `resolveSessionConfig` to select only the model and effort options Cursor advertises for the live session. The adapter never embeds a model or effort catalog.
