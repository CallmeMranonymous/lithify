import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildInstallArgs,
  detectDevDependencies,
  detectReactMajor,
  installDevDependencies,
  lithifyTypescriptVersion,
  typescriptSpec,
} from "../src/check/deps.ts";
import { ensureGitExclude, LITHIFY_EXCLUDE_ENTRY } from "../src/check/gitExclude.ts";
import {
  adaptTestCommand,
  classifyTestResult,
  detectTestCommand,
  isNodeTestCommand,
  parseTestSummary,
  readTestBaseline,
  recordTestBaseline,
  runTestCommand,
} from "../src/check/testRunner.ts";
import type { TestRunResult } from "../src/check/testRunner.ts";

const FIXTURE = path.resolve("fixtures/demo-js");
const REPO_ROOT = path.resolve(".");

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lithify-tools-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function write(rel: string, content: string): void {
  const abs = path.join(tmpDir, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function copyFixture(): string {
  const repo = path.join(tmpDir, "demo-js");
  fs.cpSync(FIXTURE, repo, { recursive: true });
  return repo;
}

function result(partial: Partial<TestRunResult>): TestRunResult {
  return {
    command: "node --test",
    ok: true,
    exitCode: 0,
    passed: 4,
    failed: 0,
    outputTail: "",
    durationMs: 1,
    ranAt: "2026-12-18T00:00:00.000Z",
    ...partial,
  };
}

describe("dev dependencies", () => {
  it("builds install args with --save-dev and --ignore-scripts", () => {
    const args = buildInstallArgs(["typescript", "tsx"]);
    expect(args).toEqual(["install", "--save-dev", "--ignore-scripts", "typescript", "tsx"]);
  });

  it("passes --ignore-scripts to the installer and reports the command", () => {
    const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
    const install = installDevDependencies("/some/repo", ["typescript", "@types/node"], (command, args, cwd) => {
      calls.push({ command, args, cwd });
      return { status: 0, stdout: "added 2 packages", stderr: "" };
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain("--ignore-scripts");
    expect(calls[0]!.args).toContain("--save-dev");
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["typescript", "@types/node"]));
    expect(calls[0]!.cwd).toBe("/some/repo");
    expect(install.ok).toBe(true);
    expect(install.command).toContain("--ignore-scripts");
  });

  it("reports failure when the installer exits non-zero", () => {
    const install = installDevDependencies("/some/repo", ["typescript"], () => ({
      status: 1,
      stdout: "",
      stderr: "network down",
    }));
    expect(install.ok).toBe(false);
    expect(install.outputTail).toContain("network down");
  });

  it("pins TypeScript to the exact version Lithify uses", () => {
    const installed = (
      JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "node_modules", "typescript", "package.json"), "utf8")) as {
        version: string;
      }
    ).version;
    expect(lithifyTypescriptVersion()).toBe(installed);
    expect(typescriptSpec()).toBe(`typescript@${installed}`);

    const repo = copyFixture();
    const deps = detectDevDependencies(repo);
    expect(deps).toContain(`typescript@${installed}`);
    // Not a bare range — the exact same version Lithify runs on.
    expect(deps).not.toContain("typescript");
  });

  it("matches @types/react to the installed React major and omits @types/react-dom when react-dom is unused", () => {
    const repo = copyFixture(); // react ^18.3.0, no react-dom anywhere
    expect(detectReactMajor(repo)).toBe(18);
    const deps = detectDevDependencies(repo);
    expect(deps).toEqual([
      "@types/node",
      "@types/prop-types",
      "@types/react@^18",
      "tsx",
      typescriptSpec(),
    ]);
    expect(deps.some((d) => d.startsWith("@types/react-dom"))).toBe(false);
  });

  it("adds @types/react-dom matched to the React major when react-dom is used", () => {
    const repo = copyFixture();
    const pkgPath = path.join(repo, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { dependencies: Record<string, string> };
    pkg.dependencies["react-dom"] = "^18.3.0";
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    const deps = detectDevDependencies(repo);
    expect(deps).toContain("@types/react@^18");
    expect(deps).toContain("@types/react-dom@^18");
  });

  it("uses the installed react package major when node_modules/react exists", () => {
    const repo = copyFixture();
    const reactDir = path.join(repo, "node_modules", "react");
    fs.mkdirSync(reactDir, { recursive: true });
    fs.writeFileSync(path.join(reactDir, "package.json"), JSON.stringify({ name: "react", version: "19.1.0" }));
    expect(detectReactMajor(repo)).toBe(19);
    expect(detectDevDependencies(repo)).toContain("@types/react@^19");
  });
});

