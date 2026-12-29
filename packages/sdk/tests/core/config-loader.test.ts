import { describe, expect, it, afterEach, vi } from "vitest";
import { writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { loadAgentConfig, loadAgentConfigFromEnv, loadAgentConfigs } from "../../src/config/loader";

function tmpFile(content: string): string {
  const dir = join(tmpdir(), `thenvoi-test-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "agent_config.yaml");
  writeFileSync(path, content, "utf-8");
  return path;
}

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup) {
    try {
      unlinkSync(path);
    } catch {
      // ignore
    }
  }
  cleanup.length = 0;
});

describe("loadAgentConfig", () => {
  it("loads keyed format", () => {
    const path = tmpFile(`
my_agent:
  agent_id: "agent-123"
  api_key: "key-456"
  ws_url: "wss://example.com"
`);
    cleanup.push(path);

    const result = loadAgentConfig("my_agent", path);
    expect(result.agentId).toBe("agent-123");
    expect(result.apiKey).toBe("key-456");
    expect(result.wsUrl).toBe("wss://example.com");
  });

  it("loads flat format", () => {
    const path = tmpFile(`
agent_id: "agent-flat"
api_key: "key-flat"
`);
    cleanup.push(path);

    const result = loadAgentConfig(undefined, path);
    expect(result.agentId).toBe("agent-flat");
    expect(result.apiKey).toBe("key-flat");
  });

  it("falls back to flat format when key not found", () => {
    const path = tmpFile(`
agent_id: "agent-fallback"
api_key: "key-fallback"
`);
    cleanup.push(path);

    const result = loadAgentConfig("nonexistent_key", path);
    expect(result.agentId).toBe("agent-fallback");
    expect(result.apiKey).toBe("key-fallback");
  });

  it("throws for missing file", () => {
    expect(() => loadAgentConfig(undefined, "/nonexistent/path.yaml")).toThrow(
      "Config file not found",
    );
  });

  it("error message mentions agent_config.yaml.example", () => {
    expect(() => loadAgentConfig(undefined, "/nonexistent/path.yaml")).toThrow(
      "agent_config.yaml.example",
    );
  });

  it("throws for missing required fields", () => {
    const path = tmpFile(`
agent_id: "agent-123"
`);
    cleanup.push(path);

    expect(() => loadAgentConfig(undefined, path)).toThrow("Missing required fields");
    expect(() => loadAgentConfig(undefined, path)).toThrow("api_key");
  });

  it("normalizes camelCase keys to snake_case and maps wsUrl/restUrl", () => {
    const path = tmpFile(`
agentId: "agent-camel"
apiKey: "key-camel"
wsUrl: "wss://example.com"
restUrl: "https://example.com"
`);
    cleanup.push(path);

    const result = loadAgentConfig(undefined, path);
    expect(result.agentId).toBe("agent-camel");
    expect(result.apiKey).toBe("key-camel");
    expect(result.wsUrl).toBe("wss://example.com");
    expect(result.restUrl).toBe("https://example.com");
  });

  it("maps ws_url and rest_url to camelCase wsUrl and restUrl", () => {
    const path = tmpFile(`
agent_id: "agent-snake"
api_key: "key-snake"
ws_url: "wss://ws.example.com"
rest_url: "https://rest.example.com"
`);
    cleanup.push(path);

    const result = loadAgentConfig(undefined, path);
    expect(result.wsUrl).toBe("wss://ws.example.com");
    expect(result.restUrl).toBe("https://rest.example.com");
  });

  it("omits wsUrl/restUrl when not present in config", () => {
    const path = tmpFile(`
agent_id: "agent-basic"
api_key: "key-basic"
`);
    cleanup.push(path);

    const result = loadAgentConfig(undefined, path);
    expect(result.wsUrl).toBeUndefined();
    expect(result.restUrl).toBeUndefined();
  });

  it("result can be spread into Agent.create options", () => {
    const path = tmpFile(`
agent_id: "agent-spread"
api_key: "key-spread"
ws_url: "wss://example.com"
`);
    cleanup.push(path);

    const result = loadAgentConfig(undefined, path);
    const options = { adapter: {} as never, ...result };
    expect(options.agentId).toBe("agent-spread");
    expect(options.apiKey).toBe("key-spread");
    expect(options.wsUrl).toBe("wss://example.com");
  });

  it("P-C6-1: BAND_ default wins for every field with no warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = loadAgentConfigFromEnv({
      env: {
        BAND_AGENT_ID: "agent-band",
        BAND_API_KEY: "key-band",
        BAND_WS_URL: "wss://ws.band",
        BAND_REST_URL: "https://rest.band",
      },
    });
    expect(result.agentId).toBe("agent-band");
    expect(result.apiKey).toBe("key-band");
    expect(result.wsUrl).toBe("wss://ws.band");
    expect(result.restUrl).toBe("https://rest.band");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("P-C6-1: legacy THENVOI_ fallback loads and warns once per variable, never a secret", async () => {
    vi.resetModules();
    const { loadAgentConfigFromEnv: load } = await import("../../src/config/loader");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = load({
      env: {
        THENVOI_AGENT_ID: "agent-legacy",
        THENVOI_API_KEY: "super-secret-key",
        THENVOI_WS_URL: "wss://ws.legacy",
        THENVOI_REST_URL: "https://rest.legacy",
      },
    });
    expect(result.agentId).toBe("agent-legacy");
    expect(result.apiKey).toBe("super-secret-key");
    expect(warn).toHaveBeenCalledTimes(4);
    for (const [legacy, band] of [
      ["THENVOI_AGENT_ID", "BAND_AGENT_ID"], ["THENVOI_API_KEY", "BAND_API_KEY"],
      ["THENVOI_WS_URL", "BAND_WS_URL"], ["THENVOI_REST_URL", "BAND_REST_URL"],
    ]) {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(legacy));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(band));
    }
    // The secret value is never echoed in a warning.
    for (const call of warn.mock.calls) expect(String(call[0])).not.toContain("super-secret-key");
    // Once per process: a second read warns no further.
    warn.mockClear();
    load({ env: { THENVOI_AGENT_ID: "a", THENVOI_API_KEY: "k" } });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("P-C6-1: mixed fields resolve independently; Band wins where present", async () => {
    vi.resetModules();
    const { loadAgentConfigFromEnv: load } = await import("../../src/config/loader");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = load({
      env: { BAND_AGENT_ID: "agent-band", THENVOI_API_KEY: "key-legacy", BAND_WS_URL: "wss://ws.band" },
    });
    expect(result.agentId).toBe("agent-band");
    expect(result.apiKey).toBe("key-legacy");
    expect(result.wsUrl).toBe("wss://ws.band");
    // Only the one legacy field used warns.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("THENVOI_API_KEY"));
    warn.mockRestore();
  });

  it("P-C6-1: when both are set for a field, Band wins and no warning fires", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = loadAgentConfigFromEnv({
      env: { BAND_AGENT_ID: "band", THENVOI_AGENT_ID: "legacy", BAND_API_KEY: "k" },
    });
    expect(result.agentId).toBe("band");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("P-C6-1: a custom prefix is exact — no THENVOI_ fallback", () => {
    const result = loadAgentConfigFromEnv({
      prefix: "BASIC_AGENT",
      env: { BASIC_AGENT_AGENT_ID: "agent-prefixed", BASIC_AGENT_API_KEY: "key-prefixed", THENVOI_AGENT_ID: "ignored" },
    });
    expect(result.agentId).toBe("agent-prefixed");
    expect(result.apiKey).toBe("key-prefixed");
  });

  it("P-C6-1: an empty prefix reads bare env names exactly", () => {
    const result = loadAgentConfigFromEnv({ prefix: "", env: { AGENT_ID: "agent-bare", API_KEY: "key-bare" } });
    expect(result.agentId).toBe("agent-bare");
    expect(result.apiKey).toBe("key-bare");
  });

  it("P-C6-1: missing required env vars throw naming the BAND_ variables", () => {
    expect(() => loadAgentConfigFromEnv({ env: {} })).toThrow("BAND_AGENT_ID");
    expect(() => loadAgentConfigFromEnv({ env: {} })).toThrow("BAND_API_KEY");
    expect(() => loadAgentConfigFromEnv({ env: {} })).toThrow("loadAgentConfig()");
  });

  it("throws for non-string agent_id", () => {
    const path = tmpFile(`
agent_id: 123
api_key: "key"
`);
    cleanup.push(path);

    expect(() => loadAgentConfig(undefined, path)).toThrow("must be non-empty strings");
  });

  it("throws for empty string values", () => {
    const path = tmpFile(`
agent_id: ""
api_key: "key"
`);
    cleanup.push(path);

    expect(() => loadAgentConfig(undefined, path)).toThrow("Missing required fields");
  });

  it("throws for whitespace-only string values", () => {
    const path = tmpFile(`
agent_id: "  "
api_key: "key"
`);
    cleanup.push(path);

    expect(() => loadAgentConfig(undefined, path)).toThrow("must be non-empty strings");
  });
});

describe("loadAgentConfigs", () => {
  it("loads every keyed agent with its own fields", () => {
    const path = tmpFile(`
docs:
  agent_id: "agent-docs"
  api_key: "key-docs"
  handle: "alex/docs"
sdk:
  agent_id: "agent-sdk"
  api_key: "key-sdk"
  ws_url: "wss://example.com"
`);
    cleanup.push(path);

    expect(loadAgentConfigs(path)).toEqual({
      docs: { agentId: "agent-docs", apiKey: "key-docs", handle: "alex/docs" },
      sdk: { agentId: "agent-sdk", apiKey: "key-sdk", wsUrl: "wss://example.com" },
    });
  });

  it("names the key of an invalid agent", () => {
    const path = tmpFile(`
docs:
  agent_id: "agent-docs"
  api_key: "key-docs"
sdk:
  agent_id: "agent-sdk"
`);
    cleanup.push(path);

    expect(() => loadAgentConfigs(path)).toThrow(`${path} under key "sdk": api_key`);
  });

  it("throws for a missing file", () => {
    expect(() => loadAgentConfigs("/nonexistent/agents.yaml")).toThrow("Config file not found: /nonexistent/agents.yaml");
  });
});
