import type { AgentEventListener } from "../../contracts/events";
import type { Logger } from "../../core/logger";
import type { RoomJournal, UnresolvedPublication } from "./RoomJournal";

/**
 * The room's publications whose delivery stands unresolved (admitted with no
 * recorded outcome, or recorded as unknown) and that no earlier open of this
 * generation announced: announced now, each emitted as `delivery.unrecorded`
 * — Band may already hold those replies — and recorded so no later open
 * announces them again.
 */
export async function announceUnresolvedPublications(
  journal: RoomJournal,
  roomId: string,
  emit: AgentEventListener,
  logger: Logger,
): Promise<void> {
  let unresolved: UnresolvedPublication[];
  try {
    unresolved = await journal.recoverUnresolved();
  } catch (error) {
    logger.warn("Failed to recover the room's unresolved publications; they will be announced again on its next open", { roomId, error });
    return;
  }
  for (const publication of unresolved) {
    emit({
      type: "delivery.unrecorded",
      roomId,
      messageId: publication.messageId,
      ...(publication.kind === "operation" ? { operationId: publication.operationId } : {}),
    });
  }
}
