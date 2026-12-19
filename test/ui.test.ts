import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { runPipeline } from "../src/pipeline/run.ts";
import { ensureGitExclude } from "../src/check/gitExclude.ts";
import { setupTsconfig } from "../src/check/tsconfig.ts";
import { writePipelineState } from "../src/pipeline/state.ts";
import type { PipelineState } from "../src/pipeline/state.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { createApiTeacherChannel } from "../src/providers/teacher.ts";
import type { CompleteResponse, ModelProvider } from "../src/providers/types.ts";
import { buildPublicReplayData, buildReplayData, lineDiff } from "../src/ui/events.ts";
import { buildStaticSite, startUiServer } from "../src/ui/server.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-ui-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function git(repo: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" });
}

const RECIPE_V1 = "# Recipe\n\n1. Type every parameter.\n";
const RECIPE_V2 = `${RECIPE_V1}\n## Learned rules\n\n- Never cast to any. _(learned from src/c.js; recipe v2)_\n`;

function makeRun(): string {
  const repo = path.join(tmpDir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  write(repo, "package.json", JSON.stringify({ name: "tiny", type: "module" }));
  write(repo, "src/a.js", "export function a(x) { return x + 1; }\n");
  write(repo, "src/b.js", "import { a } from './a.js';\nexport function b(x) { return a(x); }\n");
  write(repo, "src/c.js", "export function c(x) { return x; }\n");
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]).trim();
  git(repo, ["checkout", "-q", "-b", "lithify/20261219-000000"]);
  fs.rmSync(path.join(repo, "src", "a.js"));
  fs.rmSync(path.join(repo, "src", "b.js"));
  fs.rmSync(path.join(repo, "src", "c.js"));
  write(repo, "src/a.ts", "export function a(x: number): number { return x + 1; }\n");
  write(repo, "src/b.ts", "import { a } from './a.js';\nexport function b(x: number): number { return a(x); }\n");
  write(repo, "src/c.ts", "export function c(x: unknown): unknown { return x; }\n");

  write(
    repo,
    ".lithify/scan.json",
    JSON.stringify({
      files: [
        { path: "src/a.js", lines: 1, cluster: "src", patterns: [], imports: [], importedBy: ["src/b.js"] },
        { path: "src/b.js", lines: 2, cluster: "src", patterns: [], imports: ["src/a.js"], importedBy: [] },
        { path: "src/c.js", lines: 1, cluster: "src", patterns: [], imports: [], importedBy: [] },
      ],
      batches: [],
      stats: { cycles: [] },
    }),
  );
  const state: PipelineState = {
    version: 1,
    branch: "lithify/20261219-000000",
    baseBranch: "main",
    baseCommit: base,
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
          files: ["src/b.js", "src/c.js"],
          committed: "abc",
          projectCheck: { ok: true, errorCount: 0, filesWithErrors: [] },
          test: { command: "npm test", verdict: "pass", ok: true, exitCode: 0, passed: 5, failed: 0 },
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
        imports: ["src/a.js"],
        attempts: 1,
        repairRounds: 0,
        firstTry: true,
        recipeVersion: 1,
      },
      "src/c.js": {
        from: "src/c.js",
        target: "src/c.ts",
        batch: 0,
        status: "repaired",
        reasons: [],
        imports: [],
        attempts: 1,
        repairRounds: 1,
        firstTry: false,
        recipeVersion: 2,
      },
    },
    testBaseline: { command: "npm test", ok: true, exitCode: 0, passed: 5, failed: 0 },
    finalProjectCheck: { ok: true, errorCount: 0, filesWithErrors: [] },
    done: true,
  };
  write(repo, ".lithify/pipeline.json", JSON.stringify(state));
  write(repo, ".lithify/recipe.v1.md", RECIPE_V1);
  write(repo, ".lithify/recipe.v2.md", RECIPE_V2);
  write(repo, ".lithify/recipe.md", RECIPE_V2);
  write(
    repo,
    ".lithify/teacher/request-001.md",
    [
      "# request 001",
      '<runtime-diff file="src/c.ts">',
      "- export const c = 1;",
      "+ export const c = 2;",
      "</runtime-diff>",
      "",
    ].join("\n"),
  );
  write(
    repo,
    ".lithify/recipe-rules.json",
    JSON.stringify([
      {
        rule: "Never cast to any.",
        outcome: "added",
        taughtBy: ["src/c.js"],
        version: 2,
        reason: "repair passed",
        decidedAt: "2026-12-19T00:00:05.000Z",
      },
    ]),
  );
  write(repo, ".lithify/runtime-check.json", JSON.stringify({ "src/a.js": { status: "runtime identical" } }));
  const calls = [
    { timestamp: "2026-12-19T00:00:01.000Z", role: "teacher", model: "claude-opus-5-5", inputTokens: 100, outputTokens: 50, costUsd: 0.03, costSource: "handoff-estimate", modelClass: "closed", mode: "handoff", latencyMs: 0, files: ["src/a.ts"] },
    { timestamp: "2026-12-19T00:00:02.000Z", role: "teacher", model: "claude-opus-5-5", inputTokens: 100, outputTokens: 50, costUsd: 0.01, costSource: "handoff-estimate", modelClass: "closed", mode: "handoff", latencyMs: 0, files: [".lithify/recipe.md"] },
    { timestamp: "2026-12-19T00:00:03.000Z", role: "student", model: "deepseek-v4p1-flash-1214-ultrafast", inputTokens: 100, outputTokens: 50, costUsd: 0.01, costSource: "api", modelClass: "open", mode: "api", latencyMs: 10, file: "src/b.ts", files: ["src/b.ts"] },
    { timestamp: "2026-12-19T00:00:04.000Z", role: "student", model: "glm-5p3", inputTokens: 100, outputTokens: 50, costUsd: 0.005, costSource: "api", modelClass: "open", mode: "api", latencyMs: 10, file: "src/c.ts", files: ["src/c.ts"] },
    { timestamp: "2026-12-19T00:00:05.000Z", role: "teacher", model: "claude-opus-5-5", inputTokens: 100, outputTokens: 50, costUsd: 0.02, costSource: "handoff-estimate", modelClass: "closed", mode: "handoff", latencyMs: 0, file: "src/c.ts", files: ["src/c.ts"] },
  ];
  write(repo, ".lithify/calls.jsonl", calls.map((c) => JSON.stringify(c)).join("\n") + "\n");
  const attempts = [
    { timestamp: "2026-12-19T00:00:03.000Z", file: "src/b.js", target: "src/b.ts", batch: 0, attempt: 1, role: "student", model: "deepseek-v4p1-flash-1214-ultrafast", modelClass: "open", costUsd: 0.01, costSource: "api", latencyMs: 10, result: "passed", reasons: [], firstTry: true },
    { timestamp: "2026-12-19T00:00:04.000Z", file: "src/c.js", target: "src/c.ts", batch: 0, attempt: 1, role: "student", model: "glm-5p3", modelClass: "open", costUsd: 0.005, costSource: "api", latencyMs: 10, result: "failed", reasons: ["src/c.ts TS2322: Type mismatch", "escape hatch as-any at line 3: const z = x as any;"] },
    { timestamp: "2026-12-19T00:00:05.000Z", file: "src/c.js", target: "src/c.ts", batch: 0, attempt: 1, role: "teacher", model: "claude-opus-5-5", modelClass: "closed", costUsd: 0.02, costSource: "handoff-estimate", latencyMs: 0, result: "repaired", reasons: [], round: 1, groupSize: 1, requestId: "req-1" },
  ];
  write(repo, ".lithify/attempts.jsonl", attempts.map((a) => JSON.stringify(a)).join("\n") + "\n");
  return repo;
}

