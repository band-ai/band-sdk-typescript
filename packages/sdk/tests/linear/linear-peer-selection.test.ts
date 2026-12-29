import { describe, expect, it } from "vitest";

import { UnsupportedFeatureError } from "../../src/core/errors";
import { NoopLogger } from "../../src/core/logger";
import { selectRelevantPeerHandles } from "../../src/integrations/linear/bridge/peer-selection";
import { LinearBandExampleRestApi } from "../../examples/linear-band/linear-band-rest-stub";

type Selection = Parameters<typeof selectRelevantPeerHandles>[0];

function peer(handle: string, description: string) {
  return { id: handle, name: handle, handle, type: "Agent", description };
}

const PEERS = [
  peer("acme/helper", "Answers questions"),
  peer("acme/builder", "Implementation engineer"),
  peer("acme/frontend", "Frontend developer"),
  peer("acme/planner", "Planning"),
  peer("acme/reviewer", "Code review"),
  peer("acme/host", "Planner, implementation engineer, frontend build"),
];

/** The handles suggested to the host agent when Band lists `peers`. */
async function suggested(
  options: Pick<Selection, "intent"> & Partial<Selection>,
  listPeers: () => Promise<typeof PEERS> = async () => PEERS,
): Promise<string[]> {
  const bandRest = new LinearBandExampleRestApi();
  bandRest.listPeers = async () => ({ data: await listPeers() });
  return await selectRelevantPeerHandles({
    bandRest, roomId: "room-1", hostAgentHandle: "acme/host", logger: new NoopLogger(), ...options,
  });
}

describe("the peers a Linear session's message suggests", () => {
  it.each([
    { intent: "implementation", expected: ["acme/builder", "acme/frontend"] },
    { intent: "planning", expected: ["acme/planner", "acme/reviewer"] },
  ] as const)("are the two that fit $intent best, never the host", async ({ intent, expected }) => {
    expect(await suggested({ intent })).toEqual(expected);
  });

  it("are the configured specialists for the intent, without asking Band", async () => {
    const configured = {
      planningAgentHandles: ["@acme/writer", "@acme/reviewer", "@acme/planner"],
      implementationAgentHandles: ["@acme/builder", "@acme/builder", "@acme/host"],
    };
    const unasked = async () => { throw new Error("Band was asked"); };

    expect(await suggested({ intent: "planning", ...configured }, unasked)).toEqual(["acme/planner", "acme/reviewer"]);
    expect(await suggested({ intent: "implementation", ...configured }, unasked)).toEqual(["acme/builder"]);
  });

  it.each([
    ["does not support listing peers", new UnsupportedFeatureError("no peers")],
    ["fails to list peers", new Error("connection reset")],
  ])("are none when Band %s", async (_case, error) => {
    expect(await suggested({ intent: "planning" }, async () => { throw error; })).toEqual([]);
  });
});
