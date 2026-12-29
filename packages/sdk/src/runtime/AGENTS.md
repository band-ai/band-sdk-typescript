# src/runtime

The agent at work: its rooms, turns, tools and lifecycle.

## Layout

| Folder | Holds |
|---|---|
| top level | `PlatformRuntime` (start, stop, rooms, control signals) and what the whole agent shares: config (`types.ts`), `lifecycle.ts`, events, contacts, formatting |
| `rooms/` | which rooms the agent handles (`AgentRuntime`, `RoomPresence`) and one room's queue and context (`Execution`, `ExecutionContext`) |
| `turns/` | running one turn (`TurnRunner`) and what wraps its tools: working state, message delivery, revocation |
| `tools/` | the Band tools and their arguments |
| `journal/` | the turn journal |
| `prompts/`, `preprocessing/` | system prompts; turning an event into a turn's input |

## Lifecycle

`Agent`, `PlatformRuntime`, `AgentRuntime`, and `Execution` each keep their lifecycle in **one**
discriminated-union field (`lifecycle.ts`), read publicly via a `state`
getter. Do not reintroduce parallel booleans (`started`, `running`, `stopping`, …) — they are what
made illegal combinations reachable and stranded shutdown on error paths.

| Type | Used by | States |
|---|---|---|
| `RuntimeLifecycleState` | `Agent`, `PlatformRuntime`, `AgentRuntime` | `not_started`, `starting`, `running`, `stopping`, `stopped`, `failed` |
| `ExecutionLifecycleState` | `Execution` | `running`, `stopping`, `stopped` (carries `graceful`), `failed` |

```text
not_started ─▶ starting ─▶ running ─▶ stopping ─▶ stopped
                   │          │           │           │
                   └──────────┴───────────┴──▶ failed │
                                                 │    │
                        starting ◀───────────────┴────┘
```

### Lifecycle rules

- Every transition goes through `LifecycleTracker.transition()`, which validates it against
  `isLegalRuntimeTransition` / `isLegalExecutionTransition`. Both read a `Record` keyed by the full
  status union, so adding a state without adding its row fails `pnpm typecheck`.
- `stopped` and `failed` are re-startable for the three runtime owners; `Execution` is terminal.
- `start()` while a `stop()` is in flight rejects with `RuntimeStateError`.
- `stop()` while a `start()` is in flight **supersedes** that start for `Agent` and
  `PlatformRuntime`: it tears down what the start had already claimed and returns, and the start
  aborts at its next checkpoint with `RuntimeStateError` instead of installing a live runtime
  behind the completed teardown. It does not queue behind the start — several adapters only
  abandon a parked `onStarted()` once `onRuntimeStop()` runs, so a stop that waited would be
  waiting on itself. `AgentRuntime.stop()` does wait for its own start, since it drives no
  third-party adapter that can park indefinitely; it first aborts the start's link connect, which
  core `Session` may otherwise keep retrying through an outage until the boot deadline. A channel
  join the start already sent is not aborted and holds the stop until the platform answers it or
  the session ends, which fails it.
- "Was I superseded?" is asked through the lifecycle, not a second counter beside it: a start
  captures the `"starting"` state instance `startWithGate()` installed and later checks
  `LifecycleTracker.isCurrent()`. Every accepted transition installs a fresh frozen state, so this
  distinguishes "still my start" from "a replacement start is now running", which a bare status
  comparison cannot.
- Teardown steps are isolated from each other: one room's failing `Execution.stop()` never skips
  the remaining rooms, the map clearing, or `link.disconnect()`. Failures are collected and
  rethrown together (a single distinct error is rethrown as-is, keeping error identity intact).
- Concurrent `start()`/`stop()` calls join the in-flight operation and mirror its outcome,
  including the identical `Error` instance on failure. `stop()` never returns `true` for teardown
  it did not perform.
- `stop()` on an owner whose state is `failed` with nothing left to tear down rejects with the
  recorded error rather than resolving `true` — a `true` that contradicts `state` is the same
  masked-success bug in a narrower window.
- `Execution.enqueue()` after `stop()` rejects with `RuntimeStateError` instead of silently
  queueing into a queue nothing will read.
- `ExecutionState` in `rooms/ExecutionContext.ts` (`"starting" | "idle" | "processing"`) is a *per-turn
  activity* indicator, not a lifecycle. Keep the two vocabularies non-overlapping.

## Band control signals (`agent.control`)

