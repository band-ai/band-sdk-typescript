import { describe, expect, it } from "vitest";

import { RestFacade } from "../../src/client/rest/RestFacade";
import type { RestApi } from "../../src/client/rest/types";
import { isToolExecutorError } from "../../src/contracts/protocols";
import { UnsupportedFeatureError } from "../../src/core/errors";
import { AgentTools } from "../../src/runtime/tools/AgentTools";
import { SeededRestApi } from "../support/fakes/band/seededRestApi";
import { createFacade, SpyRestApi } from "../support/fakes/band/spyRestApi";

describe("AgentTools participants and peers", () => {
  it("gates peers endpoint when disabled", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api: new SeededRestApi() }),
      capabilities: { peers: false },
    });

    await expect(tools.lookupPeers()).rejects.toBeInstanceOf(UnsupportedFeatureError);
  });

  it("looks up peers across paginated pages when adding participant", async () => {
    const api = new SeededRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api }),
      capabilities: { peers: true },
    });

    const result = await tools.addParticipant("Weather");
    expect(result).toMatchObject({ id: "p1", name: "Weather", status: "added" });
    expect(api.addedParticipants).toEqual([
      { chatId: "room-1", participantId: "p1", role: "member" },
    ]);
  });

  it("works standalone with no roster option, adding and removing participants via its own owned ParticipantRoster", async () => {
    class StatefulRestApi extends SeededRestApi {
      private joined = false;

      public override async listChatParticipants() {
        return this.joined
          ? [{ id: "p1", name: "Weather", type: "Agent", handle: "@sam/weather" }]
          : [];
      }

      public override async addChatParticipant(
        chatId: string,
        participant: { participantId: string; role: string },
      ) {
        this.joined = true;
        return super.addChatParticipant(chatId, participant);
      }
    }

    const api = new StatefulRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({ api }),
    });

    const added = await tools.addParticipant("Weather");
    expect(added).toMatchObject({ id: "p1", name: "Weather", status: "added" });

    const mentionResult = await tools.executeToolCall("band_send_message", {
      content: "hello",
      mentions: ["@sam/weather"],
    });
    expect(isToolExecutorError(mentionResult)).toBe(false);

    const removed = await tools.removeParticipant("Weather");
    expect(removed).toMatchObject({ id: "p1", status: "removed" });
  });

  it("paginates peer lookup when adding a participant by name", async () => {
    const rest = new SpyRestApi();
    const tools = new AgentTools({
      roomId: "room-1",
      rest: createFacade(rest),
      capabilities: {
        peers: true,
      },
    });

    await expect(tools.addParticipant("Target Agent")).resolves.toMatchObject({
      id: "peer-2",
      name: "Target Agent",
      status: "added",
    });
    expect(rest.listPeers).toHaveBeenCalledTimes(2);
    expect(rest.listPeers).toHaveBeenNthCalledWith(1, expect.objectContaining({ notInChat: "room-1" }), expect.anything());
    expect(rest.addChatParticipant).toHaveBeenCalledWith(
      "room-1",
      { participantId: "peer-2", role: "member" },
      expect.any(Object),
    );
  });

  it("throws when peer lookup capability is enabled but the adapter does not support the endpoint", async () => {
    const tools = new AgentTools({
      roomId: "room-1",
      rest: new RestFacade({
        api: {
          async getAgentMe() {
            return { id: "agent-1", name: "Agent", description: null };
          },
          async createChatMessage() {
            return {};
          },
          async createChatEvent() {
            return {};
          },
          async createChat() {
            return { id: "room-2" };
          },
          async listChatParticipants() {
            return [];
          },
          async addChatParticipant() {
            return {};
          },
          async removeChatParticipant() {
            return {};
          },
          async markMessageProcessing() {
            return {};
          },
          async markMessageProcessed() {
            return {};
          },
          async markMessageFailed() {
            return {};
          },
        } as unknown as RestApi,
      }),
      capabilities: {
        peers: true,
      },
    });

    await expect(tools.lookupPeers()).rejects.toBeInstanceOf(UnsupportedFeatureError);
  });
});
