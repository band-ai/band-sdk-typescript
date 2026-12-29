import type {
  ClientSideConnection,
  SessionConfigOption,
  SessionConfigSelect,
  SessionModeState,
} from "@agentclientprotocol/sdk";

import type { Logger } from "../../core/logger";
import { withTimeout } from "../shared/withTimeout";
import type { ACPClientAdapterBaseOptions } from "./clientOptions";
import {
  AcpSessionConfigError,
  applySessionConfigSelections,
  flattenConfigSelectOptions,
  isSessionConfigSelect,
} from "./sessionConfigReconciliation";

// The installed ACP SDK's `ClientSideConnection#sendRequest` has no timeout
// of its own — it waits forever for a matching response id — so an RPC that
// isn't waiting on a human (unlike `permissionTimeoutMs`) still needs
// its own bound. Order-of-magnitude match for `OpencodeAdapter`'s own
// subprocess-handshake timeout: this is the same kind of wait, a local agent
// process acknowledging an administrative call, not doing model inference.
// Bounds the session calls made while establishing a session: mode, config
// and model selection, and closing one that failed.
export const SESSION_CALL_TIMEOUT_MS = 10_000;

/** The caller's choices for every session, from the adapter's options. */
export interface SessionSettings extends Pick<
  ACPClientAdapterBaseOptions,
  "resolveSessionMode" | "requireSessionMode" | "resolveSessionConfig" | "resolveSessionModel"
> {
  provider: string;
  /** How long each callback may take; after that it counts as no choice. */
  selectionTimeoutMs: number;
  logger: Logger;
}

/** A session the agent just created or restored, with the catalogs it advertised. */
export interface EstablishedSession {
  roomId: string;
  sessionId: string;
  connection: ClientSideConnection;
  modes: SessionModeState | null | undefined;
  configOptions: readonly SessionConfigOption[] | null | undefined;
}

/** Applies the caller's mode, config and model choices to a session, before its first prompt. */
export async function configureSession(settings: SessionSettings, session: EstablishedSession): Promise<void> {
  await configureSessionMode(settings, session)
  await configureSessionConfig(settings, session)
  if (!settings.resolveSessionConfig) {
    await configureSessionModel(settings, session)
  }
}

// Best-effort unless `requireSessionMode`: then every way the selected mode
// could fail to take effect throws `AcpSessionConfigError`, before the
// session's first prompt. Otherwise never throws, so a mode switch going
// wrong can't take a session establishment down with it.
async function configureSessionMode(
  settings: SessionSettings,
  { roomId, sessionId, modes, connection }: EstablishedSession,
): Promise<void> {
  const resolve = settings.resolveSessionMode
  if (!resolve) {
    return
  }
  const required = settings.requireSessionMode

  // Defensive, not just typed: `modes` comes straight off an unvalidated
  // JSON-RPC response from the spawned agent process (the ACP client does
  // no runtime schema check), so a non-conforming agent can send
  // `availableModes` missing, null, or containing a null entry despite the
  // type guaranteeing an `Array<SessionMode>`.
  const availableModes = Array.isArray(modes?.availableModes) ? modes.availableModes : []
  if (!modes || availableModes.length === 0) {
    if (required) throw modeError(settings.provider, sessionId, "The agent offers no session modes, and a mode is required.")
    return
  }

  const selectedModeId = await resolveManualSelection(
    settings,
    "resolveSessionMode",
    (signal) => resolve({
      roomId,
      sessionId,
      currentModeId: modes.currentModeId,
      modes: availableModes,
    }, signal),
    connection.signal,
  )
  if (!selectedModeId) {
    if (required) throw modeError(settings.provider, sessionId, "No session mode was selected, and a mode is required.")
    return
  }
  if (selectedModeId === modes.currentModeId) {
    return
  }

  if (!availableModes.some((mode) => mode?.id === selectedModeId)) {
    if (required) throw modeError(settings.provider, sessionId, `Session mode "${selectedModeId}" is not offered by the agent.`, selectedModeId)
    // Warned, not silent: otherwise a caller-selected mode id silently
    // failing to apply has no signal at all.
    settings.logger.warn("resolveSessionMode selected a mode id this session does not advertise", {
      sessionId,
      selectedModeId,
      availableModeIds: availableModes.map((mode) => mode?.id),
    })
    return
  }

  try {
    await withTimeout(
      connection.setSessionMode({ sessionId, modeId: selectedModeId }),
      SESSION_CALL_TIMEOUT_MS,
      `setSessionMode did not respond within ${SESSION_CALL_TIMEOUT_MS}ms`,
    )
  } catch (error) {
    if (required) throw modeError(settings.provider, sessionId, `The agent did not switch to session mode "${selectedModeId}".`, selectedModeId, error)
    settings.logger.warn("failed to switch session into the selected mode", {
      sessionId,
      selectedModeId,
      error: String(error),
    })
  }
}

