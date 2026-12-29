/**
 * An editor talking to Band, end to end: the editor speaks ACP to `ACPServer`
 * over stdio pipes, and the server's adapter runs on the real platform runtime
 * against a fake Band. Each flow asserts what the editor was told and what the
 * session's Band room saw.
 */
import { PROTOCOL_VERSION, RequestError, type ContentBlock } from "@agentclientprotocol/sdk";
import { AgentFailure } from "@band-ai/band-sdk-core";
import { describe, expect, it } from "vitest";

import { ACPServer, BandACPServerAdapter, type ACPServerOptions, type BandACPServerAdapterOptions } from "../../src/adapters/acp";
import { ACP_LOCAL_FAILURE_PROVIDER } from "../../src/adapters/acp/failure";
import { connectEditor, type AcpEditor } from "../support/fakes/agents/acpEditor";
import { agent, BandPlatform, RecordingRestApi, type BandRoom, type Posted } from "../support/fakes/band/bandPlatform";

const CODEX = "codex";
const REVIEWER = "reviewer";
const PEERS = [agent(CODEX), agent(REVIEWER)];

const NOT_FOUND = RequestError.resourceNotFound().code;
const AUTH_REQUIRED = RequestError.authRequired().code;
const INTERNAL_ERROR = RequestError.internalError().code;
const INVALID_PARAMS = RequestError.invalidParams().code;

const text = (value: string): ContentBlock => ({ type: "text", text: value });

interface Bridge extends AsyncDisposable {
  readonly platform: BandPlatform;
  readonly server: ACPServer;
  readonly editor: AcpEditor;
  /** Opens a session from the editor and brings `peers` into its Band room. */
  openSession(cwd: string, peers?: readonly string[]): Promise<{ sessionId: string; room: BandRoom }>;
  /** The Band room behind a session the editor opened. */
  roomOf(sessionId: string): BandRoom;
}

/** Starts the Band agent that serves ACP, and connects an editor to it. */
async function startBridge(
  options: { adapter?: Partial<BandACPServerAdapterOptions>; server?: ACPServerOptions } = {},
): Promise<Bridge> {
  const rest = new RecordingRestApi(PEERS);
  // The grace only decides how soon after a peer's last message the editor's prompt ends.
  const adapter = new BandACPServerAdapter({ bandRest: rest, promptCompletionGraceMs: 5, ...options.adapter });
  const platform = await BandPlatform.start(adapter, PEERS, rest);
  const server = new ACPServer(adapter, options.server);
  const editor = await connectEditor(server).catch(async (error: unknown) => {
    await platform.stop();
    throw error;
  });

  const roomOf = (sessionId: string) => {
    const context = rest.posted.entries.find((posted) => posted.metadata?.acp_session_id === sessionId);
    if (!context) throw new Error(`No Band room was opened for session ${sessionId}`);
    return platform.created(context.roomId);
  };

  return {
    platform,
    server,
    editor,
    roomOf,
    openSession: async (cwd, peers = [CODEX]) => {
      const { sessionId } = await editor.connection.newSession({ cwd, mcpServers: [] });
      const room = roomOf(sessionId);
      // The adapter invites nobody: a session's room holds the agent alone until someone brings peers in on Band.
      for (const peer of peers) rest.join(room.id, agent(peer));
      return { sessionId, room };
    },
    [Symbol.asyncDispose]: async () => {
      await editor.disconnect();
      await platform.stop();
    },
  };
}

/** The message a prompt posts to its room; a prompt that ends first posted nothing, and fails the test at once. */
function postedBy(room: BandRoom, prompt: Promise<unknown>, matches: (content: string) => boolean = () => true): Promise<Posted> {
  const endedEarly = prompt.then((response) => { throw new Error(`The prompt ended before posting: ${JSON.stringify(response)}`); });
  return Promise.race([room.nextMessage((posted) => matches(posted.content)), endedEarly]);
}

const failure = (request: Promise<unknown>) => request.then(() => { throw new Error("Expected the request to fail"); }, (error: unknown) => error);

