import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { buildReport, parseSessionCosts, renderReportMarkdown, writeReport } from "../src/report/report.ts";
import type { PipelineState } from "../src/pipeline/state.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-report-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

const RECIPE_V1 = "# Recipe\n\n1. Type every parameter.\n";
const RECIPE_V2 = `${RECIPE_V1}- Learned rule: use ! for nullable options.\n`;

function makeRun(options: { studentCost?: number } = {}): string {
  const repo = path.join(tmpDir, "repo");
  const state: PipelineState = {
    version: 1,
    branch: "lithify/20261219-000000",
    baseBranch: "main",
    baseCommit: "abcdef1234567890",
    startedAt: "2026-12-19T00:00:00.000Z",
    options: { provider: "nexus", teacherMode: "handoff", limit: null },
    recipeDone: true,
    coveringTargets: { "src/a.js": "src/a.ts" },
    coveringNeedsHuman: {},
    plan: {
      batches: [
        {
          index: 0,
          depth: 0,
          files: ["src/b.js", "src/c.js", "src/d.js", "src/e.js"],
          committed: "deadbeef",
          test: { command: "npm test", verdict: "pass", ok: true, exitCode: 0, passed: 10, failed: 0 },
        },
      ],
      excludedByLimit: 0,
    },
    files: {
      "src/b.js": {
        from: "src/b.js",
        target: "src/b.ts",
        batch: 0,
        status: "passed",
        reasons: [],
        imports: [],
        attempts: 1,
        repairRounds: 0,
        firstTry: true,
        recipeVersion: 1,
      },
      "src/c.js": {
        from: "src/c.js",
        target: "src/c.ts",
        batch: 0,
        status: "passed",
        reasons: [],
        imports: [],
        attempts: 2,
        repairRounds: 0,
        firstTry: false,
        recipeVersion: 1,
      },
      "src/d.js": {
        from: "src/d.js",
        target: "src/d.ts",
        batch: 0,
        status: "repaired",
        reasons: [],
        imports: [],
        attempts: 1,
        repairRounds: 1,
        firstTry: false,
        recipeVersion: 2,
      },
      "src/e.js": {
        from: "src/e.js",
        target: "src/e.ts",
        batch: 0,
        status: "needs-human",
        reasons: ["repairs exhausted"],
        imports: [],
        attempts: 1,
        repairRounds: 2,
        firstTry: false,
      },
    },
    testBaseline: { command: "npm test", ok: true, exitCode: 0, passed: 10, failed: 0 },
    finalProjectCheck: { ok: true, errorCount: 0, filesWithErrors: [] },
    done: true,
  };
  write(repo, ".lithify/pipeline.json", JSON.stringify(state, null, 2));
  write(repo, ".lithify/recipe.v1.md", RECIPE_V1);
  write(repo, ".lithify/recipe.v2.md", RECIPE_V2);
  write(repo, ".lithify/recipe.md", RECIPE_V2);
  write(
    repo,
    ".lithify/recipe-rules.json",
    JSON.stringify([
      {
        rule: "Never cast to any.",
        outcome: "conflict",
        taughtBy: ["src/d.ts"],
        reason: "allows an escape hatch",
        decidedAt: "2026-12-19T00:01:00.000Z",
      },
      {
        rule: "Learned rule: use ! for nullable options.",
        outcome: "added",
        taughtBy: ["src/d.js"],
        version: 2,
        reason: "repair passed",
        decidedAt: "2026-12-19T00:02:00.000Z",
      },
    ]),
  );
  write(
    repo,
    ".lithify/runtime-check.json",
    JSON.stringify({
      "src/a.js": { status: "runtime identical" },
      "src/b.js": { status: "runtime identical" },
      "src/c.js": { status: "runtime identical" },
      "src/d.js": { status: "runtime identical" },
    }),
  );
  const studentCost = options.studentCost ?? 0.03;
  const calls = [
    {
      timestamp: "2026-12-19T00:00:01.000Z",
      role: "teacher",
      model: "claude-opus-5-5",
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0.01,
      costSource: "handoff-estimate",
      modelClass: "closed",
      mode: "handoff",
      latencyMs: 0,
      files: ["src/a.ts"],
    },
    {
      timestamp: "2026-12-19T00:00:02.000Z",
      role: "student",
      model: "deepseek-v4p1-flash-1214-ultrafast",
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 100,
      costUsd: studentCost / 2,
      costSource: "api",
      modelClass: "open",
      mode: "api",
      latencyMs: 100,
      file: "src/b.ts",
      files: ["src/b.ts"],
    },
    {
      timestamp: "2026-12-19T00:00:03.000Z",
      role: "student",
      model: "deepseek-v4p1-flash-1214-ultrafast",
      inputTokens: 2000,
      outputTokens: 1000,
      cacheReadTokens: 0,
      costUsd: studentCost / 2,
      costSource: "api",
      modelClass: "open",
      mode: "api",
      latencyMs: 100,
      file: "src/c.ts",
      files: ["src/c.ts"],
    },
  ];
  write(repo, ".lithify/calls.jsonl", calls.map((c) => JSON.stringify(c)).join("\n") + "\n");
  const attempts = [
    {
      timestamp: "2026-12-19T00:00:02.000Z",
      file: "src/b.js",
      target: "src/b.ts",
      batch: 0,
      attempt: 1,
      role: "student",
      model: "deepseek-v4p1-flash-1214-ultrafast",
      modelClass: "open",
      costUsd: studentCost / 2,
      costSource: "api",
      latencyMs: 100,
      result: "passed",
      reasons: [],
      firstTry: true,
    },
    {
      timestamp: "2026-12-19T00:00:03.000Z",
      file: "src/c.js",
      target: "src/c.ts",
      batch: 0,
      attempt: 2,
      role: "student",
      model: "deepseek-v4p1-flash-1214-ultrafast",
      modelClass: "open",
      costUsd: studentCost / 2,
      costSource: "api",
      latencyMs: 100,
      result: "passed",
      reasons: [],
      firstTry: false,
    },
    {
      timestamp: "2026-12-19T00:00:04.000Z",
      file: "src/d.js",
      target: "src/d.ts",
      batch: 0,
      attempt: 1,
      role: "teacher",
      model: "claude-opus-5-5",
      modelClass: "closed",
      costUsd: 0.01,
      costSource: "handoff-estimate",
      latencyMs: 0,
      result: "repaired",
      reasons: [],
      round: 1,
      groupSize: 1,
    },
  ];
  write(repo, ".lithify/attempts.jsonl", attempts.map((a) => JSON.stringify(a)).join("\n") + "\n");
  write(repo, ".lithify/teacher/request-001.md", "# request 001");
  write(repo, ".lithify/teacher/request-002.md", "# request 002");
  write(repo, ".lithify/teacher/request-003.md", "# request 003");
  // Migrated files on disk (read-only inputs for the strictness scan).
  write(repo, "src/a.ts", "export const a: number = 1;\n");
  write(repo, "src/b.ts", "export const b = (x: string) => x as never;\nexport const c = (y: string) => y as never;\n");
  write(repo, "src/c.ts", "export const c: number = 1;\n");
  write(repo, "src/d.ts", "export const d: number = 2;\n");
  return repo;
}

