import { Readable, Writable } from "node:stream";

import type {
  Agent,
  AgentSideConnection,
  AuthenticateRequest,
  AuthenticateResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  Implementation,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
  SessionMode,
  Stream,
} from "@agentclientprotocol/sdk";

import { DeliveryUnknownError } from "../../core/deliveryFailedError";
import { agentFailure } from "../../core/providerFailure";
import { redactCredentialText } from "../../core/sensitiveTerms";
import { BandACPServerAdapter, ConcurrentACPPromptError } from "./BandACPServerAdapter";
import { CursorExtensionHandler } from "./cursorExtensions";
import type { ACPExtensionHandler } from "./extensions";
import { ACP_LOCAL_FAILURE_PROVIDER } from "./failure";
import { acpModule } from "./loader";
import type { ACPPromptOutcome } from "./types";

const PROMPT_STOP_REASONS = {
  completed: "end_turn",
  cancelled: "cancelled",
} as const satisfies Record<Exclude<ACPPromptOutcome["kind"], "failure">, PromptResponse["stopReason"]>;

export interface ACPServerOptions {
  modes?: SessionMode[];
  authMethods?: InitializeResponse["authMethods"];
  agentInfo?: Partial<Implementation>;
  extensionHandler?: ACPExtensionHandler;
}

export class ACPServer implements Agent {
  private readonly adapter: BandACPServerAdapter
  private readonly authMethods: InitializeResponse["authMethods"]
  private readonly agentInfo: Partial<Implementation>
  private readonly extensionHandler: ACPExtensionHandler
  private connection: AgentSideConnection | null = null

  public constructor(
    adapter: BandACPServerAdapter,
    options?: ACPServerOptions,
  ) {
    this.adapter = adapter
    if (options?.modes?.length) {
      this.adapter.setSessionModes([...options.modes])
    }
    this.authMethods = options?.authMethods ?? [{
      id: "api_key",
      name: "API Key",
      description: "Authenticate with BAND_API_KEY (legacy THENVOI_API_KEY).",
    }]
    this.agentInfo = options?.agentInfo ?? {}
    this.extensionHandler = options?.extensionHandler ?? new CursorExtensionHandler()
  }

  public async connectStream(stream: Stream): Promise<AgentSideConnection> {
    if (this.connection && !this.connection.signal.aborted) {
      return this.connection
    }

    const acp = await acpModule.get()
    this.connection = new acp.AgentSideConnection((connection) => {
      this.adapter.bindConnection(connection)
      return this
    }, stream)

    void this.connection.closed.finally(() => {
      if (this.connection?.signal.aborted) {
        this.adapter.bindConnection(null)
      }
    })

    return this.connection
  }

  public connectStdio(
    options?: {
      stdin?: NodeJS.ReadableStream;
      stdout?: NodeJS.WritableStream;
    },
  ): Promise<AgentSideConnection> {
    const stdin = options?.stdin ?? process.stdin
    const stdout = options?.stdout ?? process.stdout
    return acpModule.get().then((acp) => this.connectStream(
      acp.ndJsonStream(
        Writable.toWeb(stdout as Writable) as unknown as WritableStream<Uint8Array>,
        Readable.toWeb(stdin as Readable) as unknown as ReadableStream<Uint8Array>,
      ),
    ))
  }

  public get closed(): Promise<void> {
    return this.connection?.closed ?? Promise.resolve()
  }

