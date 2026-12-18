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

/** Strip ANSI colour/style escape sequences (mocha, vitest, jest colour). */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/**
 * Parse pass/fail counts from common test reporters, colours stripped:
 * - Node's test runner (spec: "ℹ pass 4", TAP: "# pass 4");
 * - mocha (any reporter, incl. dot): "323 passing (702ms)", "2 failing" —
 *   mocha omits the "failing" line when nothing failed, which means 0;
 * - vitest: "Tests  10 passed | 2 failed (12)";
 * - jest: "Tests:       2 failed, 10 passed, 12 total".
 */
export function parseTestSummary(output: string): { passed: number | null; failed: number | null } {
  const text = stripAnsi(output);

  const nodePass = /(?:^|\n)\s*(?:ℹ|#)\s*pass\s+(\d+)/.exec(text);
  const nodeFail = /(?:^|\n)\s*(?:ℹ|#)\s*fail\s+(\d+)/.exec(text);
  if (nodePass !== null || nodeFail !== null) {
    return { passed: nodePass ? Number(nodePass[1]) : null, failed: nodeFail ? Number(nodeFail[1]) : null };
  }

  const mochaPass = /(?:^|\n)\s*(\d+)\s+passing\b/.exec(text);
  const mochaFail = /(?:^|\n)\s*(\d+)\s+failing\b/.exec(text);
  if (mochaPass !== null || mochaFail !== null) {
    return { passed: mochaPass ? Number(mochaPass[1]) : 0, failed: mochaFail ? Number(mochaFail[1]) : 0 };
  }

  const vitest = /(?:^|\n)\s*Tests\s+(.*?)\(\d+\)/.exec(text);
  if (vitest !== null) {
    const line = vitest[1] ?? "";
    const passed = /(\d+)\s+passed/.exec(line);
    const failed = /(\d+)\s+failed/.exec(line);
    return { passed: passed ? Number(passed[1]) : 0, failed: failed ? Number(failed[1]) : 0 };
  }

  const jest = /(?:^|\n)\s*Tests:\s+(.*?\d+\s+total)/.exec(text);
  if (jest !== null) {
    const line = jest[1] ?? "";
    const passed = /(\d+)\s+passed/.exec(line);
    const failed = /(\d+)\s+failed/.exec(line);
    return { passed: passed ? Number(passed[1]) : 0, failed: failed ? Number(failed[1]) : 0 };
  }

  return { passed: null, failed: null };
}

/** Fill in counts a stored result is missing (e.g. a baseline recorded by an
 *  older Lithify that could not read mocha's output) from its output tail. */
export function withParsedCounts<T extends { passed: number | null; failed: number | null; outputTail?: string }>(run: T): T {
  if ((run.passed !== null && run.failed !== null) || run.outputTail === undefined) return run;
  const parsed = parseTestSummary(run.outputTail);
  return { ...run, passed: run.passed ?? parsed.passed, failed: run.failed ?? parsed.failed };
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
  const base = baseline !== undefined ? withParsedCounts(baseline) : undefined;
  const now = withParsedCounts(current);
  if (now.ok) {
    return base !== undefined && !base.ok ? "fixed" : "pass";
  }
  if (base !== undefined && !base.ok) {
    if (base.failed === null || now.failed === null) return "unknown";
    if (now.failed > base.failed) return "new-failure";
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