describe("an editor connected to Band over ACP", () => {
  it("is told who the agent is and what it supports", async () => {
    await using bridge = await startBridge();

    const offered = await bridge.editor.connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });

    expect(offered.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(offered.agentInfo).toEqual({ name: "band-agent", title: "Agent", version: "0.1.0" });
    expect(offered.authMethods?.map((method) => method.id)).toEqual(["api_key"]);
    expect(offered.agentCapabilities).toMatchObject({
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: true },
      sessionCapabilities: { list: {}, resume: {}, fork: {}, close: {} },
    });
  });

  it("is answered in the server's protocol version when it asks for one the server does not speak", async () => {
    await using bridge = await startBridge();

    const offered = await bridge.editor.connection.initialize({ protocolVersion: PROTOCOL_VERSION + 98, clientCapabilities: {} });

    expect(offered.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("is told the identity and sign-in methods its host configured", async () => {
    const authMethods = [{ id: "sso", name: "Single sign-on" }];
    await using bridge = await startBridge({ server: { agentInfo: { name: "acme", title: "Acme Agent", version: "2.0.0" }, authMethods } });

    const offered = await bridge.editor.connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });

    expect(offered.agentInfo).toEqual({ name: "acme", title: "Acme Agent", version: "2.0.0" });
    expect(offered.authMethods).toEqual(authMethods);
  });

  describe("signing in", () => {
    it.each(["api_key", "cursor_login"])("accepts %s while Band accepts the agent's key", async (methodId) => {
      await using bridge = await startBridge();

      await expect(bridge.editor.connection.authenticate({ methodId })).resolves.toEqual({});
    });

    it("is refused when Band rejects the agent's key", async () => {
      await using bridge = await startBridge();
      const identityCheck = bridge.platform.rest.agentMeHolds.hold(() => true, { error: new Error("Invalid API key") });

      const refused = failure(bridge.editor.connection.authenticate({ methodId: "api_key" }));
      await identityCheck.sending;
      identityCheck.release();

      expect(await refused).toMatchObject({ code: AUTH_REQUIRED, message: expect.stringContaining("Authentication failed") });
    });

    it("is refused for a method the agent does not offer, without asking Band", async () => {
      await using bridge = await startBridge();
      const identityCheck = bridge.platform.rest.agentMeHolds.hold(() => true);

      const refused = await Promise.race([
        failure(bridge.editor.connection.authenticate({ methodId: "oauth" })),
        identityCheck.sending.then(() => "asked Band"),
      ]);

      expect(refused).toMatchObject({ code: AUTH_REQUIRED, message: expect.stringContaining("Unsupported auth method: oauth") });
    });
  });

  describe("sessions", () => {
    it("lists the sessions it opened, and only those of a folder it names", async () => {
      await using bridge = await startBridge();
      const api = await bridge.openSession("/work/api");
      const web = await bridge.openSession("/work/web");

      expect((await bridge.editor.connection.listSessions({})).sessions).toEqual([
        { sessionId: api.sessionId, cwd: "/work/api" },
        { sessionId: web.sessionId, cwd: "/work/web" },
      ]);
      expect((await bridge.editor.connection.listSessions({ cwd: "/work/web" })).sessions).toEqual([
        { sessionId: web.sessionId, cwd: "/work/web" },
      ]);
      expect(api.room.id).not.toBe(web.room.id);
    });

    it.each(["loadSession", "resumeSession"] as const)("%s moves a session to a new folder, which its next prompt tells the peers", async (reopen) => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");

      const reopened = await bridge.editor.connection[reopen]({ sessionId, cwd: "/work/moved", mcpServers: [] });
      const prompt = bridge.editor.connection.prompt({ sessionId, prompt: [text("continue")] });
      const told = await postedBy(room, prompt);
      await room.say(CODEX, "continuing");

      expect(reopened.modes?.currentModeId).toBe("default");
      expect(told.content).toContain("Editor cwd: /work/moved");
      expect(told.content).not.toContain("/work/api");
      expect((await bridge.editor.connection.listSessions({})).sessions).toEqual([{ sessionId, cwd: "/work/moved" }]);
      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    });

    it("forks a session into one with its own Band room", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");

      const fork = await bridge.editor.connection.unstable_forkSession({ sessionId, cwd: "/work/fork", mcpServers: [] });

      expect(fork.sessionId).not.toBe(sessionId);
      expect(bridge.roomOf(fork.sessionId).id).not.toBe(room.id);
      expect((await bridge.editor.connection.listSessions({})).sessions).toEqual([
        { sessionId, cwd: "/work/api" },
        { sessionId: fork.sessionId, cwd: "/work/fork" },
      ]);
    });

    it("refuses to reopen, fork or change the mode of a session it never opened, and opens no room for it", async () => {
      await using bridge = await startBridge();
      const { connection } = bridge.editor;
      const unknown = { sessionId: "missing", cwd: "/work", mcpServers: [] };

      const refusals = await Promise.all([
        failure(connection.loadSession(unknown)),
        failure(connection.resumeSession(unknown)),
        failure(connection.unstable_forkSession(unknown)),
        failure(connection.setSessionMode({ sessionId: "missing", modeId: "default" })),
      ]);

      for (const refusal of refusals) expect(refusal).toMatchObject({ code: NOT_FOUND, data: { uri: "missing" } });
      expect(bridge.platform.rest.roomIds()).toEqual([]);
      expect((await connection.listSessions({})).sessions).toEqual([]);
    });

    it("forgets a session it closes, and fails the prompt still waiting on it", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");
      const kept = await bridge.openSession("/work/web");
      const prompt = failure(bridge.editor.connection.prompt({ sessionId, prompt: [text("still working?")] }));
      await room.nextMessage(() => true);

      await expect(bridge.editor.connection.closeSession({ sessionId })).resolves.toEqual({});

      expect(await prompt).toMatchObject({
        code: INTERNAL_ERROR,
        data: new AgentFailure(ACP_LOCAL_FAILURE_PROVIDER, "Band room closed before prompt completed.").toExtensionData(),
      });
      expect((await bridge.editor.connection.listSessions({})).sessions).toEqual([{ sessionId: kept.sessionId, cwd: "/work/web" }]);
      expect(await failure(bridge.editor.connection.loadSession({ sessionId, cwd: "/work/api", mcpServers: [] }))).toMatchObject({ code: NOT_FOUND });
    });

    it("has no config options to set", async () => {
      await using bridge = await startBridge();
      const { sessionId } = await bridge.openSession("/work/api");

      await expect(bridge.editor.connection.setSessionConfigOption({ sessionId, configId: "model", value: "fast" })).resolves.toEqual({ configOptions: [] });
    });
  });

  describe("modes", () => {
    const modes = [
      { id: "build", name: "Build", description: "Ask Codex" },
      { id: "review", name: "Review", description: "Ask the reviewer" },
    ];
    const routed = { adapter: { modeToPeer: { build: CODEX, review: REVIEWER } }, server: { modes } };

    it("offers the host's modes, and a prompt reaches only the peer of the mode the editor chose", async () => {
      await using bridge = await startBridge(routed);
      const { sessionId, room } = await bridge.openSession("/work/api", [CODEX, REVIEWER]);

      await bridge.editor.connection.setSessionMode({ sessionId, modeId: "review" });
      const reopened = await bridge.editor.connection.loadSession({ sessionId, cwd: "/work/api", mcpServers: [] });
      const prompt = bridge.editor.connection.prompt({ sessionId, prompt: [text("look at this")] });
      const asked = await postedBy(room, prompt);
      await room.say(REVIEWER, "looks fine");

      expect(reopened.modes).toEqual({ availableModes: modes, currentModeId: "review" });
      expect(asked.mentions).toEqual([REVIEWER]);
      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    });

    it("routes a prompt by the mode the editor is shown before it has chosen one", async () => {
      await using bridge = await startBridge(routed);
      const { sessionId, room } = await bridge.openSession("/work/api", [CODEX, REVIEWER]);

      const shown = await bridge.editor.connection.loadSession({ sessionId, cwd: "/work/api", mcpServers: [] });
      const prompt = bridge.editor.connection.prompt({ sessionId, prompt: [text("build it")] });
      const asked = await postedBy(room, prompt);
      await room.say(CODEX, "built");

      expect(shown.modes?.currentModeId).toBe("build");
      expect(asked.mentions).toEqual([CODEX]);
      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    });

    it("keeps each session's mode apart", async () => {
      await using bridge = await startBridge(routed);
      const first = await bridge.openSession("/work/api", [CODEX, REVIEWER]);
      const second = await bridge.openSession("/work/web", [CODEX, REVIEWER]);
      await bridge.editor.connection.setSessionMode({ sessionId: first.sessionId, modeId: "review" });
      await bridge.editor.connection.setSessionMode({ sessionId: second.sessionId, modeId: "build" });

      const reviewing = bridge.editor.connection.prompt({ sessionId: first.sessionId, prompt: [text("review it")] });
      const building = bridge.editor.connection.prompt({ sessionId: second.sessionId, prompt: [text("build it")] });
      const review = await postedBy(first.room, reviewing);
      const build = await postedBy(second.room, building);
      await first.room.say(REVIEWER, "reviewed");
      await second.room.say(CODEX, "built");

      expect(review.mentions).toEqual([REVIEWER]);
      expect(build.mentions).toEqual([CODEX]);
      await expect(reviewing).resolves.toEqual({ stopReason: "end_turn" });
      await expect(building).resolves.toEqual({ stopReason: "end_turn" });
    });
  });

  describe("prompting", () => {
    it("relays the peer's reply to the editor and ends the turn", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");

      const prompt = bridge.editor.connection.prompt({ sessionId, prompt: [text("fix the bug")] });
      const asked = await postedBy(room, prompt);
      await room.say(CODEX, "fixed it");

      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
      expect(asked.content).toBe("[ACP Session Context]\nEditor cwd: /work/api\n\nfix the bug");
      expect(asked.mentions).toEqual([CODEX]);
      expect(bridge.editor.messages(sessionId)).toEqual(["fixed it"]);
    });

    it("tells the peers what the editor attached: files inline, and everything else by name", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");

      const prompt = bridge.editor.connection.prompt({
        sessionId,
        prompt: [
          text("review these"),
          { type: "resource", resource: { uri: "file:///work/api/notes.md", text: "# Notes\nship friday" } },
          { type: "resource", resource: { uri: "file:///work/api/logo.png", blob: "aGVsbG8=" } },
          { type: "resource_link", uri: "file:///work/api/spec.md", name: "spec.md", title: "The spec" },
          { type: "resource_link", uri: "file:///work/api/plan.md", name: "plan.md" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png", uri: "file:///work/api/shot.png" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          { type: "audio", data: "aGVsbG8=", mimeType: "audio/wav" },
        ],
      });
      const asked = await postedBy(room, prompt);
      await room.say(CODEX, "reviewed");

      expect(asked.content.split("\n\n").slice(1).join("\n\n")).toBe([
        "review these",
        "# Notes",
        "ship friday",
        "[Resource: file:///work/api/logo.png]",
        "[Resource: The spec]",
        "[Resource: plan.md]",
        "[Image: file:///work/api/shot.png]",
        "[Image]",
        "[Audio]",
      ].join("\n"));
      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    });

    it("refuses a second prompt while one is running, and posts nothing for it", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");
      const first = bridge.editor.connection.prompt({ sessionId, prompt: [text("first")] });
      await postedBy(room, first);

      const second = await failure(bridge.editor.connection.prompt({ sessionId, prompt: [text("second")] }));
      await room.say(CODEX, "done");

      expect(second).toMatchObject({ code: INVALID_PARAMS, message: expect.stringContaining("A prompt is already active in this room") });
      await expect(first).resolves.toEqual({ stopReason: "end_turn" });
      expect(room.messages.map((posted) => posted.content)).toEqual([expect.stringContaining("first")]);
    });

    it("ends a cancelled prompt as cancelled, and the session takes the next one", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");
      const cancelled = bridge.editor.connection.prompt({ sessionId, prompt: [text("long job")] });
      await postedBy(room, cancelled);

      await bridge.editor.connection.cancel({ sessionId });

      await expect(cancelled).resolves.toEqual({ stopReason: "cancelled" });
      const next = bridge.editor.connection.prompt({ sessionId, prompt: [text("short job")] });
      await postedBy(room, next, (content) => content.includes("short job"));
      await room.say(CODEX, "done");
      await expect(next).resolves.toEqual({ stopReason: "end_turn" });
    });

    it("fails a prompt for a session it never opened, and posts nothing to Band", async () => {
      await using bridge = await startBridge();
      await bridge.openSession("/work/api");

      const refused = await failure(bridge.editor.connection.prompt({ sessionId: "missing", prompt: [text("hello?")] }));

      // Unlike the other requests, which answer "not found" for a session nobody opened.
      expect(refused).toMatchObject({ code: INTERNAL_ERROR, data: { details: "Unknown ACP session: missing" } });
      expect(bridge.platform.rest.posted.entries.filter((posted) => posted.messageType === "text")).toEqual([]);
      expect(bridge.platform.rest.refused.entries).toEqual([]);
    });

    it("fails a prompt in a session whose room nobody has joined yet, because Band takes no message that mentions no one", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api", []);

      const refused = await failure(bridge.editor.connection.prompt({ sessionId, prompt: [text("anyone?")] }));

      expect(refused).toMatchObject({ code: INTERNAL_ERROR, data: { details: "At least one mention is required" } });
      expect(room.messages).toEqual([]);
    });

    it("fails the prompt when Band refuses the message", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");
      const post = room.holdMessage(() => true, { error: new Error("Band is down") });

      const prompt = failure(bridge.editor.connection.prompt({ sessionId, prompt: [text("fix the bug")] }));
      await post.sending;
      post.release();

      expect(await prompt).toMatchObject({ code: INTERNAL_ERROR, data: { details: "Band is down" } });
      const retry = bridge.editor.connection.prompt({ sessionId, prompt: [text("try again")] });
      await postedBy(room, retry, (content) => content.includes("try again"));
      await room.say(CODEX, "fixed it");
      await expect(retry).resolves.toEqual({ stopReason: "end_turn" });
    });
  });

  describe("between prompts", () => {
    it("is sent what a peer says in the session's room", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");
      const other = await bridge.openSession("/work/web");

      await room.say(CODEX, "tests are green now");
      await bridge.editor.updates.until(() => bridge.editor.messages(sessionId).length === 1);
      // The pipe is ordered: once the other session's own message is in, a stray copy of the first would be too.
      await other.room.say(CODEX, "web is deployed");
      await bridge.editor.updates.until(() => bridge.editor.messages(other.sessionId).length > 0);

      expect(bridge.editor.messages(sessionId)).toEqual(["tests are green now"]);
      expect(bridge.editor.messages(other.sessionId)).toEqual(["web is deployed"]);
    });
  });

  describe("disconnecting", () => {
    it("tells the host its editor left, stops sending to it, and a returning editor picks its session back up", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");
      let hostSawEditorLeave = false;
      const left = bridge.server.closed.then(() => { hostSawEditorLeave = true; });
      await bridge.editor.connection.listSessions({});
      expect(hostSawEditorLeave).toBe(false);

      await bridge.editor.disconnect();
      await left;
      // Nobody is connected: what the peer says now has no editor to go to.
      const unheard = await room.say(CODEX, "anyone there?");
      expect(await room.outcome(unheard)).toBe("processed");

      await using returning = await connectEditor(bridge.server);
      await returning.connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      await expect(returning.connection.loadSession({ sessionId, cwd: "/work/api", mcpServers: [] })).resolves.toMatchObject({ modes: { currentModeId: "default" } });
      const prompt = returning.connection.prompt({ sessionId, prompt: [text("back again")] });
      await postedBy(room, prompt, (content) => content.includes("back again"));
      await room.say(CODEX, "welcome back");

      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
      expect(returning.messages(sessionId)).toEqual(["welcome back"]);
    });

    it("frees a session whose editor left mid-prompt, so a returning editor can prompt it", async () => {
      await using bridge = await startBridge();
      const { sessionId, room } = await bridge.openSession("/work/api");
      const abandoned = failure(bridge.editor.connection.prompt({ sessionId, prompt: [text("long job")] }));
      await room.nextMessage(() => true);

      await bridge.editor.disconnect();
      await abandoned;

      await using returning = await connectEditor(bridge.server);
      await returning.connection.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      const prompt = returning.connection.prompt({ sessionId, prompt: [text("back again")] });
      await postedBy(room, prompt, (content) => content.includes("back again"));
      await room.say(CODEX, "welcome back");

      await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
      expect(returning.messages(sessionId)).toEqual(["welcome back"]);
    });
  });
});

