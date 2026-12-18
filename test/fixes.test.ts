import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareRuntime } from "../src/check/runtimeEquivalence.ts";
import { ensureGitExclude } from "../src/check/gitExclude.ts";
import { setupTsconfig } from "../src/check/tsconfig.ts";
import { main } from "../src/cli.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { runPipeline } from "../src/pipeline/run.ts";
import { readAttempts, readPipelineState, writePipelineState } from "../src/pipeline/state.ts";
import type { FileRecord, PipelineState } from "../src/pipeline/state.ts";
import { readCalls } from "../src/providers/call-log.ts";
import type { FetchLike, HttpResponse } from "../src/providers/http.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { createNexusProvider } from "../src/providers/nexus.ts";
import { createApiTeacherChannel, scaledMaxTokens } from "../src/providers/teacher.ts";
import type { TeacherChannel, TeacherRequest } from "../src/providers/teacher.ts";
import type { CompleteRequest } from "../src/providers/types.ts";

let tmpDir: string;
let stdout: string;
let stderr: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-fixes-"));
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

const CREDS = { fireworksApiKey: "fw_test_key", anthropicApiKey: "sk-ant-test" };
const MATH_JS = `export function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function sum(numbers) {
  let total = 0;
  for (const n of numbers) total += n;
  return total;
}

export function average(numbers) {
  if (numbers.length === 0) return 0;
  return sum(numbers) / numbers.length;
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
const RECIPE_TEXT = "# Recipe\n\n1. Type every parameter and return value.\n";

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

const read = (root: string, rel: string): string => fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
const exists = (root: string, rel: string): boolean => fs.existsSync(path.join(root, ...rel.split("/")));

function failedRecord(from: string, target: string, extra: Partial<FileRecord> = {}): FileRecord {
  return {
    from,
    target,
    batch: 0,
    status: "failed",
    reasons: ["old check failed"],
    imports: [],
    attempts: 1,
    repairRounds: 0,
    ...extra,
  };
}

interface SeedOptions {
  files: Record<string, string>;
  stateFiles: Record<string, FileRecord>;
  planFiles: string[];
  recipe?: string;
  coveringTargets?: Record<string, string>;
  teacherMode?: "api" | "handoff";
}

const candidateRel = (target: string): string =>
  `.lithify/candidates/${target.replace(/[\\/]/g, "__")}`;

function seedRepo(options: SeedOptions): { repo: string; branch: string } {
  const repo = path.join(tmpDir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  write(repo, "package.json", JSON.stringify({ name: "seed", type: "module" }));
  for (const [rel, content] of Object.entries(options.files)) write(repo, rel, content);
  setupTsconfig(repo);
  ensureGitExclude(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
  const mainSha = git(repo, ["rev-parse", "HEAD"]).trim();
  const branch = "lithify/20261219-000000";
  git(repo, ["checkout", "-q", "-b", branch]);
  const recipe = options.recipe ?? RECIPE_TEXT;
  write(repo, ".lithify/recipe.v1.md", recipe);
  write(repo, ".lithify/recipe.md", recipe);
  const state: PipelineState = {
    version: 1,
    branch,
    baseBranch: "main",
    baseCommit: mainSha,
    startedAt: "2026-12-19T00:00:00.000Z",
    options: { provider: "mock", teacherMode: options.teacherMode ?? "api", limit: null },
    setupCommit: "seed",
    recipeDone: true,
    recipeCommit: "seed",
    coveringTargets: options.coveringTargets ?? {},
    coveringNeedsHuman: {},
    plan: { batches: [{ index: 0, depth: 0, files: options.planFiles }], excludedByLimit: 0 },
    files: options.stateFiles,
    done: false,
  };
  writePipelineState(repo, state);
  return { repo, branch };
}

function config(overrides: Partial<LithifyConfig> = {}): LithifyConfig {
  return { ...structuredClone(DEFAULT_CONFIG), provider: "mock", ...overrides };
}

function scriptedTeacher(respond: (req: CompleteRequest) => string | undefined): {
  channel: TeacherChannel;
  requests: TeacherRequest[];
} {
  const requests: TeacherRequest[] = [];
  const inner = createApiTeacherChannel(createMockProvider(DEFAULT_CONFIG, { respond }));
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

const fileBlock = (p: string, content: string): string =>
  `<lithify-file path="${p}">\n${content.trimEnd()}\n</lithify-file>`;
const editBlock = (p: string, search: string, replace: string): string =>
  `<lithify-edit path="${p}">\n<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE\n</lithify-edit>`;

const pipelineOptions = (s: ReturnType<typeof createNexusProvider>, teacher: TeacherChannel, cfg: LithifyConfig) => ({
  config: cfg,
  teacher,
  student: s,
  installDeps: false,
  runTests: false,
});

const jsonResponse = (status: number, body: unknown): HttpResponse => ({
  status,
  headers: {},
  text: JSON.stringify(body),
});
const openAiResponse = (
  model: string,
  content: string,
  finishReason: string,
  usage: Record<string, unknown> = {},
): HttpResponse =>
  jsonResponse(200, {
    model,
    choices: [{ message: { role: "assistant", content }, finish_reason: finishReason }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 500,
      prompt_tokens_details: { cached_tokens: 0 },
      ...usage,
    },
  });

// ==== 1. runtime equivalence: formatting is not a change ====================

describe("1. runtime equivalence ignores formatting, catches real regex changes", () => {
  it("normalises arrow parameter parentheses and other formatting-only spellings", () => {
    const identical: Array<[string, string]> = [
      ["export const f = x => x;", "export const f = (x: number): number => x;"],
      ["export const g = (x) => x + 1;", "export const g = (x: number): number => x + 1;"],
      ["export const s = 'a';", 'export const s: string = "a";'],
      ['export const s = "a\\u0062";', 'export const s: string = "ab";'],
      ["export const t = `a`;", 'export const t: string = "a";'],
      ["export const n = 1e3;", "export const n: number = 1000;"],
      ["export const n = 0x10;", "export const n: number = 16;"],
      ["export const n = 1_000;", "export const n: number = 1000;"],
      ["export const a = [1, 2,];", "export const a: number[] = [1, 2];"],
      ["export const o = { x: 1, };", "export const o = { x: 1 };"],
      ["export const a = 1", "export const a: number = 1;"],
    ];
    for (const [original, migrated] of identical) {
      const check = compareRuntime("a.js", original, "a.ts", migrated);
      expect(check.status, `${original} vs ${migrated}: ${check.diff.join(" | ")}`).toBe("runtime identical");
    }
  });

  it("still fails real changes: a dropped regex flag, an altered regex character, changed logic", () => {
    const flagDropped = compareRuntime("a.js", "export const r = /^[a-z]+$/i;\n", "a.ts", "export const r: RegExp = /^[a-z]+$/;\n");
    expect(flagDropped.status).toBe("runtime changed");
    const charAltered = compareRuntime(
      "a.js",
      "export const r = /^['ঀঁংঃ']+$/;\n",
      "a.ts",
      "export const r: RegExp = /^['ঀঁংঃয']+$/;\n",
    );
    expect(charAltered.status).toBe("runtime changed");
    const logic = compareRuntime("a.js", "export function f(x) { return x; }\n", "a.ts", "export function f(x: number): number { return x + 1; }\n");
    expect(logic.status).toBe("runtime changed");
  });
});

// ==== 2. resume rechecks saved candidates before repair =====================

describe("2. resume rechecks saved failed versions before any repair request", () => {
  it("accepts a candidate that now passes as first-try, records the recheck, and replaces a stale pending request", async () => {
    const otherJs = "export function id(x) { return x; }\n";
    const otherBadTs = "export function id(x: number): string { return x; }\n";
    const { repo } = seedRepo({
      files: { "src/lib/math.js": MATH_JS, "src/lib/other.js": otherJs },
      planFiles: ["src/lib/math.js", "src/lib/other.js"],
      teacherMode: "handoff",
      stateFiles: {
        "src/lib/math.js": failedRecord("src/lib/math.js", "src/lib/math.ts", {
          candidateFile: candidateRel("src/lib/math.ts"),
          attempts: 1,
          repairRounds: 0,
        }),
        "src/lib/other.js": failedRecord("src/lib/other.js", "src/lib/other.ts", {
          candidateFile: candidateRel("src/lib/other.ts"),
          attempts: 1,
          repairRounds: 0,
        }),
      },
    });
    write(repo, candidateRel("src/lib/math.ts"), MATH_TS);
    write(repo, candidateRel("src/lib/other.ts"), otherBadTs);
    // The paused handoff had a request for both files; no response was written.
    write(
      repo,
      ".lithify/teacher/pending.json",
      JSON.stringify(
        {
          requestId: "req-oldoldoldold",
          kind: "batch-repair",
          inputHash: "0".repeat(64),
          requestFile: ".lithify/teacher/request-001.md",
          responseFile: ".lithify/teacher/response-001.md",
          files: ["src/lib/math.ts", "src/lib/other.ts"],
        },
        null,
        2,
      ),
    );
    write(repo, ".lithify/teacher/request-001.md", "# old request\n");

    const code = await main(["resume", repo]);
    expect(code).toBe(60); // still needs a teacher for the genuinely failing file
    expect(stdout).toContain("Replaced pending teacher request req-oldoldoldold");

    const state = readPipelineState(repo)!;
    const math = state.files["src/lib/math.js"]!;
    expect(math.status).toBe("passed");
    expect(math.firstTry).toBe(true);
    expect(math.rechecked).toMatchObject({ accepted: true, firstTry: true });
    expect(exists(repo, "src/lib/math.ts")).toBe(true);
    expect(read(repo, "src/lib/math.ts")).toBe(MATH_TS);
    expect(exists(repo, "src/lib/math.js")).toBe(false);

    // The recheck is recorded in the attempt log, with no model call.
    const attempts = readAttempts(repo);
    const recheck = attempts.find((a) => a.role === "recheck" && a.file === "src/lib/math.js")!;
    expect(recheck).toMatchObject({ result: "passed", firstTry: true, rechecked: true, model: null, costUsd: null });
    expect(attempts.filter((a) => a.role === "student")).toHaveLength(0);

    // The still-failing file's request was replaced with a new one that
    // matches the current state and prompt.
    const pending = JSON.parse(read(repo, ".lithify/teacher/pending.json")) as {
      requestId: string;
      requestFile: string;
      files: string[];
    };
    expect(pending.requestId).not.toBe("req-oldoldoldold");
    expect(pending.files).toEqual(["src/lib/other.ts"]);
    expect(pending.requestFile).not.toBe(".lithify/teacher/request-001.md");
    const requestText = read(repo, pending.requestFile);
    expect(requestText).toContain("Type every parameter and return value.");
    expect(requestText).toContain('<target-source file="src/lib/other.js">');
    expect(requestText).toContain("## src/lib/other.ts");
  });

  it("accepts a teacher-origin candidate as repaired, not first-try", async () => {
    const { repo } = seedRepo({
      files: { "src/lib/math.js": MATH_JS },
      planFiles: ["src/lib/math.js"],
      stateFiles: {
        "src/lib/math.js": failedRecord("src/lib/math.js", "src/lib/math.ts", {
          candidateFile: candidateRel("src/lib/math.ts"),
          attempts: 1,
          repairRounds: 1,
        }),
      },
    });
    write(repo, candidateRel("src/lib/math.ts"), MATH_TS);
    expect(await main(["resume", repo])).toBe(0);
    const state = readPipelineState(repo)!;
    expect(state.files["src/lib/math.js"]!.status).toBe("repaired");
    expect(state.files["src/lib/math.js"]!.firstTry).toBe(false);
    expect(state.files["src/lib/math.js"]!.rechecked).toMatchObject({ accepted: true, firstTry: false });
    const recheck = readAttempts(repo).find((a) => a.role === "recheck")!;
    expect(recheck).toMatchObject({ result: "repaired", firstTry: false, rechecked: true });
  });
});

// ==== 3 + 4. cut-off accounting, student allowance, one retry ==============

describe("3/4. cut-off replies are accounted for; students get more reasoning room and one retry", () => {
  it("scaledMaxTokens gives students a larger reasoning allowance than teachers", () => {
    const text = "x".repeat(400); // ~100 tokens
    expect(scaledMaxTokens(text)).toBe(Math.ceil(100 * 1.5) + 8192);
    expect(scaledMaxTokens(text, "student")).toBe(Math.ceil(100 * 1.5) + 16_384);
    expect(scaledMaxTokens(text, "student")).toBeGreaterThan(scaledMaxTokens(text, "teacher"));
  });

  it("a cut-off records real usage/model/cost/latency in calls.jsonl and attempts.jsonl, counts toward maxCostUsd, and retries once with double the limit", async () => {
    const { repo } = seedRepo({
      files: { "src/lib/math.js": MATH_JS },
      planFiles: ["src/lib/math.js"],
      stateFiles: {
        "src/lib/math.js": {
          from: "src/lib/math.js",
          target: "src/lib/math.ts",
          batch: 0,
          status: "pending",
          reasons: [],
          imports: [],
          attempts: 0,
          repairRounds: 0,
        },
      },
    });
    const maxTokensSeen: number[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(init.body) as { max_tokens: number };
      maxTokensSeen.push(body.max_tokens);
      await new Promise((r) => setTimeout(r, 5));
      return openAiResponse("deepseek-v4p1-flash-1214", "export function half(", "length", { cost: 0.001 });
    };
    const cfg = config({ provider: "nexus", maxCostUsd: 100, maxRepairAttempts: 1, concurrency: 1 });
    const student = createNexusProvider(cfg, CREDS, { fetchImpl, lithifyDir: path.join(repo, ".lithify") });
    const teacher = scriptedTeacher(() => "no edits");
    const result = await runPipeline(repo, pipelineOptions(student, teacher.channel, cfg));

    // One retry, with double the limit; the first limit used the student allowance.
    expect(maxTokensSeen).toHaveLength(2);
    expect(maxTokensSeen[0]).toBeGreaterThanOrEqual(16_384);
    expect(maxTokensSeen[1]).toBe(Math.min(64_000, maxTokensSeen[0]! * 2));
    expect(result.needsHuman.map((r) => r.from)).toEqual(["src/lib/math.js"]);

    const calls = readCalls(path.join(repo, ".lithify"));
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toMatchObject({
        role: "student",
        model: "deepseek-v4p1-flash-1214",
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: 0.001,
        costSource: "api",
      });
      expect(call.latencyMs).toBeGreaterThanOrEqual(4);
    }

    const attempts = readAttempts(repo).filter((a) => a.role === "student");
    expect(attempts.map((a) => [a.attempt, a.result])).toEqual([
      [1, "error"],
      [2, "error"],
    ]);
    for (const a of attempts) {
      expect(a).toMatchObject({
        model: "deepseek-v4p1-flash-1214",
        modelClass: "open",
        costUsd: 0.001,
        costSource: "api",
        inputTokens: 1000,
        outputTokens: 500,
      });
      expect(a.latencyMs).toBeGreaterThanOrEqual(4);
    }
    // Both cut-off replies were settled against maxCostUsd.
    expect(student.tracker.spentUsd).toBeCloseTo(0.002, 10);
    expect(student.tracker.reservedUsd).toBe(0);
  });

  it("a successful retry after a cut-off is recorded as a second attempt, not first-try", async () => {
    const { repo } = seedRepo({
      files: { "src/lib/math.js": MATH_JS },
      planFiles: ["src/lib/math.js"],
      stateFiles: {
        "src/lib/math.js": {
          from: "src/lib/math.js",
          target: "src/lib/math.ts",
          batch: 0,
          status: "pending",
          reasons: [],
          imports: [],
          attempts: 0,
          repairRounds: 0,
        },
      },
    });
    let call = 0;
    const maxTokensSeen: number[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(init.body) as { max_tokens: number };
      maxTokensSeen.push(body.max_tokens);
      call += 1;
      if (call === 1) {
        return openAiResponse("deepseek-v4p1-flash-1214", "export function clamp(", "length", { cost: 0.001 });
      }
      return openAiResponse("deepseek-v4p1-flash-1214", MATH_TS, "stop", {
        completion_tokens: 100,
        cost: 0.0002,
      });
    };
    const cfg = config({ provider: "nexus", maxCostUsd: 100, concurrency: 1 });
    const student = createNexusProvider(cfg, CREDS, { fetchImpl, lithifyDir: path.join(repo, ".lithify") });
    const teacher = scriptedTeacher(() => "no edits");
    const result = await runPipeline(repo, pipelineOptions(student, teacher.channel, cfg));

    expect(maxTokensSeen).toHaveLength(2);
    expect(maxTokensSeen[1]).toBe(Math.min(64_000, maxTokensSeen[0]! * 2));
    expect(teacher.requests.filter((r) => r.kind === "batch-repair")).toHaveLength(0);

    const rec = result.state.files["src/lib/math.js"]!;
    expect(rec.status).toBe("passed");
    expect(rec.attempts).toBe(2);
    expect(rec.firstTry).toBe(false);
    expect(result.passed).toEqual([]);
    expect(result.passedOnRetry.map((r) => r.from)).toEqual(["src/lib/math.js"]);
    expect(read(repo, "src/lib/math.ts")).toBe(MATH_TS);

    const attempts = readAttempts(repo).filter((a) => a.role === "student");
    expect(attempts.map((a) => [a.attempt, a.result, a.firstTry])).toEqual([
      [1, "error", undefined],
      [2, "passed", false],
    ]);
    expect(attempts[0]).toMatchObject({ model: "deepseek-v4p1-flash-1214", costUsd: 0.001 });
    expect(readCalls(path.join(repo, ".lithify"))).toHaveLength(2);
  });
});

// ==== 5. repair requests include recipe + migrated import types =============

describe("5. repair requests include the current recipe and types of migrated imports", () => {
  it("shows the recipe and each file's already-migrated imports", async () => {
    const statsJs = `import { average } from "./math.js";

