import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_CONFIG,
  loadConfig,
  loadCredentials,
  mergeConfig,
  parseEnvFile,
} from "../src/config.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-config-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("loadConfig", () => {
  it("returns defaults when no config file exists", () => {
    const config = loadConfig({ dir: tmpDir });
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  it("merges a lithify.config.json over the defaults", () => {
    fs.writeFileSync(
      path.join(tmpDir, "lithify.config.json"),
      JSON.stringify({ provider: "mock", concurrency: 9 }),
    );
    const config = loadConfig({ dir: tmpDir });
    expect(config.provider).toBe("mock");
    expect(config.concurrency).toBe(9);
    // Untouched defaults survive.
    expect(config.models.nexusStudent).toBe(DEFAULT_CONFIG.models.nexusStudent);
    expect(config.recipeTokenBudget).toBe(DEFAULT_CONFIG.recipeTokenBudget);
  });

  it("deep-merges nested objects like models", () => {
    fs.writeFileSync(
      path.join(tmpDir, "lithify.config.json"),
      JSON.stringify({ models: { nexusTeacher: "claude-opus-5-5" } }),
    );
    const config = loadConfig({ dir: tmpDir });
    expect(config.models.nexusTeacher).toBe("claude-opus-5-5");
    expect(config.models.nexusStudent).toBe("auto");
  });

  it("rejects invalid JSON", () => {
    fs.writeFileSync(path.join(tmpDir, "lithify.config.json"), "{nope");
    expect(() => loadConfig({ dir: tmpDir })).toThrow(ConfigError);
  });

  it("rejects an unknown provider", () => {
    fs.writeFileSync(
      path.join(tmpDir, "lithify.config.json"),
      JSON.stringify({ provider: "skynet" }),
    );
    expect(() => loadConfig({ dir: tmpDir })).toThrow(/provider/);
  });

  it("rejects a bad concurrency value", () => {
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, { concurrency: 0 } as Record<string, unknown>),
    ).toThrow(ConfigError);
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, { concurrency: "four" } as Record<string, unknown>),
    ).toThrow(ConfigError);
  });

  it("applies overrides last", () => {
    fs.writeFileSync(
      path.join(tmpDir, "lithify.config.json"),
      JSON.stringify({ concurrency: 4 }),
    );
    const config = loadConfig({ dir: tmpDir, overrides: { concurrency: 12 } });
    expect(config.concurrency).toBe(12);
  });
});

describe("default pricing", () => {
  it("matches the verified USD-per-1M-token prices (input / cached read / output / cache write)", () => {
    expect(DEFAULT_CONFIG.pricing["claude-sonnet-5-5"]).toEqual({
      inputPerMillion: 2,
      outputPerMillion: 10,
      cachedReadPerMillion: 0.1,
      cacheWritePerMillion: 2.5,
    });
    expect(DEFAULT_CONFIG.pricing["claude-opus-5-5"]).toEqual({
      inputPerMillion: 4,
      outputPerMillion: 20,
      cachedReadPerMillion: 0.2,
      cacheWritePerMillion: 5,
    });
    expect(DEFAULT_CONFIG.pricing["glm-5p3"]).toEqual({
      inputPerMillion: 1.4,
      outputPerMillion: 4.4,
      cachedReadPerMillion: 0.26,
    });
    expect(DEFAULT_CONFIG.pricing["glm-5p3-flash"]).toEqual({
      inputPerMillion: 0.15,
      outputPerMillion: 0.5,
      cachedReadPerMillion: 0.03,
    });
    expect(DEFAULT_CONFIG.pricing["deepseek-v4p1-flash-1214"]).toEqual({
      inputPerMillion: 0.15,
      outputPerMillion: 0.6,
      cachedReadPerMillion: 0.003,
    });
    expect(DEFAULT_CONFIG.pricing["kimi-k3"]).toEqual({
      inputPerMillion: 3,
      outputPerMillion: 15,
      cachedReadPerMillion: 0.3,
    });
    expect(DEFAULT_CONFIG.pricing["kimi-k3p1-pro"]).toEqual({
      inputPerMillion: 2,
      outputPerMillion: 10,
      cachedReadPerMillion: 0.2,
    });
  });

  it("rejects a non-numeric optional price component", () => {
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, {
        pricing: { "glm-5p3": { cachedReadPerMillion: "cheap" } },
      } as Record<string, unknown>),
    ).toThrow(ConfigError);
  });

  it("defaults teacherMode to api and validates it", () => {
    expect(DEFAULT_CONFIG.teacherMode).toBe("api");
    expect(mergeConfig(DEFAULT_CONFIG, { teacherMode: "handoff" }).teacherMode).toBe("handoff");
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, { teacherMode: "robot" } as Record<string, unknown>),
    ).toThrow(ConfigError);
  });

  it("prices the live-confirmed ultrafast model and defaults maxCostUsd", () => {
    expect(DEFAULT_CONFIG.pricing["deepseek-v4p1-flash-1214-ultrafast"]).toEqual({
      inputPerMillion: 0.375,
      outputPerMillion: 1.5,
      cachedReadPerMillion: 0.0075,
    });
    expect(DEFAULT_CONFIG.maxCostUsd).toBe(2);
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, { maxCostUsd: 0 } as Record<string, unknown>),
    ).toThrow(ConfigError);
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, { maxCostUsd: "free" } as Record<string, unknown>),
    ).toThrow(ConfigError);
  });
});

describe("parseEnvFile", () => {  it("parses plain, quoted and commented values", () => {
    const parsed = parseEnvFile([
      "# comment",
      "FIREWORKS_API_KEY=abc123",
      'ANTHROPIC_API_KEY="sk-ant quoted"',
      "EMPTY_VALUE=",
      "export EXPORTED=yes",
      "TRAILING=stuff  # trailing comment",
    ].join("\n"));
    expect(parsed).toEqual({
      FIREWORKS_API_KEY: "abc123",
      ANTHROPIC_API_KEY: "sk-ant quoted",
      EMPTY_VALUE: "",
      EXPORTED: "yes",
      TRAILING: "stuff",
    });
  });
});

describe("loadCredentials", () => {
  it("reads keys from .env without overriding real env vars", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".env"),
      "FIREWORKS_API_KEY=from-file\nANTHROPIC_API_KEY=also-from-file\n",
    );
    const env: Record<string, string | undefined> = {
      FIREWORKS_API_KEY: "from-env",
    };
    const creds = loadCredentials(tmpDir, env);
    expect(creds.fireworksApiKey).toBe("from-env");
    expect(creds.anthropicApiKey).toBe("also-from-file");
  });

  it("returns undefined for missing or blank keys", () => {
    fs.writeFileSync(path.join(tmpDir, ".env"), "ANTHROPIC_API_KEY=   \n");
    const creds = loadCredentials(tmpDir, {});
    expect(creds.fireworksApiKey).toBeUndefined();
    expect(creds.anthropicApiKey).toBeUndefined();
  });
});
