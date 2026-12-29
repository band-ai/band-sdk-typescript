import type { HistoryConverter } from "../../contracts/protocols";
import { asNonEmptyString } from "../../core/coercion";
import type { ChatTurn } from "../shared/history";

export interface LettaMessage extends ChatTurn {
  sender: string;
  senderType: string;
}

export type LettaMessages = LettaMessage[];

export class LettaHistoryConverter
  implements HistoryConverter<LettaMessages>
{
  private agentName = "";

  /**
   * `/context` labels every agent sender assistant; only this agent's own
   * messages are its turns, and a peer agent's are input like a user's.
   */
  public setAgentName(name: string): void {
    this.agentName = name;
  }

  public convert(raw: Array<Record<string, unknown>>): LettaMessages {
    const messages: LettaMessages = [];

    for (const entry of raw) {
      const messageType = asNonEmptyString(entry.message_type) ?? "text";
      if (messageType !== "text") {
        continue;
      }

      const content = asNonEmptyString(entry.content);
      if (!content) {
        continue;
      }

      const sender =
        asNonEmptyString(entry.sender_name) ??
        asNonEmptyString(entry.senderName) ??
        "";
      const senderType =
        asNonEmptyString(entry.sender_type) ??
        asNonEmptyString(entry.senderType) ??
        "User";
      const role =
        (asNonEmptyString(entry.role) ?? "user").toLowerCase() === "assistant" &&
        sender === this.agentName
          ? "assistant"
          : "user";

      if (role === "assistant") {
        messages.push({
          role,
          content,
          sender,
          senderType,
        });
        continue;
      }

      messages.push({
        role,
        content: sender ? `[${sender}]: ${content}` : content,
        sender,
        senderType,
      });
    }

    return messages;
  }
}
