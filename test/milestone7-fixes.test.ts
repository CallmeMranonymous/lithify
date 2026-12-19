import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkFile } from "../src/check/checker.ts";
import { findEscapeHatches, findTypeWorkarounds } from "../src/check/escapeHatches.ts";
import { ensureGitExclude } from "../src/check/gitExclude.ts";
import { setupTsconfig } from "../src/check/tsconfig.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { runPipeline } from "../src/pipeline/run.ts";
import { readAttempts, readPipelineState, writePipelineState } from "../src/pipeline/state.ts";
import type { PipelineState } from "../src/pipeline/state.ts";
import type { FetchLike, HttpResponse } from "../src/providers/http.ts";
import { CostLimitError, TransientCallError } from "../src/providers/http.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { createNexusProvider } from "../src/providers/nexus.ts";
import { createApiTeacherChannel } from "../src/providers/teacher.ts";
import type { TeacherChannel } from "../src/providers/teacher.ts";
import { computeCost, estimateTokens } from "../src/providers/cost.ts";
import { estimateCallCostUsd } from "../src/providers/tracker.ts";
import type { CompleteRequest, CompleteResponse, ModelProvider } from "../src/providers/types.ts";

let tmpDir: string;
let stdout: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-m7fixes-"));
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const CREDS = { fireworksApiKey: "fw_test_key", anthropicApiKey: "sk-ant-test" };
const RECIPE_TEXT = "# Recipe\n\n1. Type every parameter.\n";

const MATH_JS = `export function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
`;
const MATH_TS = `export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
`;
const OTHER_JS = `export function twice(x) {
  return x * 2;
}
`;
const OTHER_TS = `export function twice(x: number): number {
  return x * 2;
}
`;

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