function modeError(provider: string, sessionId: string, message: string, selectedValue?: string, cause?: unknown): AcpSessionConfigError {
  return new AcpSessionConfigError({
    provider,
    sessionId,
    optionId: "mode",
    message,
    ...(selectedValue === undefined ? {} : { selectedValue }),
    ...(cause === undefined ? {} : { cause }),
  })
}

// Best-effort, never throws (unlike `configureSessionMode` under
// `requireSessionMode`), so a model switch going wrong can't take a session
// establishment down with it. Reads the model catalog off `configOptions` (the stable, generic
// mechanism every ACP protocol version from this repo's actual pin through
// npm's current latest carries), not the separate `unstable_`-prefixed
// `SessionModelState` field, which real agents don't populate — see
// `ACPModelRequest`'s doc comment for why.
async function configureSessionModel(
  settings: SessionSettings,
  { roomId, sessionId, configOptions, connection }: EstablishedSession,
): Promise<void> {
  const { resolveSessionModel } = settings
  if (!resolveSessionModel || !Array.isArray(configOptions)) {
    return
  }

  const modelOption = configOptions.find(isModelConfigOption) ?? configOptions.find(isModelConfigOptionById)
  if (!modelOption) {
    return
  }

  // Defensive, not just typed: same reasoning as `configureSessionMode`'s
  // `availableModes` guard above — the ACP client does no runtime schema
  // check on an agent's JSON-RPC response.
  const availableModels = flattenConfigSelectOptions(modelOption.options)
  if (availableModels.length === 0) {
    return
  }

  const selectedModelId = await resolveManualSelection(
    settings,
    "resolveSessionModel",
    (signal) => resolveSessionModel({
      roomId,
      sessionId,
      currentModelId: modelOption.currentValue,
      models: availableModels,
    }, signal),
    connection.signal,
  )
  if (!selectedModelId || selectedModelId === modelOption.currentValue) {
    return
  }

  if (!availableModels.some((model) => model?.value === selectedModelId)) {
    settings.logger.warn("resolveSessionModel selected a model id this session does not advertise", {
      sessionId,
      selectedModelId,
      availableModelIds: availableModels.map((model) => model?.value),
    })
    return
  }

  try {
    await withTimeout(
      connection.setSessionConfigOption({ sessionId, configId: modelOption.id, value: selectedModelId }),
      SESSION_CALL_TIMEOUT_MS,
      `setSessionConfigOption did not respond within ${SESSION_CALL_TIMEOUT_MS}ms`,
    )
  } catch (error) {
    settings.logger.warn("failed to switch session into the selected model", {
      sessionId,
      selectedModelId,
      error: String(error),
    })
  }
}

