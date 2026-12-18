import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareRuntime } from "../src/check/runtimeEquivalence.ts";
import { ensureGitExclude } from "../src/check/gitExclude.ts";
import { setupTsconfig } from "../src/check/tsconfig.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { runPipeline } from "../src/pipeline/run.ts";
import { readPipelineState, saveCandidate, writePipelineState } from "../src/pipeline/state.ts";
import type { FileRecord, PipelineState } from "../src/pipeline/state.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import type { TeacherChannel } from "../src/providers/teacher.ts";
import type { CompleteRequest } from "../src/providers/types.ts";
import { batchRepairSystemPrompt, batchRepairUserPrompt } from "../src/prompts/batchRepair.ts";
import { conflictsWithTypesOnly, currentRecipe, learnRules, readRuleDecisions, rejudgeConflicts } from "../src/recipe/learn.ts";
import type { RuleDecision } from "../src/recipe/learn.ts";
import { MAX_REPAIR_REQUEST_BYTES, splitRepairGroups } from "../src/repair/batchRepair.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-round3-"));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}
const read = (root: string, rel: string): string => fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
const git = (repo: string, args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

/** The rule the real validator.js run logged as "conflict" (verbatim). */
const REGEX_RULE =
  'Copy every regex literal byte-for-byte from the original, including flags (e.g. trailing `i`) and every non-ASCII character or combining mark (e.g. Bengali য় U+09DF, ৰ U+09F0); never retype, normalise or "simplify" them. Only the declaration may change (e.g. `: Record<string, RegExp>`).';

const RECIPE = "# Recipe\n\n1. Type every parameter and return value.\n";

function conflictEntry(rule: string, taughtBy: string[]): RuleDecision {
  return {
    rule,
    outcome: "conflict",
    taughtBy,
    reason: "conflicts with the types-only rule (changes code structure)",
    decidedAt: "2026-12-18T23:25:08.501Z",
  };
}

function seedLithify(root: string, log: RuleDecision[], recipe = RECIPE): void {
  write(root, ".lithify/recipe.v1.md", recipe);
  write(root, ".lithify/recipe.md", recipe);
  write(root, ".lithify/recipe-rules.json", JSON.stringify(log, null, 2) + "\n");
}

// ==== 1. negation covers the whole clause or list it governs ================

describe("1. negation scope in the conflict check", () => {
  it("accepts the real regex rule: 'never retype, normalise or \"simplify\"' negates the whole list", () => {
    expect(conflictsWithTypesOnly(REGEX_RULE)).toBeUndefined();
    const learned = (() => {
      const root = path.join(tmpDir, "learn");
      seedLithify(root, []);
      return learnRules(root, [{ rule: REGEX_RULE, file: "src/lib/alpha.ts" }], ["src/lib/alpha.ts"], DEFAULT_CONFIG);
    })();
    expect(learned.decisions.map((d) => d.outcome)).toEqual(["added"]);
    expect(learned.newVersion).toBe(2);
  });

  it("does not let a negation reach a later clause", () => {
    expect(conflictsWithTypesOnly("Never use any; refactor the function")).toBe("changes code structure");
    expect(conflictsWithTypesOnly("Never use any. Refactor the function")).toBe("changes code structure");
    expect(conflictsWithTypesOnly("Do not rename variables, but simplify the loops")).toBe("changes code structure");
    expect(conflictsWithTypesOnly("Never add guards: add a default value")).toBe("adds runtime code");
  });

  it("checks every match, not only the first (a negated match does not hide a later one)", () => {
    expect(conflictsWithTypesOnly("Never rename things; refactor the function")).toBe("changes code structure");
  });

  it("keeps accepting negated lists and rejecting plain instructions", () => {
    expect(conflictsWithTypesOnly("Do not refactor, rename or reorder code")).toBeUndefined();
    expect(conflictsWithTypesOnly("Prefer `unknown`; never use any")).toBeUndefined();
    expect(conflictsWithTypesOnly("Add explicit types instead of refactoring")).toBeUndefined();
    expect(conflictsWithTypesOnly("Refactor the function")).toBe("changes code structure");
    expect(conflictsWithTypesOnly("Use `as any` for options")).toBe("allows an escape hatch");
  });
});

// ==== 2. re-judge logged conflicts on resume / continue =====================

describe("2. resume re-judges rules logged as conflict", () => {
  it("adds rules that now pass in one new recipe version, logs the decision, never adds twice", () => {
    const root = path.join(tmpDir, "rejudge");
    seedLithify(root, [
      conflictEntry(REGEX_RULE, ["src/lib/alpha.ts"]),
      conflictEntry("Never use any; refactor the function", ["src/lib/alpha.ts"]), // still a conflict
      conflictEntry("Never use `any`; keep regex literals verbatim.", ["src/lib/beta.ts"]), // beta did not pass
    ]);
    const at = new Date("2026-12-19T01:00:00.000Z");
    const first = rejudgeConflicts(root, ["src/lib/alpha.ts"], DEFAULT_CONFIG, at);
    expect(first.newVersion).toBe(2);
    expect(first.decisions).toEqual([
      expect.objectContaining({ rule: REGEX_RULE, outcome: "added", version: 2, taughtBy: ["src/lib/alpha.ts"] }),
    ]);
    expect(currentRecipe(root).version).toBe(2);
    expect(read(root, ".lithify/recipe.v2.md")).toContain(REGEX_RULE);
    expect(read(root, ".lithify/recipe.md")).toBe(read(root, ".lithify/recipe.v2.md"));
    const log = readRuleDecisions(root);
    expect(log).toHaveLength(4);
    expect(log[3]).toMatchObject({ outcome: "added", decidedAt: at.toISOString() });

    // Again (another resume): nothing new, no new version, no new log entry.
    const second = rejudgeConflicts(root, ["src/lib/alpha.ts"], DEFAULT_CONFIG, at);
    expect(second).toEqual({ decisions: [], newVersion: undefined });
    expect(currentRecipe(root).version).toBe(2);
    expect(readRuleDecisions(root)).toHaveLength(4);

    // Once beta has passed, its rule is added; the regex rule is not repeated.
    const third = rejudgeConflicts(root, ["src/lib/alpha.ts", "src/lib/beta.ts"], DEFAULT_CONFIG, at);
    expect(third.newVersion).toBe(3);
    expect(third.decisions.map((d) => [d.outcome, d.rule])).toEqual([["added", "Never use `any`; keep regex literals verbatim."]]);
    expect(read(root, ".lithify/recipe.md").split(REGEX_RULE)).toHaveLength(2);
  });

  it("does not add a rule the recipe already has (logged as duplicate)", () => {
    const root = path.join(tmpDir, "dup");
    seedLithify(root, [conflictEntry(REGEX_RULE, ["src/lib/alpha.ts"])], `${RECIPE}2. ${REGEX_RULE}\n`);
    const result = rejudgeConflicts(root, ["src/lib/alpha.ts"], DEFAULT_CONFIG);
    expect(result.newVersion).toBeUndefined();
    expect(result.decisions.map((d) => d.outcome)).toEqual(["duplicate"]);
    expect(readRuleDecisions(root).at(-1)!.outcome).toBe("duplicate");
    // A later resume does not retry it (its latest decision is no longer "conflict").
    expect(rejudgeConflicts(root, ["src/lib/alpha.ts"], DEFAULT_CONFIG).decisions).toEqual([]);
  });

  it("keeps the token budget check", () => {
    const root = path.join(tmpDir, "budget");
    seedLithify(root, [conflictEntry(REGEX_RULE, ["src/lib/alpha.ts"])]);
    const result = rejudgeConflicts(root, ["src/lib/alpha.ts"], { recipeTokenBudget: 20 });
    expect(result.newVersion).toBeUndefined();
    expect(result.decisions.map((d) => d.outcome)).toEqual(["budget"]);
    expect(currentRecipe(root)).toEqual({ text: RECIPE, version: 1 });
  });

  it("runs on resume before any student call: the student already sees the new recipe", async () => {
    const repo = path.join(tmpDir, "repo");
    const alphaJs = "export const alpha = /^[a-z]+$/i;\n";
    const alphaTs = "export const alpha: RegExp = /^[a-z]+$/i;\n";
    const mathJs = "export function add(a, b) {\n  return a + b;\n}\n";
    const mathTs = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    write(repo, "package.json", JSON.stringify({ name: "seed", type: "module" }));
    write(repo, "src/lib/math.js", mathJs);
    write(repo, "src/lib/alpha.js", alphaJs);
    setupTsconfig(repo);
    ensureGitExclude(repo);
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "initial"]);
    const baseCommit = git(repo, ["rev-parse", "HEAD"]).trim();
    const branch = "lithify/20261219-000000";
    git(repo, ["checkout", "-q", "-b", branch]);
    git(repo, ["mv", "src/lib/alpha.js", "src/lib/alpha.ts"]);
    write(repo, "src/lib/alpha.ts", alphaTs);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "covering set"]);
    seedLithify(repo, [conflictEntry(REGEX_RULE, ["src/lib/alpha.ts"])]);
    const pending: FileRecord = {
      from: "src/lib/math.js",
      target: "src/lib/math.ts",
      batch: 0,
      status: "pending",
      reasons: [],
      imports: [],
      attempts: 0,
    };
    const state: PipelineState = {
      version: 1,
      branch,
      baseBranch: "main",
      baseCommit,
      startedAt: "2026-12-19T00:00:00.000Z",
      options: { provider: "mock", teacherMode: "api", limit: null },
      setupCommit: "seed",
      recipeDone: true,
      recipeCommit: "seed",
      coveringTargets: { "src/lib/alpha.js": "src/lib/alpha.ts" },
      coveringNeedsHuman: {},
      plan: { batches: [{ index: 0, depth: 0, files: ["src/lib/math.js"] }], excludedByLimit: 0 },
      files: { "src/lib/math.js": pending },
      done: false,
    };
    writePipelineState(repo, state);

    const studentPrompts: string[] = [];
    const config: LithifyConfig = { ...structuredClone(DEFAULT_CONFIG), provider: "mock" };
    const student = createMockProvider(config, {
      respond: (req: CompleteRequest) => {
        studentPrompts.push(req.messages.map((m) => m.content).join("\n"));
        return mathTs;
      },
    });
    const teacher: TeacherChannel = {
      mode: "api",
      ask: async () => {
        throw new Error("no teacher call expected");
      },
    };
    const progress: string[] = [];
    await runPipeline(repo, {
      config,
      teacher,
      student,
      installDeps: false,
      runTests: false,
      onProgress: (m) => progress.push(m),
    });

    expect(studentPrompts).toHaveLength(1);
    expect(studentPrompts[0]).toContain(REGEX_RULE);
    expect(readPipelineState(repo)!.files["src/lib/math.js"]!).toMatchObject({ status: "passed", recipeVersion: 2 });
    expect(progress[0]).toContain("Recipe v2: 1 rule(s) re-judged and added");
    const log = readRuleDecisions(repo);
    expect(log.map((d) => d.outcome)).toEqual(["conflict", "added"]);
  });
});

