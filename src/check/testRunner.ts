import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface TestRunResult {
  /** The command that was actually executed. */
  command: string;
  ok: boolean;
  exitCode: number | null;
  passed: number | null;
  failed: number | null;
  outputTail: string;
  durationMs: number;
  ranAt: string;
}

export interface TestBaseline extends TestRunResult {
  repoRoot: string;
}

export interface RunnerResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => RunnerResult;

export const BASELINE_FILE = "baseline-tests.json";

/** The repo's own test command from package.json `scripts.test`. */
export function detectTestCommand(repoRoot: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    const test = pkg.scripts?.["test"];
    return typeof test === "string" && test.trim() !== "" ? test.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Node-based test commands: anything invoked as `node …` / `nodejs …`. */
export function isNodeTestCommand(command: string): boolean {
  return /^\s*node(js)?(\s|$)/.test(command);
}

/**
 * After `.js` files become `.ts`, plain `node --test` fails with
 * ERR_MODULE_NOT_FOUND (a test importing `./format.js` finds no file). Run
 * Node-based commands with the tsx loader (`node --import tsx …`), which maps
 * `.js` specifiers to the migrated `.ts` files. Other runners are unchanged.
 */
export function adaptTestCommand(command: string): string {
  const trimmed = command.trim();
  if (!isNodeTestCommand(trimmed)) return trimmed;
  if (/(^|\s)(--import[= ]tsx|--loader[= ]tsx|-r\s+tsx)(\s|$)/.test(trimmed)) return trimmed;
  return trimmed.replace(/^(node|nodejs)(\s+|$)/, "node --import tsx$2");
}

/** Parse pass/fail counts from Node test reporter output (spec or TAP). */
export function parseTestSummary(output: string): { passed: number | null; failed: number | null } {
  const passMatch = /(?:^|\n)\s*(?:ℹ|#)\s*pass\s+(\d+)/.exec(output);
  const failMatch = /(?:^|\n)\s*(?:ℹ|#)\s*fail\s+(\d+)/.exec(output);
  return {
    passed: passMatch ? Number(passMatch[1]) : null,
    failed: failMatch ? Number(failMatch[1]) : null,
  };
}

export interface RunTestOptions {
  /** Run the tsx-adapted command (use after migration). Default false: run
   *  the repo's command exactly as written (baseline). */
  adapt?: boolean;
  timeoutMs?: number;
  runner?: CommandRunner;
}

export function runTestCommand(
  repoRoot: string,
  command: string,
  options: RunTestOptions = {},
): TestRunResult {
  const finalCommand = options.adapt === true ? adaptTestCommand(command) : command.trim();
  const startedAt = Date.now();
  const runner = options.runner ?? defaultRunner;
  const result = runner(finalCommand, [], repoRoot, options.timeoutMs ?? 300_000);
  const output = `${result.stdout}\n${result.stderr}`;
  const { passed, failed } = parseTestSummary(output);
  return {
    command: finalCommand,
    ok: result.status === 0,
    exitCode: result.status,
    passed,
    failed,
    outputTail: tail(output, 2000),
    durationMs: Date.now() - startedAt,
    ranAt: new Date().toISOString(),
  };
}

/**
 * Record the repo's test result *before* any migration, so failures that
 * already existed are never blamed on Lithify. Returns null when the repo has
 * no test command.
 */
export function recordTestBaseline(repoRoot: string, options: RunTestOptions = {}): TestBaseline | null {
  const absRoot = path.resolve(repoRoot);
  const command = detectTestCommand(absRoot);
  if (command === undefined) return null;
  const run = runTestCommand(absRoot, command, options);
  const baseline: TestBaseline = { ...run, repoRoot: absRoot };
  const dir = path.join(absRoot, ".lithify");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, BASELINE_FILE), JSON.stringify(baseline, null, 2) + "\n", "utf8");
  return baseline;
}

export function readTestBaseline(repoRoot: string): TestBaseline | undefined {
  const file = path.join(path.resolve(repoRoot), ".lithify", BASELINE_FILE);
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as TestBaseline;
  } catch {
    return undefined;
  }
}

export type TestVerdict = "pass" | "fixed" | "same-as-baseline" | "new-failure" | "unknown";

/**
 * Compare a post-migration run to the baseline. A failing run with a failing
 * baseline is "same-as-baseline" only when the failure counts are known and
 * not worse than before; if both runs fail but the counts could not be parsed,
 * the verdict is "unknown" — never a guessed "same-as-baseline".
 */
export function classifyTestResult(
  baseline: TestRunResult | undefined,
  current: TestRunResult,
): TestVerdict {
  if (current.ok) {
    return baseline !== undefined && !baseline.ok ? "fixed" : "pass";
  }
  if (baseline !== undefined && !baseline.ok) {
    if (baseline.failed === null || current.failed === null) return "unknown";
    if (current.failed > baseline.failed) return "new-failure";
    return "same-as-baseline";
  }
  return "new-failure";
}

function defaultRunner(command: string, _args: readonly string[], cwd: string, timeoutMs: number): RunnerResult {
  const res = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    env: process.env,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function tail(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max);
}
