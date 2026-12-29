import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { createTrueForgeAgent } from "../../examples/trueforge/agents";
import { codeIn, runDemo, verdictIn, type DemoRoom } from "../../examples/trueforge/demo";
import { RoomTranscript, type RoomMessage } from "../../examples/trueforge/roomTranscript";
import { keepsHourLimit, testRevision } from "../../examples/trueforge/sample/ci";

const AGENTS = { implementerId: "implementer", reviewerId: "reviewer" };

const BROKEN = "export const retryDelayMs = (header) => Number(header) * 1000;\n";
const FIXED = "export const retryDelayMs = (header) => Math.max(0, Number.isFinite(Number(header)) ? Number(header) * 1000 : Date.parse(header) - Date.now());\n";
const LIMITED = FIXED.replace("Math.max(0,", "Math.min(3_600_000, Math.max(0,").replace(";\n", ");\n");
const [A, B] = await Promise.all([testRevision(FIXED), testRevision(LIMITED)]);

const file = (source: string): string => `Here it is.\n\n\`\`\`js\n${source}\`\`\``;

/** What the agents say after each of the requester's messages. Band stores mentions in front. */
interface Turn {
  readonly review?: string;
  readonly reports: readonly string[];
}

const reviewed = (verdict: string, source = ""): Turn => ({ review: `Verdict: ${verdict}`, reports: [`Verdict: ${verdict}\n\n${source && file(source)}`] });
const HANDOFF: readonly Turn[] = [
  { reports: [file(FIXED)] },
  reviewed(`CHANGES REQUESTED ${A.id}`, LIMITED),
  reviewed(`BLOCKED ${B.id}`),
  reviewed(`APPROVED ${B.id}`),
];

function roomPlaying(turns: readonly Turn[]): DemoRoom & { asked: string[] } {
  const stored: RoomMessage[] = [];
  const transcript = new RoomTranscript(async () => [...stored]);
  const pending = [...turns];
  const asked: string[] = [];
  let isInvited = false;
  return {
    transcript,
    asked,
    isMember: async (id) => id === AGENTS.implementerId || isInvited,
    ask: async (content) => {
      asked.push(content);
      const from = stored.length;
      const { review, reports } = pending.shift()!;
      if (review) {
        isInvited = true;
        stored.push({ senderId: AGENTS.implementerId, content: "@[[reviewer]] Please review", mentions: [AGENTS.reviewerId] });
        stored.push({ senderId: AGENTS.reviewerId, content: `@[[implementer]] ${review}`, mentions: [AGENTS.implementerId] });
      }
      for (const report of reports) stored.push({ senderId: AGENTS.implementerId, content: `@[[requester]] ${report}`, mentions: ["requester"] });
      return from;
    },
  };
}

const play = (turns: readonly Turn[]) => runDemo(roomPlaying(turns), AGENTS, () => undefined);
const replacing = (index: number, turn: Turn): Turn[] => HANDOFF.map((original, at) => (at === index ? turn : original));

