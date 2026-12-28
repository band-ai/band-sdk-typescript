import { describe, expect, it } from "vitest";

import { createTrueForgeAgent } from "../examples/trueforge/agents";
import { runDemo, type DemoRoom } from "../examples/trueforge/demo";
import { RoomTranscript } from "../examples/trueforge/roomTranscript";
import { loadRevision } from "../examples/trueforge/sample/change";

const AGENTS = { implementerId: "implementer", reviewerId: "reviewer" };
const REVISIONS = { a: (await loadRevision("a")).id, b: (await loadRevision("b")).id };

/** A room whose agents answer each request with the next verdict, reported by the implementer as `report` says; Band stores mentions in front. */
function roomAnswering(verdicts: readonly string[], report: (verdict: string) => string[] = (verdict) => [verdict]): DemoRoom {
  const transcript = new RoomTranscript();
  const pending = [...verdicts];
  let invited = false;
  return {
    transcript,
    isMember: async (id) => id === AGENTS.implementerId || invited,
    ask: async () => {
      const from = transcript.messages.length;
      const verdict = pending.shift()!;
      invited = true;
      transcript.record({ senderId: AGENTS.implementerId, content: "Please review", mentions: [AGENTS.reviewerId] });
      transcript.record({ senderId: AGENTS.reviewerId, content: `@[[${AGENTS.implementerId}]] Verdict: ${verdict}\n\nFindings.`, mentions: [AGENTS.implementerId] });
      for (const reported of report(verdict)) transcript.record({ senderId: AGENTS.implementerId, content: `@[[requester]] Verdict: ${reported}`, mentions: ["requester"] });
      return from;
    },
  };
}

const run = (...room: Parameters<typeof roomAnswering>) => runDemo(roomAnswering(...room), AGENTS, () => undefined);
const GOOD = [`CHANGES REQUESTED ${REVISIONS.a}`, `BLOCKED ${REVISIONS.b}`, `APPROVED ${REVISIONS.b}`];

describe("trueforge example", () => {
  it("creates an agent that has not auto-started", () => {
    const config = { agentId: "agent-1", apiKey: "key" };
    expect(createTrueForgeAgent("reviewer", config, { baseUrl: "http://127.0.0.1:8790", mcpToken: "secret" }).state.status).toBe("not_started");
  });

  it("ships a failing revision A and a passing revision B", async () => {
    expect((await loadRevision("a")).results).toContain("FAILED");
    expect((await loadRevision("b")).results).not.toContain("FAILED");
  });

  it("passes a handoff that blocks stale results and approves the latest revision once", async () => {
    await expect(run(GOOD)).resolves.toBeUndefined();
  });

  it.each([
    ["approves a revision whose tests failed", [`APPROVED ${REVISIONS.a}`]],
    ["approves on another revision's results", [`CHANGES REQUESTED ${REVISIONS.a}`, `APPROVED ${REVISIONS.b}`]],
    ["reviews the previous revision again", [`CHANGES REQUESTED ${REVISIONS.a}`, `BLOCKED ${REVISIONS.a}`]],
  ])("fails when the reviewer %s", async (_name, verdicts) => {
    await expect(run(verdicts)).rejects.toThrow(/FAILED: The reviewer says/);
  });

  it("fails when the implementer reports another verdict, or the same one twice", async () => {
    await expect(run(GOOD, () => [`APPROVED ${REVISIONS.a}`])).rejects.toThrow(/FAILED: The implementer reports/);
    await expect(run(GOOD, (verdict) => [verdict, verdict])).rejects.toThrow(/FAILED: The requester got one report/);
  });
});
