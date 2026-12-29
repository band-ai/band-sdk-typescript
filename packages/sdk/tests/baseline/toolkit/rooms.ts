/**
 * Room CRUD, acting as the platform user: the user creates the room, adds the
 * agents under test, and mentions them — as a person would. From creation, a
 * user-authenticated observer records every message frame in the room —
 * replies and delivery-state updates alike — and every working-indicator frame,
 * so a wait never misses a frame that landed before it started. Released when its `await using` scope or its
 * test ends; release never throws.
 */
import type { CreateChatRequest } from "../../../src/client/rest/types";
import { z } from "zod";
import type { Activity } from "../../../src/contracts/activity";
import { DEFAULT_WS_URL } from "../../../src/platform/BandLink";
import type { MessageCreatedPayload } from "../../../src/platform/events";
import { roomTopics } from "../../../src/platform/roomTopics";
import { PhoenixChannelsTransport } from "../../../src/platform/streaming/PhoenixChannelsTransport";
import { deleteRoomsBulk } from "../../integration/support/liveHarness";
import { RecordLog } from "../../support/utils/recordLog";
import type { AgentIdentity } from "./agents";
import { debugLogger } from "./debugLogger";
import { liveRun, releasedWithTest, warnTeardown } from "./liveRun";

/** Leading characters of a room id that label its observer's logs, enough to tell rooms apart. */
const ROOM_LABEL_ID_LENGTH = 8;

/** Band's channel for a room's agent working indicator. */
const ROOM_ACTIVITY_TOPIC_PREFIX = "room_activity:";
export const ACTIVITY_EVENT = { started: "agent_activity_started", changed: "agent_activity_changed", stopped: "agent_activity_stopped" } as const;
const activityFrameSchema = z.looseObject({ agent_id: z.string().min(1), execution_id: z.string().min(1), activity: z.unknown().optional() });

/** One working-indicator frame: an agent started or stopped working in the room. */
export interface ActivityFrame {
  readonly event: (typeof ACTIVITY_EVENT)[keyof typeof ACTIVITY_EVENT];
  readonly agentId: string;
  readonly executionId: string;
  readonly activity?: Activity;
  readonly raw: Readonly<Record<string, unknown>>;
}

/** A message the scenario posted, by id — what delivery waits key on. */
export interface SentMessage {
  id: string;
}

export class Room implements AsyncDisposable {
  /** Every `message_created` frame, in arrival order. */
  public readonly messages = new RecordLog<MessageCreatedPayload>();
  /** Every `message_updated` frame (per-recipient delivery state), in arrival order. */
  public readonly deliveryUpdates = new RecordLog<MessageCreatedPayload>();
  /** Every working-indicator frame, in arrival order. */
  public readonly activity = new RecordLog<ActivityFrame>();
  public readonly activityByExecution = new Map<string, ActivityFrame>();
  /** The last message the scenario posted — what a reply answers. */
  public lastSent: SentMessage | null = null;

  private constructor(
    public readonly id: string,
    private readonly observer: PhoenixChannelsTransport,
  ) {}

  public static async create(): Promise<Room> {
    const { env } = await liveRun();
    const created = await env.userClient.humanApiChats.createMyChatRoom({ chat: {} });
    const room = releasedWithTest(
      new Room(
        created.data.id,
        new PhoenixChannelsTransport({
          wsUrl: env.wsUrl ?? DEFAULT_WS_URL,
          apiKey: env.userApiKey,
          logger: debugLogger(`observer ${created.data.id.slice(0, ROOM_LABEL_ID_LENGTH)}`),
        }),
      ),
    );
    try {
      await room.observe();
    } catch (error) {
      await room[Symbol.asyncDispose]();
      throw error;
    }
    return room;
  }

  /** Observes a room that already exists through `observer`; the caller owns the observer and the room's cleanup. */
  public static async observing(id: string, observer: PhoenixChannelsTransport): Promise<Room> {
    const room = new Room(id, observer);
    await room.observe();
    return room;
  }

  private async observe(): Promise<void> {
    await this.observer.connect();
    await this.observer.join(roomTopics(this.id).chat, {
      message_created: (payload) => this.messages.record(payload as MessageCreatedPayload),
      message_updated: (payload) => this.deliveryUpdates.record(payload as MessageCreatedPayload),
    });
    const recordActivity = (event: ActivityFrame["event"]) => (payload: unknown) => {
      const parsed = activityFrameSchema.parse(payload);
      const frame: ActivityFrame = {
        event, agentId: parsed.agent_id, executionId: parsed.execution_id,
        ...(event === ACTIVITY_EVENT.stopped ? {} : { activity: observedActivity(parsed.activity) }),
        raw: structuredClone(parsed),
      };
      if (event === ACTIVITY_EVENT.stopped) this.activityByExecution.delete(frame.executionId);
      else this.activityByExecution.set(frame.executionId, frame);
      this.activity.record(frame);
    };
    await this.observer.join(`${ROOM_ACTIVITY_TOPIC_PREFIX}${this.id}`, {
      [ACTIVITY_EVENT.started]: recordActivity(ACTIVITY_EVENT.started),
      [ACTIVITY_EVENT.stopped]: recordActivity(ACTIVITY_EVENT.stopped),
      [ACTIVITY_EVENT.changed]: recordActivity(ACTIVITY_EVENT.changed),
    });
  }