describe("trueforge example", () => {
  it("creates an agent that has not auto-started", () => {
    const config = { agentId: "agent-1", apiKey: "key" };
    expect(createTrueForgeAgent("reviewer", config, { baseUrl: "http://127.0.0.1:8790", mcpToken: "secret" }).state.status).toBe("not_started");
  });

  it("passes a handoff that reworks the fix, blocks stale results and approves the latest revision once", async () => {
    await expect(play(HANDOFF)).resolves.toBeUndefined();
  });

  it("sends failing tests back to the implementer", async () => {
    const room = roomPlaying([{ reports: [file(BROKEN)] }, ...HANDOFF]);
    await runDemo(room, AGENTS, () => undefined);
    expect(room.asked[1]).toContain("a past date is not negative: FAILED");
  });

  it.each([
    ["approves code that breaks its rule", 1, reviewed(`APPROVED ${A.id}`), "The reviewer says CHANGES REQUESTED"],
    ["approves on another revision's results", 2, reviewed(`APPROVED ${B.id}`), "The reviewer says BLOCKED"],
    ["reviews the previous revision again", 2, reviewed(`BLOCKED ${A.id}`), "The reviewer says BLOCKED"],
    ["is misquoted by the implementer", 3, { review: `Verdict: APPROVED ${B.id}`, reports: [`Verdict: BLOCKED ${B.id}`] }, "The implementer reports"],
    ["is quoted twice", 3, { review: `Verdict: APPROVED ${B.id}`, reports: [`Verdict: APPROVED ${B.id}`, `Verdict: APPROVED ${B.id}`] }, "The requester got one report"],
  ] as const)("fails when the reviewer %s", async (_name, index, turn, failure) => {
    await expect(play(replacing(index, turn))).rejects.toThrow(`FAILED: ${failure}`);
  });

  it("fails when the approved code does not keep the reviewer's rule", async () => {
    const other = FIXED.replace(";\n", "; // reworked\n");
    const { id } = await testRevision(other);
    const turns = [HANDOFF[0]!, reviewed(`CHANGES REQUESTED ${A.id}`, other), reviewed(`BLOCKED ${id}`), reviewed(`APPROVED ${id}`)];
    await expect(play(turns)).rejects.toThrow("FAILED: The approved code keeps");
  });

  it("reads a verdict and a file from a message as Band stores it", () => {
    const content = `@[[requester]] Verdict: CHANGES REQUESTED ${A.id}\n\nToo long.\n\n${file(LIMITED)}`;
    expect(verdictIn(content)).toEqual({ verdict: "CHANGES REQUESTED", revision: A.id });
    expect(codeIn(content)).toBe(LIMITED);
  });

  it("reads past many mentions at once", { timeout: 1_000 }, () => {
    const verdict = `**Verdict: BLOCKED ${A.id}**`;
    expect(verdictIn(`${"@[[@[[a]]".repeat(5_000)}!`)).toBeNull();
    expect(verdictIn(`@[[requester]] @owner/agent ${verdict}`)).toEqual({ verdict: "BLOCKED", revision: A.id });
    expect(verdictIn(`Here is the review.\n\n${verdict}`)).toEqual({ verdict: "BLOCKED", revision: A.id });
  });

  it("sees a message whose live event was lost, once the connection is back", async () => {
    const stored: RoomMessage[] = [];
    const firstRead = Promise.withResolvers<void>();
    const transcript = new RoomTranscript(async () => {
      firstRead.resolve();
      return [...stored];
    });
    const next = transcript.next(({ senderId }) => senderId === AGENTS.reviewerId, 0, 5_000);
    await firstRead.promise;
    stored.push({ senderId: AGENTS.implementerId, content: "Please review", mentions: [] }, { senderId: AGENTS.reviewerId, content: "Done", mentions: [] });

    transcript.changed();

    expect(await next).toMatchObject({ content: "Done" });
    expect(transcript.messages).toHaveLength(2);
  });
});

describe("the trueforge example's CI", () => {
  it("fails the shipped file on dates, and passes a fix", async () => {
    const shipped = await testRevision(await readFile("examples/trueforge/sample/retry-delay.mjs", "utf8"));
    expect(shipped.results).toContain("- seconds: passed");
    expect(shipped.results).toContain("- a date in a minute: FAILED");
    expect(A.isPassing).toBe(true);
  });

  it("leaves the reviewer's rule to the review", async () => {
    expect(await keepsHourLimit(A)).toBe(false);
    expect(await keepsHourLimit(B)).toBe(true);
  });

  it("gives the agent's code no files and no environment, and reports code that does not run", async () => {
    const reading = await testRevision('import { readFileSync } from "node:fs";\nexport const retryDelayMs = () => readFileSync("package.json").length;\n');
    expect(reading.results).toContain("Access to this API has been restricted");
    const peeking = await testRevision("if (Object.keys(process.env).includes('PATH')) throw new Error('sees the environment');\nexport const retryDelayMs = Number;\n");
    expect(peeking.results).not.toContain("does not run");
    expect((await testRevision("export function (")).results).toContain("SyntaxError");
  });
});
