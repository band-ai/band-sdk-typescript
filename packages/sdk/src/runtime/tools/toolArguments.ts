// Turns the raw arguments a model sends with a Band tool call into checked, typed ones.
import { ValidationError } from "../../core/errors";
import { CHAT_EVENT_TYPES } from "../../contracts/chatEvents";
import type {
  ListMemoriesArgs,
  MemoryScope,
  MemorySegment,
  MemoryStatus,
  MemorySystem,
  MemoryType,
  MentionInput,
  MentionReference,
  MetadataMap,
  RemoveContactArgs,
  RespondContactRequestArgs,
  StoreMemoryArgs,
} from "../../contracts/dtos";
import {
  expectedList,
  memoryTypeForSystemError,
  isMemoryListScope,
  isMemorySegment,
  isMemoryStatus,
  isMemoryStoreScope,
  isMemorySystem,
  isMemoryType,
  isMemoryTypeForSystem,
  MEMORY_LIST_SCOPES,
  MEMORY_SEGMENTS,
  MEMORY_STATUSES,
  MEMORY_STORE_SCOPE,
  MEMORY_STORE_SCOPES,
  MEMORY_SYSTEMS,
  MEMORY_TYPES,
} from "../../contracts/memory";
import { createToolExecutorError, type ToolExecutorError } from "../../contracts/protocols";
import { TOOL_MODELS } from "../../contracts/toolSchemas";

const CONTACT_REQUEST_ACTIONS: ReadonlySet<RespondContactRequestArgs["action"]> = new Set([
  "approve",
  "reject",
  "cancel",
]);

export function toRemoveContactArgs(arguments_: MetadataMap): RemoveContactArgs {
  const handle = normalizeOptionalString(arguments_.handle);
  const contactId = normalizeOptionalString(arguments_.contact_id);
  if ((handle && contactId) || (!handle && !contactId)) {
    throw new ValidationError("Provide exactly one of handle or contact_id");
  }

  if (handle) {
    return {
      target: "handle",
      handle,
    };
  }

  // contactId is guaranteed non-undefined: the guard above throws when both are falsy.
  return {
    target: "contactId",
    contactId: contactId!,
  };
}

export function toRespondContactRequestArgs(arguments_: MetadataMap): RespondContactRequestArgs {
  const actionValue = normalizeOptionalString(arguments_.action);
  if (!actionValue || !isContactRequestAction(actionValue)) {
    throw new ValidationError("action must be one of: approve, reject, cancel");
  }

  const handle = normalizeOptionalString(arguments_.handle);
  const requestId = normalizeOptionalString(arguments_.request_id);
  if ((handle && requestId) || (!handle && !requestId)) {
    throw new ValidationError("Provide exactly one of handle or request_id");
  }

  if (handle) {
    return {
      action: actionValue,
      target: "handle",
      handle,
    };
  }

  // requestId is guaranteed non-undefined: the guard above throws when both are falsy.
  return {
    action: actionValue,
    target: "requestId",
    requestId: requestId!,
  };
}

export function toListMemoriesArgs(arguments_: MetadataMap): ListMemoriesArgs {
  const pageSize = normalizeOptionalNumber(arguments_.page_size);
  const scope = normalizeOptionalMemoryScope(arguments_.scope);
  const system = normalizeOptionalMemorySystem(arguments_.system);
  const type = normalizeOptionalMemoryType(arguments_.type);
  const segment = normalizeOptionalMemorySegment(arguments_.segment);
  const status = normalizeOptionalMemoryStatus(arguments_.status);
  const subjectId = normalizeOptionalString(arguments_.subject_id);
  const contentQuery = normalizeOptionalString(arguments_.content_query);

  // Keep combined filters within valid memory taxonomy pairs.
  if (system && type && !isMemoryTypeForSystem(system, type)) {
    throw new ValidationError(memoryTypeForSystemError(system));
  }

  return {
    ...(subjectId ? { subject_id: subjectId } : {}),
    ...(scope ? { scope } : {}),
    ...(system ? { system } : {}),
    ...(type ? { type } : {}),
    ...(segment ? { segment } : {}),
    ...(contentQuery ? { content_query: contentQuery } : {}),
    ...(typeof pageSize === "number" ? { page_size: pageSize } : {}),
    ...(status ? { status } : {}),
  };
}

