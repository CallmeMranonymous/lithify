import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateMigration, importerBaseline } from "../src/apply/evaluate.ts";
import { FileGuard, readBytesB64 } from "../src/apply/guard.ts";
import { extractSignatures, importContext } from "../src/apply/signatures.ts";
import { CheckService } from "../src/check/checker.ts";
import { compareRuntime } from "../src/check/runtimeEquivalence.ts";
import { setupTsconfig } from "../src/check/tsconfig.ts";
import { main } from "../src/cli.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { LithifyConfig } from "../src/config.ts";
import { UsageLimitError } from "../src/providers/http.ts";
import { createMockProvider } from "../src/providers/mock.ts";
import { classifyModel } from "../src/providers/models.ts";
import { createApiTeacherChannel } from "../src/providers/teacher.ts";
import type { CompleteRequest, CompleteResponse, ModelProvider } from "../src/providers/types.ts";
import { PipelineError, PipelineStopped, runPipeline } from "../src/pipeline/run.ts";
import { readAttempts, readPipelineState } from "../src/pipeline/state.ts";
import { runRecipeStep } from "../src/recipe/recipe.ts";

const FIXTURE = path.resolve("fixtures/demo-js");
const LITHIFY_NODE_MODULES = path.resolve("node_modules");

let tmpDir: string;
let stdout: string;
let stderr: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-m5-"));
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

// ---- Fixture repo ----------------------------------------------------------

const STATS_JS = `import { average } from "./math.js";

export function spread(values) {
  if (values.length === 0) return 0;
  return Math.max(...values) - Math.min(...values);
}

export function mean(values) {
  return average(values);
}
`;

/** Fixture lib only (+ stats.js importing math.js), as a committed git repo.
 *  Covering set: format + storage. Student plan: batch 1 = cycle-a, cycle-b,
 *  math; batch 2 = stats. */