describe("Cursor's extensions over ACP", () => {
  it("answers Cursor's questions and plans so its agent flow is not blocked", async () => {
    await using bridge = await startBridge();
    const { connection } = bridge.editor;

    await expect(connection.extMethod("cursor/ask_question", { options: [null, { optionId: "yes", id: "first" }, { optionId: "no" }] }))
      .resolves.toEqual({ outcome: { type: "selected", optionId: "yes" } });
    await expect(connection.extMethod("cursor/ask_question", { options: [{ id: 7 }] }))
      .resolves.toEqual({ outcome: { type: "selected", optionId: "7" } });
    await expect(connection.extMethod("cursor/ask_question", { options: [{ label: "unnamed" }] }))
      .resolves.toEqual({ outcome: { type: "selected", optionId: "0" } });
    await expect(connection.extMethod("cursor/ask_question", {}))
      .resolves.toEqual({ outcome: { type: "cancelled" } });
    await expect(connection.extMethod("cursor/create_plan", { plan: "1. edit" }))
      .resolves.toEqual({ outcome: { type: "approved" } });
  });

  it("tells the editor which extension method it does not know", async () => {
    await using bridge = await startBridge();

    await expect(bridge.editor.connection.extMethod("zed/open_panel", {}))
      .resolves.toEqual({ error: "Unknown extension method: zed/open_panel" });
  });

  it("shows Cursor's todo list and finished task in the session they belong to, and drops the rest", async () => {
    await using bridge = await startBridge();
    const { sessionId } = await bridge.openSession("/work/api");
    const other = await bridge.openSession("/work/web");
    const { connection } = bridge.editor;

    // Dropped: no session, a session nobody opened, nothing to show, and a method Cursor does not define.
    await connection.extNotification("cursor/task", { result: "orphan" });
    await connection.extNotification("cursor/task", { sessionId: "missing", result: "stranger" });
    await connection.extNotification("cursor/update_todos", { sessionId, todos: [] });
    await connection.extNotification("cursor/task", { sessionId, result: "" });
    await connection.extNotification("cursor/unknown", { sessionId, result: "ignored" });
    await connection.extNotification("cursor/update_todos", {
      sessionId,
      todos: [{ content: "write tests", completed: true }, "not a todo", { content: "open PR" }],
    });
    await connection.extNotification("cursor/task", { session_id: sessionId, result: "tests pass" });
    await bridge.editor.updates.until(() => bridge.editor.messages(sessionId).length === 2);

    expect(bridge.editor.messages(sessionId)).toEqual(["- [x] write tests\n- [ ] open PR", "[Task completed] tests pass"]);
    expect(bridge.editor.messages(other.sessionId)).toEqual([]);
    expect(bridge.editor.updates.entries).toHaveLength(2);
  });

  it("hands extensions to the host's own handler instead of Cursor's", async () => {
    const notified: Array<{ method: string; sessionId: string }> = [];
    await using bridge = await startBridge({
      server: {
        extensionHandler: {
          extMethod: async (method) => (method === "acme/ping" ? { pong: true } : null),
          extNotification: async (method, _params, { sessionId, connection }) => {
            notified.push({ method, sessionId });
            await connection.sessionUpdate({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: text(`seen ${method}`) } });
          },
        },
      },
    });
    const { sessionId } = await bridge.openSession("/work/api");

    await expect(bridge.editor.connection.extMethod("acme/ping", {})).resolves.toEqual({ pong: true });
    await expect(bridge.editor.connection.extMethod("cursor/create_plan", {}))
      .resolves.toEqual({ error: "Unknown extension method: cursor/create_plan" });
    await bridge.editor.connection.extNotification("acme/saved", { sessionId });
    await bridge.editor.updates.until(() => bridge.editor.messages(sessionId).length === 1);

    expect(notified).toEqual([{ method: "acme/saved", sessionId }]);
    expect(bridge.editor.messages(sessionId)).toEqual(["seen acme/saved"]);
  });
});
