/**
 * OpenCode in a Band room, end to end: people talk in the room through the
 * real platform runtime, and the adapter's real HTTP client talks to an
 * OpenCode server on a local port. Each flow asserts what the room saw, what
 * OpenCode was sent, and how the platform settled each message.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HttpOpencodeClient, type OpencodeAdapterConfig } from "../../src/adapters/opencode";
import { OPENCODE_DECISION_MESSAGES as SAYS } from "../../src/adapters/opencode/messages";
import { createDeferred } from "../../src/core/deferred";
import { createBandMcpBackend } from "../../src/mcp/backends";
import type { BandMcpServer } from "../../src/mcp/server";
import { CallHolds } from "../support/utils/callHolds";
import { makeLoggerSpy } from "../support/utils/loggerSpy";
import { expectMcpServerStopped } from "../support/utils/mcpServerStopped";
import { FakeOpencodeServer, type OpencodeTurn } from "../support/fakes/agents/fakeOpencodeServer";

import { OWNER, approvalPrompt, opencodeRoom } from "../support/utils/opencodeRoom";

// How long the OpenCode SDK first waits before it asks for a failed event stream again.
const SDK_EVENT_RETRY_MS = 3000;

/** The real Band MCP backend, kept from starting until `held` is released; `listening` resolves with where it then listens. */
function heldBackend() {
  const holds = new CallHolds<[]>();
  const held = holds.hold(() => true);
  const listening = createDeferred<string>();
  const factory: typeof createBandMcpBackend = async (options) => {
    await holds.pass();
    const backend = await createBandMcpBackend(options);
    listening.resolve((backend.server as BandMcpServer).url!);
    return backend;
  };
  return { factory, held, listening: listening.promise };
}

/** The real HTTP client; `shut` resolves once the adapter has closed it, and `closeError`, if given, then fails the close. */
class ObservedClient extends HttpOpencodeClient {
  public readonly shut = createDeferred<void>();

  public constructor(baseUrl: string, private readonly closeError?: Error) {
    super({ baseUrl });
  }

  public override async close(): Promise<void> {
    await super.close();
    this.shut.resolve();
    if (this.closeError) {
      throw this.closeError;
    }
  }
}

/** A client factory that builds `ObservedClient`s and keeps each one, in the order the adapter asked for them. */
function observedClients(closeError?: Error) {
  const clients: ObservedClient[] = [];
  const clientFactory = (config: Required<OpencodeAdapterConfig>) => {
    const client = new ObservedClient(config.baseUrl, closeError);
    clients.push(client);
    return client;
  };
  return { clients, clientFactory };
}

