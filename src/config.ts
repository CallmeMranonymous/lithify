import fs from "node:fs";
import path from "node:path";

export type ProviderName = "nexus" | "direct" | "mock";

/**
 * How teacher work happens.
 * - "api": model calls through the configured provider (default).
 * - "handoff": a person does the teacher work in their own interactive
 *   Claude Code session. Lithify writes request files, waits, and validates
 *   response files — it never reads, stores or uses Claude login credentials,
 *   and never launches the claude CLI itself. Student calls are unchanged.
 */
export type TeacherMode = "api" | "handoff";

export interface ModelPricing {
  /** USD per million fresh (uncached) input tokens. */
  inputPerMillion: number;
  /** USD per million output tokens. */
  outputPerMillion: number;
  /** USD per million tokens served from the prompt cache, if priced. */
  cachedReadPerMillion?: number;
  /** USD per million tokens written to the prompt cache (e.g. 5-minute write), if priced. */
  cacheWritePerMillion?: number;
}

export interface ModelIds {
  /** Student model on Nexus: `auto` routes to open models. */
  nexusStudent: string;
  /** Claude model ID attempted on the Fireworks endpoint for teacher calls. */
  nexusTeacher: string;
  /** Claude model ID used by the direct Anthropic fallback. */
  directTeacher: string;
  /** Pinned open model on the Fireworks Platform (optional provider). */
  directStudent: string;
  mockTeacher: string;
  mockStudent: string;
}

export interface LithifyConfig {
  provider: ProviderName;
  teacherMode: TeacherMode;
  models: ModelIds;
  /** USD prices per million tokens, keyed by the model ID reported in responses. */
  pricing: Record<string, ModelPricing>;
  /** Max parallel student calls within a batch. */
  concurrency: number;
  /** Per-request timeout in milliseconds. */
  timeoutMs: number;
  /** Retry policy for 429/5xx responses. */
  retry: {
    maxRetries: number;
    backoffMs: number;
  };
  /** Repair attempts per failing file before it is marked needs-human. */
  maxRepairAttempts: number;
  /**
   * Migrate test files too. Default false: tests stay in the scan and graph
   * but are left out of migration batches and the covering set — unchanged
   * tests are the behaviour check. (Deliberate change from BRIEF.md.)
   */
  migrateTests: boolean;
  /** gitignore-style patterns for files never to migrate (build scripts,
   *  generated code). They stay in the scan and graph, like tests. */
  exclude: string[];
  /** Token budget for the recipe. */
  recipeTokenBudget: number;
  /** Number of files sampled for the all-teacher baseline estimate. */
  baselineSampleSize: number;
  /**
   * Cost ceiling in USD: a run stops before its next model call once the
   * accumulated cost reaches this. Calls whose model has no price (neither
   * from the API nor from config) are warned about, not silently free.
   */
  maxCostUsd: number;
  /** Port for the local UI (`lithify run --ui`). */
  uiPort: number;
  /**
   * The repo's test command for a mix of .js and .ts sources. Used for the
   * pre-migration baseline AND after each batch, so both are comparable.
   * null: package.json `scripts.test` (Node commands run with the tsx loader
   * after migration).
   */
  testCommand: string | null;
  /** Run the test command after every batch (otherwise only at the end). */
  testEachBatch: boolean;
  /** Extra dev dependencies to install in the target repo (with
   *  --ignore-scripts), e.g. a TypeScript preset for the repo's own build. */
  extraDevDependencies: string[];
  nexusBaseUrl: string;
  fireworksPlatformBaseUrl: string;
  anthropicBaseUrl: string;
}

export const CONFIG_FILE_NAME = "lithify.config.json";