export function toStoreMemoryArgs(arguments_: MetadataMap): StoreMemoryArgs {
  const content = normalizeRequiredString(arguments_.content, "content");
  const thought = normalizeRequiredString(arguments_.thought, "thought");
  const system = normalizeOptionalMemorySystem(arguments_.system);
  const type = normalizeOptionalMemoryType(arguments_.type);
  const segment = normalizeOptionalMemorySegment(arguments_.segment);
  const scope = normalizeOptionalStoreMemoryScope(arguments_.scope);
  const subjectId = normalizeOptionalString(arguments_.subject_id);
  const metadata = normalizeOptionalMetadata(arguments_.metadata);

  if (!system) {
    throw new ValidationError(`system must be one of: ${expectedList(MEMORY_SYSTEMS)}`);
  }

  if (!type) {
    throw new ValidationError(`type must be one of: ${expectedList(MEMORY_TYPES)}`);
  }

  // Prevent storing memories with a type that belongs to a different system tier.
  if (!isMemoryTypeForSystem(system, type)) {
    throw new ValidationError(memoryTypeForSystemError(system));
  }

  if (!segment) {
    throw new ValidationError(`segment must be one of: ${expectedList(MEMORY_SEGMENTS)}`);
  }

  if (scope === MEMORY_STORE_SCOPE.subject && !subjectId) {
    throw new ValidationError(
      `scope="${MEMORY_STORE_SCOPE.subject}" requires a subject_id (the UUID of the person or agent the memory is about). ` +
        `If you do not have a concrete subject UUID, retry with scope="${MEMORY_STORE_SCOPE.agent}" and omit subject_id. ` +
        "Do not invent a UUID.",
    );
  }

  return {
    content,
    thought,
    system,
    type,
    segment,
    ...(scope ? { scope } : {}),
    ...(subjectId ? { subject_id: subjectId } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

export function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeRequiredString(value: unknown, fieldName: string): string {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    throw new ValidationError(`${fieldName} is required`);
  }

  return normalized;
}

function normalizeOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return undefined;
}

export function normalizeOptionalMetadata(value: unknown): MetadataMap | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  return value as MetadataMap;
}

export function normalizeMentionInput(value: unknown): MentionInput {
  if (!Array.isArray(value) || value.length === 0) {
    return [];
  }

  if (typeof value[0] === "string") {
    return value.filter((entry): entry is string => typeof entry === "string");
  }

  const mentions: MentionReference[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }

    const mention = entry as Record<string, unknown>;
    if (typeof mention.id !== "string") {
      continue;
    }

    const normalized: MentionReference = { id: mention.id };
    if (typeof mention.handle === "string") {
      normalized.handle = mention.handle;
    }
    if (typeof mention.name === "string") {
      normalized.name = mention.name;
    }
    if (typeof mention.username === "string") {
      normalized.username = mention.username;
    }
    mentions.push(normalized);
  }

  return mentions;
}

function normalizeOptionalMemoryScope(value: unknown): MemoryScope | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return undefined;
  }

  if (!isMemoryListScope(normalized)) {
    throw new ValidationError(`scope must be one of: ${expectedList(MEMORY_LIST_SCOPES)}`);
  }

  return normalized;
}

function normalizeOptionalMemorySystem(value: unknown): MemorySystem | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return undefined;
  }

  if (!isMemorySystem(normalized)) {
    throw new ValidationError(`system must be one of: ${expectedList(MEMORY_SYSTEMS)}`);
  }

  return normalized;
}

