import { describe, expect, it } from "vitest";

import { ROOM, adapter, argPair, rig, started, turnSettled, waitForPrompt } from "../support/utils/claudeCliTurn";
import { SESSION, SESSION_DEFAULT, assistant, result, systemInit, text, useSession } from "../support/fakes/agents/claudeCliFrames";

describe("ClaudeCliAdapter", () => {
  it("gives each turn its own process and resumes the room's session in the next", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const firstDone = turnSettled(agent);
      const first = room.say("owner", "one");
      const peerOne = await rigged.nextPeer();
      await peerOne.scriptTurn(systemInit(), assistant(text("reply one")), result({ result: "reply one" }));
      await first;
      await firstDone;

      const secondDone = turnSettled(agent);
      const second = room.say("owner", "two");
      const peerTwo = await rigged.nextPeer();
      expect(peerTwo).not.toBe(peerOne);
      expect(argPair(peerTwo.options.command, "--resume")).toBe(SESSION);
      // The first process is gone: its stdin closed and it was stopped.
      expect(peerOne.stdinEnded).toBe(true);
      expect(peerOne.stopped).toBe(true);
      await peerTwo.scriptTurn(systemInit(), assistant(text("reply two")), result({ result: "reply two" }));
      await second;
      await secondDone;
      expect(room.messages.map((message) => message.content)).toEqual(["reply one", "reply two"]);
    } finally {
      await agent.stop();
    }
  });

  it("replays the room's history only when its session has to be rebuilt", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      // Turn one opens the session: the room has no earlier message to replay.
      const oneDone = turnSettled(agent);
      const one = room.say("owner", "first question");
      const peerOne = await rigged.nextPeer();
      const firstPrompt = await peerOne.scriptTurnAndRead(systemInit(), assistant(text("ok")), result({ result: "ok" }));
      await one;
      await oneDone;
      expect(firstPrompt).not.toContain("[Conversation History]");

      // Turn two continues that session, so still nothing is replayed at it.
      const twoDone = turnSettled(agent);
      const two = room.say("owner", "second question");
      const peerTwo = await rigged.nextPeer();
      const secondPrompt = await peerTwo.scriptTurnAndRead(systemInit(), assistant(text("ok two")), result({ result: "ok two" }));
      await two;
      await twoDone;
      expect(secondPrompt).not.toContain("[Conversation History]");
      expect(secondPrompt).toContain("second question");

      // The resume fails: the CLI answers with another session, so the room's
      // session is cleared rather than quietly replaced. The next turn has to be
      // built from the room's history, and says so in its framing.
      const threeDone = turnSettled(agent);
      const three = room.say("owner", "third question");
      const peerThree = await rigged.nextPeer();
      useSession("SESSION-OTHER");
      const thirdPrompt = await peerThree.scriptTurnAndRead(
        systemInit("SESSION-OTHER"),
        assistant(text("wrong session")),
        result({ result: "wrong session", session_id: "SESSION-OTHER" }),
      );
      await three;
      await threeDone;
      // The turn that came back with another session is the one that reported the
      // resume failed; it was still under the old session, so it was not replayed.
      expect(thirdPrompt).not.toContain("[Conversation History]");

      // The turn after it has no session to continue, so it is built from the
      // room's history - and names the live message as the one to answer.
      const fourDone = turnSettled(agent);
      const four = room.say("owner", "fourth question");
      const peerFour = await rigged.nextPeer();
      useSession(SESSION_DEFAULT);
      const fourthPrompt = await peerFour.scriptTurnAndRead(systemInit(), assistant(text("ok four")), result({ result: "ok four" }));
      await four;
      await fourDone;
      expect(fourthPrompt).toContain("[Conversation History]");
      expect(fourthPrompt).toContain("first question");
      expect(fourthPrompt).toContain("third question");
      expect(fourthPrompt).toContain("fourth question");
    } finally {
      await agent.stop();
    }
  });

  it("clears the room's session when its engine retires", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room } = await started(claude);
    try {
      const promptedDone = turnSettled(agent);
      const prompted = room.say("owner", "one");
      const peer = await rigged.nextPeer();
      await waitForPrompt(peer);
      useSession("SESSION-A");
      await peer.scriptTurn(systemInit("SESSION-A"), assistant(text("ok")), result({ result: "ok", session_id: "SESSION-A" }));
      await prompted;
      await promptedDone;
      expect(claude.sessionId(ROOM)).toBe("SESSION-A");
      await claude.onCleanup(ROOM);
      expect(claude.sessionId(ROOM)).toBeNull();
    } finally {
      await agent.stop();
    }
  });

  it("reports a resume the CLI answered with another session, and does not quietly start over", async () => {
    const rigged = rig();
    const claude = adapter(rigged);
    const { agent, room, events } = await started(claude);
    try {
      const firstDone = turnSettled(agent);
      const first = room.say("owner", "one");
      const peerOne = await rigged.nextPeer();
      await waitForPrompt(peerOne);
      useSession("SESSION-A");
      await peerOne.scriptTurn(systemInit("SESSION-A"), assistant(text("ok")), result({ result: "ok", session_id: "SESSION-A" }));
      await first;
      await firstDone;

      const secondDone = turnSettled(agent);
      const second = room.say("owner", "two");
      const peerTwo = await rigged.nextPeer();
      await waitForPrompt(peerTwo);
      expect(argPair(peerTwo.options.command, "--resume")).toBe("SESSION-A");
      useSession("SESSION-B");
      await peerTwo.scriptTurn(systemInit("SESSION-B"), assistant(text("wrong session")), result({ result: "wrong session", session_id: "SESSION-B" }));
      await second;
      await secondDone;
      // Reported, not swallowed: the room is told the resume failed, as a room
      // error event and as a failed turn the host can see.
      expect(JSON.stringify(room.events("error")) + JSON.stringify(events)).toContain("session");
      // ...and only then is the session cleared, so a later turn bootstraps from history.
      expect(claude.sessionId(ROOM)).toBeNull();
    } finally {
      await agent.stop();
    }
  });

});