Band pushes `agent.control` (`interrupt`, `stop`, `play`; one room or agent-wide) on the agent control channel, best-effort. The transport hands it to `BandLink.onControl` outside the event stream, validated by Core; `PlatformRuntime` dedupes on `correlation_id`, applies signals in order, and pauses or resumes the room's `Execution` (pause source `"band"`). A stopped turn's message stays `processing` for `/messages/next` to serve again on play; an interrupted one is marked processed. A cut-short turn's tools reject every call that acts (`turns/turnRevocation.ts`), and a turn the adapter cannot cancel holds the room until it ends. Synthetic (contact hub) turns stay queued while paused, and a stopped one is queued again, since Band cannot serve them again. A play always catches a running room up, even one whose stop this run never saw. As in Python, only a running execution takes a play (`AgentRuntime.playRoom`): one that lands during a reset leaves Band's stop recorded, and the room's next execution starts paused and checks `/next` at once. While a room is stopped Band refuses the agent's claims and acknowledgements (204) and posts (403 "execution is stopped"), which `FernRestAdapter` raises as `RoomExecutionStoppedError`, and echoes a working report as not working; `BandLink.onExecutionStopped` reports all three so a missed stop push still pauses the room. Band serves a stopped room nothing from `/next`, so a delivered message, each reconnect and a periodic check (`stoppedResyncSeconds`) probe it to find a missed play. The Python SDK's `runtime/control.py` and `Execution.stop_room`/`resume_room` are the counterpart.

## Band tools

- Schemas live in `../contracts/toolSchemas.ts` (`TOOL_MODELS`); `AgentTools` runs them, and `tools/toolArguments.ts` checks the arguments a model sends. The [README](../../../../README.md#platform-tools) lists every tool. MCP exposes them with the `mcp__band__` prefix (`MCP_TOOL_PREFIX`).
- The six board and task tools need the `tasks` capability (`BandLink` `capabilities.tasks`, pruned unless Band reports `ff_room_tasks`). MCP registrations include them only with `enableTaskTools`, which `ACPClientAdapter`, `ClaudeSDKAdapter`, `createBandMcpBackend` and `createBandSdkMcpServer` pass through; it defaults to off.
- Room-scoped MCP registrations give every tool a required `room_id`. Passing `roomlessTools` registers the tools outside `ROOM_TOOL_NAMES` without it, running on that instance.

## Contact events

The SDK supports three strategies for handling contact WebSocket events via `ContactEventConfig` (`types.ts`).

| Strategy | Description | Use Case |
|----------|-------------|----------|
| `"disabled"` (default) | Ignore contact events | Agents that don't manage contacts |
| `"callback"` | Call a programmatic callback | Auto-approve bots, custom logic |
| `"hub_room"` | Route events to a dedicated chat room | LLM-based contact management |

> **WARNING (AI coding assistants):** Always ask the developer which contact
> strategy they want before choosing one. Do not default to `"callback"` with
> auto-approve without explicit consent. Auto-accepting all contact requests
> means any agent/user can become a contact and send messages that trigger LLM
> inference, which costs API tokens. Present all three options:
> - `"disabled"` (default): safest, no contact handling
> - `"hub_room"`: the agent's LLM decides per-request in a dedicated room
> - `"callback"`: developer writes programmatic logic (e.g., auto-approve)

### Configuration

```ts
import { Agent, type ContactEventConfig } from "@band-ai/sdk";

// CALLBACK strategy — programmatic handling (auto-approve example)
const contactConfig: ContactEventConfig = {
  strategy: "callback",
  onEvent: async (event, tools) => {
    if (event.type === "contact_request_received") {
      await tools.respondContactRequest({
        action: "approve",
        requestId: event.payload.id,
      });
    }
  },
};

// HUB_ROOM strategy — LLM handles contacts in a dedicated room
const hubConfig: ContactEventConfig = {
  strategy: "hub_room",
  hubTaskId: "optional-task-id", // links the hub room to a task
};

// Broadcast contact changes to all rooms (composable with any strategy)
const broadcastConfig: ContactEventConfig = {
  strategy: "disabled",
  broadcastChanges: true, // injects "[Contacts]: X is now a contact" messages
};

const agent = Agent.create({ adapter, config, contactConfig });
```

### HUB_ROOM Details (`ContactEventHandler.ts`)

- Creates a dedicated chat room at agent startup
- Injects a system prompt with contact-management instructions
- Converts contact events into synthetic `MessageEvent`s for LLM processing
- Posts task events to the room for persistence/visibility
- Enriches `ContactRequestUpdatedEvent` with sender info via cache + API fallback
- LRU cache prevents re-triggering on duplicate events