function normalizeOptionalMemoryType(value: unknown): MemoryType | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return undefined;
  }

  if (!isMemoryType(normalized)) {
    throw new ValidationError(`type must be one of: ${expectedList(MEMORY_TYPES)}`);
  }

  return normalized;
}

function normalizeOptionalMemorySegment(value: unknown): MemorySegment | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return undefined;
  }

  if (!isMemorySegment(normalized)) {
    throw new ValidationError(`segment must be one of: ${expectedList(MEMORY_SEGMENTS)}`);
  }

  return normalized;
}

function normalizeOptionalMemoryStatus(value: unknown): MemoryStatus | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return undefined;
  }

  if (!isMemoryStatus(normalized)) {
    throw new ValidationError(`status must be one of: ${expectedList(MEMORY_STATUSES)}`);
  }

  return normalized;
}

function normalizeOptionalStoreMemoryScope(
  value: unknown,
): NonNullable<StoreMemoryArgs["scope"]> | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return undefined;
  }

  if (!isMemoryStoreScope(normalized)) {
    throw new ValidationError(`scope must be one of: ${expectedList(MEMORY_STORE_SCOPES)}`);
  }

  return normalized;
}

function isContactRequestAction(value: string): value is RespondContactRequestArgs["action"] {
  return CONTACT_REQUEST_ACTIONS.has(value as RespondContactRequestArgs["action"]);
}

export function coercePositiveInt(value: unknown, fallback: number): number {
  const num = Number(value ?? fallback);
  return Number.isFinite(num) && num >= 1 ? Math.floor(num) : fallback;
}

/**
 * Validate tool arguments before execution.
 * Returns a normalized tool executor error if validation fails, or null if valid.
 */
export function validateToolArgs(toolName: string, args: Record<string, unknown>): ToolExecutorError | null {
  const errors: string[] = [];

  const model = TOOL_MODELS[toolName as keyof typeof TOOL_MODELS];
  if (!model) {
    return null;
  }

  for (const field of model.required) {
    if (args[field] === undefined || args[field] === null) {
      errors.push(`${field}: Field required`);
    }
  }

  if (toolName === "band_send_message") {
    const mentions = args.mentions;
    if (Array.isArray(mentions) && mentions.length === 0) {
      errors.push("mentions: At least one mention is required");
    }
  }

  if (toolName === "band_send_event") {
    const messageType = args.message_type;
    if (typeof messageType === "string" && !(CHAT_EVENT_TYPES as readonly string[]).includes(messageType)) {
      errors.push(
        `message_type: Invalid value '${messageType}'. Expected one of: ${[...CHAT_EVENT_TYPES].join(", ")}`,
      );
    }
  }

  if (toolName === "band_respond_contact_request") {
    const action = args.action;
    const validActions = ["approve", "reject", "cancel"];
    if (typeof action === "string" && !validActions.includes(action)) {
      errors.push(
        `action: Invalid value '${action}'. Expected one of: ${validActions.join(", ")}`,
      );
    }
  }

  // band_store_memory's system/type/segment validate only in
  // toStoreMemoryArgs, which normalizes the value first - duplicating the
  // check here on the raw value would reject valid whitespace-padded input.

  if (errors.length > 0) {
    const message = `Invalid arguments for ${toolName}: ${errors.join("; ")}`;
    return createToolExecutorError({
      errorType: "ToolArgumentsValidationError",
      toolName,
      message,
      legacyMessage: message,
      details: { validationErrors: errors },
    });
  }

  return null;
}

const TASK_REF = /^[A-Za-z0-9_-]+$/;
export function taskRef(ref: string): string {
  const normalized = ref.replace(/^#/, "");
  if (!TASK_REF.test(normalized)) throw new ValidationError("ID must contain only ASCII letters, digits, underscores or hyphens");
  return normalized;
}