export const DEFAULT_CONFIG: LithifyConfig = {
  provider: "nexus",
  teacherMode: "api",
  models: {
    nexusStudent: "auto",
    nexusTeacher: "claude-sonnet-5-5",
    directTeacher: "claude-sonnet-5-5",
    directStudent: "glm-latest",
    mockTeacher: "mock-teacher",
    mockStudent: "mock-student",
  },
  // Prices are USD per 1M tokens (input / cached read / output; cache write
  // where the provider charges for it). Unknown models report costUsd: null.
  pricing: {
    "claude-sonnet-5-5": {
      inputPerMillion: 2,
      outputPerMillion: 10,
      cachedReadPerMillion: 0.1,
      cacheWritePerMillion: 2.5,
    },
    "claude-opus-5-5": {
      inputPerMillion: 4,
      outputPerMillion: 20,
      cachedReadPerMillion: 0.2,
      cacheWritePerMillion: 5,
    },
    "glm-5p3": { inputPerMillion: 1.4, outputPerMillion: 4.4, cachedReadPerMillion: 0.26 },
    "glm-5p3-flash": { inputPerMillion: 0.15, outputPerMillion: 0.5, cachedReadPerMillion: 0.03 },
    "deepseek-v4p1-flash": { inputPerMillion: 0.3, outputPerMillion: 1.2, cachedReadPerMillion: 0.006 },
    "deepseek-v4p1-flash-1017": { inputPerMillion: 0.3, outputPerMillion: 1.2, cachedReadPerMillion: 0.006 },
    "deepseek-v4p1-flash-1214": { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedReadPerMillion: 0.003 },
    "deepseek-v4p1-flash-1214-ultrafast": {
      inputPerMillion: 0.375,
      outputPerMillion: 1.5,
      cachedReadPerMillion: 0.0075,
    },
    "kimi-k3": { inputPerMillion: 3, outputPerMillion: 15, cachedReadPerMillion: 0.3 },
    "kimi-k3p1-pro": { inputPerMillion: 2, outputPerMillion: 10, cachedReadPerMillion: 0.2 },
    "mock-teacher": {
      inputPerMillion: 2,
      outputPerMillion: 10,
      cachedReadPerMillion: 0.1,
      cacheWritePerMillion: 2.5,
    },
    "mock-student": { inputPerMillion: 0.15, outputPerMillion: 0.5, cachedReadPerMillion: 0.03 },
  },
  concurrency: 4,
  timeoutMs: 120_000,
  retry: { maxRetries: 3, backoffMs: 1_000 },
  maxRepairAttempts: 2,
  migrateTests: false,
  exclude: [],
  recipeTokenBudget: 3_000,
  baselineSampleSize: 10,
  maxCostUsd: 2,
  uiPort: 4319,
  testCommand: null,
  testEachBatch: true,
  extraDevDependencies: [],
  nexusBaseUrl: "https://api.fireworks.ai/inference/v1",
  fireworksPlatformBaseUrl: "https://api.fireworks.ai/inference/v1",
  anthropicBaseUrl: "https://api.anthropic.com",
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface LoadConfigOptions {
  /** Directory that may contain `lithify.config.json`. Defaults to cwd. */
  dir?: string;
  /** Explicit config file path; skips discovery in `dir`. */
  configPath?: string;
  /** Overrides applied last (e.g. CLI flags). */
  overrides?: Partial<LithifyConfig>;
}

/**
 * Load configuration: defaults, then `lithify.config.json` (if present),
 * then explicit overrides. Keys never live here — see `loadCredentials`.
 */
export function loadConfig(options: LoadConfigOptions = {}): LithifyConfig {
  const dir = options.dir ?? process.cwd();
  const configPath =
    options.configPath ?? path.join(dir, CONFIG_FILE_NAME);

  let fileConfig: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    fileConfig = readConfigFile(configPath);
  }

  return mergeConfig(DEFAULT_CONFIG, fileConfig, options.overrides);
}

/** Where a target repo's Lithify config may live, in priority order. The
 *  `.lithify/` location is ignored by git, so it never dirties the repo. */
export function targetConfigCandidates(repoRoot: string): string[] {
  return [
    path.join(repoRoot, CONFIG_FILE_NAME),
    path.join(repoRoot, ".lithify", CONFIG_FILE_NAME),
  ];
}

/**
 * Config for a target repo: `<repo>/lithify.config.json`, else
 * `<repo>/.lithify/lithify.config.json`, else the current directory's.
 */
export function loadTargetConfig(
  repoRoot: string,
  overrides?: Partial<LithifyConfig>,
): LithifyConfig {
  const found = targetConfigCandidates(path.resolve(repoRoot)).find((p) => fs.existsSync(p));
  return loadConfig({
    ...(found !== undefined ? { configPath: found } : { dir: process.cwd() }),
    ...(overrides !== undefined ? { overrides } : {}),
  });
}

