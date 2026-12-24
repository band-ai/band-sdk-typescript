# Cursor ACP Examples for Band

`CursorACPAdapter` runs Cursor CLI's documented `agent acp` backend over stdio.

## Prerequisites

1. Install and authenticate Cursor CLI with `agent login`, or provide `CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN` through the adapter environment.
2. Configure a Band agent named `cursor_acp_agent` in `agent_config.yaml`.

Run the basic example from `packages/sdk/`:

```bash
pnpm exec tsx examples/cursor-acp/01_basic_agent.ts
```

Each room runs in a directory the adapter creates, which nobody can trust by hand, so the default command is `agent acp --trust`. The flag trusts that workspace only; it is not `--force`, which allows commands. A custom `command` needs the flag too, or Cursor refuses the session with "Workspace Trust Required".

Cursor questions, plans, and permissions require room approval by default. Use the `/cursor decisions` command to list pending requests, then answer, accept/reject, select, or deny with the token shown in the room. A decision nobody answers within `decisionTimeoutMs` is cancelled, and the requester is told it timed out.

Pass `resolveSessionConfig` to select only the model and effort options Cursor advertises for the live session. The adapter never embeds a model or effort catalog.