async function configureSessionConfig(
  settings: SessionSettings,
  { roomId, sessionId, configOptions, connection }: EstablishedSession,
): Promise<void> {
  const { resolveSessionConfig } = settings
  if (!resolveSessionConfig || !Array.isArray(configOptions) || configOptions.length === 0) {
    return
  }
  const advertisedOptions: readonly SessionConfigOption[] = configOptions

  const selections = await resolveManualSelection(
    settings,
    "resolveSessionConfig",
    (signal) => resolveSessionConfig({ roomId, sessionId, configOptions: advertisedOptions }, signal),
    connection.signal,
  )
  if (!selections) {
    return
  }

  await applySessionConfigSelections({
    provider: settings.provider,
    sessionId,
    catalog: advertisedOptions,
    selections,
    setOption: (params) => connection.setSessionConfigOption(params),
    timeoutMs: SESSION_CALL_TIMEOUT_MS,
  })
}

async function resolveManualSelection<T>(
  settings: Pick<SessionSettings, "selectionTimeoutMs" | "logger">,
  hookName: string,
  resolver: (signal: AbortSignal) => Promise<T | undefined>,
  signal: AbortSignal,
): Promise<T | undefined> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener("abort", abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    const cancelled = new Promise<undefined>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(undefined), { once: true })
    })
    // `addEventListener` only catches a *future* abort. `signal` (the
    // connection's) can already be aborted by the time this runs — mode
    // and model establishment both race against the same
    // `connection.signal` in sequence, so a connection drop during the
    // first wait leaves the second wait registering its listener on an
    // already-fired signal, which never redelivers the past event.
    // Checked synchronously too, mirroring `ClientSideConnection.signal`'s
    // own documented usage pattern — but only *after* `cancelled` above
    // has its own listener on `controller.signal` in place, since
    // `abort()` fires that signal's one-shot event immediately and a
    // listener added afterward would miss it the same way.
    if (signal.aborted) {
      abort()
    }
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), settings.selectionTimeoutMs)
    })
    let settled = false
    const resolved = await Promise.race([
      Promise.resolve().then(() => resolver(controller.signal)).then((chosenId) => {
        // Mirrors `discardLateAnswer`'s reasoning for `resolvePermission`:
        // a hook that answers after `timeout`/`cancelled` already won the
        // race can no longer be honoured — `Promise.race` has already
        // discarded this value either way — but logging is what makes a
        // "my selection did nothing" report explicable instead of silent.
        if (settled && chosenId !== undefined) {
          settings.logger.warn(`${hookName} answered after the request was abandoned; discarding`, { chosenId })
        }
        return chosenId
      }).catch((error) => {
        settings.logger.warn(`${hookName} threw; preserving the harness default`, { error: String(error) })
        return undefined
      }),
      timeout,
      cancelled,
    ])
    settled = true
    return resolved
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", abort)
    controller.abort()
  }
}

// Config option id/category convention real agents use for the model
// selector (see `ACPModelRequest`'s doc comment).
const MODEL_CONFIG_OPTION_KEY = "model"

// `category` is the protocol's documented signal for "this is the model
// selector" and takes priority; `isModelConfigOptionById` below is
// consulted only as a fallback for an agent that omits `category` (the spec
// explicitly allows that) — `category` is an open string, so an unrelated
// option could otherwise be mismatched if both checks were given equal
// priority in one predicate.
function isModelConfigOption(
  option: SessionConfigOption,
): option is SessionConfigOption & SessionConfigSelect & { type: "select" } {
  return isSessionConfigSelect(option) && option.category === MODEL_CONFIG_OPTION_KEY
}

// Fallback for an agent that omits `category` — real agents (claude-agent-acp)
// key their model option `id: "model"` too. Only consulted when no entry
// matches `isModelConfigOption` above.
function isModelConfigOptionById(
  option: SessionConfigOption,
): option is SessionConfigOption & SessionConfigSelect & { type: "select" } {
  return isSessionConfigSelect(option) && option.id === MODEL_CONFIG_OPTION_KEY
}