describe("replay data", () => {
  it("builds deterministic columns, files, timeline and cost from the logs", () => {
    const repo = makeRun();
    const data = buildReplayData(repo, { includeCode: true });
    expect(data.meta).toMatchObject({ repo: "repo", totalFiles: 3, studentFiles: 2, coveringFiles: 1, public: false });
    expect(data.columns.map((c) => c.files)).toEqual([["src/a.js"], ["src/b.js", "src/c.js"]]);
    expect(data.files["src/a.js"]).toMatchObject({ covering: true, status: "passed", author: "closed" });
    expect(data.files["src/b.js"]).toMatchObject({ status: "passed", author: "open", firstTry: true });
    expect(data.files["src/c.js"]).toMatchObject({ status: "repaired", author: "closed", passedOnRetry: false });
    const types = data.timeline.map((e) => e.type);
    expect(types).toContain("covering_pass");
    expect(types).toContain("recipe_version");
    expect(types).toContain("student_start");
    expect(types).toContain("student_result");
    expect(types).toContain("teacher_result");
    expect(types).toContain("rule_learned");
    expect(types).toContain("batch_check");
    expect(types[types.length - 1]).toBe("run_done");
    // Running cost ends exactly at the calls.jsonl total.
    const total = data.timeline.reduce((s, e) => s + (e.costDeltaUsd ?? 0), 0);
    expect(total).toBeCloseTo(0.075, 8);
    // Synthetic timings are monotonic and deterministic.
    for (let i = 1; i < data.timeline.length; i++) {
      expect(data.timeline[i]!.t).toBeGreaterThanOrEqual(data.timeline[i - 1]!.t);
    }
    expect(JSON.stringify(buildReplayData(repo, { includeCode: true }))).toBe(JSON.stringify(data));
    // Local replay includes code: diff lines and recipe text.
    expect(data.files["src/b.js"]!.diff?.some((l) => l.type === "add")).toBe(true);
    expect(data.files["src/b.js"]!.diffStats.added).toBeGreaterThan(0);
    expect(data.recipe.text).toContain("Type every parameter");
    expect(data.recipe.rules[0]!.rule).toBe("Never cast to any.");
    // The runtime diff of a behaviour-changing student attempt, from the saved
    // teacher request, is attached to the file in the local replay.
    expect(data.files["src/c.js"]!.behaviourChanged).toBe(true);
    expect(data.files["src/c.js"]!.runtimeDiff).toEqual([
      { type: "del", text: "export const c = 1;" },
      { type: "add", text: "export const c = 2;" },
    ]);
    expect(data.summary).toHaveProperty("allTeacherLowUsd");
    expect(data.summary).toHaveProperty("allTeacherHighUsd");
  });

  it("the public replay contains no source code, recipe text, rule text or code in diagnostics", () => {
    const repo = makeRun();
    const data = buildPublicReplayData(repo);
    expect(data.meta.public).toBe(true);
    expect(data.files["src/b.js"]!.diff).toBeUndefined();
    expect(data.files["src/b.js"]!.diffStats.added).toBeGreaterThan(0);
    expect(data.recipe.text).toBeUndefined();
    expect(data.recipe.rules[0]!.rule).toBeUndefined();
    const json = JSON.stringify(data);
    expect(json).not.toContain("export function");
    expect(json).not.toContain("const z = x as any");
    expect(json).not.toContain("as any");
    expect(json).not.toContain("Type every parameter");
    expect(json).not.toContain("Never cast to any");
    const failed = data.timeline.find((e) => e.type === "student_result" && e.result === "failed")!;
    expect(failed.reasons).toContain("escape hatch as-any at line 3");
    expect(failed.reasons!.join(" ")).toContain("TS2322");
    // The behaviour-change flag survives, but no runtime-diff code does.
    expect(data.files["src/c.js"]!.behaviourChanged).toBe(true);
    expect(data.files["src/c.js"]!.runtimeDiff).toBeUndefined();
    expect(json).not.toContain("export const c = 1");
    expect(json).not.toContain("export const c = 2");
  });

  it("lineDiff finds added, removed and unchanged lines", () => {
    expect(lineDiff(["a", "b", "c"], ["a", "x", "c"])).toEqual([
      { type: "ctx", text: "a" },
      { type: "del", text: "b" },
      { type: "add", text: "x" },
      { type: "ctx", text: "c" },
    ]);
  });
});