describe("OpenCode in a Band room", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("serves two rooms from one OpenCode server, deregisters its tools only when the last room goes, and registers them again for the next", async () => {
    await using session = await opencodeRoom();
    const { room, server, platform } = session;
    const other = await platform.room("room-2");
    const later = await platform.room("room-4");
    const answer = (text: string) => (turn: OpencodeTurn) => turn.answer(text);
    await session.start(answer("Room one."));
    await room.nextMessage((posted) => posted.content === "Room one.");
    server.onPrompt(answer("Room two."));
    await other.say(OWNER, "Hello from room two");
    await other.nextMessage((posted) => posted.content === "Room two.");

    const neverUsed = await platform.room("room-3");
    await neverUsed.remove();
    await room.remove();
    await other.say(OWNER, "Still there?");
    server.onPrompt(answer("Still here."));
    await other.nextMessage((posted) => posted.content === "Still here.");
    expect(server.mcpDeregistrations()).toEqual([]);

    await other.remove();
    await server.until(() => server.mcpDeregistrations().length === 1);
    expect(server.requestsTo("POST", /^\/session$/)).toHaveLength(2);

    server.onPrompt(answer("Room four."));
    await later.say(OWNER, "Hello after everyone left");
    await later.nextMessage((posted) => posted.content === "Room four.");
    expect(server.mcpRegistrations()).toHaveLength(2);
  });

  it("stops an MCP backend that finishes starting after the adapter stopped", async () => {
    const backend = heldBackend();
    const { clients, clientFactory } = observedClients();
    await using session = await opencodeRoom({}, { mcpBackendFactory: backend.factory, clientFactory });
    const message = await session.room.say(OWNER, "Please run the tests");
    await backend.held.sending;

    const stopped = session.adapter.onRuntimeStop();
    // Shutdown closes the client without waiting for the backend's start.
    await clients[0]!.shut.promise;
    backend.held.release();
    const url = await backend.listening;
    await stopped;

    expect(await session.room.outcome(message)).toBe("failed");
    await expectMcpServerStopped(url);
    expect(session.server.mcpRegistrations(), "OpenCode is not left pointing at the stopped backend").toEqual([]);
  });

  it("stops the MCP backend even when the OpenCode client fails to close", async () => {
    const backend = heldBackend();
    const { clientFactory } = observedClients(new Error("close failed"));
    await using session = await opencodeRoom({}, { mcpBackendFactory: backend.factory, clientFactory });
    await session.start((turn) => turn.answer("Answered."));
    await backend.held.sending;
    backend.held.release();
    const url = await backend.listening;
    await session.room.nextMessage((posted) => posted.content === "Answered.");

    await expect(session.adapter.onRuntimeStop()).rejects.toThrow("close failed");
    await expectMcpServerStopped(url);
  });

  it("waits out the backoff before asking an unavailable OpenCode for its events again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await using server = await FakeOpencodeServer.start();
    server.failNext("GET /event", { status: 503, body: "starting up" });
    const backingOff = createDeferred();
    const schedule = globalThis.setTimeout;
    using _scheduled = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
      if (ms === SDK_EVENT_RETRY_MS) backingOff.resolve();
      return schedule(run, ms);
    }) as typeof setTimeout);
    const client = new HttpOpencodeClient({ baseUrl: server.url });
    const firstEvent = client.iterEvents()[Symbol.asyncIterator]().next();

    await backingOff.promise;
    await vi.advanceTimersByTimeAsync(SDK_EVENT_RETRY_MS - 1);
    expect(server.eventStreamCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await firstEvent).value).toMatchObject({ type: "server.connected" });
    expect(server.eventStreamCount).toBe(2);
    await client.close();
  });

  describe("stops without waiting out an event stream retry", () => {
    // Nothing advances the clock, so a stop that waits for a backoff never returns.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });

    it("when OpenCode has not answered the event stream yet", async () => {
      await using session = await opencodeRoom();
      const { room, server } = session;
      const events = server.hold("GET /event");
      server.failNext("POST /session", { status: 503, body: "starting up" });
      expect(await room.outcome(await room.say(OWNER, "Hello"))).toBe("failed");
      await events.sending;

      await session.adapter.onRuntimeStop();
    });

    it("when the OpenCode client never started", async () => {
      class UnstartableClient extends HttpOpencodeClient {
        protected override createRuntime(): Promise<never> {
          return Promise.reject(new Error("opencode is not installed"));
        }
      }
      const retrying = createDeferred();
      const logger = makeLoggerSpy();
      logger.warn.mockImplementation((message: string) => {
        if (message === "OpenCode event stream failed") retrying.resolve();
      });
      await using session = await opencodeRoom({}, { clientFactory: ({ baseUrl }) => new UnstartableClient({ baseUrl }), logger });
      expect(await session.room.outcome(await session.room.say(OWNER, "Hello"))).toBe("failed");
      await retrying.promise;

      await session.adapter.onRuntimeStop();
    });
  });

  it("starts a second room's first turn only once OpenCode has Band's tools", async () => {
    const backend = heldBackend();
    await using session = await opencodeRoom({}, { mcpBackendFactory: backend.factory });
    const { room, server, platform } = session;
    const other = await platform.room("room-2");
    const answer = "Answered.";
    const answered = (posted: { content: string }) => posted.content === answer;
    // One prompt per room.
    const reply = (turn: OpencodeTurn) => turn.answer(answer);
    server.onPrompt(reply);
    server.onPrompt(reply);

    await room.say(OWNER, "Hello from room one");
    await backend.held.sending;
    await other.processing(await other.say(OWNER, "Hello from room two"));
    backend.held.release();
    await room.nextMessage(answered);
    await other.nextMessage(answered);

    const setup = server.requestsTo("POST", /^\/(mcp|session)$/);
    expect(setup.map((request) => request.path)).toEqual(["/mcp", "/session", "/session"]);
  });

  it("keeps answering when the OpenCode client or Band's tools fail to start", async () => {
    let clientFails = true;
    const clientFactory = (config: Required<OpencodeAdapterConfig>) => {
      if (clientFails) {
        clientFails = false;
        throw new Error("OpenCode is unavailable");
      }
      return new HttpOpencodeClient({ baseUrl: config.baseUrl });
    };
    const mcpBackendFactory = async () => {
      throw new Error("No port to listen on");
    };
    await using session = await opencodeRoom({}, { clientFactory, mcpBackendFactory });
    const { room, server } = session;

    expect(await room.outcome(await room.say(OWNER, "First try"))).toBe("failed");
    await session.start((turn) => turn.answer("Answered without Band's tools."));
    await room.nextMessage((posted) => posted.content === "Answered without Band's tools.");
    expect(server.mcpRegistrations()).toEqual([]);
    await session.adapter.onRuntimeStop();
  });

  it("keeps a shut-down client's event loop off the client started while it shuts down", async () => {
    const { clients, clientFactory } = observedClients();
    await using session = await opencodeRoom({}, { clientFactory });
    const { room, server } = session;
    await session.start((turn) => turn.answer("First answer."));
    await room.nextMessage((posted) => posted.content === "First answer.");

    // Shutdown deregisters the tools before it closes the client, so holding that keeps the old stream open.
    const deregister = server.holdMcpDeregistration();
    const stopped = session.adapter.onRuntimeStop();
    await deregister.sending;
    await session.start((turn) => turn.answer("Second answer."));
    await room.nextMessage((posted) => posted.content === "Second answer.");
    deregister.release();
    await clients[0]!.shut.promise;
    await stopped;

    const permission = "per_once";
    await session.start((turn) => {
      turn.askPermission({ id: permission });
    });
    await room.nextMessage((posted) => posted.content === approvalPrompt(permission));
    expect(await room.exchange(OWNER, `approve ${permission}`)).toEqual([SAYS.approvalHandled(permission, "once")]);
    expect(room.messages.filter((posted) => posted.content === approvalPrompt(permission)), "the ask was prompted once").toHaveLength(1);
    expect(clients).toHaveLength(2);
  });

});