function gitRepo(options: { nodeModules?: boolean } = {}): string {
  const repo = path.join(tmpDir, "repo");
  fs.cpSync(FIXTURE, repo, { recursive: true });
  for (const dir of ["api", "components", "hooks", "legacy", "pages"]) {
    fs.rmSync(path.join(repo, "src", dir), { recursive: true, force: true });
  }
  fs.rmSync(path.join(repo, "src", "lib", "events.js"));
  fs.rmSync(path.join(repo, "src", "index.js"));
  fs.writeFileSync(path.join(repo, "src", "lib", "stats.js"), STATS_JS);
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  if (options.nodeModules === true) {
    fs.symlinkSync(LITHIFY_NODE_MODULES, path.join(repo, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  }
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

const RECIPE_TEXT = "# Recipe\n\n1. Type every parameter and return value.\n";

function teacher() {
  return createApiTeacherChannel(
    createMockProvider(DEFAULT_CONFIG, {
      respond: (req) =>
        req.messages[0]!.content.includes("Migrate ALL of the following")
          ? [fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/storage.ts", STORAGE_TS)].join("\n")
          : RECIPE_TEXT,
    }),
  );
}

/** A scripted student: content by target path, with optional hooks. */
function student(
  contents: Record<string, string>,
  hooks: { onCall?: (target: string, req: CompleteRequest) => void | Promise<void> } = {},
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
      await hooks.onCall?.(target, req);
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

const pipelineOptions = (s: ModelProvider, extra: Record<string, unknown> = {}) => ({
  config: config(),
  teacher: teacher(),
  student: s,
  installDeps: false,
  runTests: false,
  ...extra,
});

// ==== A. "runtime changed" is a failure =====================================

describe("A. runtime changed is not a pass; only PropTypes removal and module conversion are allowed", () => {
  it("require/module.exports → import/export is 'runtime identical' (module syntax converted)", () => {
    const original = read(FIXTURE, "src/legacy/logger.cjs");
    const migrated = `import { format } from "node:util";

class Logger {
  namespace: string;
  lines: string[];

  constructor(namespace: string) {
    this.namespace = namespace;
    this.lines = [];
  }

  info(message: string, ...args: unknown[]): void {
    this.write("INFO", message, args);
  }

  warn(message: string, ...args: unknown[]): void {
    this.write("WARN", message, args);
  }

  write(level: string, message: string, args: unknown[]): string {
    const line = \`[\${this.namespace}] \${level} \${format(message, ...args)}\`;
    this.lines.push(line);
    return line;
  }
}

function createLogger(namespace: string): Logger {
  return new Logger(namespace);
}

export { Logger, createLogger };
`;
    const check = compareRuntime("logger.cjs", original, "logger.cts", migrated);
    expect(check.status).toBe("runtime identical");
    expect(check.allowedChanges).toEqual(["module syntax converted"]);
  });

  it("PropTypes removal is 'runtime identical' (PropTypes removed); dropping defaultProps is a change", () => {
    const original = read(FIXTURE, "src/components/Button.jsx");
    const keepDefaults = `import React from "react";

type Props = { label: string; onClick?: () => void; disabled?: boolean; variant?: "primary" | "secondary" };

export function Button({ label, onClick, disabled, variant }: Props) {
  const className = \`btn btn-\${variant}\`;
  return (
    <button type="button" className={className} onClick={onClick} disabled={disabled}>
      {label}
    </button>
  );
}

Button.defaultProps = {
  disabled: false,
  variant: "primary",
};
`;
    const identical = compareRuntime("Button.jsx", original, "Button.tsx", keepDefaults);
    expect(identical.status).toBe("runtime identical");
    expect(identical.allowedChanges).toEqual(["PropTypes removed"]);

    const dropDefaults = keepDefaults.replace(/\nButton\.defaultProps = \{[\s\S]*?\};\n/, "\n");
    const changed = compareRuntime("Button.jsx", original, "Button.tsx", dropDefaults);
    expect(changed.status).toBe("runtime changed");
    expect(changed.diff.join("\n")).toContain("defaultProps");
  });

  it("an added guard, or a changed import, is a runtime change", () => {
    const guard = compareRuntime("a.js", "export function f(x) { return x.y; }\n", "a.ts", "export function f(x: { y: number } | null): number | undefined { if (x === null) return undefined; return x.y; }\n");
    expect(guard.status).toBe("runtime changed");
    const imp = compareRuntime("a.js", 'import { b } from "./b.js";\nexport const a = b;\n', "a.ts", 'import { b } from "./c.js";\nexport const a: number = b;\n');
    expect(imp.status).toBe("runtime changed");
    expect(imp.diff).toEqual(["- imports: ./b", "+ imports: ./c", "- import b from ./b b", "+ import b from ./c b"]);
  });

  it("recipe: a runtime change is sent to repair with the diff; if it still differs the file is needs-human and restored", async () => {
    const repo = gitRepo();
    const originalStorageBytes = fs.readFileSync(path.join(repo, "src/lib/storage.js"));
    // storage.ts adds a guard (runtime change); the repair "fix" doesn't undo it.
    const storageGuarded = STORAGE_TS.replace(
      "  const parsed = parseConfig(rawJson) as Record<string, unknown>;\n  for",
      "  const parsed = parseConfig(rawJson) as Record<string, unknown>;\n  if (parsed === null) return;\n  for",
    );
    const captured: CompleteRequest[] = [];
    const t = createApiTeacherChannel(
      createMockProvider(DEFAULT_CONFIG, {
        respond: (req) => {
          captured.push(req);
          const user = req.messages[0]!.content;
          if (user.includes("Migrate ALL of the following")) {
            return [fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/storage.ts", storageGuarded)].join("\n");
          }
          if (req.system.includes("repairing failed")) return "no edits";
          return RECIPE_TEXT;
        },
      }),
    );
    const result = await runRecipeStep(repo, {
      teacher: t,
      coveringSet: ["src/lib/format.js", "src/lib/storage.js"],
      config: config({ maxRepairAttempts: 1 }),
    });

    // The repair request carried the runtime diff, as data.
    const repair = captured.find((r) => r.system.includes("repairing failed"))!;
    const prompt = repair.messages[0]!.content;
    expect(prompt).toContain("Runtime behaviour changed");
    expect(prompt).toContain('<runtime-diff file="src/lib/storage.ts">');
    expect(prompt).toContain("+     if (parsed === null)");

    // Still different after repairs → needs-human, original restored byte for byte.
    const storage = result.files.find((f) => f.from === "src/lib/storage.js")!;
    expect(storage.passed).toBe(false);
    expect(storage.needsHuman).toContain("Runtime behaviour changed");
    expect(exists(repo, "src/lib/storage.ts")).toBe(false);
    expect(fs.readFileSync(path.join(repo, "src/lib/storage.js")).equals(originalStorageBytes)).toBe(true);

    // The other covering file passed and the recipe was written from it.
    expect(result.files.find((f) => f.from === "src/lib/format.js")!.passed).toBe(true);
    expect(read(repo, ".lithify/recipe.md")).toContain("# Recipe");
  });
});

// ==== B. CRLF/LF =============================================================

describe("B. line endings: ignored by the change check, originals restored byte for byte", () => {
  it("an LF rewrite of a CRLF+BOM original is not drift; rollback restores the exact original bytes", () => {
    const repo = path.join(tmpDir, "eol");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    const originalBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]), // BOM
      Buffer.from("export function f(a) {\r\n  return a;\r\n}\r\n", "utf8"),
    ]);
    const abs = path.join(repo, "src", "a.js");
    fs.writeFileSync(abs, originalBytes);
    const originalText = fs.readFileSync(abs, "utf8");
    const guard = new FileGuard(repo, { "src/a.js": originalText }, {}, { "src/a.js": readBytesB64(abs) });

    // Something (git autocrlf, an editor) rewrites the file with LF endings.
    fs.writeFileSync(abs, originalText.replace(/\r\n/g, "\n"), "utf8");
    expect(() => guard.verify([{ from: "src/a.js", target: "src/a.ts" }])).not.toThrow();

    guard.write("src/a.js", "src/a.ts", "export function f(a: number): number {\n  return a;\n}\n");
    // Lithify's own target rewritten CRLF: still "what Lithify wrote".
    const tAbs = path.join(repo, "src", "a.ts");
    fs.writeFileSync(tAbs, fs.readFileSync(tAbs, "utf8").replace(/\n/g, "\r\n"));
    expect(() => guard.readTarget("src/a.ts")).not.toThrow();

    const result = guard.rollback();
    expect(result.restored).toEqual(["src/a.js"]);
    expect(result.removed).toEqual(["src/a.ts"]);
    expect(fs.readFileSync(abs).equals(originalBytes)).toBe(true);
  });

  it("a real content change is still drift", () => {
    const repo = path.join(tmpDir, "eol2");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    const abs = path.join(repo, "src", "a.js");
    fs.writeFileSync(abs, "export const a = 1;\r\n");
    const guard = new FileGuard(repo, { "src/a.js": fs.readFileSync(abs, "utf8") }, {}, { "src/a.js": readBytesB64(abs) });
    fs.writeFileSync(abs, "export const a = 2;\n");
    expect(() => guard.verify([{ from: "src/a.js", target: "src/a.ts" }])).toThrow(/changed since its original was saved/);
  });
});

// ==== C. Blame errors on the file that contains them =========================

describe("C. errors are blamed on the file that contains them", () => {
  function blameRepo(): { repo: string; checker: CheckService } {
    const repo = path.join(tmpDir, "blame");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "b", type: "module" }));
    fs.writeFileSync(path.join(repo, "src", "a.js"), "export function get(x) {\n  return x;\n}\n");
    // An already-migrated importer with its OWN pre-existing error (z).
    fs.writeFileSync(
      path.join(repo, "src", "b.ts"),
      'import { get } from "./a.js";\nexport const s: string = get("s");\nexport const z: number = "oops";\n',
    );
    setupTsconfig(repo);
    return { repo, checker: new CheckService(repo) };
  }

  function migrate(repo: string, checker: CheckService, content: string) {
    const original = read(repo, "src/a.js");
    const baseline = importerBaseline(checker, "src/a.js");
    fs.writeFileSync(path.join(repo, "src", "a.ts"), content);
    fs.rmSync(path.join(repo, "src", "a.js"));
    return evaluateMigration({ checker, absRoot: repo, from: "src/a.js", target: "src/a.ts", originalText: original, baseline });
  }

  it("a failing importer does not fail a good dependency", () => {
    const { repo, checker } = blameRepo();
    try {
      const result = migrate(repo, checker, "export function get(x: string): string {\n  return x;\n}\n");
      // b.ts still has its own error (z), but a.ts is not blamed for it.
      expect(checker.checkFiles(["src/b.ts"]).diagnostics.some((d) => d.file === "src/b.ts")).toBe(true);
      expect(result.fail).toBeUndefined();
    } finally {
      checker.dispose();
    }
  });

  it("a dependency whose new types break an importer fails, with the importer's error named", () => {
    const { repo, checker } = blameRepo();
    try {
      const result = migrate(repo, checker, "export function get(x: number): number {\n  return x;\n}\n");
      expect(result.fail).toBeDefined();
      const blamed = result.fail!.diagnostics.filter((d) => d.file === "src/b.ts");
      // Only the NEW errors on line 2 (argument and assignment types) — never
      // the importer's own pre-existing error on line 3 (`z`).
      expect(blamed.length).toBeGreaterThan(0);
      expect(blamed.every((d) => d.line === 2)).toBe(true);
      expect(blamed.every((d) => d.message.startsWith("[breaks importer src/b.ts]"))).toBe(true);
      // a.ts's own file is clean: it fails only because of what it breaks.
      expect(result.fail!.diagnostics.filter((d) => d.file === "src/a.ts")).toEqual([]);
    } finally {
      checker.dispose();
    }
  });
});