// ==== 3. runtime equivalence: module wiring ==================================

describe("3. runtime equivalence compares import bindings, export targets and load order", () => {
  const changed: Array<[string, string, string]> = [
    [
      "swapped default imports",
      "import a from './a';\nimport b from './b';\nexport const x = [a, b];\n",
      "import a from './b';\nimport b from './a';\nexport const x: unknown[] = [a, b];\n",
    ],
    ["aliased named import", "import {a} from './x';\nexport const y = a;\n", "import {b as a} from './x';\nexport const y = a;\n"],
    ["swapped export names", "const a = 1, b = 2;\nexport {a, b};\n", "const a: number = 1, b: number = 2;\nexport {a as b, b as a};\n"],
    ["namespace → default import", "import * as n from './x';\nexport const y = n;\n", "import n from './x';\nexport const y = n;\n"],
    ["default → namespace import", "import n from './x';\nexport const y = n;\n", "import * as n from './x';\nexport const y = n;\n"],
    ["re-export from another module", "export {a} from './x';\n", "export {a} from './y';\n"],
    ["swapped re-export names", "export {a, b} from './x';\n", "export {a as b, b as a} from './x';\n"],
    ["re-exported namespace from another module", "export * as ns from './x';\n", "export * as ns from './y';\n"],
    ["export * from another module", "export * from './x';\nexport * from './y';\n", "export * from './x';\nexport * from './z';\n"],
    ["dropped side-effect import", "import './polyfill';\nexport const y = 1;\n", "export const y: number = 1;\n"],
    ["side-effect import order", "import './x';\nimport './y';\n", "import './y';\nimport './x';\n"],
    [
      "import order",
      "import a from './a';\nimport b from './b';\nexport const x = [a, b];\n",
      "import b from './b';\nimport a from './a';\nexport const x: unknown[] = [a, b];\n",
    ],
    ["export points at another local", "const a = 1, b = 2;\nexport default a;\n", "const a = 1, b = 2;\nexport default b;\n"],
    ["swapped require", "const a = require('./a');\nconst b = require('./b');\nmodule.exports = { a, b };\n", "import a from './b';\nimport b from './a';\nexport { a, b };\n"],
    ["swapped destructured require", "const { a, b } = require('./x');\nmodule.exports = { a, b };\n", "import { b as a, a as b } from './x';\nexport { a, b };\n"],
  ];
  for (const [name, original, migrated] of changed) {
    it(`fails: ${name}`, () => {
      const check = compareRuntime("m.js", original, "m.ts", migrated);
      expect(check.status, check.diff.join(" | ")).toBe("runtime changed");
      expect(check.diff.length).toBeGreaterThan(0);
    });
  }

  it("reports which binding and export changed", () => {
    expect(
      compareRuntime("m.js", "import a from './a';\nimport b from './b';\nexport const x = [a, b];\n", "m.ts", "import a from './b';\nimport b from './a';\nexport const x = [a, b];\n").diff,
    ).toEqual([
      "- import a from ./a default",
      "+ import a from ./b default",
      "- import b from ./b default",
      "+ import b from ./a default",
      "- import order: ./a, ./b",
      "+ import order: ./b, ./a",
    ]);
    expect(compareRuntime("m.js", "const a = 1, b = 2;\nexport {a, b};\n", "m.ts", "const a = 1, b = 2;\nexport {a as b, b as a};\n").diff).toEqual([
      "- export a = local a",
      "+ export a = local b",
      "- export b = local b",
      "+ export b = local a",
    ]);
  });

  const identical: Array<[string, string, string]> = [
    [
      "added type-only imports and exports",
      "import {b} from './b';\nexport const x = b;\n",
      "import {b, type T} from './b';\nimport type {U} from './u';\nimport {V} from './v';\nexport const x: T | V | U = b;\nexport type {U};\nexport type W = U;\nexport interface I { a: number }\n",
    ],
    ["unchanged re-exports and side effects", "import './p';\nexport * from './x';\nexport {a as b} from './y';\nexport * as ns from './z';\n", "import './p';\nexport * from './x';\nexport {a as b} from './y';\nexport * as ns from './z';\nexport type {T} from './t';\n"],
    [
      "require/module.exports → import/export",
      "const a = require('./a');\nconst { b, c: d } = require('./b');\nrequire('./side');\nconst e = require('./e').e;\nfunction f() { return [a, b, d, e]; }\nmodule.exports = { f, a };\n",
      "import a from './a';\nimport { b, c as d } from './b';\nimport './side';\nimport { e } from './e';\nfunction f(): unknown[] { return [a, b, d, e]; }\nexport { f, a };\n",
    ],
    ["require → namespace import", "const a = require('./a');\nmodule.exports = a.x;\n", "import * as a from './a';\nexport default a.x;\n"],
    ["exports.x → export const", "exports.f = function () {};\nexports.g = 1;\n", "export const f = function (): void {};\nexport const g: number = 1;\n"],
    ["module.exports = fn → export default", "function f(x) { return x; }\nmodule.exports = f;\n", "function f(x: number): number { return x; }\nexport default f;\n"],
  ];
  for (const [name, original, migrated] of identical) {
    it(`passes: ${name}`, () => {
      const check = compareRuntime("m.js", original, "m.ts", migrated);
      expect(check.status, check.diff.join(" | ")).toBe("runtime identical");
    });
  }
});

