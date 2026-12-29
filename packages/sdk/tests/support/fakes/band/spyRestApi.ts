import { vi } from "vitest";

import { RestFacade } from "../../../../src/client/rest/RestFacade";
import type { RestApi } from "../../../../src/client/rest/types";

/** A REST API made of spies, for asserting the exact request a tool sends. */
export class SpyRestApi {
  public readonly createChatMessage = vi.fn(async () => ({ ok: true }));
  public readonly createChatEvent = vi.fn(async () => ({ ok: true }));
  public readonly createChat = vi.fn(async (taskId?: string) => ({ id: taskId ? `room-for-${taskId}` : "room-2" }));
  public readonly addChatParticipant = vi.fn(async () => ({ ok: true }));
  public readonly removeChatParticipant = vi.fn(async () => ({ ok: true }));
  public readonly listChatParticipants = vi.fn(async (): Promise<Array<{
    id: string;
    name: string;
    type: string;
    handle: string;
  }>> => []);
  public readonly listContacts = vi.fn(async (request: { page: number; pageSize: number }) => ({
    data: [],
    metadata: { page: request.page, pageSize: request.pageSize, totalCount: 0, totalPages: 0 },
  }));
  public readonly addContact = vi.fn(async (request: { handle: string; message?: string }) => ({
    ok: true,
    ...request,
  }));
  public readonly removeContact = vi.fn(async (request: { target: string; handle?: string; contactId?: string }) => ({
    ok: true,
    ...request,
  }));
  public readonly listContactRequests = vi.fn(
    async (request: { page: number; pageSize: number; sentStatus: string }) => ({
      sent: {
        data: [],
        metadata: { page: request.page, pageSize: request.pageSize, totalCount: 0, totalPages: 0 },
      },
      received: {
        data: [],
        metadata: { page: 1, pageSize: 50, totalCount: 0, totalPages: 0 },
      },
      sentStatus: request.sentStatus,
    }),
  );
  public readonly respondContactRequest = vi.fn(async (request: {
    action: string;
    target: string;
    handle?: string;
    requestId?: string;
  }) => ({
    ok: true,
    ...request,
  }));
  public readonly listPeers = vi.fn(async ({ page }: { page: number }) => {
    if (page === 1) {
      return {
        data: [{ id: "peer-1", name: "Not It", type: "Agent", handle: "@peer/not-it" }],
        metadata: { page: 1, pageSize: 100, totalCount: 2, totalPages: 2 },
      };
    }

    return {
      data: [{ id: "peer-2", name: "Target Agent", type: "Agent", handle: "@peer/target" }],
      metadata: { page: 2, pageSize: 100, totalCount: 2, totalPages: 2 },
    };
  });
  public readonly listMemories = vi.fn(async (request: Record<string, unknown>) => ({
    data: [{ id: "memory-1", content: "remembered" }],
    metadata: { page: 1, pageSize: Number(request.page_size ?? 50), totalCount: 1, totalPages: 1 },
  }));
  public readonly storeMemory = vi.fn(async (request: Record<string, unknown>) => ({
    id: "memory-2",
    ...request,
  }));
  public readonly getMemory = vi.fn(async (memoryId: string) => ({
    id: memoryId,
    content: "remembered",
  }));
  public readonly supersedeMemory = vi.fn(async (memoryId: string) => ({ ok: true, id: memoryId }));
  public readonly archiveMemory = vi.fn(async (memoryId: string) => ({ ok: true, id: memoryId }));

  public async getAgentMe() {
    return { id: "agent-1", name: "Agent", description: null };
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
}

export function createFacade(rest: SpyRestApi): RestFacade {
  return new RestFacade({ api: rest as unknown as RestApi });
}
