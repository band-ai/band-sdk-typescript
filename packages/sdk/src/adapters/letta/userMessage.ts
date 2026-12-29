const SYSTEM_DELIMITER = "[System Update]:";

/**
 * Strip platform UUID mention syntax (e.g. `@[[some-uuid]]`) so that
 * Letta / the underlying LLM sees clean text instead of raw IDs.
 */
function stripUuidMentions(content: string): string {
  return content.replace(/@\[\[[^\]]+\]\]/g, "").trim();
}

/**
 * The turn's user message: the room's new message, named after its sender the
 * way the history lines are, so the agent can tell who said it.
 */
export function buildUserMessage(input: {
  content: string;
  senderName?: string | null;
  participantsMessage: string | null;
  contactsMessage: string | null;
}): string {
  const text = stripUuidMentions(input.content);
  const content = input.senderName ? `[${input.senderName}]: ${text}` : text;
  const updates: string[] = [];
  if (input.participantsMessage) {
    updates.push(`${SYSTEM_DELIMITER} ${input.participantsMessage}`);
  }
  if (input.contactsMessage) {
    updates.push(`${SYSTEM_DELIMITER} ${input.contactsMessage}`);
  }

  if (updates.length === 0) {
    return content;
  }

  return `${updates.join("\n\n")}\n\n${content}`;
}
