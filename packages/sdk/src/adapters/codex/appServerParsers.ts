import { asNonEmptyString, asOptionalRecord } from "../../core/coercion";
import type {
  ModelListResponse,
  ThreadItem,
  ThreadResumeResponse,
  ThreadStartResponse,
  TurnErrorInfo,
  TurnStartResponse,
  TurnStatus,
} from "./appServerProtocol";

const TURN_STATUS_VALUES = new Set<TurnStatus>([
  "completed",
  "interrupted",
  "failed",
  "inProgress",
]);

export function toRpcParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Codex RPC params must be an object");
  }
  return value as Record<string, unknown>;
}

export function parseDynamicToolCallParams(
  value: unknown,
): {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
} | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const threadId = asNonEmptyString(record.threadId);
  const turnId = asNonEmptyString(record.turnId);
  const callId = asNonEmptyString(record.callId);
  const tool = asNonEmptyString(record.tool);
  if (!threadId || !turnId || !callId || !tool) {
    return null;
  }

  return {
    threadId,
    turnId,
    callId,
    tool,
    arguments: asOptionalRecord(record.arguments) ?? {},
  };
}

export function parseThreadItem(value: unknown): ThreadItem | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const type = asNonEmptyString(record.type);
  if (!type) {
    return null;
  }
  const id = asNonEmptyString(record.id);
  return {
    ...record,
    type,
    ...(id ? { id } : {}),
  };
}

function parseTurnErrorInfo(value: unknown): TurnErrorInfo | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === "string") {
    const message = value.trim();
    if (!message) {
      return null;
    }
    return { message, additionalDetails: null };
  }

  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const message = asNonEmptyString(record.message);
  if (!message) {
    return null;
  }

  return {
    message,
    additionalDetails: asNonEmptyString(record.additionalDetails) ?? null,
  };
}

function parseTurnStatus(value: unknown): TurnStatus | null {
  if (typeof value !== "string") {
    return null;
  }
  return TURN_STATUS_VALUES.has(value as TurnStatus)
    ? (value as TurnStatus)
    : null;
}

export function parseTurnRef(value: unknown): {
  id: string;
  status: TurnStatus;
  error: TurnErrorInfo | null;
} | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const id = asNonEmptyString(record.id);
  const status = parseTurnStatus(record.status);
  if (!id || !status) {
    return null;
  }

  return {
    id,
    status,
    error: parseTurnErrorInfo(record.error),
  };
}

export function parseTurnStartResponse(value: unknown): TurnStartResponse | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const turn = parseTurnRef(record.turn);
  if (!turn) {
    return null;
  }
  return { turn };
}

export function parseThreadResponse(value: unknown): ThreadStartResponse | ThreadResumeResponse | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const thread = asOptionalRecord(record.thread);
  if (!thread) {
    return null;
  }
  const threadId = asNonEmptyString(thread.id);
  const model = asNonEmptyString(record.model);
  if (!threadId || !model) {
    return null;
  }

  return {
    thread: { id: threadId },
    model,
  };
}

export function parseModelListResponse(value: unknown): ModelListResponse | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  if (!Array.isArray(record.data)) {
    return null;
  }

  const data = record.data
    .map((entry) => {
      const item = asOptionalRecord(entry);
      if (!item) {
        return null;
      }
      const id = asNonEmptyString(item.id);
      if (!id) {
        return null;
      }
      return {
        id,
        displayName: asNonEmptyString(item.displayName) ?? id,
        description: asNonEmptyString(item.description) ?? "",
        hidden: item.hidden === true,
        isDefault: item.isDefault === true,
      };
    })
    .filter((entry): entry is ModelListResponse["data"][number] => entry !== null);

  return { data };
}

export function extractTurnError(error: TurnErrorInfo | null | undefined): string {
  if (!error) {
    return "";
  }

  if (typeof error.additionalDetails === "string" && error.additionalDetails.trim()) {
    return `${error.message}: ${error.additionalDetails}`;
  }

  return error.message;
}
