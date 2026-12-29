import type { AgentFailure } from "@band-ai/band-sdk-core";

import { Turn } from "../../../../src/core/turn";
import type { AgentToolsProtocol } from "../../../../src/core";
import { DEFAULT_AGENT_TOOLS_CAPABILITIES, toFailureEvent } from "../../../../src/contracts/protocols";
import { isBlankEventContent } from "../../../../src/contracts/chatEvents";
import type { RestApi } from "../../../../src/client/rest/types";
import type { PaginatedList, ParticipantRecord, PeerRecord } from "../../../../src/contracts/dtos";
import { assertMentioned } from "../../utils/messages";

export interface CapturedToolEvent {
  content: string;
  messageType: string;
  metadata?: Record<string, unknown>;
}

type FakeToolMethod = keyof AgentToolsProtocol;

interface FakeToolsOptions {
  failOn?: Iterable<FakeToolMethod>;
  errorFactory?: (method: FakeToolMethod) => Error;
}

export class FakeTools implements AgentToolsProtocol {
  public readonly capabilities = { ...DEFAULT_AGENT_TOOLS_CAPABILITIES };
  public readonly messages: string[] = [];
  public readonly events: CapturedToolEvent[] = [];
  public readonly turn = new Turn();
  public rest?: Pick<RestApi, "getAgentMe" | "listChats">;
  private readonly failOn: Set<FakeToolMethod>;
  private readonly errorFactory: (method: FakeToolMethod) => Error;

  public constructor(options?: FakeToolsOptions) {
    this.failOn = new Set(options?.failOn ?? []);
    this.errorFactory =
      options?.errorFactory ??
      ((method) => new Error(`FakeTools configured failure for ${String(method)}`));
  }

  public async sendMessage(
    content: string,
    mentions?: string[] | Array<{ id: string; handle?: string }>,
  ): Promise<Record<string, unknown>> {
    this.maybeFail("sendMessage");
    return this.post(content, mentions);
  }

  public async sendNotice(
    content: string,
    mentions?: string[] | Array<{ id: string; handle?: string }>,
  ): Promise<Record<string, unknown>> {
    this.maybeFail("sendNotice");
    return this.post(content, mentions);
  }

  private post(content: string, mentions?: string[] | Array<{ id: string; handle?: string }>): Record<string, unknown> {
    assertMentioned(mentions);
    this.messages.push(content);
    return { ok: true };
  }

  public async sendEvent(
    content: string,
    messageType: string,
    metadata?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.maybeFail("sendEvent");
    // Mirrors the platform's own rejection, so a test posting a blank chunk
    // is an actual regression test rather than a vacuous pass.
    if (isBlankEventContent(content)) {
      return { ok: false, status: "failed" };
    }
    this.events.push({ content, messageType, metadata });
    return { ok: true };
  }

  public async sendFailure(failure: AgentFailure): Promise<Record<string, unknown>> {
    this.maybeFail("sendFailure");
    const { content, messageType, metadata } = toFailureEvent(failure);
    return this.sendEvent(content, messageType, metadata);
  }

  public async addParticipant(_name: string, _role?: string): Promise<Record<string, unknown>> {
    this.maybeFail("addParticipant");
    return { ok: true };
  }

  public async removeParticipant(_name: string): Promise<Record<string, unknown>> {
    this.maybeFail("removeParticipant");
    return { ok: true };
  }

  public async getParticipants(): Promise<ParticipantRecord[]> {
    this.maybeFail("getParticipants");
    return [];
  }

  public async lookupPeers(_page?: number, _pageSize?: number): Promise<PaginatedList<PeerRecord>> {
    this.maybeFail("lookupPeers");
    return { data: [] };
  }

  public async createChatroom(_taskId?: string): Promise<string> {
    this.maybeFail("createChatroom");
    return "room";
  }

  public getToolSchemas(
    _format: "openai" | "anthropic",
    _options?: { includeMemory?: boolean },
  ): Array<Record<string, unknown>> {
    this.maybeFail("getToolSchemas");
    return [];
  }

  public getAnthropicToolSchemas(_options?: { includeMemory?: boolean }): Array<Record<string, unknown>> {
    this.maybeFail("getAnthropicToolSchemas");
    return [];
  }

  public getOpenAIToolSchemas(_options?: { includeMemory?: boolean }): Array<Record<string, unknown>> {
    this.maybeFail("getOpenAIToolSchemas");
    return [];
  }

  public async executeToolCall(_toolName: string, _arguments: Record<string, unknown>): Promise<unknown> {
    this.maybeFail("executeToolCall");
    return { ok: true };
  }

  private maybeFail(method: FakeToolMethod): void {
    if (this.failOn.has(method)) {
      throw this.errorFactory(method);
    }
  }
}