// ==== config.exclude ========================================================

describe("config.exclude keeps build scripts out of migration", () => {
  it("excluded files stay in the scan and graph but never enter a batch or the covering set", async () => {
    const { scanRepo } = await import("../src/scan/scan.ts");
    const { selectCoveringSet } = await import("../src/recipe/covering.ts");
    const repo = gitRepo();
    fs.writeFileSync(path.join(repo, "build.mjs"), 'import fs from "node:fs";\nconst data = JSON.parse(fs.readFileSync("x", "utf8"));\nexport default data;\n');
    const scan = scanRepo(repo, { exclude: ["build.mjs"] });
    const build = scan.files.find((f) => f.path === "build.mjs")!;
    expect(build.excluded).toBe(true);
    expect(scan.batches.flatMap((b) => b.files)).not.toContain("build.mjs");
    expect(selectCoveringSet(scan.files)).not.toContain("build.mjs");
    // Without the pattern it would be migrated.
    expect(scanRepo(repo).batches.flatMap((b) => b.files)).toContain("build.mjs");
  });
});

// ==== Signatures =============================================================

describe("signatures of migrated imports", () => {
  it("small files are given whole; large files as declarations without bodies", () => {
    expect(importContext("m.ts", MATH_TS)).toBe(MATH_TS);
    const big = Array.from({ length: 40 }, (_, i) => `export function f${i}(a: number): number {\n  return a + ${i};\n}`).join("\n");
    const ctx = importContext("big.ts", big);
    expect(ctx).toBe(extractSignatures("big.ts", big));
    expect(ctx).toContain("export declare function f0(a: number): number;");
    expect(ctx).not.toContain("return a +");
  });
});

