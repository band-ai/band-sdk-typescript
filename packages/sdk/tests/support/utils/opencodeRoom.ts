/**
 * An OpenCode agent in a Band room, for the `flows/opencode*.flow.test.ts` files: the people in the
 * room, the deadlines the flows set, and `opencodeRoom()`, which joins the real adapter to a fake
 * platform and its own `FakeOpencodeServer`.
 */
import { expect } from "vitest";

import { OpencodeAdapter, type OpencodeAdapterConfig } from "../../../src/adapters/opencode";
import { OPENCODE_DECISION_MESSAGES as SAYS } from "../../../src/adapters/opencode/messages";
import { DECLINED_QUESTION_ANSWER } from "../../../src/adapters/opencode/replies";
import { BandPlatform, person, type RecordingRestApi } from "../fakes/band/bandPlatform";
import { FakeOpencodeServer, type OpencodeTurn } from "../fakes/agents/fakeOpencodeServer";

export const OWNER = "owner";
export const APPROVER = "approver";
export const INTRUDER = "intruder";
export const PEOPLE = [OWNER, APPROVER, INTRUDER].map(person);

export const DEADLINE_MS = 60_000;
export const TURN_TIMEOUT_MS = 120_000;
// The default cadence of the working-state heartbeat.
export const WORKING_HEARTBEAT_MS = 3000;
export const SHORT_DEADLINE_MS = 30_000;

// OpenCode's Band tools are room-scoped: every call names its room.
export const ROOM = { room_id: "room-1" };

// The answer to the follow-up `afterTurn` sends.
export const DONE = "Done.";
// What a one-question ask is answered with when the room declines it.
export const DECLINED = [[DECLINED_QUESTION_ANSWER]];

export const approvalPrompt = (requestId: string) => SAYS.approvalRequested({ requestId, permission: "bash", patterns: ["npm test"] });

export type RoomOptions = Omit<NonNullable<ConstructorParameters<typeof OpencodeAdapter>[0]>, "config"> & {
  rest?: RecordingRestApi;
  server?: FakeOpencodeServer;
};

/** An OpenCode agent on the platform, in room-1, backed by its own local OpenCode server. */
export async function opencodeRoom(config: OpencodeAdapterConfig = {}, { rest, server: given, ...adapterOptions }: RoomOptions = {}) {
  const server = given ?? await FakeOpencodeServer.start();
  const adapter = new OpencodeAdapter({ config: { baseUrl: server.url, approvalMode: "manual", ...config }, ...adapterOptions });
  const joined = await BandPlatform.join(adapter, PEOPLE, { rest });
  const { platform, room } = joined;
  return {
    adapter,
    server,
    platform,
    room,
    /** OWNER asks for something; OpenCode runs `script` on the prompt. */
    async start(script: (turn: OpencodeTurn) => Promise<void> | void, content = "Please run the tests") {
      server.onPrompt(script);
      return room.say(OWNER, content);
    },
    /**
     * Asks once more and waits for the answer. The room holds the question
     * until the handed-back turn really ends, past its relay and judgement.
     */
    async afterTurn() {
      server.onPrompt((turn) => turn.answer(DONE));
      await room.outcome(await room.say(OWNER, "Anything else?"));
      expect(room.messages.at(-1)?.content).toBe(DONE);
    },
    async [Symbol.asyncDispose]() {
      await joined[Symbol.asyncDispose]();
      if (!given) {
        await server[Symbol.asyncDispose]();
      }
    },
  };
}

/** Waits on OWNER's approval of `permission`, then answers "Done.". */
export const approvedThenDone = (permission: string) => async (turn: OpencodeTurn) => {
  await turn.askPermission({ id: permission }).reply;
  turn.answer(DONE);
};
