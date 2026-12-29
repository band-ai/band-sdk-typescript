import { describe, expect, it, vi } from "vitest";

import {
  asErrorMessage,
  asNestedMessage,
  asNonEmptyString,
  asOptionalRecord,
  asRecord,
} from "../../src/core/coercion";
import { findLatestTaskMetadata } from "../../src/converters/shared";
import {
  selectCompleteExchanges,
  takeLast,
} from "../../src/adapters/shared/history";
import { assertTurnTimeoutMs } from "../../src/adapters/shared/turnTimeout";
import { MAX_SETTIMEOUT_DELAY_MS } from "../../src/core/deadline";
import { withTimeout } from "../../src/adapters/shared/withTimeout";
import { mapConversationMessages } from "../../src/adapters/tool-calling/valueUtils";

describe("adapter shared utilities", () => {
  it("requires object records and keeps optional parsing available", () => {
    expect(() => asRecord(null)).toThrow("Expected value to be an object record.");
    expect(asRecord({ ok: true })).toEqual({ ok: true });
    expect(asOptionalRecord(null)).toBeUndefined();
  });

  it("extracts non-empty trimmed strings", () => {
    expect(asNonEmptyString("  hello  ")).toBe("hello");
    expect(asNonEmptyString("   ")).toBeNull();
    expect(asNonEmptyString(42)).toBeNull();
  });

  describe("asErrorMessage", () => {
    it("returns the message of a plain Error", () => {
      expect(asErrorMessage(new Error("boom"))).toBe("boom");
    });

    it("appends an Error's cause when present", () => {
      const error = new Error("boom", { cause: "disk full" });
      expect(asErrorMessage(error)).toBe("boom (disk full)");
    });

    it("reads message and data off a plain JSON-RPC-shaped error object", () => {
      const error = { code: -32603, message: "Internal error", data: "agent crashed: OOM" };
      expect(asErrorMessage(error)).toBe("Internal error (agent crashed: OOM)");
    });

    it("reads data off an Error subclass carrying a data field", () => {
      class RequestError extends Error {
        public constructor(
          public readonly code: number,
          message: string,
          public readonly data?: unknown,
        ) {
          super(message);
        }
      }
      const error = new RequestError(-32603, "Internal error", { message: "agent crashed" });
      expect(asErrorMessage(error)).toBe("Internal error (agent crashed)");
    });

    it("falls back to String() for non-object values", () => {
      expect(asErrorMessage("plain string")).toBe("plain string");
      expect(asErrorMessage(42)).toBe("42");
    });

    it("terminates on a self-referential cause chain, marking where it stopped instead of silently dropping further detail", () => {
      const error = new Error("outer") as Error & { cause: unknown };
      error.cause = error;
      expect(() => asErrorMessage(error)).not.toThrow();
      expect(asErrorMessage(error)).toBe(
        "outer (outer (outer (outer (outer (outer (... (cause chain truncated)))))))",
      );
    });

    it("terminates on a long non-cyclic cause chain, preserving messages up to the depth boundary", () => {
      let error = new Error("root cause");
      for (let i = 0; i < 10_000; i += 1) {
        const wrapper = new Error(`wrap ${i}`) as Error & { cause: unknown };
        wrapper.cause = error;
        error = wrapper;
      }
      expect(() => asErrorMessage(error)).not.toThrow();
      const result = asErrorMessage(error);
      // The outermost 6 wrappers (depths 0-5) should still be visible by name...
      expect(result).toBe(
        "wrap 9999 (wrap 9998 (wrap 9997 (wrap 9996 (wrap 9995 (wrap 9994 (... (cause chain truncated)))))))",
      );
      // ...and the marker — not silence — is what signals the other 9,994 were cut.
      expect(result).toContain("cause chain truncated");
    });

    it("distinguishes a chain that hits the depth cap with real detail still beyond it from one that naturally ends within budget", () => {
      function buildChain(depth: number): Error {
        let error = new Error(`L${depth}`);
        for (let i = depth - 1; i >= 0; i -= 1) {
          const wrapper = new Error(`L${i}`) as Error & { cause: unknown };
          wrapper.cause = error;
          error = wrapper;
        }
        return error;
      }

      const naturalEnd = buildChain(5);
      expect(asErrorMessage(naturalEnd)).toBe("L0 (L1 (L2 (L3 (L4 (L5)))))");

      const cutOff = buildChain(5) as Error & { cause: unknown };
      let deepest: Error = cutOff;
      while ((deepest as Error & { cause?: unknown }).cause instanceof Error) {
        deepest = (deepest as Error & { cause: Error }).cause;
      }
      deepest.cause = new Error("this should be cut off and marked");
      expect(asErrorMessage(cutOff)).toBe("L0 (L1 (L2 (L3 (L4 (L5 (... (cause chain truncated)))))))");
    });

    it("keeps parentheses balanced when truncating a message that already contains its own nested detail", () => {
      const inner = new Error("Y".repeat(490)) as Error & { cause: unknown };
      inner.cause = "some detail";
      const outer = new Error("boom") as Error & { cause: unknown };
      outer.cause = inner;

      const result = asErrorMessage(outer);
      const opens = (result.match(/\(/g) ?? []).length;
      const closes = (result.match(/\)/g) ?? []).length;
      expect(opens).toBe(closes);
      expect(result).toBe(`boom (${"Y".repeat(490)} (some detail))`);
    });

    it("truncates an oversized top-level message, not just a nested detail", () => {
      const result = asErrorMessage(new Error("A".repeat(100_000)));
      expect(result).toContain("... (truncated)");
      expect(result.length).toBeLessThan(600);
    });

    it("treats an empty object or array data field as absent, like a blank string", () => {
      expect(asErrorMessage({ message: "boom", data: {} })).toBe("boom");
      expect(asErrorMessage({ message: "boom", data: [] })).toBe("boom");
    });

    it("falls back to a present cause when data is blank instead of discarding both", () => {
      expect(asErrorMessage({ message: "boom", data: "", cause: { message: "fallback cause detail" } }))
        .toBe("boom (fallback cause detail)");
    });

    it("does not throw when data is a bare function or symbol", () => {
      expect(() => asErrorMessage({ message: "boom", data: function namedFn() {} })).not.toThrow();
      expect(() => asErrorMessage({ message: "boom", data: Symbol("x") })).not.toThrow();
      expect(() => asErrorMessage({ message: "boom", cause: function namedFn() {} })).not.toThrow();
    });

    it("unwraps a nested JSON-RPC plain object instead of stopping at its message", () => {
      expect(asErrorMessage({
        message: "boom",
        data: { message: "mid", data: "deep detail" },
      })).toBe("boom (mid (deep detail))");
    });

    it("renders Map, Set, and RegExp details instead of JSON.stringify's empty object", () => {
      expect(asErrorMessage({ message: "boom", data: new Date("2024-01-01T00:00:00.000Z") }))
        .toBe('boom ("2024-01-01T00:00:00.000Z")');
      expect(asErrorMessage({ message: "boom", data: new Map([["a", 1], ["b", 2]]) }))
        .toBe('boom (Map [["a",1],["b",2]])');
      expect(asErrorMessage({ message: "boom", data: new Set([1, 2, 3]) }))
        .toBe("boom (Set [1,2,3])");
      expect(asErrorMessage({ message: "boom", data: /abc/g })).toBe("boom (/abc/g)");
    });

    it("treats a blank string data field as absent instead of appending an empty parenthetical", () => {
      expect(asErrorMessage({ code: -32603, message: "Internal error", data: "" })).toBe("Internal error");
      expect(asErrorMessage({ message: "Internal error", data: "   " })).toBe("Internal error");
    });

    it("renders a NaN data field visibly instead of JSON.stringify's silent 'null'", () => {
      expect(asErrorMessage({ message: "Internal error", data: Number.NaN })).toBe("Internal error (NaN)");
    });

    it("JSON.stringify's a plain object data field with no message property", () => {
      expect(asErrorMessage({ message: "Internal error", data: { code: 500, reason: "x" } }))
        .toBe('Internal error ({"code":500,"reason":"x"})');
    });

    it("falls back to String() when a circular data object can't be JSON.stringify'd", () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(() => asErrorMessage({ message: "Internal error", data: circular })).not.toThrow();
      expect(asErrorMessage({ message: "Internal error", data: circular })).toBe("Internal error ([object Object])");
    });

    it("truncates an oversized detail instead of appending it in full", () => {
      const result = asErrorMessage({ message: "m", data: "x".repeat(1000) });
      expect(result).toContain("... (truncated)");
      expect(result.length).toBeLessThan(600);
    });

    it("still surfaces present data when the top-level object has no string message", () => {
      const result = asErrorMessage({ data: "detail" });
      expect(result).toContain("detail");
    });

    it("does not treat a blank nested message as present, whether on a plain object or an Error cause", () => {
      expect(asErrorMessage({ message: "boom", data: { message: "" } })).not.toMatch(/\(\)$/);

      const inner = new Error("");
      const outer = new Error("boom") as Error & { cause: unknown };
      outer.cause = inner;
      expect(asErrorMessage(outer)).not.toMatch(/\(\)$/);
    });

    it("truncates an oversized message reached through a nested Error's cause, not just a plain string detail", () => {
      const hugeInner = new Error("A".repeat(100_000));
      const outer = new Error("boom") as Error & { cause: unknown };
      outer.cause = hugeInner;
      const result = asErrorMessage(outer);
      expect(result).toContain("(truncated)");
      expect(result.length).toBeLessThan(600);
    });
  });

  describe("asNestedMessage", () => {
    it("returns the message field of a record", () => {
      expect(asNestedMessage({ message: "nested detail" })).toBe("nested detail");
    });

    it("returns null for non-records or a non-string message", () => {
      expect(asNestedMessage("not a record")).toBeNull();
      expect(asNestedMessage({ message: 42 })).toBeNull();
    });
  });

  it("finds latest matching task metadata from history", () => {
    const metadata = findLatestTaskMetadata(
      [
        { message_type: "task", metadata: { value: "" } },
        { message_type: "text", metadata: { value: "skip" } },
        { messageType: "task", metadata: { value: "match" } },
      ],
      (entry) => typeof entry.value === "string" && entry.value.length > 0,
    );

    expect(metadata).toEqual({ value: "match" });
  });

  it("maps and filters conversation messages", () => {
    const mapped = mapConversationMessages(
      {
        systemPrompt: "system",
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "two" },
        ],
        tools: [],
      },
      (entry) => (entry.role === "assistant" ? null : entry),
    );

    expect(mapped).toEqual([{ role: "user", content: "one" }]);
  });

  describe("withTimeout", () => {
    it("resolves with the promise's value when it settles before the timeout", async () => {
      await expect(withTimeout(Promise.resolve("done"), 1_000, "timed out")).resolves.toBe("done");
    });

    it("propagates the original rejection when the promise loses before the timeout", async () => {
      await expect(withTimeout(Promise.reject(new Error("boom")), 1_000, "timed out")).rejects.toThrow("boom");
    });

    it("rejects with the timeout message once the timeout elapses first", async () => {
      vi.useFakeTimers();
      try {
        const hung = new Promise<never>(() => undefined);
        // `.rejects` attaches its handler immediately, before the fake timer
        // fires: the rejection takes a few microtask hops to reach this
        // promise (race -> withTimeout's own await -> its returned promise),
        // and asserting only after `advanceTimersByTimeAsync` would leave it
        // briefly unhandled across those hops.
        const assertion = expect(withTimeout(hung, 1_000, "timed out after 1000ms")).rejects.toThrow(
          "timed out after 1000ms",
        );
        await vi.advanceTimersByTimeAsync(1_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("rejects with the error factory's own error, not a generic one, once the timeout elapses", async () => {
      class CustomTimeoutError extends Error {}
      vi.useFakeTimers();
      try {
        const hung = new Promise<never>(() => undefined);
        const assertion = expect(withTimeout(hung, 1_000, () => new CustomTimeoutError("custom"))).rejects
          .toBeInstanceOf(CustomTimeoutError);
        await vi.advanceTimersByTimeAsync(1_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("never races a promise against the timeout when timeoutMs is Infinity, however long it takes to settle", async () => {
      vi.useFakeTimers();
      try {
        const late = new Promise((resolve) => {
          setTimeout(() => resolve("finally done"), 1_000_000);
        });
        const assertion = expect(withTimeout(late, Infinity, "unreachable")).resolves.toBe("finally done");
        await vi.advanceTimersByTimeAsync(1_000_000);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("takeLast", () => {
  it.each([
    { cap: 2, expected: [2, 3] },
    { cap: 5, expected: [1, 2, 3] },
    { cap: 0, expected: [] },
    { cap: -1, expected: [] },
    { cap: Number.NaN, expected: [] },
  ])("keeps the last $cap items", ({ cap, expected }) => {
    expect(takeLast([1, 2, 3], cap)).toEqual(expected);
  });
});

describe("selectCompleteExchanges", () => {
  const NO_LIMIT = 100;

  const turn = (role: "user" | "assistant", content: string, sender = "") => ({
    role,
    content,
    sender,
    senderType: role === "assistant" ? "Agent" : "User",
  });

  it("merges consecutive same-role messages instead of dropping them", () => {
    const result = selectCompleteExchanges(
      [
        turn("user", "[Alice]: Hey", "Alice"),
        turn("user", "[Bob]: Hi there", "Bob"),
        turn("assistant", "Hello both!", "Bot"),
      ],
      NO_LIMIT,
    );

    expect(result).toEqual([
      turn("user", "[Alice]: Hey\n[Bob]: Hi there", "Alice"),
      turn("assistant", "Hello both!", "Bot"),
    ]);
  });

  it("merges consecutive assistant messages into one turn", () => {
    const result = selectCompleteExchanges(
      [
        turn("user", "Question", "Alice"),
        turn("assistant", "Part one", "Bot"),
        turn("assistant", "Part two", "Bot"),
      ],
      NO_LIMIT,
    );

    expect(result).toEqual([
      turn("user", "Question", "Alice"),
      turn("assistant", "Part one\nPart two", "Bot"),
    ]);
  });

  it("names a second assistant when one run spans two of them", () => {
    // The merged turn is attributed to a single sender downstream, so the
    // second bot's name has to survive inside the text or its reply is
    // replayed as the first bot's.
    const result = selectCompleteExchanges(
      [
        turn("user", "Question", "Alice"),
        turn("assistant", "From the first", "BotA"),
        turn("assistant", "From the second", "BotB"),
      ],
      NO_LIMIT,
    );

    expect(result).toEqual([
      turn("user", "Question", "Alice"),
      turn("assistant", "From the first\n[BotB]: From the second", "BotA"),
    ]);
  });

  it("names a returning assistant again so the block does not read as the last one named", () => {
    // A -> B -> A.  Comparing against the turn that opened the block instead
    // of the last speaker named in it leaves A's second message unlabelled
    // directly under B's labelled line, where it reads as B's.
    const result = selectCompleteExchanges(
      [
        turn("user", "Question", "Alice"),
        turn("assistant", "first from A", "BotA"),
        turn("assistant", "from B", "BotB"),
        turn("assistant", "second from A", "BotA"),
      ],
      NO_LIMIT,
    );

    expect(result[1].content).toBe(
      "first from A\n[BotB]: from B\n[BotA]: second from A",
    );
  });

  it("marks a turn that names no sender rather than folding it into the previous speaker", () => {
    const result = selectCompleteExchanges(
      [
        turn("user", "[Alice]: hey", "Alice"),
        turn("user", "anonymous line", ""),
        turn("assistant", "Hello", "Bot"),
      ],
      NO_LIMIT,
    );

    expect(result[0].content).toBe("[Alice]: hey\n[Unknown]: anonymous line");
  });

  it("does not name a user run, whose identities the converter already wrote", () => {
    // The history converters prefix user content with `[sender]: ` already;
    // prefixing again here would double it.
    const result = selectCompleteExchanges(
      [
        turn("user", "[Alice]: Hey", "Alice"),
        turn("user", "[Bob]: Hi", "Bob"),
        turn("assistant", "Hello", "Bot"),
      ],
      NO_LIMIT,
    );

    expect(result[0].content).toBe("[Alice]: Hey\n[Bob]: Hi");
  });

  it("keeps a trailing user message that has no assistant reply yet", () => {
    const result = selectCompleteExchanges(
      [
        turn("user", "First", "Alice"),
        turn("assistant", "Reply", "Bot"),
        turn("user", "Unanswered", "Alice"),
      ],
      NO_LIMIT,
    );

    expect(result.map((entry) => entry.content)).toEqual([
      "First",
      "Reply",
      "Unanswered",
    ]);
  });

  it("drops orphaned assistant messages with no preceding user turn", () => {
    const result = selectCompleteExchanges(
      [
        turn("assistant", "Unprompted", "Bot"),
        turn("user", "Question", "Alice"),
        turn("assistant", "Answer", "Bot"),
      ],
      NO_LIMIT,
    );

    expect(result.map((entry) => entry.content)).toEqual(["Question", "Answer"]);
  });

  it("skips empty content and never mutates the input", () => {
    const history = [
      turn("user", "Kept", "Alice"),
      turn("user", "", "Bob"),
      turn("assistant", "Answer", "Bot"),
    ];
    const snapshot = structuredClone(history);

    const result = selectCompleteExchanges(history, NO_LIMIT);

    expect(result.map((entry) => entry.content)).toEqual(["Kept", "Answer"]);
    expect(history).toEqual(snapshot);
  });

  it("keeps a lone trailing user message", () => {
    const result = selectCompleteExchanges([turn("user", "Only", "Alice")], NO_LIMIT);

    expect(result).toEqual([turn("user", "Only", "Alice")]);
  });

  it("drops a lone orphaned assistant message", () => {
    expect(
      selectCompleteExchanges([turn("assistant", "Only", "Bot")], NO_LIMIT),
    ).toEqual([]);
  });

  it("caps the result at `limit`, keeping the most recent turns", () => {
    const result = selectCompleteExchanges(
      [
        turn("user", "Q1", "Alice"),
        turn("assistant", "A1", "Bot"),
        turn("user", "Q2", "Alice"),
        turn("assistant", "A2", "Bot"),
        turn("user", "Q3", "Alice"),
        turn("assistant", "A3", "Bot"),
      ],
      2,
    );

    expect(result.map((entry) => entry.content)).toEqual(["Q3", "A3"]);
  });

  it("never truncates into the middle of an exchange", () => {
    // 5 turns (two pairs + a trailing unanswered question); a raw slice(-2)
    // would start on "A2", an assistant reply whose question was cut away.
    const result = selectCompleteExchanges(
      [
        turn("user", "Q1", "Alice"),
        turn("assistant", "A1", "Bot"),
        turn("user", "Q2", "Alice"),
        turn("assistant", "A2", "Bot"),
        turn("user", "Unanswered", "Alice"),
      ],
      2,
    );

    expect(result.map((entry) => entry.content)).toEqual(["Unanswered"]);
  });

  it("returns nothing when `limit` is zero", () => {
    const result = selectCompleteExchanges(
      [turn("user", "Q", "Alice"), turn("assistant", "A", "Bot")],
      0,
    );

    expect(result).toEqual([]);
  });

  it("treats NaN as a mistake rather than as no limit", () => {
    // NaN fails every comparison and reaches `slice(-NaN)`, i.e. `slice(0)`,
    // which would return the whole history unbounded.
    const result = selectCompleteExchanges(
      [turn("user", "Q", "Alice"), turn("assistant", "A", "Bot")],
      Number.NaN,
    );

    expect(result).toEqual([]);
  });

  it("floors a fractional `limit` instead of letting slice round it", () => {
    const history = [
      turn("user", "Q1", "Alice"),
      turn("assistant", "A1", "Bot"),
      turn("user", "Q2", "Alice"),
      turn("assistant", "A2", "Bot"),
    ];

    expect(selectCompleteExchanges(history, 2.9).map((e) => e.content)).toEqual(
      selectCompleteExchanges(history, 2).map((e) => e.content),
    );
  });

  it("selects nothing for `limit` 1 when the newest turn is an answer", () => {
    // The single most recent turn is an assistant reply, and a reply is never
    // replayed without its question, so no one-turn window is valid.
    const result = selectCompleteExchanges(
      [turn("user", "Q", "Alice"), turn("assistant", "A", "Bot")],
      1,
    );

    expect(result).toEqual([]);
  });

  it("returns nothing when `limit` is negative", () => {
    // The old `.slice(-limit)` turned a negative into a positive index and
    // dropped that many turns off the front instead.
    const result = selectCompleteExchanges(
      [turn("user", "Q", "Alice"), turn("assistant", "A", "Bot")],
      -1,
    );

    expect(result).toEqual([]);
  });

  it("returns everything when the history is shorter than `limit`", () => {
    const history = [turn("user", "Q", "Alice"), turn("assistant", "A", "Bot")];

    expect(selectCompleteExchanges(history, 100)).toHaveLength(2);
  });

  it("returns nothing for an empty history", () => {
    expect(selectCompleteExchanges([], NO_LIMIT)).toEqual([]);
  });
});

describe("assertTurnTimeoutMs", () => {
  it.each([1, 300_000, MAX_SETTIMEOUT_DELAY_MS, Infinity])("accepts %s", (value) => {
    expect(() => assertTurnTimeoutMs(value)).not.toThrow();
  });

  it.each([0, -1, NaN, "3000" as unknown as number])("rejects %s as not a positive number", (value) => {
    expect(() => assertTurnTimeoutMs(value)).toThrow(/turnTimeoutMs must be a positive number or Infinity/);
  });

  it("rejects a finite value setTimeout would truncate to about a millisecond", () => {
    expect(() => assertTurnTimeoutMs(MAX_SETTIMEOUT_DELAY_MS + 1)).toThrow(
      `turnTimeoutMs must be Infinity or at most ${MAX_SETTIMEOUT_DELAY_MS}`,
    );
  });
});