export function mean(values) {
  return average(values);
}
`;
    const statsBadTs = `import { average } from "./math.js";

export function mean(values: number[]): string {
  return average(values);
}
`;
    const recipe = "# Recipe\n\n1. UNIQUE_RECIPE_RULE type every parameter and return value.\n";
    const { repo } = seedRepo({
      files: {
        "src/lib/math.ts": MATH_TS,
        "src/lib/stats.js": statsJs,
      },
      coveringTargets: { "src/lib/math.js": "src/lib/math.ts" },
      planFiles: ["src/lib/stats.js"],
      recipe,
      stateFiles: {
        "src/lib/stats.js": failedRecord("src/lib/stats.js", "src/lib/stats.ts", {
          candidateFile: candidateRel("src/lib/stats.ts"),
          reasons: ["src/lib/stats.ts TS2322: Type 'number' is not assignable to type 'string'."],
        }),
      },
    });
    write(repo, candidateRel("src/lib/stats.ts"), statsBadTs);
    const teacher = scriptedTeacher((req) => {
      const user = req.messages[0]?.content ?? "";
      if (user.includes("failed Lithify's checks.")) {
        return editBlock(
          "src/lib/stats.ts",
          "export function mean(values: number[]): string {",
          "export function mean(values: number[]): number {",
        );
      }
      return "no edits";
    });
    const student = createNexusProvider(config(), CREDS, { fetchImpl: async () => openAiResponse("x", "", "stop") });
    const result = await runPipeline(repo, pipelineOptions(student, teacher.channel, config()));

    const repair = teacher.requests.find((r) => r.kind === "batch-repair")!;
    expect(repair).toBeDefined();
    expect(repair.user).toContain("<recipe>");
    expect(repair.user).toContain("UNIQUE_RECIPE_RULE");
    expect(repair.user).toContain('<migrated-import file="src/lib/math.ts">');
    expect(repair.user).toContain("export function average(numbers: number[]): number");
    expect(repair.user).toContain('<target-source file="src/lib/stats.js">');
    expect(result.state.files["src/lib/stats.js"]!.status).toBe("repaired");
  });
});

// ==== 6. split repair requests: <= 8 files and ~60 KB =======================

describe("6. repair requests are split to at most 8 files and ~60 KB", () => {
  it("splits 10 failed files into requests of at most 8 files", async () => {
    const files: Record<string, string> = {};
    const stateFiles: Record<string, FileRecord> = {};
    const planFiles: string[] = [];
    for (let i = 0; i < 10; i++) {
      const from = `src/lib/f${i}.js`;
      const target = `src/lib/f${i}.ts`;
      files[from] = `export function f${i}(x) {\n  return x + ${i};\n}\n`;
      planFiles.push(from);
      stateFiles[from] = failedRecord(from, target, {
        candidateFile: candidateRel(target),
      });
    }
    const { repo } = seedRepo({ files, planFiles, stateFiles });
    for (let i = 0; i < 10; i++) {
      write(
        repo,
        candidateRel(`src/lib/f${i}.ts`),
        `export function f${i}(x: number): string {\n  return x + ${i};\n}\n`,
      );
    }
    const teacher = scriptedTeacher(() => "no edits");
    const cfg = config({ maxRepairAttempts: 1 });
    const student = createNexusProvider(cfg, CREDS, { fetchImpl: async () => openAiResponse("x", "", "stop") });
    await runPipeline(repo, pipelineOptions(student, teacher.channel, cfg));

    const repairs = teacher.requests.filter((r) => r.kind === "batch-repair");
    expect(repairs.map((r) => r.files!.length)).toEqual([8, 2]);
    const covered = repairs.flatMap((r) => r.files!);
    expect(new Set(covered).size).toBe(10);
  });

  it("splits by size and puts a single larger file in a request of its own", async () => {
    const makeSource = (name: string, lines: number): string => {
      const out: string[] = [];
      for (let i = 0; i < lines; i++) {
        out.push(`export function ${name}_${i}(x) { return x + ${i}; }`);
      }
      return out.join("\n") + "\n";
    };
    const files: Record<string, string> = {
      "src/lib/a.js": makeSource("a", 950), // ~30 KB
      "src/lib/b.js": makeSource("b", 950), // ~30 KB
      "src/lib/huge.js": makeSource("huge", 2200), // ~70 KB
    };
    const stateFiles: Record<string, FileRecord> = {
      "src/lib/a.js": failedRecord("src/lib/a.js", "src/lib/a.ts"),
      "src/lib/b.js": failedRecord("src/lib/b.js", "src/lib/b.ts"),
      "src/lib/huge.js": failedRecord("src/lib/huge.js", "src/lib/huge.ts"),
    };
    const { repo } = seedRepo({ files, planFiles: Object.keys(files), stateFiles });
    const teacher = scriptedTeacher(() => "no edits");
    const cfg = config({ maxRepairAttempts: 1 });
    const student = createNexusProvider(cfg, CREDS, { fetchImpl: async () => openAiResponse("x", "", "stop") });
    await runPipeline(repo, pipelineOptions(student, teacher.channel, cfg));

    const repairs = teacher.requests.filter((r) => r.kind === "batch-repair");
    expect(repairs).toHaveLength(3);
    expect(repairs.every((r) => r.files!.length === 1)).toBe(true);
    const huge = repairs.find((r) => r.files![0] === "src/lib/huge.ts")!;
    expect(Buffer.byteLength(huge.user, "utf8")).toBeGreaterThan(60 * 1024);
    for (const req of repairs.filter((r) => r.files![0] !== "src/lib/huge.ts")) {
      expect(Buffer.byteLength(req.system + req.user, "utf8")).toBeLessThanOrEqual(60 * 1024);
    }
  });
});
