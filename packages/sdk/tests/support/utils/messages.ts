import { ParticipantRoster } from "@band-ai/band-sdk-core";

import type { PlatformMessage } from "../../../src/runtime";
import type { ParticipantRecord } from "../../../src/contracts/dtos";

/** The platform refuses a chat message that mentions nobody, so it never reaches the room. */
export function assertMentioned<M extends readonly unknown[] | undefined>(mentions: M): asserts mentions is NonNullable<M> {
  if (!mentions?.length) {
    throw new Error("At least one mention is required");
  }
}

export function makeRoster(participants: ParticipantRecord[]): ParticipantRoster {
  const roster = new ParticipantRoster();
  roster.setAll(participants);
  return roster;
}

/** A `metadata.mentions` entry as the platform sends it on every surface, captured from a live room. */
export function wireMention(fields: { id: string; name: string; handle: string | null; type: string }) {
  return { ...fields, kind: "mention", avatar_url: `https://avatars.example.test/${fields.id}` };
}

export function makeMessage(content: string, roomId = "room-1", metadata: Record<string, unknown> = {}): PlatformMessage {
  return {
    id: "msg-1",
    roomId,
    content,
    senderId: "user-1",
    senderType: "User",
    senderName: "User",
    messageType: "text",
    metadata,
    createdAt: new Date("2026-03-02T00:00:00.000Z"),
  };
}
