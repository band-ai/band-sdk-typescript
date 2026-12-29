import { type Mock, vi } from "vitest";

import type { Logger } from "../../../src/core";

/** A `Logger` whose every level is a spy. */
export type LoggerSpy = Record<keyof Logger, Mock>;

export function makeLoggerSpy(): LoggerSpy {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}