// ==== The student apply loop =================================================

describe("student apply loop (mock models, git fixture)", () => {
  it("1–3, 6, 7: branch, setup/recipe/batch commits, dependency order, shared checks, failures stay JS, attempts recorded", async () => {
    const repo = gitRepo();
    const mathJsBytes = fs.readFileSync(path.join(repo, "src/lib/math.js"));
    // math.ts changes behaviour (runtime) → must fail and stay JS.
    const s = student({ ...GOOD_STUDENT, "src/lib/math.ts": MATH_TS.replace("return value;", "return value + 0;") });
    const result = await runPipeline(repo, pipelineOptions(s));
    const state = result.state;

    // 1. A new branch, one commit per step/batch, nothing left uncommitted.
    expect(state.branch).toMatch(/^lithify\/\d{8}-\d{6}$/);
    expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(state.branch);
    const log = git(repo, ["log", "--format=%s", "main..HEAD"]).trim().split("\n").reverse();
    expect(log).toEqual([
      "lithify: TypeScript setup",
      "lithify: recipe covering set (2 file(s) migrated by the teacher)",
      "lithify: batch 1/2 (depth 0): 2 first-try, 0 repaired, 1 needs-human",
      "lithify: batch 2/2 (depth 1): 1 first-try, 0 repaired, 0 needs-human",
    ]);
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("");

    // 2. Dependency order: batch 1 before batch 2 (stats imports math).
    expect(state.plan!.batches.map((b) => b.files)).toEqual([
      ["src/lib/cycle-a.js", "src/lib/cycle-b.js", "src/lib/math.js"],
      ["src/lib/stats.js"],
    ]);
    // The student got the recipe and the source.
    const statsReq = s.requests.find((r) => r.files?.[0] === "src/lib/stats.ts")!;
    expect(statsReq.messages[0]!.content).toContain("<recipe>");
    expect(statsReq.messages[0]!.content).toContain('<target-source file="src/lib/stats.js">');
    // Covering targets are passed as migrated-import context when imported.
    const cycleReq = s.requests.find((r) => r.files?.[0] === "src/lib/cycle-b.ts")!;
    expect(cycleReq.messages[0]!.content).not.toContain("<migrated-import");

    // 3/6. math.ts failed the runtime check; two teacher repair rounds did not
    // fix it → needs-human, original JS restored byte for byte.
    expect(result.failed).toEqual([]);
    expect(result.needsHuman.map((r) => r.from)).toEqual(["src/lib/math.js"]);
    expect(result.needsHuman[0]!.reasons[0]).toContain("repairs exhausted after 2 rounds");
    expect(result.needsHuman[0]!.reasons[0]).toContain("Runtime behaviour changed");
    expect(exists(repo, "src/lib/math.ts")).toBe(false);
    expect(fs.readFileSync(path.join(repo, "src/lib/math.js")).equals(mathJsBytes)).toBe(true);
    expect(result.passed.map((r) => r.from).sort()).toEqual(["src/lib/cycle-a.js", "src/lib/cycle-b.js", "src/lib/stats.js"]);
    expect(read(repo, "src/lib/stats.ts")).toBe(STATS_TS);

    // 7. Every attempt: model, class, cost, latency, result.
    const attempts = readAttempts(repo);
    const studentAttempts = attempts.filter((a) => a.role === "student");
    expect(studentAttempts).toHaveLength(4);
    for (const a of studentAttempts) {
      expect(a).toMatchObject({
        role: "student",
        model: "deepseek-v4p1-flash-1214-ultrafast",
        modelClass: "open",
        costUsd: 0.0001,
        costSource: "api",
        attempt: 1,
        recipeVersion: 1,
      });
      expect(typeof a.latencyMs).toBe("number");
    }
    expect(studentAttempts.find((a) => a.file === "src/lib/math.js")!.result).toBe("failed");
    expect(studentAttempts.filter((a) => a.result === "passed")).toHaveLength(3);
    const teacherAttempts = attempts.filter((a) => a.role === "teacher");
    expect(teacherAttempts).toHaveLength(2);
    expect(teacherAttempts.map((a) => a.result)).toEqual(["failed", "needs-human"]);
    expect(teacherAttempts.every((a) => a.recipeVersion === 1 && a.groupSize === 1)).toBe(true);

    // Whole-project check over every migrated file.
    expect(state.finalProjectCheck).toEqual({ ok: true, errorCount: 0, filesWithErrors: [] });
  });

  it("2: migrated imports are given to the student (signatures/source)", async () => {
    const repo = gitRepo();
    const s = student(GOOD_STUDENT);
    await runPipeline(repo, pipelineOptions(s));
    const statsReq = s.requests.find((r) => r.files?.[0] === "src/lib/stats.ts")!;
    expect(statsReq.messages[0]!.content).toContain('<migrated-import file="src/lib/math.ts">');
    expect(statsReq.messages[0]!.content).toContain("export function average(numbers: number[]): number");
  });

  it("2: concurrency is limited", async () => {
    const repo = gitRepo();
    let inFlight = 0;
    let maxInFlight = 0;
    const s = student(GOOD_STUDENT, {
      onCall: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight -= 1;
      },
    });
    await runPipeline(repo, { ...pipelineOptions(s), config: config({ concurrency: 2 }) });
    expect(maxInFlight).toBe(2); // batch 1 has 3 files
  }, 30_000);

  it("3: student output goes through integrity checks too (dropped exports fail)", async () => {
    const repo = gitRepo();
    const s = student({ ...GOOD_STUDENT, "src/lib/math.ts": "export function clamp(value: number, min: number, max: number): number {\n  if (value < min) return min;\n  if (value > max) return max;\n  return value;\n}\n" });
    const result = await runPipeline(repo, pipelineOptions(s));
    const math = result.needsHuman.find((r) => r.from === "src/lib/math.js")!;
    expect(math.reasons[0]).toContain("Missing compared with the original: exports average, sum");
  });

  it("1: refuses to start on a dirty repo", async () => {
    const repo = gitRepo();
    fs.appendFileSync(path.join(repo, "src/lib/math.js"), "// local change\n");
    await expect(runPipeline(repo, pipelineOptions(student(GOOD_STUDENT)))).rejects.toThrow(PipelineError);
    await expect(runPipeline(repo, pipelineOptions(student(GOOD_STUDENT)))).rejects.toThrow(/uncommitted changes[\s\S]*src\/lib\/math\.js/);
    expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("main");
  });

  it("5: --limit N migrates only the first N files in dependency order", async () => {
    const repo = gitRepo();
    const s = student(GOOD_STUDENT);
    const result = await runPipeline(repo, { ...pipelineOptions(s), limit: 2 });
    expect(s.calls).toEqual(["src/lib/cycle-a.ts", "src/lib/cycle-b.ts"]);
    expect(result.state.plan!.excludedByLimit).toBe(2);
    expect(exists(repo, "src/lib/math.js")).toBe(true);
    expect(exists(repo, "src/lib/stats.js")).toBe(true);
    expect(exists(repo, "src/lib/cycle-a.ts")).toBe(true);
  });

  it("4: a usage limit stops cleanly; resume finishes without repeating finished files", async () => {
    const repo = gitRepo();
    let calls = 0;
    const limited = student(GOOD_STUDENT, {
      onCall: () => {
        calls += 1;
        if (calls === 2) throw new UsageLimitError("Provider usage limit reached (429).");
      },
    });
    const first = runPipeline(repo, { ...pipelineOptions(limited), config: config({ concurrency: 1 }) });
    await expect(first).rejects.toBeInstanceOf(PipelineStopped);

    const saved = readPipelineState(repo)!;
    expect(saved.done).toBe(false);
    expect(saved.files["src/lib/cycle-a.js"]!.status).toBe("passed");
    expect(saved.files["src/lib/cycle-b.js"]!.status).toBe("pending");
    // Progress was saved after the finished file, and the working tree holds
    // only Lithify's own uncommitted work.
    expect(exists(repo, "src/lib/cycle-a.ts")).toBe(true);

    const resumed = student(GOOD_STUDENT);
    const result = await runPipeline(repo, { ...pipelineOptions(resumed), config: config({ concurrency: 1 }) });
    expect(resumed.calls).toEqual(["src/lib/cycle-b.ts", "src/lib/math.ts", "src/lib/stats.ts"]); // not cycle-a
    expect(result.passed).toHaveLength(4);
    expect(result.state.done).toBe(true);
    expect(readAttempts(repo).filter((a) => a.file === "src/lib/cycle-a.js")).toHaveLength(1);
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("tests: baseline before migration and after each batch, with the tsx loader on mixed .js/.ts", async () => {
    const repo = gitRepo({ nodeModules: true });
    const result = await runPipeline(repo, { ...pipelineOptions(student(GOOD_STUDENT)), runTests: true });
    expect(result.state.testBaseline).toMatchObject({ command: "node --test", ok: true, passed: 4, failed: 0 });
    for (const batch of result.state.plan!.batches) {
      expect(batch.test).toMatchObject({ command: "node --import tsx --test", verdict: "pass", passed: 4, failed: 0 });
    }
    // test/format.test.js was not migrated (migrateTests: false) and still
    // imports ../src/lib/format.js and math.js, now .ts files.
    expect(exists(repo, "test/format.test.js")).toBe(true);
    expect(exists(repo, "src/lib/math.ts")).toBe(true);
  });
});

// ==== CLI: run --teacher handoff --limit ====================================

describe("CLI: lithify run --teacher handoff --limit, then resume", () => {
  it("waits for the teacher (60), resumes into the student loop, lists failures", async () => {
    const repo = gitRepo();
    // Student = default mock (never valid TS): every student file fails and stays JS.
    expect(await main(["run", repo, "--teacher", "handoff", "--provider", "mock", "--limit", "2"])).toBe(60);
    expect(stdout).toContain("Created branch lithify/");

    const writeResponse = (body: string) => {
      const pendingFile = path.join(repo, ".lithify", "teacher", "pending.json");
      const pending = (
        fs.existsSync(pendingFile)
          ? JSON.parse(fs.readFileSync(pendingFile, "utf8"))
          : (JSON.parse(read(repo, ".lithify/run-state.json")) as { pending: unknown }).pending
      ) as { requestId: string; inputHash: string; responseFile: string };
      fs.writeFileSync(
        path.join(repo, ...pending.responseFile.split("/")),
        `<!-- lithify-teacher-response\nid: ${pending.requestId}\ninputHash: ${pending.inputHash}\nmodel: claude-opus-5-5\n-->\n${body}\n`,
      );
    };
    writeResponse([fileBlock("src/lib/format.ts", FORMAT_TS), fileBlock("src/lib/storage.ts", STORAGE_TS)].join("\n"));
    stdout = "";
    // Covering files are written (uncommitted) while the recipe request is out:
    // resume must accept those as Lithify's own work.
    expect(await main(["resume", repo])).toBe(60);
    expect(exists(repo, "src/lib/format.ts")).toBe(true);

    writeResponse(RECIPE_TEXT);
    stdout = "";
    // Student (default mock) produces no usable code → one grouped teacher
    // repair request for both failed files in the batch.
    expect(await main(["resume", repo])).toBe(60);
    const pending = JSON.parse(read(repo, ".lithify/teacher/pending.json")) as { kind: string };
    expect(pending.kind).toBe("batch-repair");

    writeResponse([fileBlock("src/lib/cycle-a.ts", CYCLE_A_TS), fileBlock("src/lib/cycle-b.ts", CYCLE_B_TS)].join("\n"));
    stdout = "";
    expect(await main(["resume", repo])).toBe(0);
    expect(stdout).toContain("teacher (covering set): 2 migrated");
    expect(stdout).toContain("student: 0 first-try, 2 repaired, 0 needs-human; 2 not attempted (--limit)");
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("a second `run` while one is in progress points to resume", async () => {
    const repo = gitRepo();
    expect(await main(["run", repo, "--teacher", "handoff", "--provider", "mock"])).toBe(60);
    expect(await main(["run", repo, "--teacher", "handoff", "--provider", "mock"])).toBe(1);
    expect(stderr).toContain("already in progress");
  });
});
