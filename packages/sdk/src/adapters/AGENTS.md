# src/adapters

One folder per framework. `shared/` holds what several adapters use.

## Adding an adapter

Use [band-add-framework-adapter](../../../../.claude/skills/band-add-framework-adapter/SKILL.md)
for research, planning, registration and verification. Keep the TS constructor
pattern `new <Framework>Adapter(options)` with a named options interface,
optional framework peers, import isolation, central turn judgment, and explicit
room/resource ownership. Register turn-outcome tests and supported baseline
capabilities in the existing TS registries.

## Turn outcome

`SimpleAdapter.onEvent` applies the central turn-outcome rule from SDK Core;
adapters must not duplicate judgment. Post adapter-authored text with
`sendNotice` and relay model final text through `relayReply`. Read
[turn outcome](../../../../README.md#turn-outcome) before changing turn settlement or
reply behavior. `../../tests/support/contracts/turnOutcomeContract.ts` registers adapter
coverage and explicit exemptions.

## A2A

The SDK supports the [A2A (Agent-to-Agent) protocol](https://google.github.io/A2A/) in two directions.

### A2A Adapter (outbound)

`A2AAdapter` forwards Band messages to an external A2A-compliant agent. Each Band room maps to an A2A context, with automatic session-state persistence via task events and session rehydration on room rejoin.

```ts
import { Agent, A2AAdapter, type A2AAuth } from "@band-ai/sdk";

const adapter = new A2AAdapter({
  remoteUrl: "http://localhost:10000",
  streaming: true,
  auth: { apiKey: "..." } satisfies A2AAuth, // optional
});
```

### A2A Gateway (inbound)

`A2AGatewayAdapter` exposes Band peers as A2A JSON-RPC endpoints over a built-in Express server. External A2A clients can send messages to Band agents through the gateway, with `contextId` preservation (same `contextId` = same chat room) and SSE streaming responses.

```ts
import { Agent, A2AGatewayAdapter } from "@band-ai/sdk";

const adapter = new A2AGatewayAdapter({ gatewayPort: 10000 });
```

### Key files

| Purpose | Path |
|---|---|
| A2A Adapter | `a2a/A2AAdapter.ts` |
| A2A Adapter types | `a2a/types.ts` |
| A2A Gateway Adapter | `a2a-gateway/A2AGatewayAdapter.ts` |
| A2A Gateway server | `a2a-gateway/server.ts` |

## ACP

ACP enables editors (Zed, Cursor, JetBrains, Neovim) to communicate with AI agents via JSON-RPC over stdio. The SDK provides both server and client sides.

### Architecture

Two-layer pattern (mirrors A2A Gateway):

| Layer | Server Side | Client Side |
|-------|-------------|-------------|
| Protocol | `ACPServer` (JSON-RPC handler) | spawned ACP subprocess |
| Platform Bridge | `BandACPServerAdapter` | `ACPClientAdapter` |

- **Server**: Editor → ACP → `ACPServer` → `BandACPServerAdapter` → Band REST/WS → peers
- **Client**: Band room message → `ACPClientAdapter` → that room's `ACPRoomAgent` → its own spawned subprocess (Codex, Claude Code, etc.), run in `<cwd>/.band-workspaces/<roomId>`

### Key files (under `acp/`)

| File | Purpose |
|------|---------|
| `ACPServer.ts` | JSON-RPC handler exposing the ACP Agent surface |
| `BandACPServerAdapter.ts` | REST client + room/session mapping |
| `ACPClientAdapter.ts` | Public adapter: routes each room to its own `ACPRoomAgent` |
| `clientOptions.ts` | The adapter's public options and their validation |
| `ACPRoomAgent.ts` | One room's turns, connection, and session |
| `subprocessConnection.ts` | Spawns the agent process and connects to it |
| `liveConnection.ts` | What an open connection holds, and how it ends |
| `sessionMcpServers.ts` | The MCP servers a session is offered |
| `configureSession.ts` | Applies the caller's mode, config and model to a new or restored session |
| `permissionRequests.ts` | Answers the agent's permission requests, and cancels pending ones |
| `../shared/roomScopedAdapter.ts` | Per-room engine lifecycle shared with Cursor and Codex |
| `../shared/roomWorkspace.ts` | Per-room workspace layout and claims |

### Optional Dependency

```bash
pnpm add @agentclientprotocol/sdk
```