describe("test command adaptation", () => {
  it("detects the repo test command", () => {
    const repo = copyFixture();
    expect(detectTestCommand(repo)).toBe("node --test");
    expect(detectTestCommand(tmpDir)).toBeUndefined();
  });

  it("recognises Node-based commands", () => {
    expect(isNodeTestCommand("node --test")).toBe(true);
    expect(isNodeTestCommand("node test/run.js")).toBe(true);
    expect(isNodeTestCommand("nodejs --test")).toBe(true);
    expect(isNodeTestCommand("vitest run")).toBe(false);
    expect(isNodeTestCommand("jest")).toBe(false);
  });

  it("runs Node-based commands with the tsx loader", () => {
    expect(adaptTestCommand("node --test")).toBe("node --import tsx --test");
    expect(adaptTestCommand("node --test test/")).toBe("node --import tsx --test test/");
    expect(adaptTestCommand("node test/run.js")).toBe("node --import tsx test/run.js");
  });

  it("does not double-add the loader", () => {
    expect(adaptTestCommand("node --import tsx --test")).toBe("node --import tsx --test");
  });

  it("leaves non-Node runners unchanged", () => {
    expect(adaptTestCommand("vitest run")).toBe("vitest run");
    expect(adaptTestCommand("jest --ci")).toBe("jest --ci");
    expect(adaptTestCommand("mocha")).toBe("mocha");
  });
});

describe("test summary parsing and baseline classification", () => {
  it("parses Node spec-reporter and TAP counts", () => {
    expect(parseTestSummary("ℹ tests 4\nℹ pass 4\nℹ fail 0\n")).toEqual({ passed: 4, failed: 0 });
    expect(parseTestSummary("1..4\n# pass 2\n# fail 1\n")).toEqual({ passed: 2, failed: 1 });
    expect(parseTestSummary("no summary here")).toEqual({ passed: null, failed: null });
  });

  it("does not blame Lithify for failures that existed in the baseline", () => {
    const baselineFail = result({ ok: false, exitCode: 1, passed: 3, failed: 1 });
    expect(classifyTestResult(result({}), result({}))).toBe("pass");
    expect(classifyTestResult(baselineFail, result({ ok: false, exitCode: 1, passed: 3, failed: 1 }))).toBe(
      "same-as-baseline",
    );
    expect(classifyTestResult(baselineFail, result({ ok: false, exitCode: 1, passed: 1, failed: 3 }))).toBe(
      "new-failure",
    );
    expect(classifyTestResult(result({}), result({ ok: false, exitCode: 1, passed: 3, failed: 1 }))).toBe(
      "new-failure",
    );
    expect(classifyTestResult(baselineFail, result({}))).toBe("fixed");
    expect(classifyTestResult(undefined, result({ ok: false, exitCode: 1 }))).toBe("new-failure");
  });

  it("returns 'unknown' when both runs fail and the pass/fail counts are unknown", () => {
    const unparsed = result({ ok: false, exitCode: 1, passed: null, failed: null });
    const unparsedBaseline = result({ ok: false, exitCode: 1, passed: null, failed: null });
    // Both fail, neither count parseable: cannot claim same-as-baseline.
    expect(classifyTestResult(unparsedBaseline, unparsed)).toBe("unknown");
    // Baseline count unknown, current known: still unknown.
    expect(classifyTestResult(unparsedBaseline, result({ ok: false, exitCode: 1, passed: 3, failed: 1 }))).toBe(
      "unknown",
    );
    // Baseline known, current count unknown: still unknown.
    expect(
      classifyTestResult(result({ ok: false, exitCode: 1, passed: 3, failed: 1 }), unparsed),
    ).toBe("unknown");
    // Counts known on both sides: the normal verdicts still apply.
    expect(
      classifyTestResult(
        result({ ok: false, exitCode: 1, passed: 3, failed: 1 }),
        result({ ok: false, exitCode: 1, passed: 3, failed: 1 }),
      ),
    ).toBe("same-as-baseline");
  });

  it("records the pre-migration baseline on disk", () => {
    const repo = copyFixture();
    const baseline = recordTestBaseline(repo);
    expect(baseline).not.toBeNull();
    expect(baseline!.command).toBe("node --test");
    expect(baseline!.ok).toBe(true);
    expect(baseline!.passed).toBe(4);
    expect(baseline!.failed).toBe(0);
    const file = path.join(repo, ".lithify", "baseline-tests.json");
    expect(fs.existsSync(file)).toBe(true);
    expect(readTestBaseline(repo)).toMatchObject({ ok: true, passed: 4, failed: 0 });
  });

  it("returns null when the repo has no test command", () => {
    expect(recordTestBaseline(tmpDir)).toBeNull();
  });
});

