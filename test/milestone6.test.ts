import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { npmInvocation, quoteForCmd } from "../src/check/deps.ts";
import { ensureGitExclude } from "../src/check/gitExclude.ts";
import { parseTestSummary, withParsedCounts } from "../src/check/testRunner.ts";
import { setupTsconfig } from "../src/check/tsconfig.ts";
import { main } from "../src/cli.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { PipelineStopped, runPipeline } from "../src/pipeline/run.ts";
import { readAttempts, readPipelineState } from "../src/pipeline/state.ts";
import {
  formatLocalTime,
  parseUsageLimit,
  postJson,
  UsageLimitError,
  usageLimitMessage,
} from "../src/providers/http.ts";
import type { FetchLike, HttpResponse } from "../src/providers/http.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { classifyModel } from "../src/providers/models.ts";
import { createApiTeacherChannel } from "../src/providers/teacher.ts";
import type { TeacherChannel, TeacherRequest } from "../src/providers/teacher.ts";
import { parseRuleProposals } from "../src/providers/teacherResponse.ts";
import type { CompleteRequest, CompleteResponse, ModelProvider } from "../src/providers/types.ts";
import { currentRecipe, learnRules, readRuleDecisions } from "../src/recipe/learn.ts";

const FIXTURE = path.resolve("fixtures/demo-js");

let tmpDir: string;
let stdout: string;
let stderr: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-m6-"));
  stdout = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---- Fixture repo + scripted models ---------------------------------------

const STATS_JS = `import { average } from "./math.js";

export function spread(values) {
  if (values.length === 0) return 0;
  return Math.max(...values) - Math.min(...values);
}

export function mean(values) {
  return average(values);
}
`;