describe("static public site and local server", () => {
  it("buildStaticSite writes an offline site whose replay.js holds only redacted data", () => {
    const repo = makeRun();
    const outDir = path.join(tmpDir, "site");
    const result = buildStaticSite({ repoRoot: repo, outDir });
    for (const rel of ["index.html", "app.js", "style.css", "fonts.css", "replay.js", "vendor/d3.min.js"]) {
      expect(fs.existsSync(path.join(outDir, rel))).toBe(true);
    }
    const html = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
    expect(html.indexOf("./replay.js")).toBeLessThan(html.indexOf("./app.js"));
    const replayJs = fs.readFileSync(path.join(outDir, "replay.js"), "utf8");
    expect(replayJs).not.toContain("export function");
    expect(replayJs).not.toContain("as any");
    expect(replayJs).not.toContain("Type every parameter");
    expect(result.data.meta.public).toBe(true);
    expect(result.files.length).toBeGreaterThan(5);
  });

  it("serves the replay UI, replay JSON, meta and SSE events", async () => {
    const repo = makeRun();
    const server = await startUiServer({ repoRoot: repo, mode: "replay", port: 0, speed: 4, includeCode: true });
    try {
      const home = await fetch(server.url);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("LITHIFY");
      const meta = (await (await fetch(`${server.url}api/meta`)).json()) as { mode: string; speed: number };
      expect(meta).toMatchObject({ mode: "replay", speed: 4 });
      const replay = (await (await fetch(`${server.url}api/replay`)).json()) as {
        meta: { public: boolean };
        timeline: unknown[];
      };
      expect(replay.meta.public).toBe(false);
      expect(replay.timeline.length).toBeGreaterThan(0);
      const app = await fetch(`${server.url}app.js`);
      expect(app.status).toBe(200);
      const traversal = await fetch(`${server.url}..%2F..%2Fpackage.json`);
      expect([403, 404]).toContain(traversal.status);

      // SSE: hello, then a broadcast event.
      const controller = new AbortController();
      const sse = await fetch(`${server.url}api/events`, { signal: controller.signal });
      expect(sse.headers.get("content-type")).toContain("text/event-stream");
      const reader = sse.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const readUntil = async (needle: string): Promise<void> => {
        while (!text.includes(needle)) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
      };
      await readUntil("event: hello");
      server.broadcast({ type: "run_done", ok: true, costDeltaUsd: 0 });
      await readUntil('"type":"run_done"');
      controller.abort();
      expect(text).toContain("event: hello");
      expect(text).toContain("run_done");
    } finally {
      await server.close();
    }
  });

  it("buildStaticSite refuses a directory with no run", () => {
    const empty = path.join(tmpDir, "empty");
    fs.mkdirSync(empty);
    expect(() => buildStaticSite({ repoRoot: empty, outDir: path.join(tmpDir, "out") })).toThrow(/No Lithify run found/);
  });
});

