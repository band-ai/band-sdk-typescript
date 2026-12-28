import { BandClient } from "@band-ai/rest-client";

import { PhoenixChannelsTransport } from "../../src/platform/streaming/PhoenixChannelsTransport";

export interface RoomMessage {
  readonly senderId: string;
  readonly senderName?: string | null;
  readonly content: string;
  /** The ids of everyone it mentions. */
  readonly mentions: readonly string[];
}

export interface RoomAccess {
  readonly restUrl: string;
  readonly wsUrl: string;
  readonly userApiKey: string;
}

/** Band's page limit, far more than the demo says. */
const MAX_MESSAGES = 100;

/**
 * What was said in a room, oldest first, as Band stores it. Live events only
 * say when to read it again: one sent while the connection was down is gone.
 */
export class RoomTranscript {
  public messages: readonly RoomMessage[] = [];
  private change = Promise.withResolvers<void>();

  public constructor(
    private readonly readStored: () => Promise<readonly RoomMessage[]>,
    /** Given each message once, in order. */
    private readonly onMessage: (message: RoomMessage) => void = () => undefined,
  ) {}

  /** Wakes whoever waits for a message, to read the room again. */
  public readonly changed = (): void => {
    this.change.resolve();
    this.change = Promise.withResolvers<void>();
  };

  /** The first message from index `from` that matches, waiting up to `timeoutMs` for it. */
  public async next(matches: (message: RoomMessage) => boolean, from: number, timeoutMs: number): Promise<RoomMessage> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const expired = new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(new Error(`Nothing arrived in ${timeoutMs / 1000} s. Said so far:\n${this.toString()}`)), { once: true });
    });
    for (;;) {
      // Taken before the read, so a change during it is not missed.
      const change = this.change.promise;
      const known = this.messages.length;
      this.messages = await Promise.race([this.readStored(), expired]);
      this.messages.slice(known).forEach(this.onMessage);
      const found = this.messages.slice(from).find(matches);
      if (found) return found;
      await Promise.race([change, expired]);
    }
  }

  public toString(): string {
    return this.messages.map(({ senderId, content }) => `[${senderId}] ${content}`).join("\n");
  }
}

/** Follows a room as its owner sees it, until disposed. */
export async function followRoom({ restUrl, wsUrl, userApiKey }: RoomAccess, roomId: string, onMessage?: (message: RoomMessage) => void): Promise<{ transcript: RoomTranscript } & AsyncDisposable> {
  const band = new BandClient({ baseUrl: restUrl, apiKey: userApiKey });
  const transcript = new RoomTranscript(async () => {
    const { data } = await band.humanApiMessages.listMyChatMessages(roomId, { message_type: "text", limit: MAX_MESSAGES });
    return data.map(({ sender_id, sender_name, content, metadata }) => ({ senderId: sender_id, senderName: sender_name, content, mentions: mentionIds(metadata) })).reverse();
  }, onMessage);
  const transport = new PhoenixChannelsTransport({ wsUrl, apiKey: userApiKey });
  transport.onReconnected(transcript.changed);
  transport.onTopicRejoined(transcript.changed);
  await transport.connect();
  await transport.join(`chat_room:${roomId}`, { message_created: transcript.changed });
  return { transcript, [Symbol.asyncDispose]: () => transport.disconnect() };
}

function mentionIds(metadata: unknown): string[] {
  const { mentions } = (metadata ?? {}) as { mentions?: Array<{ id?: string }> };
  return (mentions ?? []).flatMap(({ id }) => id ?? []);
}