function seedRepo(files: Record<string, string>, planFiles: string[]): string {
  const repo = path.join(tmpDir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  write(repo, "package.json", JSON.stringify({ name: "seed", type: "module" }));
  for (const [rel, content] of Object.entries(files)) write(repo, rel, content);
  setupTsconfig(repo);
  ensureGitExclude(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
  const mainSha = git(repo, ["rev-parse", "HEAD"]).trim();
  const branch = "lithify/20261219-000000";
  git(repo, ["checkout", "-q", "-b", branch]);
  write(repo, ".lithify/recipe.v1.md", RECIPE_TEXT);
  write(repo, ".lithify/recipe.md", RECIPE_TEXT);
  const state: PipelineState = {
    version: 1,
    branch,
    baseBranch: "main",
    baseCommit: mainSha,
    startedAt: "2026-12-19T00:00:00.000Z",
    options: { provider: "mock", teacherMode: "api", limit: null },
    setupCommit: "seed",
    recipeDone: true,
    recipeCommit: "seed",
    coveringTargets: {},
    coveringNeedsHuman: {},
    plan: { batches: [{ index: 0, depth: 0, files: planFiles }], excludedByLimit: 0 },
    files: Object.fromEntries(
      planFiles.map((from) => [
        from,
        {
          from,
          target: from.replace(/\.js$/, ".ts"),
          batch: 0,
          status: "pending" as const,
          reasons: [],
          imports: [],
          attempts: 0,
          repairRounds: 0,
        },
      ]),
    ),
    done: false,
  };
  writePipelineState(repo, state);
  return repo;
}

function cfg(overrides: Partial<LithifyConfig> = {}): LithifyConfig {
  return { ...structuredClone(DEFAULT_CONFIG), provider: "mock", ...overrides };
}

function scriptedTeacher(): TeacherChannel {
  const inner = createApiTeacherChannel(createMockProvider(DEFAULT_CONFIG, { respond: () => "no edits" }));
  return { mode: "api", ask: (req) => inner.ask(req) };
}

function response(text: string, extra: Partial<CompleteResponse> = {}): CompleteResponse {
  return {
    text,
    modelUsed: "test-student",
    modelClass: "open",
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 0.001,
    costSource: "config",
    ...extra,
  };
}

function runWith(repo: string, student: ModelProvider, config: LithifyConfig, extra: Record<string, unknown> = {}) {
  return runPipeline(repo, {
    config,
    teacher: scriptedTeacher(),
    student,
    installDeps: false,
    runTests: false,
    onProgress: (message: string) => {
      stdout += `${message}\n`;
    },
    ...extra,
  });
}

// ---- Cost guard: observed usage + safety margin, strict actual spend ------

describe("cost guard: estimates from observed usage, strict for actual spend", () => {
  const tinyReq = (maxTokens = 16_384): CompleteRequest => ({
    role: "student",
    system: "Apply the recipe.",
    messages: [{ role: "user", content: "Migrate this tiny file." }],
    maxTokens,
  });

  it("first-call estimate is a modest default, not maxTokens at the priciest open model", () => {
    const req = tinyReq();
    const estimate = estimateCallCostUsd(DEFAULT_CONFIG, "auto", req);
    // The old estimate priced the full 16k+ maxTokens: ~$0.25 at kimi-k3.
    const kimi = DEFAULT_CONFIG.pricing["kimi-k3"]!;
    const inputTokens = estimateTokens(req.system) + estimateTokens(req.messages[0]!.content);
    const oldEstimate = computeCost(kimi, {
      inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: req.maxTokens,
    })!;
    expect(oldEstimate).toBeGreaterThan(0.2);
    expect(estimate).toBeLessThan(0.08);
    expect(estimate).toBeGreaterThan(0);
  });

  it("after observing usage, the estimate uses observed output × safety margin at the priciest observed model", () => {
    const req = tinyReq();
    const observed = {
      calls: 3,
      maxOutputTokens: 200,
      models: ["deepseek-v4p1-flash-1214-ultrafast", "glm-5p3"],
    };
    const estimate = estimateCallCostUsd(DEFAULT_CONFIG, "auto", req, observed);
    const inputTokens = estimateTokens(req.system) + estimateTokens(req.messages[0]!.content);
    const expected = computeCost(DEFAULT_CONFIG.pricing["glm-5p3"], {
      inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 300, // 200 × 1.5 margin
    })!;
    expect(estimate).toBeCloseTo(expected, 10);
    expect(estimate).toBeLessThan(0.002);
  });

  it("never estimates output above maxTokens, even when observed output was larger", () => {
    const req = tinyReq(128);
    const estimate = estimateCallCostUsd(DEFAULT_CONFIG, "auto", req, {
      calls: 1,
      maxOutputTokens: 10_000,
      models: ["glm-5p3"],
    });
    const inputTokens = estimateTokens(req.system) + estimateTokens(req.messages[0]!.content);
    const expected = computeCost(DEFAULT_CONFIG.pricing["glm-5p3"], {
      inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 128,
    })!;
    expect(estimate).toBeCloseTo(expected, 10);
  });

  it("records observed usage from settled calls and uses it for the next reservation", async () => {
    const config = cfg();
    let reservations: number[] = [];
    const fetchImpl: FetchLike = async () =>
      ({
        status: 200,
        headers: {},
        text: JSON.stringify({
          model: "deepseek-v4p1-flash-1214-ultrafast",
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 0 } },
        }),
      }) as HttpResponse;
    const provider = createNexusProvider(config, CREDS, { fetchImpl });
    await provider.complete(tinyReq());
    const observed = provider.tracker.observedFor("auto");
    expect(observed).toEqual({
      calls: 1,
      maxOutputTokens: 200,
      models: ["deepseek-v4p1-flash-1214-ultrafast"],
    });
    // Estimate with that observation is small (hundreds of tokens, not 16k).
    reservations.push(
      estimateCallCostUsd(config, "auto", tinyReq(), observed),
    );
    expect(reservations[0]!).toBeLessThan(0.002);
  });

  it("keeps the cap strict for actual spend: a call that overshoots its estimate still counts in full", async () => {
    const config = cfg({ maxCostUsd: 0.005 });
    config.pricing["auto"] = { inputPerMillion: 1, outputPerMillion: 1 };
    let requests = 0;
    const fetchImpl: FetchLike = async () => {
      requests += 1;
      return {
        status: 200,
        headers: {},
        text: JSON.stringify({
          model: "deepseek-v4p1-flash-1214-ultrafast",
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          // Actual cost larger than the reservation and over the cap.
          usage: { prompt_tokens: 1000, completion_tokens: 200, cost: 0.02 },
        }),
      };
    };
    const provider = createNexusProvider(config, CREDS, { fetchImpl });
    await provider.complete(tinyReq());
    expect(provider.tracker.spentUsd).toBeCloseTo(0.02, 10);
    await expect(provider.complete(tinyReq())).rejects.toBeInstanceOf(CostLimitError);
    expect(requests).toBe(1);
  });
});

// ---- Stopping: say why at once, cancel/name calls, per-file lines, waiting -

