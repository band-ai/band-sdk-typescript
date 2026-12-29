import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ACPClientAdapter } from "../../../../src/adapters/acp";
import { MCP_SERVER_NAME, type ToolName } from "../../../../src/contracts/toolSchemas";
import { ACP_SESSION_EVENT } from "../../../../src/converters/acp-client";
import { tmpRoot } from "../../../support/utils/tempWorkspace";
import { Agents } from "../../toolkit/agents";
import { assertReplied } from "../../toolkit/assertMessages";
import { eventsFrom, MESSAGE_TYPE, observeRoom } from "../../toolkit/observeMessages";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms } from "../../toolkit/rooms";
import { takeTurn } from "../samples/turns";

const SCENARIO = scenarioId(CATEGORY.adapters, "acpMcpSession");
const PEER = fileURLToPath(new URL("../../../support/child-programs/acpRosterAgent.mjs", import.meta.url));
const ADD_PARTICIPANT = "band_add_participant" satisfies ToolName;

describe(SCENARIO, () => {
  it("reuses a session and changes the live room roster through its Band MCP server", async () => {
    await using identity = await Agents.provision(SCENARIO, "acp");
    await using helper = await Agents.provision(SCENARIO, "helper");
    await using room = await Rooms.create();
    const firstReply = "ACP session ready";
    const secondReply = "ACP roster updated";
    const script = JSON.stringify({ serverName: MCP_SERVER_NAME, addTool: ADD_PARTICIPANT, helperName: helper.name, firstReply, secondReply });
    await using running = await Agents.runAs(identity, new ACPClientAdapter({
      cwd: tmpRoot(),
      command: [process.execPath, PEER, script],
      enableMcpTools: true,
    }));
    await Rooms.addParticipant(room, running.identity);

    const observer = observeRoom(room);
    await takeTurn(room, identity, "Start the session.");
    assertReplied(await observer.untilReplyMatching(identity, ({ content }) => content.includes(firstReply)));
    expect(await Rooms.participantIds(room)).not.toContain(helper.id);

    await takeTurn(room, identity, `Add ${helper.name} to the room.`);
    const sessions = (await eventsFrom(room, MESSAGE_TYPE.Task, identity))
      .filter(({ content }) => content === ACP_SESSION_EVENT.content)
      .map(({ metadata }) => metadata[ACP_SESSION_EVENT.sessionIdKey]);
    expect(sessions).toEqual([expect.any(String), expect.any(String)]);
    expect(sessions[1], "both turns used the same ACP session").toBe(sessions[0]);
    expect(await Rooms.participantIds(room)).toContain(helper.id);
    assertReplied(await observer.untilReplyMatching(identity, ({ content }) => content.includes(secondReply)));
  });
});