describe("report building from logs", () => {
  it("computes outcomes, strictness, workarounds, tests and batches", () => {
    const repo = makeRun();
    const report = buildReport({ repoRoot: repo, sessionCosts: [{ requests: ["001", "002"], usd: 0.75 }] });
    expect(report.files).toMatchObject({
      total: 5,
      covering: 1,
      student: 4,
      passedFirstTry: 1,
      passedOnRetry: 1,
      repaired: 1,
      needsHuman: 1,
      pending: 0,
      failed: 0,
    });
    expect(report.escapeHatches).toMatchObject({ count: 0, strictnessScore: 100, filesScanned: 4 });
    expect(report.typeWorkarounds.count).toBe(2);
    expect(report.typeWorkarounds.files).toHaveLength(1);
    expect(report.typeWorkarounds.files[0]).toMatchObject({ file: "src/b.ts", count: 2 });
    expect(report.tests.baseline).toMatchObject({ passed: 10, failed: 0 });
    expect(report.tests.final).toMatchObject({ passed: 10, failed: 0, verdict: "pass" });
    expect(report.batches).toHaveLength(1);
    expect(report.batches[0]).toMatchObject({
      index: 0,
      depth: 0,
      files: 4,
      firstTry: 1,
      passedOnRetry: 1,
      repaired: 1,
      needsHuman: 1,
      firstTryRate: 0.25,
    });
    expect(report.runtime).toEqual({ identical: 4, changed: 0, total: 4 });
    expect(report.recipe.currentVersion).toBe(2);
    expect(report.recipe.ruleCount).toBe(2);
    expect(report.recipe.rulesAdded).toHaveLength(1);
    expect(report.recipe.rulesAdded[0]).toMatchObject({ version: 2, taughtBy: ["src/d.js"] });
    expect(report.recipe.otherDecisions).toHaveLength(1);
  });

  it("splits student API cost, teacher estimate, session costs and the all-teacher range", () => {
    const repo = makeRun();
    const report = buildReport({ repoRoot: repo, sessionCosts: [{ requests: ["001", "002"], usd: 0.75 }] });
    expect(report.costs.studentApi).toMatchObject({ usd: 0.03, calls: 2, unpricedCalls: 0 });
    expect(report.costs.teacherEstimate).toMatchObject({ usd: 0.01, calls: 1 });
    expect(report.costs.lithifyApiEquivalent.usd).toBeCloseTo(0.04, 10);
    // Session costs are separate and marked incomplete (request 003 is unknown).
    expect(report.costs.sessionCosts.knownUsd).toBeCloseTo(0.75, 10);
    expect(report.costs.sessionCosts.unknownRequests).toEqual(["003"]);
    expect(report.costs.sessionCosts.complete).toBe(false);
    // High end: every call priced at claude-opus-5-5 ($4/M in, $0.20/M cached read, $20/M out).
    const expectedStudent = (3000 / 1e6) * 4 + (1500 / 1e6) * 20 + (100 / 1e6) * 0.2;
    const expectedTeacher = (1000 / 1e6) * 4 + (500 / 1e6) * 20;
    const allTeacher = report.costs.allTeacherEstimate;
    expect(allTeacher.teacherModel).toBe("claude-opus-5-5");
    expect(allTeacher.studentTokensUsd).toBeCloseTo(expectedStudent, 8);
    expect(allTeacher.teacherTokensUsd).toBeCloseTo(expectedTeacher, 8);
    expect(allTeacher.highUsd).toBeCloseTo(expectedStudent + expectedTeacher, 8);
    expect(allTeacher.usd).toBeCloseTo(expectedStudent + expectedTeacher, 8);
    // Low end: logged student input + the final .ts files' tokens + teacher
    // calls before the first student call (covering set + recipe only).
    const finalTokens =
      Math.ceil(fs.readFileSync(path.join(repo, "src/b.ts"), "utf8").length / 4) +
      Math.ceil(fs.readFileSync(path.join(repo, "src/c.ts"), "utf8").length / 4) +
      Math.ceil(fs.readFileSync(path.join(repo, "src/d.ts"), "utf8").length / 4);
    const lowInput = (3000 / 1e6) * 4 + (100 / 1e6) * 0.2;
    const lowOutput = (finalTokens / 1e6) * 20;
    expect(allTeacher.lowFinalOutputTokens).toBe(finalTokens);
    expect(allTeacher.lowFinalOutputFiles).toBe(3);
    expect(allTeacher.lowInputUsd).toBeCloseTo(lowInput, 8);
    expect(allTeacher.lowFinalOutputUsd).toBeCloseTo(lowOutput, 8);
    expect(allTeacher.lowTeacherSetupUsd).toBeCloseTo(0.01, 8);
    expect(allTeacher.lowTeacherSetupCalls).toBe(1);
    expect(allTeacher.lowUsd).toBeCloseTo(lowInput + lowOutput + 0.01, 8);
    expect(allTeacher.lowUsd).toBeLessThan(allTeacher.highUsd);
    expect(allTeacher.label).toBe("estimate");
    expect(allTeacher.method).toContain("claude-opus-5-5");
    expect(allTeacher.method).toContain("API list price");
    expect(allTeacher.lowMethod).toContain("one pass");
    expect(allTeacher.comparison).toContain("low");
    expect(allTeacher.comparison).toContain("high");
    expect(allTeacher.comparison).not.toMatch(/cheaper|×/i);
    // Known session costs ($0.75) exceed the teacher estimate ($0.01).
    expect(allTeacher.comparison).toContain("higher than the $0.0100 teacher estimate");
  });

  it("never makes a multiplier or cheaper claim even when the student cost is huge", () => {
    const repo = makeRun({ studentCost: 100 });
    const report = buildReport({ repoRoot: repo });
    expect(report.costs.studentApi.usd).toBeCloseTo(100, 8);
    expect(report.costs.allTeacherEstimate.highUsd).toBeLessThan(report.costs.lithifyApiEquivalent.usd);
    expect(report.costs.allTeacherEstimate.comparison).not.toMatch(/cheaper|×/i);
    expect(JSON.stringify(report.costs.allTeacherEstimate)).not.toMatch(/"cheaper"|"multiple"/);
  });

  it("marks session costs complete once every teacher request has an entered cost", () => {
    const repo = makeRun();
    const report = buildReport({
      repoRoot: repo,
      sessionCosts: [
        { requests: ["001"], usd: 1 },
        { requests: ["002-003"], usd: 2 },
      ],
    });
    expect(report.costs.sessionCosts.knownRequests).toEqual(["001", "002", "003"]);
    expect(report.costs.sessionCosts.unknownRequests).toEqual([]);
    expect(report.costs.sessionCosts.complete).toBe(true);
    expect(report.costs.sessionCosts.knownUsd).toBeCloseTo(3, 10);
  });

  it("prices the all-teacher estimate with the configured teacher price", () => {
    const repo = makeRun();
    const config: LithifyConfig = structuredClone(DEFAULT_CONFIG);
    config.pricing["claude-opus-5-5"] = { inputPerMillion: 1, outputPerMillion: 1 };
    const report = buildReport({ repoRoot: repo, config });
    // 4500 total tokens (input+output) at $1/M + 100 cached read at $0/M (undefined cached price → 0)
    expect(report.costs.allTeacherEstimate.usd).toBeCloseTo(0.0045, 8);
  });

  it("renders markdown with outcomes, costs, batches, rules and the as-never section", () => {
    const repo = makeRun();
    const report = buildReport({ repoRoot: repo, sessionCosts: [{ requests: ["001"], usd: 0.5 }] });
    const md = renderReportMarkdown(report);
    expect(md).toContain("# Lithify report — repo");
    expect(md).toContain("## Cost");
    expect(md).toContain("All-teacher estimate (range)");
    expect(md).toContain("**Estimate range**");
    expect(md).toContain("### How the all-teacher range is computed");
    expect(md).toContain("**Low ($");
    expect(md).toContain("**High ($");
    expect(md).toContain("INCOMPLETE");
    expect(md).toContain("## First-try pass rate per batch");
    expect(md).toContain("## Recipe and learned rules");
    expect(md).toContain("`as never` type workarounds");
    expect(md).toContain("src/b.ts");
    expect(md).not.toMatch(/cheaper|×/i);
    // Known session costs ($0.50) are higher than the $0.01 teacher estimate.
    expect(md).toContain("Known interactive Claude session costs ($0.50, incomplete) are higher than the $0.0100 estimate.");
  });

  it("writeReport --out writes both files into the output dir and leaves the repo untouched", () => {
    const repo = makeRun();
    const outDir = path.join(tmpDir, "out");
    const result = writeReport({ repoRoot: repo, outDir });
    expect(result.reportJsonPath).toBe(path.join(outDir, "report.json"));
    expect(result.reportMarkdownPath).toBe(path.join(outDir, "LITHIFY_REPORT.md"));
    expect(fs.existsSync(result.reportJsonPath)).toBe(true);
    expect(fs.existsSync(result.reportMarkdownPath)).toBe(true);
    expect(fs.existsSync(path.join(repo, "LITHIFY_REPORT.md"))).toBe(false);
    expect(fs.existsSync(path.join(repo, ".lithify", "report.json"))).toBe(false);
    const parsed = JSON.parse(fs.readFileSync(result.reportJsonPath, "utf8")) as { files: { total: number } };
    expect(parsed.files.total).toBe(5);
  });

  it("fails clearly when there is no run", () => {
    const empty = path.join(tmpDir, "empty");
    fs.mkdirSync(empty);
    expect(() => buildReport({ repoRoot: empty })).toThrow(/No Lithify run found/);
  });
});

describe("parseSessionCosts", () => {
  it("accepts entries, arrays and maps, expanding request ranges", () => {
    expect(
      parseSessionCosts({ entries: [{ requests: ["005"], usd: 0.98 }, { requests: ["008-011"], usd: 2.7 }] }),
    ).toEqual([
      { requests: ["005"], usd: 0.98 },
      { requests: ["008", "009", "010", "011"], usd: 2.7 },
    ]);
    expect(parseSessionCosts([{ requests: "6", usd: 0.35, note: "one" }])).toEqual([
      { requests: ["006"], usd: 0.35, note: "one" },
    ]);
    expect(parseSessionCosts({ "005": 0.98, "008-009": 1.5 })).toEqual([
      { requests: ["005"], usd: 0.98 },
      { requests: ["008", "009"], usd: 1.5 },
    ]);
  });

  it("rejects invalid values", () => {
    expect(() => parseSessionCosts({ entries: [{ requests: ["001"], usd: "free" }] })).toThrow(/Invalid session cost/);
    expect(() => parseSessionCosts("nope")).toThrow(/JSON object or array/);
  });
});