describe("stopping and per-file progress", () => {
  it("prints a line per finished file", async () => {
    const repo = seedRepo({ "src/lib/math.js": MATH_JS }, ["src/lib/math.js"]);
    const student: ModelProvider = {
      name: "test",
      async complete() {
        return response(MATH_TS);
      },
    };
    await runWith(repo, student, cfg());
    expect(stdout).toContain(
      "Done src/lib/math.js -> src/lib/math.ts: passed (first try, test-student, $0.0010)",
    );
  });

  it("on a cost-limit stop: says why at once and cancels the in-flight call by name", async () => {
    const repo = seedRepo(
      { "src/lib/a.js": MATH_JS, "src/lib/b.js": OTHER_JS },
      ["src/lib/a.js", "src/lib/b.js"],
    );
    let cancelled = false;
    const student: ModelProvider = {
      name: "test",
      async complete(req: CompleteRequest) {
        if (req.files?.[0]?.endsWith("a.ts")) {
          throw new CostLimitError("spent $2.00 has reached maxCostUsd ($2).");
        }
        return new Promise<CompleteResponse>((_, reject) => {
          const onAbort = () => {
            cancelled = true;
            reject(new TransientCallError("Model call was cancelled.", "cancelled"));
          };
          if (req.signal?.aborted === true) onAbort();
          else req.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };
    await expect(runWith(repo, student, cfg({ concurrency: 2 }))).rejects.toThrow(/maxCostUsd/);
    expect(stdout).toContain("Stopping: spent $2.00 has reached maxCostUsd ($2).");
    expect(stdout).toContain("Cancelling 1 in-flight call(s): src/lib/b.ts");
    expect(cancelled).toBe(true);
    // Both files stay pending: nothing was written or marked failed.
    const state = readPipelineState(repo)!;
    expect(state.files["src/lib/a.js"]!.status).toBe("pending");
    expect(state.files["src/lib/b.js"]!.status).toBe("pending");
  });

  it("prints a waiting line every wait interval while a stopping run waits for an in-flight call", async () => {
    const repo = seedRepo(
      { "src/lib/a.js": MATH_JS, "src/lib/b.js": OTHER_JS },
      ["src/lib/a.js", "src/lib/b.js"],
    );
    const student: ModelProvider = {
      name: "test",
      async complete(req: CompleteRequest) {
        if (req.files?.[0]?.endsWith("a.ts")) {
          throw new CostLimitError("spent $2.00 has reached maxCostUsd ($2).");
        }
        // Ignores the abort signal: only the hard per-attempt deadline ends it.
        return new Promise<CompleteResponse>(() => {});
      },
    };
    await expect(
      runWith(repo, student, cfg({ concurrency: 2, timeoutMs: 90 }), { stopWaitLogMs: 20 }),
    ).rejects.toThrow(/maxCostUsd/);
    expect(stdout).toContain("Stopping: spent $2.00 has reached maxCostUsd ($2).");
    expect(stdout).toContain("Cancelling 1 in-flight call(s): src/lib/b.ts");
    expect(stdout).toMatch(/Waiting for 1 in-flight call\(s\): src\/lib\/b\.ts/);
  });
});

// ---- Timeout / network error leaves a file pending; hard deadline ---------

describe("timeouts and network errors leave a file pending", () => {
  it("enforces a hard per-attempt deadline even when the provider ignores the abort signal", async () => {
    const repo = seedRepo({ "src/lib/math.js": MATH_JS }, ["src/lib/math.js"]);
    const student: ModelProvider = {
      name: "test",
      async complete() {
        return new Promise<CompleteResponse>(() => {});
      },
    };
    const started = Date.now();
    const result = await runWith(repo, student, cfg({ timeoutMs: 60 }));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.pending.map((r) => r.from)).toEqual(["src/lib/math.js"]);
    expect(result.failed).toEqual([]);
    expect(result.needsHuman).toEqual([]);
    const rec = readPipelineState(repo)!.files["src/lib/math.js"]!;
    expect(rec.status).toBe("pending");
    expect(rec.attempts).toBe(0); // a fresh attempt on resume can still be first-try
    const attempt = readAttempts(repo).find((a) => a.role === "student")!;
    expect(attempt.result).toBe("error");
    expect(attempt.reasons[0]).toContain("timeout:");
    expect(stdout).toContain("Pending src/lib/math.js");
  });

  it("a network error leaves the file pending, not failed", async () => {
    const repo = seedRepo({ "src/lib/math.js": MATH_JS }, ["src/lib/math.js"]);
    const student: ModelProvider = {
      name: "test",
      async complete() {
        throw new TransientCallError("fetch failed: ECONNRESET", "network");
      },
    };
    const result = await runWith(repo, student, cfg());
    expect(result.pending.map((r) => r.from)).toEqual(["src/lib/math.js"]);
    expect(result.failed).toEqual([]);
    const rec = readPipelineState(repo)!.files["src/lib/math.js"]!;
    expect(rec.status).toBe("pending");
    expect(rec.attempts).toBe(0);
    const attempt = readAttempts(repo).find((a) => a.role === "student")!;
    expect(attempt.reasons[0]).toContain("transient:");
  });

  it("a resumed pending file is attempted fresh (first-try)", async () => {
    const repo = seedRepo({ "src/lib/math.js": MATH_JS }, ["src/lib/math.js"]);
    const failing: ModelProvider = {
      name: "test",
      async complete() {
        throw new TransientCallError("fetch failed", "network");
      },
    };
    await runWith(repo, failing, cfg());
    const working: ModelProvider = {
      name: "test",
      async complete() {
        return response(MATH_TS);
      },
    };
    const result = await runWith(repo, working, cfg());
    expect(result.passed.map((r) => r.from)).toEqual(["src/lib/math.js"]);
    expect(result.passed[0]!.firstTry).toBe(true);
  });
});

// ---- Check config uses at least ES2022 without editing the repo config ----

describe("check config uses at least ES2022 without editing the repo's own config", () => {
  it("upgrades target and explicit lib below ES2022 in the check config only", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x" }));
    const original = JSON.stringify({
      compilerOptions: { target: "ES6", lib: ["ES2019", "DOM"], module: "system" },
    });
    write(tmpDir, "jsconfig.json", original);
    setupTsconfig(tmpDir);
    const check = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".lithify", "tsconfig.check.json"), "utf8"),
    );
    expect(check.compilerOptions.target).toBe("ES2022");
    expect(check.compilerOptions.lib).toEqual(["ES2022", "DOM"]);
    expect(fs.readFileSync(path.join(tmpDir, "jsconfig.json"), "utf8")).toBe(original);
  });

  it("keeps a newer target and lib as they are", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x" }));
    const original = JSON.stringify({ compilerOptions: { target: "ES2024", lib: ["ES2024", "DOM"] } });
    write(tmpDir, "tsconfig.json", original);
    setupTsconfig(tmpDir);
    const check = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".lithify", "tsconfig.check.json"), "utf8"),
    );
    expect(check.compilerOptions.target).toBeUndefined();
    expect(check.compilerOptions.lib).toBeUndefined();
    expect(fs.readFileSync(path.join(tmpDir, "tsconfig.json"), "utf8")).toBe(original);
  });

  it("sets ES2022 when the existing config has no target", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x" }));
    write(tmpDir, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }));
    setupTsconfig(tmpDir);
    const check = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".lithify", "tsconfig.check.json"), "utf8"),
    );
    expect(check.compilerOptions.target).toBe("ES2022");
  });
});

