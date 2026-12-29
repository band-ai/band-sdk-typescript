/** The contact tools against Band: two agents become contacts, then stop being contacts. */
import { describe, expect, it } from "vitest";

import { AgentTools } from "../../../../src/runtime/tools/AgentTools";
import { Agents, type AgentIdentity } from "../../toolkit/agents";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms } from "../../toolkit/rooms";

const SCENARIO = scenarioId(CATEGORY.platform, "contactTools");

function contactTools(roomId: string, { rest }: AgentIdentity) {
  const tools = new AgentTools({ roomId, rest, capabilities: { contacts: true } });
  return {
    call: (name: string, args: Record<string, unknown> = {}) => tools.executeToolCall(name, args),
    contactIds: async () => (await tools.listContacts()).data.map(({ id }) => id),
    requests: () => tools.listContactRequests(),
  };
}

describe(SCENARIO, () => {
  it("requests, approves, lists and removes a contact, and refuses an unknown one", async () => {
    await using asker = await Agents.provision(SCENARIO, "asker");
    await using approver = await Agents.provision(SCENARIO, "approver");
    await using room = await Rooms.createAs(asker);
    const asking = contactTools(room.id, asker);
    const approving = contactTools(room.id, approver);
    const [askerHandle, approverHandle] = [await asker.handle(), await approver.handle()];

    expect(await asking.call("band_add_contact", { handle: ` @${approverHandle} `, message: "Let us work together" }))
      .not.toMatchObject({ ok: false });
    const { received } = await approving.requests();
    expect(received).toHaveLength(1);

    expect(await approving.call("band_respond_contact_request", { action: "approve", request_id: received[0]!.id }))
      .not.toMatchObject({ ok: false });
    expect(await asking.contactIds()).toHaveLength(1);
    expect(await approving.contactIds()).toHaveLength(1);
    expect((await approving.requests()).received).toEqual([]);

    expect(await approving.call("band_remove_contact", { handle: `@${askerHandle}` })).not.toMatchObject({ ok: false });
    expect(await asking.contactIds()).toEqual([]);
    expect(await approving.contactIds()).toEqual([]);

    expect(await asking.call("band_add_contact", { handle: "@nobody/does-not-exist" })).toMatchObject({ ok: false, message: expect.stringMatching(/not.found/i) });
  });
});
