import { PhoenixChannelsTransport } from "../../src/platform/streaming/PhoenixChannelsTransport";

export interface RoomMessage {
  readonly senderId: string;
  readonly content: string;
  /** The ids of everyone it mentions. */
  readonly mentions: readonly string[];
}

interface MessageFrame {
  sender_id: string;
  content: string;
  message_type: string;
  metadata?: { mentions?: Array<{ id?: string }> } | null;
}

/** Everything said in a room from the moment it is opened, as its owner sees it. */
export class RoomTranscript implements AsyncDisposable {
  public readonly messages: RoomMessage[] = [];
  private readonly waiting = new Set<() => void>();

  public constructor(private readonly transport?: PhoenixChannelsTransport) {}

  public static async open({ wsUrl, apiKey, roomId }: { wsUrl: string; apiKey: string; roomId: string }): Promise<RoomTranscript> {
    const transport = new PhoenixChannelsTransport({ wsUrl, apiKey });
    const transcript = new RoomTranscript(transport);
    await transport.connect();
    await transport.join(`chat_room:${roomId}`, {
      message_created: (frame: unknown) => {
        const { sender_id, content, message_type, metadata } = frame as MessageFrame;
        if (message_type === "text") transcript.record({ senderId: sender_id, content, mentions: (metadata?.mentions ?? []).flatMap(({ id }) => id ?? []) });
      },
    });
    return transcript;
  }

  /** The first message from index `from` that matches, waiting up to `timeoutMs` for it. */
  public async next(matches: (message: RoomMessage) => boolean, from: number, timeoutMs: number): Promise<RoomMessage> {
    const deadline = AbortSignal.timeout(timeoutMs);
    for (;;) {
      const found = this.messages.slice(from).find(matches);
      if (found) return found;
      await new Promise<void>((resolve, reject) => {
        this.waiting.add(resolve);
        deadline.addEventListener("abort", () => reject(new Error(`Nothing arrived in ${timeoutMs / 1000} s. Said so far:\n${this.toString()}`)), { once: true });
      });
    }
  }

  public record(message: RoomMessage): void {
    this.messages.push(message);
    this.waiting.forEach((resolve) => resolve());
    this.waiting.clear();
  }

  public toString(): string {
    return this.messages.map(({ senderId, content }) => `[${senderId}] ${content}`).join("\n");
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await this.transport?.disconnect();
  }
}
