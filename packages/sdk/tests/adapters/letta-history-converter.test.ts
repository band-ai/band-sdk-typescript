import { describe, expect, it } from "vitest";
import { LettaHistoryConverter } from "../../src/adapters/letta/types";

// ---------------------------------------------------------------------------
// LettaHistoryConverter
// ---------------------------------------------------------------------------

describe("LettaHistoryConverter", () => {
  const converter = new LettaHistoryConverter();

  it("converts basic user and assistant messages", () => {
    const own = new LettaHistoryConverter();
    own.setAgentName("Bot");
    const result = own.convert([
      { content: "Hello", role: "user", sender_name: "Alice", sender_type: "User" },
      { content: "Hi!", role: "assistant", sender_name: "Bot", sender_type: "Agent" },
    ]);

    expect(result).toEqual([
      { role: "user", content: "[Alice]: Hello", sender: "Alice", senderType: "User" },
      { role: "assistant", content: "Hi!", sender: "Bot", senderType: "Agent" },
    ]);
  });

  it("skips non-text message types", () => {
    const result = converter.convert([
      { content: "Hello", role: "user", message_type: "text", sender_name: "A" },
      { content: "event-data", role: "user", message_type: "event", sender_name: "A" },
      { content: "system-info", role: "user", message_type: "system", sender_name: "A" },
    ]);

    expect(result).toHaveLength(1);
    expect(result[0].content).toBe("[A]: Hello");
  });

  it("defaults message_type to text when missing", () => {
    const result = converter.convert([
      { content: "No type", role: "user", sender_name: "A" },
    ]);

    expect(result).toHaveLength(1);
  });

  it("skips entries with empty or missing content", () => {
    const result = converter.convert([
      { content: "", role: "user", sender_name: "A" },
      { content: null, role: "user", sender_name: "A" },
      { role: "user", sender_name: "A" },
      { content: "  ", role: "user", sender_name: "A" },
    ]);

    expect(result).toHaveLength(0);
  });

  it("accepts camelCase field names (senderName, senderType)", () => {
    const result = converter.convert([
      { content: "Hello", role: "user", senderName: "Alice", senderType: "User" },
    ]);

    expect(result[0].sender).toBe("Alice");
    expect(result[0].senderType).toBe("User");
  });

  it("prefers snake_case over camelCase field names", () => {
    const result = converter.convert([
      {
        content: "Hello",
        role: "user",
        sender_name: "Snake",
        senderName: "Camel",
        sender_type: "SnakeType",
        senderType: "CamelType",
      },
    ]);

    expect(result[0].sender).toBe("Snake");
    expect(result[0].senderType).toBe("SnakeType");
  });

  it("defaults role to user when missing", () => {
    const result = converter.convert([
      { content: "No role", sender_name: "A" },
    ]);

    expect(result[0].role).toBe("user");
  });

  it("defaults sender to empty string and senderType to User", () => {
    const result = converter.convert([
      { content: "Hello", role: "user" },
    ]);

    expect(result[0].sender).toBe("");
    expect(result[0].senderType).toBe("User");
  });

  it("user messages without a sender omit the prefix bracket", () => {
    const result = converter.convert([
      { content: "Hello", role: "user" },
    ]);

    expect(result[0].content).toBe("Hello");
  });
});