describe("pipeline live events", () => {
  it("emits student_start, student_result, batch_check and run_done to onEvent", async () => {
    const repo = path.join(tmpDir, "live-repo");
    fs.mkdirSync(repo, { recursive: true });
    write(repo, "package.json", JSON.stringify({ name: "live", type: "module" }));
    write(repo, "src/lib/math.js", "export function twice(x) {\n  return x * 2;\n}\n");
    setupTsconfig(repo);
    ensureGitExclude(repo);
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
    const mainSha = git(repo, ["rev-parse", "HEAD"]).trim();
    const branch = "lithify/20261219-000000";
    git(repo, ["checkout", "-q", "-b", branch]);
    write(repo, ".lithify/recipe.v1.md", RECIPE_V1);
    write(repo, ".lithify/recipe.md", RECIPE_V1);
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
      plan: { batches: [{ index: 0, depth: 0, files: ["src/lib/math.js"] }], excludedByLimit: 0 },
      files: {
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
      done: false,
    };
    writePipelineState(repo, state);
    const student: ModelProvider = {
      name: "test",
      async complete(): Promise<CompleteResponse> {
        return {
          text: "export function twice(x: number): number {\n  return x * 2;\n}\n",
          modelUsed: "test-student",
          modelClass: "open",
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0.001,
          costSource: "config",
        };
      },
    };
    const events: Array<{ type: string; result?: string; file?: string }> = [];
    await runPipeline(repo, {
      config: { ...structuredClone(DEFAULT_CONFIG), provider: "mock" },
      teacher: createApiTeacherChannel(createMockProvider(DEFAULT_CONFIG, { respond: () => "no edits" })),
      student,
      installDeps: false,
      runTests: false,
      onEvent: (e) => events.push(e as { type: string; result?: string; file?: string }),
    });
    const types = events.map((e) => e.type);
    expect(types).toContain("student_start");
    expect(types).toContain("student_result");
    expect(events.find((e) => e.type === "student_result")).toMatchObject({ result: "passed", file: "src/lib/math.js" });
    expect(types).toContain("batch_check");
    expect(types[types.length - 1]).toBe("run_done");
  });
});