  public async initialize(
    params: InitializeRequest,
  ): Promise<InitializeResponse> {
    const acp = await acpModule.get()
    return {
      protocolVersion: params.protocolVersion === acp.PROTOCOL_VERSION
        ? params.protocolVersion
        : acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: false,
          audio: false,
          embeddedContext: true,
        },
        sessionCapabilities: {
          list: {},
          resume: {},
          fork: {},
          close: {},
        },
      },
      agentInfo: {
        name: this.agentInfo.name ?? "band-agent",
        title: this.agentInfo.title ?? this.adapter.displayName ?? "Band Agent",
        version: this.agentInfo.version ?? "0.1.0",
      },
      authMethods: this.authMethods,
    }
  }

  public async newSession(
    params: import("@agentclientprotocol/sdk").NewSessionRequest,
  ): Promise<import("@agentclientprotocol/sdk").NewSessionResponse> {
    const sessionId = await this.adapter.createSession({
      cwd: params.cwd,
      mcpServers: params.mcpServers,
    })

    return {
      sessionId,
      modes: this.adapter.getModeState(sessionId),
    }
  }

  public async loadSession(
    params: LoadSessionRequest,
  ): Promise<LoadSessionResponse> {
    if (!this.adapter.hasSession(params.sessionId)) {
      const acp = await acpModule.get()
      throw acp.RequestError.resourceNotFound(params.sessionId)
    }

    this.adapter.updateSessionContext(params.sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
    })

    return {
      modes: this.adapter.getModeState(params.sessionId),
    }
  }

  public async listSessions(
    params: ListSessionsRequest,
  ): Promise<ListSessionsResponse> {
    const sessions = this.adapter.getSessionIds()
      .filter((sessionId) => !params.cwd || this.adapter.getSessionCwd(sessionId) === params.cwd)
      .map((sessionId) => ({
        sessionId,
        cwd: this.adapter.getSessionCwd(sessionId),
      }))

    return { sessions }
  }

  public async unstable_forkSession(
    params: ForkSessionRequest,
  ): Promise<ForkSessionResponse> {
    if (!this.adapter.hasSession(params.sessionId)) {
      const acp = await acpModule.get()
      throw acp.RequestError.resourceNotFound(params.sessionId)
    }

    const sessionId = await this.adapter.createSession({
      cwd: params.cwd,
      mcpServers: params.mcpServers,
    })

    return {
      sessionId,
    }
  }

  public async resumeSession(
    params: ResumeSessionRequest,
  ): Promise<ResumeSessionResponse> {
    if (!this.adapter.hasSession(params.sessionId)) {
      const acp = await acpModule.get()
      throw acp.RequestError.resourceNotFound(params.sessionId)
    }

    this.adapter.updateSessionContext(params.sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
    })

    return {
      modes: this.adapter.getModeState(params.sessionId),
    }
  }

  public async closeSession(
    params: import("@agentclientprotocol/sdk").CloseSessionRequest,
  ): Promise<import("@agentclientprotocol/sdk").CloseSessionResponse> {
    await this.adapter.closeSession(params.sessionId)
    return {}
  }

  public async setSessionMode(
    params: SetSessionModeRequest,
  ): Promise<SetSessionModeResponse> {
    if (!this.adapter.hasSession(params.sessionId)) {
      const acp = await acpModule.get()
      throw acp.RequestError.resourceNotFound(params.sessionId)
    }

    this.adapter.setSessionMode(params.sessionId, params.modeId)
    return {}
  }

  // `unstable_setSessionModel`/`SetSessionModelRequest` from ACP <1.0 were
  // removed outright in v1 rather than renamed: model selection now goes
  // through the generic `setSessionConfigOption` RPC (a `SessionConfigOption`
  // with category `"model"`). This server doesn't advertise any config
  // options yet (see the stub below), so there is nothing for a client to
  // select and no equivalent call to make here.
  public async setSessionConfigOption(
    _params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> {
    return {
      configOptions: [],
    }
  }

  public async authenticate(
    params: AuthenticateRequest,
  ): Promise<AuthenticateResponse> {
    if (params.methodId !== "api_key" && params.methodId !== "cursor_login") {
      const acp = await acpModule.get()
      throw acp.RequestError.authRequired(undefined, `Unsupported auth method: ${params.methodId}`)
    }

    const ok = await this.adapter.verifyCredentials()
    if (!ok) {
      const acp = await acpModule.get()
      throw acp.RequestError.authRequired(undefined, "Authentication failed")
    }

    return {}
  }

  public async prompt(
    params: PromptRequest,
  ): Promise<PromptResponse> {
    const text = extractPromptText(params.prompt)
    let outcome: ACPPromptOutcome
    try {
      outcome = await this.adapter.handlePrompt(params.sessionId, text)
    } catch (error) {
      if (error instanceof DeliveryUnknownError) {
        const acp = await acpModule.get()
        const failure = agentFailure(
          ACP_LOCAL_FAILURE_PROVIDER, redactCredentialText(error.message), error.kind,
        )
        throw acp.RequestError.internalError(failure.toExtensionData())
      }
      if (error instanceof ConcurrentACPPromptError) {
        const acp = await acpModule.get()
        throw acp.RequestError.invalidParams(undefined, error.message)
      }
      throw error
    }
    if (outcome.kind === "failure") {
      const acp = await acpModule.get()
      throw acp.RequestError.internalError(outcome.failure.toExtensionData())
    }
    return { stopReason: PROMPT_STOP_REASONS[outcome.kind] }
  }

  public async cancel(
    params: import("@agentclientprotocol/sdk").CancelNotification,
  ): Promise<void> {
    await this.adapter.cancelPrompt(params.sessionId)
  }

  public async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.extensionHandler.extMethod) {
      const result = await this.extensionHandler.extMethod(method, params)
      if (result) {
        return result
      }
    }

    return {
      error: `Unknown extension method: ${method}`,
    }
  }

  public async extNotification(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = typeof params.sessionId === "string"
      ? params.sessionId
      : (typeof params.session_id === "string" ? params.session_id : null)
    if (!sessionId || !this.adapter.hasSession(sessionId)) {
      return
    }

    const connection = this.adapter.getConnection()
    if (!connection) {
      return
    }

    if (this.extensionHandler.extNotification) {
      await this.extensionHandler.extNotification(method, params, { sessionId, connection })
    }
  }
}

function extractPromptText(
  prompt: PromptRequest["prompt"],
): string {
  const parts: string[] = []

  for (const block of prompt) {
    if (block.type === "text") {
      parts.push(block.text)
      continue
    }

    if (block.type === "image") {
      parts.push(block.uri ? `[Image: ${block.uri}]` : "[Image]")
      continue
    }

    if (block.type === "audio") {
      parts.push("[Audio]")
      continue
    }

    if (block.type === "resource_link") {
      parts.push(`[Resource: ${block.title ?? block.name ?? block.uri}]`)
      continue
    }

    if (block.type === "resource") {
      const resource = block.resource
      if ("text" in resource && typeof resource.text === "string") {
        parts.push(resource.text)
      } else {
        parts.push(`[Resource: ${resource.uri ?? "embedded"}]`)
      }
    }
  }

  return parts.join("\n").trim()
}
