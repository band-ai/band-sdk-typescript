/**
 * Codex still knows the room after a restart when the first message it gets is
 * a local command, which ends that turn before a Codex thread exists.
 */
import { describe, it } from "vitest";

import { ADAPTER, registry } from "../../toolkit/adapters";
import { Agents } from "../../toolkit/agents";
import { assertReplyContains } from "../../toolkit/assertMessages";
import { observeRoom } from "../../toolkit/observeMessages";
import { CATEGORY, scenarioId } from "../../toolkit/registry";
import { Rooms } from "../../toolkit/rooms";
import { uniqueMarker } from "../samples/markers";
import { assertRunnable, RECALL, REHYDRATE_PROMPT, REHYDRATION_SCENARIO_TIMEOUT_MS, remember } from "../samples/rehydration";
import { takeTurn } from "../samples/turns";

const SCENARIO = scenarioId(CATEGORY.adapters, "codexSessionStart");
/** A command the adapter answers itself, and how that answer starts. */
const STATUS = { command: "/status", answer: "Codex status" };

describe(SCENARIO, () => {
  it(ADAPTER.codex, async () => {
    const spec = registry.get(ADAPTER.codex);
    assertRunnable(spec);
    await using cell = await Agents.cell(spec, REHYDRATE_PROMPT);
    await using identity = await cell.provision();
    await using room = await Rooms.create();
    await Rooms.addParticipant(room, identity);

    const note = uniqueMarker("note");
    {
      await using _beforeRestart = await cell.runAs(identity);
      await takeTurn(room, identity, remember(note));
    }

    await using _restarted = await cell.runAs(identity);
    await takeTurn(room, identity, STATUS.command);
    assertReplyContains(await observeRoom(room).untilReply(identity), STATUS.answer);
    const recall = await Rooms.sendMention(room, identity, RECALL);
    assertReplyContains(await observeRoom(room).untilReply(identity, { after: recall }), note);
  }, REHYDRATION_SCENARIO_TIMEOUT_MS);
});
