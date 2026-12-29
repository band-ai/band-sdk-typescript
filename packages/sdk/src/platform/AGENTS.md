# src/platform

The connection to Band: `BandLink`, the event stream and the WebSocket transport.

WebSocket transport is Phoenix Channels (`streaming/PhoenixChannelsTransport.ts`). Default base URL: `wss://app.band.ai/api/v1/socket` (the `phoenix` JS lib appends `/websocket` to form the actual WS endpoint — set `BAND_WS_URL` to the base URL, not the `/websocket` URL).

## Channels (Phoenix Channels Protocol V2)

| Channel | Topic Format | Events |
|---------|--------------|--------|
| Agent Rooms | `agent_rooms:{agent_id}` | `room_added`, `room_removed`, `room_deleted` |
| Chat Room | `chat_room:{chat_room_id}` | `message_created` |
| Room Participants | `room_participants:{chat_room_id}` | `participant_added`, `participant_removed` |
| Agent Contacts | `agent_contacts:{agent_id}` | `contact_request_received`, `contact_request_updated`, `contact_added`, `contact_removed` |
| Agent Control | `agent_control:{agent_id}` | `supersede`, `agent.control` |

## Event Types

All events share the shape `{ type, roomId, payload, raw? }` (see `events.ts`). `BandLink` validates payloads with `validateEventPayload` from `@band-ai/band-sdk-core`; protocol rules remain owned by Core.

```ts
type PlatformEvent =
  | MessageEvent              // type: "message_created"
  | RoomAddedEvent            // type: "room_added"
  | RoomRemovedEvent          // type: "room_removed"
  | RoomDeletedEvent          // type: "room_deleted"
  | ParticipantAddedEvent     // type: "participant_added"
  | ParticipantRemovedEvent   // type: "participant_removed"
  | ContactRequestReceivedEvent
  | ContactRequestUpdatedEvent
  | ContactAddedEvent
  | ContactRemovedEvent
  | ReconnectedEvent;         // type: "reconnected" — synthetic, see below

type ContactEvent =
  | ContactRequestReceivedEvent
  | ContactRequestUpdatedEvent
  | ContactAddedEvent
  | ContactRemovedEvent;
```

`BandLink` is `AsyncIterable<PlatformEvent>`; `PlatformRuntime` consumes it and dispatches to the correct `ExecutionContext` per room.

## Synthetic `reconnected` Event

`ReconnectedEvent` (`{ type: "reconnected", roomId: null, payload: {} }`) never arrives over the wire — `BandLink` synthesizes it once per automatic WebSocket reconnect, after its internal `SubscriptionManager` has reconciled every room and agent-topic subscription against the transport's post-reconnect snapshot (rejoining what settled cleanly, cleaning up what didn't). It is queued through the same event stream as every other `PlatformEvent`, so ordering relative to real events is preserved.

A single channel can also rejoin on a socket that never dropped (the server crashed just that channel; one the server closes is dropped by Phoenix and not rejoined). Nothing sent while it was gone is replayed, so `BandLink` queues a `reconnected` event for it as well: `roomId` is that room's id for a `chat_room:{chat_room_id}` topic, and `null` for `agent_rooms:{agent_id}`, which is handled as a whole-agent reconnect. Rejoins of other topics queue nothing.

Two runtime consumers act on it:
- `RoomPresence`, for a `roomId: null` event, re-subscribes `agent_rooms`/`agent_contacts`, re-fetches the REST room snapshot, reconciles its roster via `RoomRoster.reconcile()`, and forwards the event to every currently tracked room. A room-scoped event skips all of that and is forwarded to that room only, if it is admitted.
- `Execution` (via `AgentRuntime`) intercepts it in its serialized event queue and calls `synchronizeWithNext()` again — the same `/messages/next` catch-up sweep used at startup — so messages missed during the disconnect are picked up before normal WebSocket processing resumes. The event itself is never forwarded to `onExecute`/adapters.

A framework adapter or any other direct consumer of `BandLink`'s event stream should treat `"reconnected"` as a no-op unless it specifically needs to react to a resumed connection — it carries no payload, and `roomId` is set only for a single room's channel rejoin.
