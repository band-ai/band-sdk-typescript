import type { AgentIdentity, PaginatedResponse, PlatformChatMessage, RestApi } from "../../../../src/client/rest/types";
import type { ToolOperationResult } from "../../../../src/contracts/dtos";

type FakeRestApiOverrides = Partial<RestApi>;

export class FakeRestApi implements RestApi {
  private readonly overrides: FakeRestApiOverrides;
  private readonly identity: AgentIdentity;

  public constructor(overrides: FakeRestApiOverrides = {}, identity?: AgentIdentity) {
    this.overrides = overrides;
    this.identity = identity ?? { id: "agent-1", name: "Agent", description: null };
  }

  public async getAgentMe(options?: Parameters<RestApi["getAgentMe"]>[0]) {
    return this.overrides.getAgentMe?.(options) ?? this.identity;
  }

  public async createChatMessage(
    chatId: string,
    message: Parameters<RestApi["createChatMessage"]>[1],
    options?: Parameters<RestApi["createChatMessage"]>[2],
  ) {
    return this.overrides.createChatMessage?.(chatId, message, options) ?? {};
  }

  /** Stood by a subclass that fakes the single-attempt post; absent on the base fake. */
  public createChatMessageOnce?: (
    chatId: string,
    message: Parameters<NonNullable<RestApi["createChatMessageOnce"]>>[1],
    options?: Parameters<NonNullable<RestApi["createChatMessageOnce"]>>[2],
  ) => Promise<ToolOperationResult>;

  public async createChatEvent(
    chatId: string,
    event: Parameters<RestApi["createChatEvent"]>[1],
    options?: Parameters<RestApi["createChatEvent"]>[2],
  ) {
    return this.overrides.createChatEvent?.(chatId, event, options) ?? {};
  }

  public async createChat(
    taskId?: Parameters<RestApi["createChat"]>[0],
    options?: Parameters<RestApi["createChat"]>[1],
  ) {
    return this.overrides.createChat?.(taskId, options) ?? { id: "room-1" };
  }

  public async listChatParticipants(
    chatId: string,
    options?: Parameters<RestApi["listChatParticipants"]>[1],
  ) {
    return this.overrides.listChatParticipants?.(chatId, options) ?? [];
  }

  public async addChatParticipant(
    chatId: string,
    participant: Parameters<RestApi["addChatParticipant"]>[1],
    options?: Parameters<RestApi["addChatParticipant"]>[2],
  ) {
    return this.overrides.addChatParticipant?.(chatId, participant, options) ?? {};
  }

  public async removeChatParticipant(
    chatId: string,
    participantId: string,
    options?: Parameters<RestApi["removeChatParticipant"]>[2],
  ) {
    return this.overrides.removeChatParticipant?.(chatId, participantId, options) ?? {};
  }

  public async markMessageProcessing(
    chatId: string,
    messageId: string,
    options?: Parameters<RestApi["markMessageProcessing"]>[2],
  ) {
    return this.overrides.markMessageProcessing?.(chatId, messageId, options) ?? {};
  }

  public async markMessageProcessed(
    chatId: string,
    messageId: string,
    options?: Parameters<RestApi["markMessageProcessed"]>[2],
  ) {
    return this.overrides.markMessageProcessed?.(chatId, messageId, options) ?? {};
  }

  public async markMessageFailed(
    chatId: string,
    messageId: string,
    error: string,
    options?: Parameters<RestApi["markMessageFailed"]>[3],
  ) {
    return this.overrides.markMessageFailed?.(chatId, messageId, error, options) ?? {};
  }

  public async listPeers(
    request: Parameters<NonNullable<RestApi["listPeers"]>>[0],
    options?: Parameters<NonNullable<RestApi["listPeers"]>>[1],
  ) {
    return this.overrides.listPeers?.(request, options) ?? { data: [] };
  }

  public async listChats(
    request: Parameters<NonNullable<RestApi["listChats"]>>[0],
    options?: Parameters<NonNullable<RestApi["listChats"]>>[1],
  ): Promise<PaginatedResponse> {
    if (this.overrides.listChats) {
      return this.overrides.listChats(request, options);
    }

    return { data: [] };
  }

  public async listMessages(
    request: Parameters<NonNullable<RestApi["listMessages"]>>[0],
    options?: Parameters<NonNullable<RestApi["listMessages"]>>[1],
  ): Promise<PaginatedResponse<PlatformChatMessage>> {
    if (this.overrides.listMessages) {
      return this.overrides.listMessages(request, options);
    }

    return { data: [] };
  }

  public async getNextMessage(
    request: Parameters<NonNullable<RestApi["getNextMessage"]>>[0],
    options?: Parameters<NonNullable<RestApi["getNextMessage"]>>[1],
  ): Promise<PlatformChatMessage | null> {
    return this.overrides.getNextMessage?.(request, options) ?? null;
  }

}
