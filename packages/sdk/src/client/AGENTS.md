# src/client

REST is wrapped around the Fern-generated `@band-ai/rest-client`. `FernRestAdapter` and `RestFacade` expose a **flat** method surface you reach via `link.rest`:

```ts
// Pattern: link.rest.<method>(...)
await link.rest.createChatMessage(roomId, { content, mentions });
await link.rest.createChatEvent(roomId, { content, messageType: "thought" });
await link.rest.listContacts({ page, pageSize });
await link.rest.listMemories({ subject_id });
await link.rest.getAgentMe();
```

Memory list args and board args use snake_case (`subject_id`, `content_query`, `page_size`, `status`, `goal_title`, `active_form`) because the wire DTOs preserve the API's snake_case names — see `WireListMemoriesArgs` and the board DTOs in `../contracts/dtos.ts`. Other args are camelCase.

The full method set is the union `BandLinkRestApi = AgentProfileRestApi & MessageLifecycleRestApi & AgentToolsRestApi & ChatListingRestApi` (`rest/types.ts`), covering: agent profile (`getAgentMe`), chat messaging (`createChatMessage`, `createChatEvent`, `createChat` with optional `{ taskId, title }` or a legacy task-id string, `getChat`, `renameChat`, `listChats`, `getChatContext`), participants (`listChatParticipants`, `addChatParticipant`, `removeChatParticipant`), message lifecycle (`markMessageProcessing`, `markMessageProcessed`, `markMessageFailed`, `listMessages`, `getNextMessage`, `listRoomHistory`), contacts (`addContact`, `removeContact`, `respondContactRequest`, `listContacts`, `listContactRequests`), memory (`storeMemory`, `getMemory`, `supersedeMemory`, `archiveMemory`, `listMemories`), board (`getChatBoard`, `putChatBoard`, `listChatTasks`, `createChatTask`, `getChatTask`, `updateChatTask`), peers (`listPeers`), and activity (`reportActivity`). The standalone `listAllPeers`, `getRecentMessages`, `fetchCursorTail`, `fetchContextPage`, and `readRoomHistoryPage` helpers (plus `DEFAULT_CONTEXT_PAGE`, `DEFAULT_ROOM_HISTORY_PAGE`, `MAX_CURSOR_PAGE`, `MAX_ROOM_HISTORY_PAGE`) are exported from `@band-ai/sdk/rest`; their implementation lives in `rest/pagination.ts`.
