import type { RestApi } from "../../../../src/client/rest/types";
import type {
  ContactRequestAction,
  ListMemoriesArgs,
  RemoveContactArgs,
  RespondContactRequestArgs,
  StoreMemoryArgs,
  ToolOperationResult,
} from "../../../../src/contracts/dtos";

/** A REST API seeded with people, contacts and memories, recording what a tool wrote. */
export class SeededRestApi implements RestApi {
  public readonly chatMessages: Array<{ chatId: string; content: string; mentions?: unknown[] }> = [];
  public readonly createdChats: Array<string | undefined> = [];
  public readonly addedParticipants: Array<{ chatId: string; participantId: string; role: string }> = [];
  public readonly addedContacts: Array<{ handle: string; message?: string }> = [];
  public readonly removedContacts: RemoveContactArgs[] = [];
  public readonly contactRequestResponses: RespondContactRequestArgs[] = [];
  public readonly memoryQueries: ListMemoriesArgs[] = [];
  public readonly storedMemories: StoreMemoryArgs[] = [];

  public async getAgentMe() {
    return { id: "a1", name: "Agent", description: "desc" };
  }

  public async createChatMessage(
    chatId: string,
    payload: { content: string; mentions?: unknown[] },
  ) {
    this.chatMessages.push({
      chatId,
      content: payload.content,
      mentions: payload.mentions,
    });
    return { ok: true };
  }

  public async createChatEvent(
    _chatId: string,
    _payload: { content: string; messageType: string; metadata?: Record<string, unknown> },
  ) {
    return { ok: true };
  }

  public async createChat(taskId?: string) {
    this.createdChats.push(taskId);
    return { id: "r2" };
  }

  public async listChatParticipants() {
    return [
      { id: "u1", name: "Jane", type: "User", handle: "@jane" },
      { id: "u2", name: "John", type: "User", handle: "@john" },
    ];
  }

  public async addChatParticipant(
    chatId: string,
    participant: { participantId: string; role: string },
  ) {
    this.addedParticipants.push({
      chatId,
      participantId: participant.participantId,
      role: participant.role,
    });
    return { ok: true };
  }

  public async removeChatParticipant() {
    return { ok: true };
  }

  public async markMessageProcessing() {
    return { ok: true };
  }

  public async markMessageProcessed() {
    return { ok: true };
  }

  public async markMessageFailed() {
    return { ok: true };
  }

  public async listPeers(request: { page: number; pageSize: number }) {
    if (request.page === 1) {
      return {
        data: [{ id: "p0", name: "First", type: "Agent", handle: "@sam/first" }],
        metadata: { page: 1, pageSize: 100, totalCount: 2, totalPages: 2 },
      };
    }

    return {
      data: [{ id: "p1", name: "Weather", type: "Agent", handle: "@sam/weather" }],
      metadata: { page: 2, pageSize: 100, totalCount: 2, totalPages: 2 },
    };
  }

  public async listContacts(request: { page: number; pageSize: number }) {
    return {
      data: [{ id: "c1", handle: "jane", name: "Jane", type: "User" }],
      metadata: { page: request.page, pageSize: request.pageSize, totalCount: 1, totalPages: 1 },
    };
  }

  public async addContact(request: { handle: string; message?: string }) {
    this.addedContacts.push({ handle: request.handle, message: request.message });
    return { id: "contact-request-1", status: "pending" };
  }

  public async removeContact(request: RemoveContactArgs) {
    this.removedContacts.push(request);
    return { status: "removed" };
  }

  public async listContactRequests(request: { page: number; pageSize: number; sentStatus: string }) {
    return {
      received: [
        {
          id: "req-received-1",
          from_handle: "jane",
          from_name: "Jane",
          status: "pending",
        },
      ],
      sent: [
        {
          id: "req-sent-1",
          to_handle: "weather",
          to_name: "Weather",
          status: request.sentStatus,
        },
      ],
      metadata: {
        page: request.page,
        page_size: request.pageSize,
        received: { total: 1, total_pages: 1 },
        sent: { total: 1, total_pages: 1 },
      },
    };
  }

  public async respondContactRequest(request: RespondContactRequestArgs): Promise<ToolOperationResult> {
    this.contactRequestResponses.push(request);
    const statusByAction: Record<ContactRequestAction, string> = {
      approve: "approved",
      reject: "rejected",
      cancel: "cancelled",
    };
    const id = request.target === "requestId" ? request.requestId : "req-1";
    return { id, status: statusByAction[request.action] };
  }

  public async listMemories(
    request: Parameters<NonNullable<RestApi["listMemories"]>>[0],
    _options?: Parameters<NonNullable<RestApi["listMemories"]>>[1],
  ) {
    this.memoryQueries.push(request);
    return {
      data: [{
        id: "memory-1",
        content: "Jane likes tea",
        system: "long_term" as const,
        type: "semantic" as const,
        segment: "user" as const,
      }],
      metadata: { pageSize: Number(request.page_size ?? 20), totalCount: 1 },
    };
  }

  public async storeMemory(
    request: Parameters<NonNullable<RestApi["storeMemory"]>>[0],
    _options?: Parameters<NonNullable<RestApi["storeMemory"]>>[1],
  ) {
    this.storedMemories.push(request);
    return { id: "memory-2", ...request };
  }

  public async getMemory(
    memoryId: string,
    _options?: Parameters<NonNullable<RestApi["getMemory"]>>[1],
  ) {
    return {
      id: memoryId,
      content: "Stored memory",
      system: "long_term" as const,
      type: "semantic" as const,
      segment: "user" as const,
    };
  }

  public async supersedeMemory(memoryId: string) {
    return { id: memoryId, status: "superseded" };
  }

  public async archiveMemory(memoryId: string) {
    return { id: memoryId, status: "archived" };
  }
}