function readConfigFile(configPath: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    throw new ConfigError(
      `Cannot read config file ${configPath}: ${errorMessage(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(
      `Invalid JSON in ${configPath}: ${errorMessage(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new ConfigError(`Config file ${configPath} must contain a JSON object.`);
  }
  return parsed;
}

/** Deep-merge plain objects; arrays and scalars are replaced. */
export function mergeConfig(
  base: LithifyConfig,
  ...layers: Array<Record<string, unknown> | Partial<LithifyConfig> | undefined>
): LithifyConfig {
  let result: unknown = structuredClone(base);
  for (const layer of layers) {
    if (layer === undefined) continue;
    result = deepMerge(result, layer as Record<string, unknown>);
  }
  validateConfig(result);
  return result;
}

function deepMerge(base: unknown, override: Record<string, unknown>): unknown {
  if (!isPlainObject(base)) return structuredClone(override);
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    const prev = out[key];
    if (isPlainObject(prev) && isPlainObject(value)) {
      out[key] = deepMerge(prev, value);
    } else {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

function validateConfig(value: unknown): asserts value is LithifyConfig {
  if (!isPlainObject(value)) {
    throw new ConfigError("Config must be an object.");
  }
  const providers: readonly string[] = ["nexus", "direct", "mock"];
  if (typeof value["provider"] !== "string" || !providers.includes(value["provider"])) {
    throw new ConfigError(
      `config.provider must be one of ${providers.join(", ")} (got ${JSON.stringify(value["provider"])}).`,
    );
  }
  const teacherModes: readonly string[] = ["api", "handoff"];
  if (typeof value["teacherMode"] !== "string" || !teacherModes.includes(value["teacherMode"])) {
    throw new ConfigError(
      `config.teacherMode must be one of ${teacherModes.join(", ")} (got ${JSON.stringify(value["teacherMode"])}).`,
    );
  }
  const positiveInts = [
    "concurrency",
    "timeoutMs",
    "maxRepairAttempts",
    "recipeTokenBudget",
    "baselineSampleSize",
    "uiPort",
  ] as const;
  for (const key of positiveInts) {
    const n = value[key];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      throw new ConfigError(`config.${key} must be a non-negative integer.`);
    }
  }
  if ((value["concurrency"] as number) < 1) {
    throw new ConfigError("config.concurrency must be at least 1.");
  }
  if (typeof value["migrateTests"] !== "boolean") {
    throw new ConfigError("config.migrateTests must be true or false.");
  }
  if (typeof value["maxCostUsd"] !== "number" || !Number.isFinite(value["maxCostUsd"]) || value["maxCostUsd"] <= 0) {
    throw new ConfigError("config.maxCostUsd must be a positive number.");
  }
  if (value["testCommand"] !== null && typeof value["testCommand"] !== "string") {
    throw new ConfigError("config.testCommand must be a string or null.");
  }
  if (!Array.isArray(value["exclude"]) || !(value["exclude"] as unknown[]).every((p) => typeof p === "string")) {
    throw new ConfigError("config.exclude must be an array of gitignore-style patterns.");
  }
  if (typeof value["testEachBatch"] !== "boolean") {
    throw new ConfigError("config.testEachBatch must be true or false.");
  }
  if (
    !Array.isArray(value["extraDevDependencies"]) ||
    !(value["extraDevDependencies"] as unknown[]).every((d) => typeof d === "string")
  ) {
    throw new ConfigError("config.extraDevDependencies must be an array of package specs.");
  }
  if (!isPlainObject(value["models"])) {
    throw new ConfigError("config.models must be an object.");
  }
  for (const [id, price] of Object.entries(value["pricing"] as Record<string, unknown>)) {
    if (
      !isPlainObject(price) ||
      typeof price["inputPerMillion"] !== "number" ||
      typeof price["outputPerMillion"] !== "number"
    ) {
      throw new ConfigError(
        `config.pricing["${id}"] must have numeric inputPerMillion and outputPerMillion.`,
      );
    }
    for (const optionalKey of ["cachedReadPerMillion", "cacheWritePerMillion"] as const) {
      const p = price[optionalKey];
      if (p !== undefined && typeof p !== "number") {
        throw new ConfigError(
          `config.pricing["${id}"].${optionalKey} must be a number when present.`,
        );
      }
    }
  }
}

export interface Credentials {
  fireworksApiKey: string | undefined;
  anthropicApiKey: string | undefined;
}

/**
 * Read API keys from the environment. A `.env` file in `dir` is loaded first
 * without overriding variables that are already set. Keys are never read from
 * `lithify.config.json`.
 */
export function loadCredentials(
  dir: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Credentials {
  const envPath = path.join(dir, ".env");
  if (fs.existsSync(envPath)) {
    applyEnvFile(envPath, env);
  }
  return {
    fireworksApiKey: nonEmpty(env["FIREWORKS_API_KEY"]),
    anthropicApiKey: nonEmpty(env["ANTHROPIC_API_KEY"]),
  };
}

/** Minimal `.env` parser: `KEY=VALUE`, optional `export`, `#` comments, quotes. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    let value = (match[2] ?? "").trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (key !== undefined) out[key] = value;
  }
  return out;
}

function applyEnvFile(envPath: string, env: NodeJS.ProcessEnv): void {
  const parsed = parseEnvFile(fs.readFileSync(envPath, "utf8"));
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined) env[key] = value;
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value.trim() : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