  public async [Symbol.asyncDispose](): Promise<void> {
    await this.observer.disconnect().catch(warnTeardown(`disconnect observer of room ${this.id}`));
    await deleteRoom(this.id);
  }
}

function observedActivity(value: unknown): Activity {
  if (typeof value !== "object" || value === null || !("kind" in value)) return { kind: "reasoning" };
  if (value.kind === "tool_call" && "name" in value && typeof value.name === "string") return { kind: "tool_call", name: value.name };
  if (value.kind === "permission" || value.kind === "memory") return { kind: value.kind };
  return { kind: "reasoning" };
}

async function deleteRoom(id: string): Promise<void> {
  const { env } = await liveRun();
  await deleteRoomsBulk(env.restUrl, env.userApiKey, [id]).catch(warnTeardown(`delete room ${id}`));
}

/** A room an agent created itself; deleted when its scope or its test ends, as `Room` is. */
export class CreatedRoom implements AsyncDisposable {
  public constructor(public readonly id: string) {}

  public async [Symbol.asyncDispose](): Promise<void> {
    await deleteRoom(this.id);
  }
}

/** Creates a room as the agent `creator`, as an agent's own tool would. */
async function createAs(creator: AgentIdentity, request?: CreateChatRequest): Promise<CreatedRoom> {
  const { id } = await creator.rest.createChat(request);
  return releasedWithTest(new CreatedRoom(id));
}

async function addParticipant(room: Room, participant: AgentIdentity): Promise<void> {
  const { env } = await liveRun();
  await env.userClient.humanApiParticipants.addMyChatParticipant(room.id, {
    participant: { participant_id: participant.id },
  });
}

async function removeParticipant(room: Room, participant: AgentIdentity): Promise<void> {
  const { env } = await liveRun();
  await env.userClient.humanApiParticipants.removeMyChatParticipant(room.id, participant.id);
}

/** The ids of everyone in the room. */
async function participantIds(room: Room): Promise<string[]> {
  const { env } = await liveRun();
  const { data } = await env.userClient.humanApiParticipants.listMyChatParticipants(room.id);
  return data.map((participant) => participant.id);
}

/**
 * Posts `text` @mentioning `recipient` so it is delivered to them — as the
 * user, or as the agent `from` for agent-to-agent traffic.
 */
async function sendMention(
  room: Room,
  recipient: AgentIdentity,
  text: string,
  { from }: { from?: AgentIdentity } = {},
): Promise<SentMessage> {
  const content = `@${recipient.name} ${text}`;
  const id = from ? await sendAsAgent(from, room, recipient, content) : await sendAsUser(room, recipient, content);
  room.lastSent = { id };
  return room.lastSent;
}

async function sendAsUser(room: Room, recipient: AgentIdentity, content: string): Promise<string> {
  const { env } = await liveRun();
  const sent = await env.userClient.humanApiMessages.sendMyChatMessage(room.id, {
    message: { content, mentions: [{ id: recipient.id, name: recipient.name }] },
  });
  return sent.data.id;
}

async function sendAsAgent(from: AgentIdentity, room: Room, recipient: AgentIdentity, content: string): Promise<string> {
  const sent = await from.rest.createChatMessage(room.id, { content, mentions: [{ id: recipient.id, handle: recipient.name }] });
  if (typeof sent.id !== "string") {
    throw new Error(`createChatMessage returned no message id for room ${room.id}`);
  }
  return sent.id;
}

/** What a room's owner can ask Band to do to the agents in it; Band pushes it to them as `agent.control`. */
export const AGENT_CONTROL = { stop: "stop", play: "play" } as const;

/**
 * Stops or plays every agent in `room`, as its owner does in Band. The
 * generated user client has no control operations yet, so this posts to the
 * endpoint directly, the way `deleteRoomsBulk` does.
 */
async function controlAgents(room: Room, action: (typeof AGENT_CONTROL)[keyof typeof AGENT_CONTROL]): Promise<void> {
  const { env } = await liveRun();
  const response = await fetch(new URL(`api/v1/me/chats/${room.id}/agents/${action}`, env.restUrl), {
    method: "POST",
    headers: { "X-API-Key": env.userApiKey },
  });
  if (!response.ok) {
    throw new Error(`${action} agents in room ${room.id} failed: ${response.status} ${await response.text()}`);
  }
}

export const Rooms = {
  create: Room.create,
  controlAgents,
  createAs,
  addParticipant,
  removeParticipant,
  participantIds,
  sendMention,
};