function gitRepo(): string {
  const repo = path.join(tmpDir, "repo");
  fs.cpSync(FIXTURE, repo, { recursive: true });
  for (const dir of ["api", "components", "hooks", "legacy", "pages"]) {
    fs.rmSync(path.join(repo, "src", dir), { recursive: true, force: true });
  }
  fs.rmSync(path.join(repo, "src", "lib", "events.js"));
  fs.rmSync(path.join(repo, "src", "index.js"));
  fs.writeFileSync(path.join(repo, "src", "lib", "stats.js"), STATS_JS);
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
  return repo;
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

const read = (repo: string, rel: string): string => fs.readFileSync(path.join(repo, ...rel.split("/")), "utf8");
const exists = (repo: string, rel: string): boolean => fs.existsSync(path.join(repo, ...rel.split("/")));

const FORMAT_TS = `const CURRENCY_SYMBOLS: Record<string, string> = {
  usd: "$",
  eur: "€",
};

export function formatCurrency(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] ?? currency.toUpperCase();
  return \`\${symbol}\${amount.toFixed(2)}\`;
}

export function formatDate(date: string | Date): string {
  const d = typeof date === "string" ? new Date(date) : date;
  return d.toISOString().slice(0, 10);
}

export function parseConfig(raw: string): unknown {
  return JSON.parse(raw);
}
`;

const STORAGE_TS = `import { parseConfig } from "./format.js";

const cache: Record<string, unknown> = {};

export function store(key: string, value: unknown): void {
  cache[key] = value;
}

export function load(key: string): unknown {
  return cache[key];
}

export function loadNamespace(namespace: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(cache)) {
    if (key.startsWith(\`\${namespace}:\`)) {
      const shortKey = key.slice(namespace.length + 1);
      out[shortKey] = value;
    }
  }
  return out;
}

export function hydrate(rawJson: string): void {
  const parsed = parseConfig(rawJson) as Record<string, unknown>;
  for (const [key, value] of Object.entries(parsed)) {
    store(key, value);
  }
}
`;

const MATH_TS = `export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function sum(numbers: number[]): number {
  let total = 0;
  for (const n of numbers) total += n;
  return total;
}

export function average(numbers: number[]): number {
  if (numbers.length === 0) return 0;
  return sum(numbers) / numbers.length;
}
`;

const CYCLE_A_TS = `import { labelFor } from "./cycle-b.js";

const SEEN = new Set<string>();

export function trackName(name: string): string {
  if (SEEN.has(name)) return \`\${name} (seen)\`;
  SEEN.add(name);
  return labelFor(name);
}

export function seenCount(): number {
  return SEEN.size;
}
`;

const CYCLE_B_TS = `import { seenCount } from "./cycle-a.js";

const PREFIX = "item";

export function labelFor(name: string): string {
  return \`\${PREFIX}:\${name}#\${seenCount()}\`;
}
`;

const STATS_TS = `import { average } from "./math.js";

export function spread(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.max(...values) - Math.min(...values);
}

export function mean(values: number[]): number {
  return average(values);
}
`;

const GOOD_STUDENT: Record<string, string> = {
  "src/lib/cycle-a.ts": CYCLE_A_TS,
  "src/lib/cycle-b.ts": CYCLE_B_TS,
  "src/lib/math.ts": MATH_TS,
  "src/lib/stats.ts": STATS_TS,
};

const fileBlock = (p: string, content: string): string =>
  `<lithify-file path="${p}">\n${content.trimEnd()}\n</lithify-file>`;

const editBlock = (p: string, search: string, replace: string): string =>
  `<lithify-edit path="${p}">\n<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE\n</lithify-edit>`;

const ruleBlock = (rule: string, file?: string): string =>
  `<lithify-recipe-rule${file !== undefined ? ` file="${file}"` : ""}>${rule}</lithify-recipe-rule>`;

const RECIPE_TEXT = "# Recipe\n\n1. Type every parameter and return value.\n";

function scriptedTeacher(options: {
  covering?: string;
  recipe?: string;
  repair?: (user: string, call: number) => string;
} = {}): { channel: TeacherChannel; requests: TeacherRequest[] } {
  const requests: TeacherRequest[] = [];
  let repairCalls = 0;
  const inner = createApiTeacherChannel(
    createMockProvider(DEFAULT_CONFIG, {
      respond: (req) => {
        const user = req.messages[0]?.content ?? "";
        if (user.includes("Migrate ALL of the following")) {
          return (
            options.covering ??
            [fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/storage.ts", STORAGE_TS)].join("\n")
          );
        }
        if (user.includes("failed Lithify's checks.")) {
          repairCalls += 1;
          return options.repair?.(user, repairCalls) ?? "no edits";
        }
        return options.recipe ?? RECIPE_TEXT;
      },
    }),
  );
  return {
    requests,
    channel: {
      mode: "api",
      async ask(request: TeacherRequest) {
        requests.push(request);
        return inner.ask(request);
      },
    },
  };
}

function student(
  contents: Record<string, string>,
): ModelProvider & { calls: string[]; requests: CompleteRequest[] } {
  const calls: string[] = [];
  const requests: CompleteRequest[] = [];
  return {
    name: "scripted-student",
    calls,
    requests,
    async complete(req: CompleteRequest): Promise<CompleteResponse> {
      const target = req.files?.[0] ?? "?";
      calls.push(target);
      requests.push(req);
      const text = contents[target] ?? "export {};\n";
      return {
        text,
        modelUsed: "deepseek-v4p1-flash-1214-ultrafast",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.0001,
        costSource: "api",
        modelClass: classifyModel("deepseek-v4p1-flash-1214-ultrafast"),
      };
    },
  };
}

function config(overrides: Partial<LithifyConfig> = {}): LithifyConfig {
  return { ...structuredClone(DEFAULT_CONFIG), provider: "mock", ...overrides };
}

const pipelineOptions = (s: ModelProvider, teacher: TeacherChannel, extra: Record<string, unknown> = {}) => ({
  config: config(),
  teacher,
  student: s,
  installDeps: false,
  runTests: false,
  ...extra,
});

const BAD_CYCLE_A = CYCLE_A_TS.replace("return SEEN.size;", 'return "x";');
const BAD_MATH_MISSING = `export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
`;
const BAD_MATH_EDIT = MATH_TS.replace("let total = 0;", 'let total: number = "zero";');

// ==== Fixes A–D ============================================================

describe("B: usage_limit_reached is one short line with the local reset time", () => {
  it("recognises the error code in nested or top-level JSON and reads reset times", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const resetIso = "2026-12-19T02:00:00Z";
    const fromNested = parseUsageLimit(
      429,
      JSON.stringify({ error: { code: "usage_limit_reached", message: "paused", resets_at: resetIso } }),
      {},
      now,
    );
    expect(fromNested?.resetAt?.toISOString()).toBe(new Date(resetIso).toISOString());

    const fromTop = parseUsageLimit(
      400,
      JSON.stringify({ code: "usage_limit_reached", reset_at: "2026-12-19T03:00:00Z" }),
      {},
      now,
    );
    expect(fromTop?.resetAt?.toISOString()).toBe(new Date("2026-12-19T03:00:00Z").toISOString());

    // Headers too (Retry-After seconds).
    const fromHeader = parseUsageLimit(
      429,
      JSON.stringify({ error: { code: "usage_limit_reached" } }),
      { "retry-after": "3600" },
      now,
    );
    expect(fromHeader?.resetAt?.toISOString()).toBe(new Date("2026-12-18T13:00:00Z").toISOString());

    // A plain 400 with another code is not a usage limit.
    expect(parseUsageLimit(400, JSON.stringify({ error: { code: "invalid_request" } }), {}, now)).toBeUndefined();
  });

  it("postJson throws UsageLimitError with one short line, no raw JSON, no retry", async () => {
    const reset = "2026-12-19T02:00:00Z";
    const body = JSON.stringify({
      error: { code: "usage_limit_reached", message: "paused", resets_at: reset },
    });
    const requests: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      requests.push(url);
      return { status: 429, headers: {}, text: body };
    };
    const error = await postJson("https://example.test/v1/chat", {}, {}, {
      fetchImpl,
      retry: { maxRetries: 3, backoffMs: 1 },
      sleep: async () => {},
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(UsageLimitError);
    const message = (error as UsageLimitError).message;
    expect(requests).toHaveLength(1);
    expect(message).toBe(`Nexus usage limit reached; resets at ${formatLocalTime(new Date(reset))}.`);
    expect(message).not.toContain("{");
    expect(message).not.toContain("usage_limit_reached");
    expect(message.split("\n")).toHaveLength(1);
    expect((error as UsageLimitError).resetAt?.toISOString()).toBe(new Date(reset).toISOString());
    expect(usageLimitMessage(undefined)).toBe("Nexus usage limit reached; reset time not given.");
  });

  it("a student usage limit stops the pipeline with the short line", async () => {
    const repo = gitRepo();
    const reset = new Date("2026-12-19T02:00:00Z");
    const teacher = scriptedTeacher();
    const failingStudent: ModelProvider = {
      name: "limited",
      async complete() {
        throw new UsageLimitError(usageLimitMessage(reset), reset);
      },
    };
    const error = await runPipeline(repo, pipelineOptions(failingStudent, teacher.channel)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PipelineStopped);
    expect((error as PipelineStopped).reason).toBe("usage-limit");
    expect((error as PipelineStopped).message).toBe(
      `Nexus usage limit reached; resets at ${formatLocalTime(reset)}.`,
    );
    expect(readPipelineState(repo)!.stopped).toContain("Nexus usage limit reached");
  });
});

describe("C: real test counts, including mocha's dot reporter with colours", () => {
  it("parses mocha dot reporter output with ANSI colours", () => {
    const dot = [
      "\u001b[0m  \u001b[32m·\u001b[0m\u001b[32m·\u001b[0m\u001b[32m·\u001b[0m",
      "",
      "  \u001b[92m \u001b[0m\u001b[32m323 passing\u001b[0m (702ms)",
      "",
      "  \u001b[31m2 failing\u001b[0m",
      "",
    ].join("\n");
    expect(parseTestSummary(dot)).toEqual({ passed: 323, failed: 2 });
    // Mocha omits the "failing" line when everything passes.
    const clean = "\n  \u001b[92m \u001b[0m\u001b[32m12 passing\u001b[0m (34ms)\n";
    expect(parseTestSummary(clean)).toEqual({ passed: 12, failed: 0 });
    // vitest / jest still parse.
    expect(parseTestSummary(" Tests  10 passed | 2 failed (12)\n")).toEqual({ passed: 10, failed: 2 });
    expect(parseTestSummary("Tests:       2 failed, 10 passed, 12 total\n")).toEqual({ passed: 10, failed: 2 });
  });

  it("fills unknown counts in a stored result from its output tail", () => {
    const stored = {
      command: "mocha",
      ok: true,
      exitCode: 0,
      passed: null,
      failed: null,
      outputTail: "\n  \u001b[92m \u001b[0m\u001b[32m7 passing\u001b[0m (3ms)\n",
    };
    expect(withParsedCounts(stored)).toMatchObject({ passed: 7, failed: 0 });
  });
});

describe("D: no unescaped arguments through a shell (DEP0190)", () => {
  it("runs npm through node + npm-cli.js without a shell", () => {
    const fake = path.join(tmpDir, "npm-cli.js");
    fs.writeFileSync(fake, "// fake\n");
    const inv = npmInvocation(["install", "--save-dev", "@types/node"], { npm_execpath: fake }, "win32");
    expect(inv.command).toBe(process.execPath);
    expect(inv.args).toEqual([fake, "install", "--save-dev", "@types/node"]);
    expect("shell" in inv).toBe(false);
  });

  it("falls back on Windows to one pre-quoted command string via cmd.exe, never shell:true", () => {
    const inv = npmInvocation(
      ["install", "a b", 'x"y'],
      { npm_execpath: path.join(tmpDir, "missing.js"), ComSpec: "C:\\cmd.exe" },
      "win32",
      path.join(tmpDir, "fake-node", "node.exe"),
    );
    expect(inv.command).toBe("C:\\cmd.exe");
    expect(inv.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(inv.args).toHaveLength(4); // ONE command string, no separate arguments
    expect(inv.args[3]).toBe(`npm.cmd install "a b" "x\\"y"`);
    expect(quoteForCmd("typescript@5.7.2")).toBe("typescript@5.7.2");
    expect(quoteForCmd("a b")).toBe('"a b"');
  });
});

// ==== Repair loop ==========================================================

describe("repair loop: grouped request, edits or whole file, checks, learning", () => {
  it("sends all failed files in ONE request (student version + errors + original), repairs both, learns only valid rules, later batch uses newest recipe", async () => {
    const repo = gitRepo();
    const s = student({ ...GOOD_STUDENT, "src/lib/cycle-a.ts": BAD_CYCLE_A, "src/lib/math.ts": BAD_MATH_MISSING });
    const t = scriptedTeacher({
      repair: () =>
        [
          editBlock("src/lib/cycle-a.ts", '  return "x";', "  return SEEN.size;"),
          fileBlock("src/lib/math.ts", MATH_TS),
          ruleBlock("Use explicit return types on exported functions.", "src/lib/cycle-a.ts"),
          ruleBlock("Add a runtime guard for null values.", "src/lib/cycle-a.ts"),
          ruleBlock("Type every parameter and return value.", "src/lib/cycle-a.ts"),
        ].join("\n"),
    });
    const result = await runPipeline(repo, pipelineOptions(s, t.channel));

    // ONE grouped request with both failed files.
    const repairs = t.requests.filter((r) => r.kind === "batch-repair");
    expect(repairs).toHaveLength(1);
    const repair = repairs[0]!;
    expect(repair.files).toEqual(["src/lib/cycle-a.ts", "src/lib/math.ts"]);
    expect(repair.user).toContain("2 migrated file(s) failed Lithify's checks.");
    expect(repair.user).toContain("## src/lib/cycle-a.ts — FIX WITH EDITS");
    expect(repair.user).toContain("## src/lib/math.ts — WRITE THE WHOLE FILE");
    // exact errors
    expect(repair.user).toContain("TS2322");
    expect(repair.user).toContain("Missing compared with the original");
    // original source of both files
    expect(repair.user).toContain('<target-source file="src/lib/cycle-a.js">');
    expect(repair.user).toContain('<target-source file="src/lib/math.js">');
    // the student's failed version (editable) and why math needs the whole file
    expect(repair.user).toContain('return "x";');
    expect(repair.user).toContain("The student's version is unusable (missing code:");
    // asks for general rules naming the file
    expect(repair.user).toContain("<lithify-recipe-rule file=");

    // First-try, repaired and needs-human kept separate in saved state.
    const state = result.state;
    expect(state.files["src/lib/cycle-b.js"]!.status).toBe("passed");
    expect(state.files["src/lib/stats.js"]!.status).toBe("passed");
    expect(state.files["src/lib/cycle-a.js"]!.status).toBe("repaired");
    expect(state.files["src/lib/math.js"]!.status).toBe("repaired");
    expect(result.passed.map((r) => r.from).sort()).toEqual(["src/lib/cycle-b.js", "src/lib/stats.js"]);
    expect(result.repaired.map((r) => r.from).sort()).toEqual(["src/lib/cycle-a.js", "src/lib/math.js"]);
    expect(result.needsHuman).toEqual([]);
    expect(read(repo, "src/lib/cycle-a.ts")).toBe(CYCLE_A_TS);
    expect(read(repo, "src/lib/math.ts")).toBe(MATH_TS);
    expect(exists(repo, "src/lib/math.js")).toBe(false);

    // Recipe v2 records the rule and which file taught it; conflict and
    // duplicate were not added.
    const recipe = currentRecipe(repo);
    expect(recipe.version).toBe(2);
    expect(exists(repo, ".lithify/recipe.v2.md")).toBe(true);
    expect(recipe.text).toContain("Use explicit return types on exported functions.");
    expect(recipe.text).toContain("_(learned from src/lib/cycle-a.ts; recipe v2)_");
    expect(recipe.text).not.toContain("Add a runtime guard for null values.");
    const decisions = readRuleDecisions(repo);
    expect(decisions.map((d) => d.outcome)).toEqual(["added", "conflict", "duplicate"]);
    expect(decisions[0]!.taughtBy).toEqual(["src/lib/cycle-a.ts"]);

    // Later batch (stats) uses the newest recipe and records its version.
    const statsReq = s.requests.find((r) => r.files?.[0] === "src/lib/stats.ts")!;
    expect(statsReq.messages[0]!.content).toContain("Use explicit return types on exported functions.");
    const attempts = readAttempts(repo);
    const statsAttempt = attempts.find((a) => a.role === "student" && a.target === "src/lib/stats.ts")!;
    expect(statsAttempt.recipeVersion).toBe(2);
    expect(attempts.find((a) => a.role === "student" && a.target === "src/lib/cycle-a.ts")!.recipeVersion).toBe(1);
    const teacherAttempts = attempts.filter((a) => a.role === "teacher");
    expect(teacherAttempts).toHaveLength(2);
    for (const a of teacherAttempts) {
      expect(a).toMatchObject({ result: "repaired", round: 1, groupSize: 2, recipeVersion: 1 });
    }
    expect(teacherAttempts.find((a) => a.target === "src/lib/cycle-a.ts")!.mode).toBe("edit");
    expect(teacherAttempts.find((a) => a.target === "src/lib/math.ts")!.mode).toBe("whole-file");
    expect(state.finalProjectCheck).toEqual({ ok: true, errorCount: 0, filesWithErrors: [] });
  });

  it("caps repairs at 2 rounds → needs-human, original JS restored, reason reported, rule not learned", async () => {
    const repo = gitRepo();
    const original = fs.readFileSync(path.join(repo, "src/lib/cycle-a.js"));
    const s = student({ ...GOOD_STUDENT, "src/lib/cycle-a.ts": BAD_CYCLE_A });
    const t = scriptedTeacher({
      repair: () => ruleBlock("Always annotate callback parameters.", "src/lib/cycle-a.ts") + "\nI could not fix it.",
    });
    const result = await runPipeline(repo, pipelineOptions(s, t.channel));

    const repairs = t.requests.filter((r) => r.kind === "batch-repair");
    expect(repairs).toHaveLength(2);
    expect(repairs.every((r) => r.files!.length === 1 && r.files![0] === "src/lib/cycle-a.ts")).toBe(true);
    expect(repairs[1]!.user).toContain("The reply had no <lithify-edit");

    expect(result.needsHuman.map((r) => r.from)).toEqual(["src/lib/cycle-a.js"]);
    expect(result.repaired).toEqual([]);
    expect(result.state.files["src/lib/cycle-a.js"]!.status).toBe("needs-human");
    expect(result.state.files["src/lib/cycle-a.js"]!.reasons[0]).toContain("repairs exhausted after 2 rounds");
    expect(result.state.files["src/lib/cycle-a.js"]!.reasons.join("\n")).toContain("TS2322");
    expect(exists(repo, "src/lib/cycle-a.ts")).toBe(false);
    expect(fs.readFileSync(path.join(repo, "src/lib/cycle-a.js")).equals(original)).toBe(true);

    // No repair from those replies passed, so the rule was not learned.
    expect(currentRecipe(repo).version).toBe(1);
    expect(exists(repo, ".lithify/recipe.v2.md")).toBe(false);
    expect(readRuleDecisions(repo).every((d) => d.outcome === "unverified")).toBe(true);

    const teacherAttempts = readAttempts(repo).filter((a) => a.role === "teacher");
    expect(teacherAttempts.map((a) => [a.round, a.result, a.groupSize])).toEqual([
      [1, "failed", 1],
      [2, "needs-human", 1],
    ]);
  });

  it("stopping mid-repair and resuming repeats no finished work; round 2 uses the recipe learned in round 1", async () => {
    const repo = gitRepo();
    const s1 = student({
      ...GOOD_STUDENT,
      "src/lib/cycle-a.ts": BAD_CYCLE_A,
      "src/lib/math.ts": BAD_MATH_EDIT,
    });
    let repairCall = 0;
    const base = scriptedTeacher({
      repair: () => {
        repairCall += 1;
        if (repairCall === 1) {
          // Fix cycle-a, propose a rule, leave math for the next round.
          return [
            editBlock("src/lib/cycle-a.ts", '  return "x";', "  return SEEN.size;"),
            ruleBlock("Prefer explicit return types on exported functions.", "src/lib/cycle-a.ts"),
          ].join("\n");
        }
        // Round 2 (math only) hits the usage limit.
        throw new UsageLimitError(usageLimitMessage(new Date("2026-12-19T02:00:00Z")));
      },
    });
    const error = await runPipeline(repo, pipelineOptions(s1, base.channel)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PipelineStopped);

    const paused = readPipelineState(repo)!;
    expect(paused.done).toBe(false);
    expect(paused.files["src/lib/cycle-a.js"]!.status).toBe("repaired");
    expect(paused.files["src/lib/math.js"]!.status).toBe("failed");
    expect(paused.files["src/lib/math.js"]!.repairRounds).toBe(1);
    expect(currentRecipe(repo).version).toBe(2);

    const s2 = student(GOOD_STUDENT);
    const t2 = scriptedTeacher({
      repair: () => editBlock("src/lib/math.ts", 'let total: number = "zero";', "let total = 0;"),
    });
    const resumed = await runPipeline(repo, pipelineOptions(s2, t2.channel));
    expect(s2.calls).toEqual(["src/lib/stats.ts"]); // finished files not repeated
    const repairs2 = t2.requests.filter((r) => r.kind === "batch-repair");
    expect(repairs2).toHaveLength(1);
    expect(repairs2[0]!.files).toEqual(["src/lib/math.ts"]);
    expect(resumed.state.files["src/lib/math.js"]!.status).toBe("repaired");
    expect(resumed.state.files["src/lib/math.js"]!.recipeVersion).toBe(2);
    const mathAttempt = readAttempts(repo).find(
      (a) => a.role === "teacher" && a.target === "src/lib/math.ts" && a.round === 2,
    )!;
    expect(mathAttempt).toMatchObject({ round: 2, result: "repaired", recipeVersion: 2, mode: "edit" });
    expect(resumed.state.done).toBe(true);
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("learnRules: dedupe, types-only conflicts, attribution, budget, and new recipe version", () => {
    const root = path.join(tmpDir, "learn");
    fs.mkdirSync(path.join(root, ".lithify"), { recursive: true });
    const v1 = "# Recipe\n\n1. Type every parameter and return value.\n2. Use `unknown`, never `any`, for JSON.\n";
    fs.writeFileSync(path.join(root, ".lithify", "recipe.v1.md"), v1);
    fs.writeFileSync(path.join(root, ".lithify", "recipe.md"), v1);
    const configForLearn = { recipeTokenBudget: 2000 };
    const result = learnRules(
      root,
      [
        { rule: "Type every parameter and return value." },
        { rule: "Type every parameter and return value!" },
        { rule: "Use `unknown`, never `any`, for JSON." },
        { rule: "Add a runtime guard for null values." },
        { rule: "Use `any` for dynamic JSON." },
        { rule: "Always annotate callback parameters.", file: "src/b.ts" },
        { rule: "Always annotate callback parameters." },
        { rule: "Always annotate callback parameters." },
        { rule: "Name exported functions clearly.", file: "src/a.js" }, // same module as src/a.ts
      ],
      ["src/a.ts"],
      configForLearn,
    );
    expect(result.newVersion).toBe(2);
    expect(result.decisions.map((d) => d.outcome)).toEqual([
      "duplicate",
      "duplicate",
      "duplicate",
      "conflict",
      "conflict",
      "unverified",
      "added",
      "duplicate",
      "added",
    ]);
    expect(result.decisions.find((d) => d.outcome === "added")!.taughtBy).toEqual(["src/a.ts"]);
    expect(fs.readFileSync(path.join(root, ".lithify", "recipe.v1.md"), "utf8")).toBe(v1);
    const v2 = fs.readFileSync(path.join(root, ".lithify", "recipe.md"), "utf8");
    expect(fs.readFileSync(path.join(root, ".lithify", "recipe.v2.md"), "utf8")).toBe(v2);
    expect(v2).toContain("Always annotate callback parameters. _(learned from src/a.ts; recipe v2)_");
    expect(v2).toContain("Name exported functions clearly. _(learned from src/a.ts; recipe v2)_");
    expect(v2).not.toContain("runtime guard");
    expect(v2).not.toContain("Use `any`");
    expect(readRuleDecisions(root)).toHaveLength(9);

    // A rule is never added when no repair from the reply passed.
    const none = learnRules(root, [{ rule: "Always use readonly arrays." }], [], configForLearn);
    expect(none.newVersion).toBeUndefined();
    expect(none.decisions[0]!.outcome).toBe("unverified");

    // Budget is respected.
    const tight = learnRules(
      root,
      [{ rule: "x ".repeat(1) + "always write very long verbose explanatory sentences for every single helper ".repeat(8) }],
      ["src/a.ts"],
      { recipeTokenBudget: 200 },
    );
    expect(tight.decisions[0]!.outcome).toBe("budget");
    expect(currentRecipe(root).version).toBe(2);
  });

  it("parses rule proposals with the file that taught them", () => {
    const text = [
      ruleBlock("Rule one.", "src/a.ts"),
      ruleBlock("Rule two."),
      '<lithify-recipe-rule file="src/b.ts">Rule three.</lithify-recipe-rule>',
    ].join("\n");
    expect(parseRuleProposals(text)).toEqual([
      { rule: "Rule one.", file: "src/a.ts" },
      { rule: "Rule two." },
      { rule: "Rule three.", file: "src/b.ts" },
    ]);
  });
});

// ==== A, 6, 7, 8: milestone 5 state, continuation, --repair-only ===========

function milestone5StateFile(repo: string, branch: string, mainSha: string): void {
  const state = {
    version: 1,
    branch,
    baseBranch: "main",
    baseCommit: mainSha,
    startedAt: "2026-12-18T12:00:00.000Z",
    options: { provider: "mock", teacherMode: "handoff", limit: 1 },
    setupCommit: "seed",
    testBaseline: {
      command: "mocha",
      ok: true,
      exitCode: 0,
      passed: null,
      failed: null,
      outputTail: "\n  \u001b[92m \u001b[0m\u001b[32m3 passing\u001b[0m (5ms)\n",
      durationMs: 5,
      ranAt: "2026-12-18T12:00:00.000Z",
    },
    recipeDone: true,
    recipeCommit: "seed",
    coveringTargets: {
      "src/lib/format.js": "src/lib/format.ts",
      "src/lib/storage.js": "src/lib/storage.ts",
    },
    coveringNeedsHuman: {},
    plan: {
      batches: [
        {
          index: 0,
          depth: 0,
          files: ["src/lib/cycle-a.js", "src/lib/cycle-b.js"],
          committed: "seed",
        },
      ],
      excludedByLimit: 1,
    },
    files: {
      "src/lib/cycle-a.js": {
        from: "src/lib/cycle-a.js",
        target: "src/lib/cycle-a.ts",
        batch: 0,
        status: "passed",
        reasons: [],
        imports: ["src/lib/cycle-b.js"],
        attempts: 1,
      },
      "src/lib/cycle-b.js": {
        from: "src/lib/cycle-b.js",
        target: "src/lib/cycle-b.ts",
        batch: 0,
        status: "failed",
        reasons: ["src/lib/cycle-b.ts:4:10 TS2322: Type 'string' is not assignable to type 'number'."],
        imports: ["src/lib/cycle-a.js"],
        attempts: 1,
      },
    },
    done: true,
  };
  fs.mkdirSync(path.join(repo, ".lithify"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".lithify", "pipeline.json"), JSON.stringify(state, null, 2) + "\n");
}

function seededMilestone5Repo(): { repo: string; branch: string } {
  const repo = gitRepo();
  const mainSha = git(repo, ["rev-parse", "HEAD"]).trim();
  ensureGitExclude(repo);
  const branch = "lithify/20261218-120000";
  git(repo, ["checkout", "-q", "-b", branch]);
  setupTsconfig(repo);
  fs.mkdirSync(path.join(repo, ".lithify"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".lithify", "recipe.v1.md"), RECIPE_TEXT);
  fs.writeFileSync(path.join(repo, ".lithify", "recipe.md"), RECIPE_TEXT);
  // Covering set + cycle-a already migrated; cycle-b failed and stays JS.
  fs.writeFileSync(path.join(repo, "src", "lib", "format.ts"), FORMAT_TS);
  fs.rmSync(path.join(repo, "src", "lib", "format.js"));
  fs.writeFileSync(path.join(repo, "src", "lib", "storage.ts"), STORAGE_TS);
  fs.rmSync(path.join(repo, "src", "lib", "storage.js"));
  fs.writeFileSync(path.join(repo, "src", "lib", "cycle-a.ts"), CYCLE_A_TS);
  fs.rmSync(path.join(repo, "src", "lib", "cycle-a.js"));
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "milestone 5 seed"]);
  milestone5StateFile(repo, branch, mainSha);
  return { repo, branch };
}

function writePendingResponse(repo: string, body: string): void {
  const pending = JSON.parse(read(repo, ".lithify/teacher/pending.json")) as {
    requestId: string;
    inputHash: string;
    responseFile: string;
  };
  fs.writeFileSync(
    path.join(repo, ...pending.responseFile.split("/")),
    `<!-- lithify-teacher-response\nid: ${pending.requestId}\ninputHash: ${pending.inputHash}\nmodel: claude-opus-5-5\n-->\n${body}\n`,
  );
}

describe("milestone 5 state file, continuing a limited run, --repair-only", () => {
  it("loads a milestone 5 state (new fields defaulted, mocha baseline counts parsed)", () => {
    const { repo, branch } = seededMilestone5Repo();
    const state = readPipelineState(repo)!;
    expect(state.branch).toBe(branch);
    expect(state.activeCommand).toBe("run");
    expect(state.files["src/lib/cycle-a.js"]!.repairRounds).toBe(0);
    expect(state.testBaseline).toMatchObject({ passed: 3, failed: 0 });
    expect(state.done).toBe(true);
  });

  it("run --limit N continues a finished limited run on the same branch/recipe, attempting only new files", async () => {
    const { repo, branch } = seededMilestone5Repo();
    expect(await main(["run", repo, "--limit", "1", "--provider", "mock", "--teacher", "handoff"])).toBe(60);

    // No new recipe request: the only request is a batch-repair for the new file.
    const request1 = read(repo, ".lithify/teacher/request-001.md");
    expect(request1).toContain("(batch-repair)");
    expect(request1).not.toContain("(recipe)");
    const pending = JSON.parse(read(repo, ".lithify/teacher/pending.json")) as { kind: string; files?: string[] };
    expect(pending.kind).toBe("batch-repair");
    expect(pending.files).toEqual(["src/lib/math.ts"]);

    const state = readPipelineState(repo)!;
    expect(state.branch).toBe(branch);
    expect(state.plan!.batches.map((b) => b.files)).toEqual([
      ["src/lib/cycle-a.js", "src/lib/cycle-b.js"],
      ["src/lib/math.js"],
    ]);
    expect(state.plan!.excludedByLimit).toBe(1);
    expect(state.files["src/lib/cycle-a.js"]!.status).toBe("passed"); // untouched
    expect(state.files["src/lib/cycle-b.js"]!.status).toBe("failed"); // not reattempted
    expect(state.files["src/lib/math.js"]!.status).toBe("failed");
    expect(state.files["src/lib/stats.js"]).toBeUndefined();
    expect(currentRecipe(repo).version).toBe(1);
    const attempts = readAttempts(repo);
    expect(attempts.filter((a) => a.role === "student").map((a) => a.target)).toEqual(["src/lib/math.ts"]);
    expect(attempts.find((a) => a.role === "student")!.recipeVersion).toBe(1);

    // Finish the new batch by answering the handoff repair with the whole file.
    writePendingResponse(repo, fileBlock("src/lib/math.ts", MATH_TS));
    stdout = "";
    expect(await main(["resume", repo])).toBe(0);
    const after = readPipelineState(repo)!;
    expect(after.files["src/lib/math.js"]!.status).toBe("repaired");
    expect(after.files["src/lib/math.js"]!.recipeVersion).toBe(1);
    expect(after.files["src/lib/cycle-b.js"]!.status).toBe("failed");
    expect(after.done).toBe(true);
    expect(currentRecipe(repo).version).toBe(1);
    expect(exists(repo, ".lithify/recipe.v2.md")).toBe(false);
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("run with no limit continues with the next new files only", async () => {
    const { repo } = seededMilestone5Repo();
    expect(await main(["run", repo, "--limit", "1", "--provider", "mock", "--teacher", "handoff"])).toBe(60);
    writePendingResponse(repo, fileBlock("src/lib/math.ts", MATH_TS));
    expect(await main(["resume", repo])).toBe(0);

    // Now continue with no limit: only stats.js is left to attempt.
    expect(await main(["run", repo, "--provider", "mock", "--teacher", "handoff"])).toBe(60);
    const pending = JSON.parse(read(repo, ".lithify/teacher/pending.json")) as { kind: string; files?: string[] };
    expect(pending.kind).toBe("batch-repair");
    expect(pending.files).toEqual(["src/lib/stats.ts"]);
    const state = readPipelineState(repo)!;
    expect(state.plan!.excludedByLimit).toBe(0);
    expect(readAttempts(repo).filter((a) => a.role === "student").map((a) => a.target)).toEqual([
      "src/lib/math.ts",
      "src/lib/stats.ts",
    ]);
    expect(read(repo, ".lithify/teacher/request-002.md")).toContain("(batch-repair)");
  });

  it("--repair-only repairs a failed file from an earlier run without student calls", async () => {
    const { repo } = seededMilestone5Repo();
    const studentAttemptsBefore = readAttempts(repo).filter((a) => a.role === "student").length;

    expect(await main(["run", repo, "--repair-only", "--provider", "mock", "--teacher", "handoff"])).toBe(60);
    const pending = JSON.parse(read(repo, ".lithify/teacher/pending.json")) as { kind: string; files?: string[] };
    expect(pending.kind).toBe("batch-repair");
    expect(pending.files).toEqual(["src/lib/cycle-b.ts"]);
    expect(read(repo, ".lithify/teacher/request-001.md")).toContain("WRITE THE WHOLE FILE");

    // The teacher reply fixes the whole file and teaches a rule.
    writePendingResponse(
      repo,
      [fileBlock("src/lib/cycle-b.ts", CYCLE_B_TS), ruleBlock("Name exported functions clearly.", "src/lib/cycle-b.ts")].join(
        "\n",
      ),
    );
    stdout = "";
    expect(await main(["resume", repo])).toBe(0);

    const state = readPipelineState(repo)!;
    expect(state.files["src/lib/cycle-b.js"]!.status).toBe("repaired");
    expect(read(repo, "src/lib/cycle-b.ts")).toBe(CYCLE_B_TS);
    expect(exists(repo, "src/lib/cycle-b.js")).toBe(false);
    expect(state.repairCommits).toHaveLength(1);
    expect(state.done).toBe(true);
    expect(state.activeCommand).toBe("run");
    // No student calls happened during the repair-only pass.
    const attempts = readAttempts(repo);
    expect(attempts.filter((a) => a.role === "student")).toHaveLength(studentAttemptsBefore);
    const repairAttempt = attempts.find((a) => a.role === "teacher")!;
    expect(repairAttempt).toMatchObject({ result: "repaired", mode: "whole-file", round: 1, groupSize: 1 });
    // The passing repair taught a rule → recipe v2 names the file.
    expect(currentRecipe(repo).version).toBe(2);
    expect(currentRecipe(repo).text).toContain("Name exported functions clearly. _(learned from src/lib/cycle-b.ts; recipe v2)_");
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("");
  });
});

// Keep HttpResponse type import used in tests that build fake responses.
const _httpResponseTypeCheck: HttpResponse = { status: 200, headers: {}, text: "" };
void _httpResponseTypeCheck;