// ==== 4. repair requests show the failed version in full ====================

describe("4. edit-mode repair requests show the student's failed version", () => {
  function seedFailed(root: string, failedVersion: string, fail: FileRecord["fail"]): FileRecord {
    write(root, "src/lib/big.js", "export const v0 = 0;\n");
    seedLithify(root, []);
    return {
      from: "src/lib/big.js",
      target: "src/lib/big.ts",
      batch: 0,
      status: "failed",
      reasons: ["failed"],
      imports: [],
      attempts: 1,
      repairRounds: 0,
      candidateFile: saveCandidate(root, "src/lib/big.ts", failedVersion),
      ...(fail !== undefined ? { fail } : {}),
    };
  }
  const lines = (n: number, pad = "") => Array.from({ length: n }, (_, i) => `export const v${i}: number = ${i};${pad}`).join("\n") + "\n";

  it("shows the whole failed version when it fits (even beyond the old region size)", () => {
    const root = path.join(tmpDir, "full");
    const failed = lines(300);
    const rec = seedFailed(root, failed, {
      diagnostics: [{ file: "src/lib/big.ts", line: 10, column: 1, code: 2322, message: "bad" }],
      escapeHatches: [],
      missingExports: [],
      missingDeclarations: [],
    });
    const [chunk] = splitRepairGroups(root, [rec]);
    const input = chunk!.inputs[0]!;
    expect(input.mode).toBe("edit");
    expect(input.failedVersionView ?? "full").toBe("full");
    const prompt = batchRepairUserPrompt(chunk!.inputs, RECIPE);
    expect(prompt).toContain('<failing-code file="src/lib/big.ts" lines="1-301">');
    expect(prompt).toContain(failed);
    expect(prompt).toContain("export const v250: number = 250;");
  });

  it("over the 60 KB limit: shows the regions around every error and every runtime difference", () => {
    const root = path.join(tmpDir, "regions");
    const pad = " // ".padEnd(60, "x");
    const failed = lines(2000, pad).replace("export const v1500: number = 1500;", "export const v1500: number = 1501;");
    expect(Buffer.byteLength(failed)).toBeGreaterThan(MAX_REPAIR_REQUEST_BYTES);
    const rec = seedFailed(root, failed, {
      diagnostics: [{ file: "src/lib/big.ts", line: 700, column: 1, code: 2322, message: "bad" }],
      escapeHatches: [{ kind: "as any", line: 1200, column: 5, text: "as any" }],
      missingExports: [],
      missingDeclarations: [],
      runtimeDiff: ["- const v1500 = 1500;", "+ const v1500 = 1501;"],
    });
    const [chunk] = splitRepairGroups(root, [rec]);
    expect(chunk!.inputs[0]!.failedVersionView).toBe("regions");
    const prompt = batchRepairUserPrompt(chunk!.inputs, RECIPE);
    expect(prompt).toContain("too large to show whole");
    expect(prompt).toContain('lines="692-708"'); // error at 700 ± 8
    expect(prompt).toContain('lines="1192-1208"'); // escape hatch at 1200
    expect(prompt).toContain('lines="1493-1509"'); // runtime difference at line 1501 (v1500)
    expect(prompt).toContain("export const v1500: number = 1501;");
    expect(prompt).not.toContain("export const v100: number = 100;");
    expect(Buffer.byteLength(`${batchRepairSystemPrompt()}\n${prompt}`)).toBeLessThan(MAX_REPAIR_REQUEST_BYTES);
  });

  it("a large file that fits alone is shown whole and gets a request of its own", () => {
    const root = path.join(tmpDir, "split");
    const failed = lines(700, " // padding"); // ~30 KB
    const recA = seedFailed(root, failed, { diagnostics: [], escapeHatches: [], missingExports: [], missingDeclarations: [] });
    write(root, "src/lib/other.js", "export const w = 1;\n");
    const recB: FileRecord = {
      ...recA,
      from: "src/lib/other.js",
      target: "src/lib/other.ts",
      candidateFile: saveCandidate(root, "src/lib/other.ts", failed.replace(/v(\d+)/g, "w$1")),
    };
    const chunks = splitRepairGroups(root, [recA, recB]);
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) expect(chunk.inputs[0]!.failedVersionView ?? "full").toBe("full");
  });
});