describe("node --test against a migrated .ts file (tsx loader)", () => {
  it("plain node --test fails after a .js→.ts rename; the tsx-adapted command passes", () => {
    const repo = copyFixture();
    // Make tsx + typescript resolvable from the temp repo, as an install would.
    const nodeModules = path.join(repo, "node_modules");
    fs.symlinkSync(
      path.join(REPO_ROOT, "node_modules"),
      nodeModules,
      process.platform === "win32" ? "junction" : "dir",
    );

    // Baseline: before migration, the repo's own command passes.
    const baseline = recordTestBaseline(repo);
    expect(baseline?.ok).toBe(true);
    expect(baseline?.passed).toBe(4);

    // Simulate one migrated file: format.js → format.ts. The test file is
    // left untouched and still imports "../src/lib/format.js".
    const jsPath = path.join(repo, "src", "lib", "format.js");
    const tsPath = path.join(repo, "src", "lib", "format.ts");
    const source = fs.readFileSync(jsPath, "utf8");
    // Minimal valid TS: same JS is valid TS except implicit any params.
    fs.writeFileSync(
      tsPath,
      source
        .replace("function formatCurrency(amount, currency)", "function formatCurrency(amount: number, currency: string)")
        .replace("function formatDate(date)", "function formatDate(date: string | Date)")
        .replace("function parseConfig(raw)", "function parseConfig(raw: string)"),
      "utf8",
    );
    fs.rmSync(jsPath);

    const command = detectTestCommand(repo)!;
    const plain = runTestCommand(repo, command, { adapt: false });
    expect(plain.ok).toBe(false);
    expect(plain.outputTail).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);

    const adapted = runTestCommand(repo, command, { adapt: true });
    expect(adapted.command).toBe("node --import tsx --test");
    expect(adapted.ok).toBe(true);
    expect(adapted.passed).toBe(4);
    expect(adapted.failed).toBe(0);
    expect(classifyTestResult(baseline ?? undefined, adapted)).toBe("pass");
  });
});

describe("ensureGitExclude", () => {
  it("adds .lithify/ to .git/info/exclude without touching .gitignore", () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    write(".gitignore", "node_modules/\n");
    const before = fs.readFileSync(path.join(tmpDir, ".gitignore"), "utf8");

    const first = ensureGitExclude(tmpDir);
    expect(first.updated).toBe(true);
    expect(first.excludePath).toBe(path.join(tmpDir, ".git", "info", "exclude"));
    expect(fs.readFileSync(first.excludePath!, "utf8")).toContain(LITHIFY_EXCLUDE_ENTRY);
    // .gitignore is untouched.
    expect(fs.readFileSync(path.join(tmpDir, ".gitignore"), "utf8")).toBe(before);

    // Idempotent: a second call adds nothing.
    const second = ensureGitExclude(tmpDir);
    expect(second.updated).toBe(false);
    const lines = fs
      .readFileSync(first.excludePath!, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim() === LITHIFY_EXCLUDE_ENTRY);
    expect(lines).toHaveLength(1);
  });

  it("preserves existing exclude entries", () => {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    const excludePath = path.join(tmpDir, ".git", "info", "exclude");
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    fs.writeFileSync(excludePath, "# custom\n*.local\n");
    const result = ensureGitExclude(tmpDir);
    expect(result.updated).toBe(true);
    const content = fs.readFileSync(excludePath, "utf8");
    expect(content).toContain("*.local");
    expect(content).toContain(".lithify/");
  });

  it("does nothing outside a git working tree", () => {
    const result = ensureGitExclude(tmpDir);
    expect(result.updated).toBe(false);
    expect(result.reason).toBe("not a git working tree");
  });
});