// ---- `as never` is detected and reported as a type workaround -------------

describe("as never is detected and reported as a type workaround", () => {
  it("finds `as never` and `<never>` assertions with the AST, not in strings or comments", () => {
    const source = [
      "const a = str[i] as never;",
      "const b = <never>version;",
      "// x as never in a comment",
      'const c = "as never in a string";',
      "const d = value as unknown;",
      "const e = value as never;",
    ].join("\n");
    const workarounds = findTypeWorkarounds("a.ts", source);
    expect(workarounds.map((w) => w.line)).toEqual([1, 2, 6]);
    expect(workarounds[0]).toMatchObject({ kind: "as-never", text: "str[i] as never" });
    expect(workarounds.every((w) => w.kind === "as-never")).toBe(true);
  });

  it("is not an escape hatch: the file still passes the checker, and the workaround is reported", () => {
    write(tmpDir, "package.json", JSON.stringify({ name: "x", type: "module" }));
    write(
      tmpDir,
      "src/a.ts",
      "const str = ['1'];\nexport const n: number = str[0] as never;\n",
    );
    setupTsconfig(tmpDir);
    const result = checkFile(tmpDir, "src/a.ts");
    expect(result.ok).toBe(true);
    expect(result.escapeHatchCount).toBe(0);
    expect(result.typeWorkaroundCount).toBe(1);
    expect(result.typeWorkarounds[0]).toMatchObject({ kind: "as-never", line: 2 });
    // Escape hatches are unchanged: `as any` still fails.
    expect(findEscapeHatches("a.ts", "const x = y as any;").map((h) => h.kind)).toEqual(["as-any"]);
  });
});
