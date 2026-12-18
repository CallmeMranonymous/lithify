import fs from "node:fs";
import path from "node:path";
import { evaluateMigration, importerBaseline } from "../apply/evaluate.ts";
import { DriftError, FileGuard, contentHash } from "../apply/guard.ts";
import { importContext } from "../apply/signatures.ts";
import { CheckService } from "../check/checker.ts";
import { detectDevDependencies, installDevDependencies } from "../check/deps.ts";
import type { InstallRunner } from "../check/deps.ts";
import { ensureGitExclude } from "../check/gitExclude.ts";
import { planRename } from "../check/renames.ts";
import {
  classifyTestResult,
  detectTestCommand,
  runTestCommand,
} from "../check/testRunner.ts";
import type { CommandRunner, TestRunResult } from "../check/testRunner.ts";
import { setupTsconfig } from "../check/tsconfig.ts";
import type { LithifyConfig } from "../config.ts";
import { CostLimitError, HttpError, TruncatedResponseError, UsageLimitError } from "../providers/http.ts";
import { scaledMaxTokens } from "../providers/teacher.ts";
import type { TeacherChannel } from "../providers/teacher.ts";
import { parseTeacherBlocks, stripCodeFence } from "../providers/teacherResponse.ts";
import type { CompleteResponse, ModelProvider } from "../providers/types.ts";
import { studentSystemPrompt, studentUserPrompt } from "../prompts/student.ts";
import { recordRuntimeChecks, runRecipeStep } from "../recipe/recipe.ts";
import { scanRepo } from "../scan/scan.ts";
import { branchName, commitAll, createBranch, currentBranch, dirtyPaths, headCommit, isGitRepo } from "./git.ts";
import { appendAttempt, readPipelineState, writePipelineState } from "./state.ts";
import type { BatchRecord, BatchTestResult, FileRecord, PipelineState } from "./state.ts";

/** Exit code: the run stopped cleanly (usage or cost limit) and can resume. */
export const STOPPED_EXIT_CODE = 61;

export class PipelineError extends Error {
  override name = "PipelineError";
}

/** A clean, resumable stop: progress is saved, finished files are not redone. */
export class PipelineStopped extends Error {
  override name = "PipelineStopped";
  constructor(message: string, readonly reason: "usage-limit" | "cost-limit" | "auth") {
    super(message);
  }
}

export interface PipelineOptions {
  config: LithifyConfig;
  teacher: TeacherChannel;
  student: ModelProvider;
  /** Migrate only the first N student files (dependency order). */
  limit?: number | undefined;
  /** Install dev dependencies in the target (default true). */
  installDeps?: boolean;
  installRunner?: InstallRunner;
  /** Run the repo's tests (baseline + after batches). Default true. */
  runTests?: boolean;
  testRunner?: CommandRunner;
  now?: () => Date;
  onProgress?: (message: string) => void;
}

export interface PipelineResult {
  state: PipelineState;
  passed: FileRecord[];
  failed: FileRecord[];
}

/**
 * The full pipeline on a target repo (BRIEF.md §4–5): new branch
 * `lithify/<timestamp>`, TypeScript setup, the teacher recipe step, then the
 * student apply loop in dependency order — one commit per batch.
 *
 * Every step saves progress to `.lithify/pipeline.json`; rerunning (via
 * `lithify resume`) continues where it stopped without repeating finished
 * files. A usage or cost limit stops cleanly (PipelineStopped). Files that
 * fail stay as the original JS and are listed for repairs (milestone 6).
 */
export async function runPipeline(repoRoot: string, options: PipelineOptions): Promise<PipelineResult> {
  const absRoot = path.resolve(repoRoot);
  const { config } = options;
  const now = options.now ?? (() => new Date());
  const progress = options.onProgress ?? (() => {});
  const runTests = options.runTests ?? true;

  if (!isGitRepo(absRoot)) throw new PipelineError(`${absRoot} is not a git working tree.`);
  ensureGitExclude(absRoot);

  // ---- Start (clean repo, new branch) or resume ----
  let state = readPipelineState(absRoot);
  if (state !== undefined && state.done) {
    throw new PipelineError(
      `A previous Lithify run already finished on ${state.branch}. Delete .lithify/pipeline.json to start a new run.`,
    );
  }
  if (state === undefined) {
    const dirty = dirtyPaths(absRoot);
    if (dirty.length > 0) {
      throw new PipelineError(
        `Refusing to start: the repo has uncommitted changes. Commit or stash them first:\n` +
          dirty.slice(0, 20).map((p) => `  ${p}`).join("\n"),
      );
    }
    prepareFreshRecipeState(absRoot);
    const baseBranch = currentBranch(absRoot);
    const baseCommit = headCommit(absRoot);
    const branch = branchName(now());
    createBranch(absRoot, branch);
    state = {
      version: 1,
      branch,
      baseBranch,
      baseCommit,
      startedAt: now().toISOString(),
      options: {
        provider: config.provider,
        teacherMode: config.teacherMode,
        limit: options.limit ?? null,
      },
      recipeDone: false,
      coveringTargets: {},
      coveringNeedsHuman: {},
      files: {},
      done: false,
    };
    writePipelineState(absRoot, state);
    progress(`Created branch ${branch} (from ${baseBranch} @ ${baseCommit.slice(0, 8)}).`);
  } else {
    const branch = currentBranch(absRoot);
    if (branch !== state.branch) {
      throw new PipelineError(`This run lives on branch ${state.branch}, but ${branch} is checked out. Run: git checkout ${state.branch}`);
    }
    const allowed = allowedDirty(absRoot, state);
    const unexpected = dirtyPaths(absRoot).filter((p) => !allowed.has(p));
    if (unexpected.length > 0) {
      throw new PipelineError(
        `Refusing to resume: files changed outside Lithify:\n${unexpected.map((p) => `  ${p}`).join("\n")}`,
      );
    }
    delete state.stopped;
  }
  const save = (): void => writePipelineState(absRoot, state!);

  // ---- 1. TypeScript setup (one commit) ----
  if (state.setupCommit === undefined) {
    const setup = setupTsconfig(absRoot);
    progress(`TypeScript setup: ${setup.moduleSetting} module resolution; check config ${path.relative(absRoot, setup.configPath)}.`);
    if (options.installDeps ?? true) {
      const packages = [...detectDevDependencies(absRoot), ...config.extraDevDependencies];
      const install = installDevDependencies(absRoot, packages, options.installRunner);
      if (!install.ok) throw new PipelineError(`Installing dev dependencies failed:\n${install.outputTail}`);
      progress(`Installed dev dependencies (--ignore-scripts): ${packages.join(", ")}`);
    }
    // Baseline BEFORE any migration, with the same command used after batches.
    state.testBaseline = runTests ? baselineTest(absRoot, config, options.testRunner) : null;
    if (state.testBaseline !== null && state.testBaseline !== undefined) {
      progress(`Test baseline: ${summarizeTest(state.testBaseline)}`);
    }
    state.setupCommit = commitAll(absRoot, "lithify: TypeScript setup") ?? "none";
    save();
  }

  // ---- 2. Teacher recipe (one commit) ----
  if (!state.recipeDone) {
    const recipe = await runRecipeStep(absRoot, { teacher: options.teacher, config }); // may interrupt (handoff)
    for (const f of recipe.files) {
      if (f.passed) state.coveringTargets[f.from] = f.to;
      else state.coveringNeedsHuman[f.from] = f.needsHuman ?? "failed";
    }
    state.recipeDone = true;
    state.recipeCommit =
      commitAll(absRoot, `lithify: recipe covering set (${Object.keys(state.coveringTargets).length} file(s) migrated by the teacher)`) ??
      "none";
    save();
    progress(`Recipe v${recipe.recipeVersion} written; covering set committed.`);
  }

  // ---- 3. Plan: dependency-ordered batches, optional --limit ----
  if (state.plan === undefined) {
    const scan = scanRepo(absRoot, { migrateTests: config.migrateTests, exclude: config.exclude });
    const skip = new Set([...Object.keys(state.coveringTargets), ...Object.keys(state.coveringNeedsHuman)]);
    const importsOf = new Map(scan.files.map((f) => [f.path, f.imports]));
    let remaining = options.limit ?? Number.POSITIVE_INFINITY;
    let excluded = 0;
    const batches: BatchRecord[] = [];
    for (const batch of scan.batches) {
      const files: string[] = [];
      for (const from of batch.files) {
        if (skip.has(from)) continue;
        if (remaining <= 0) {
          excluded += 1;
          continue;
        }
        files.push(from);
        remaining -= 1;
      }
      if (files.length === 0) continue;
      const index = batches.length;
      batches.push({ index, depth: batch.depth, files });
      for (const from of files) {
        const source = fs.readFileSync(path.join(absRoot, ...from.split("/")), "utf8");
        const rename = planRename(from, source);
        state.files[from] = {
          from,
          target: rename.ok ? rename.to : from,
          batch: index,
          status: "pending",
          reasons: [],
          imports: importsOf.get(from) ?? [],
          attempts: 0,
        };
      }
    }
    state.plan = { batches, excludedByLimit: excluded };
    save();
    progress(
      `Plan: ${Object.keys(state.files).length} file(s) in ${batches.length} batch(es)` +
        (excluded > 0 ? `; ${excluded} more left for later (--limit).` : "."),
    );
  }

  // ---- 4. Student apply loop, batch by batch ----
  const recipeText = fs.readFileSync(path.join(absRoot, ".lithify", "recipe.md"), "utf8");
  const checker = new CheckService(absRoot);
  try {
    for (const batch of state.plan.batches) {
      if (batch.committed !== undefined) continue;
      const pending = batch.files.filter((f) => state!.files[f]!.status === "pending");
      if (pending.length > 0) {
        progress(`Batch ${batch.index + 1}/${state.plan.batches.length} (depth ${batch.depth}): ${pending.length} file(s).`);
        await runPool(pending, config.concurrency, (from) =>
          migrateFile(absRoot, state!, state!.files[from]!, recipeText, checker, options.student, save),
        ).catch((err: unknown) => {
          save();
          throw err;
        });
      }

      batch.projectCheck = projectCheckWithReverts(absRoot, state, batch, checker, save);
      if (runTests && config.testEachBatch) {
        batch.test = batchTest(absRoot, config, state.testBaseline ?? undefined, options.testRunner);
        progress(`Tests after batch ${batch.index + 1}: ${batch.test.verdict} (${summarizeTest(batch.test)})`);
      }
      const passedCount = batch.files.filter((f) => state!.files[f]!.status === "passed").length;
      batch.committed =
        commitAll(
          absRoot,
          `lithify: batch ${batch.index + 1}/${state.plan.batches.length} (depth ${batch.depth}): ` +
            `${passedCount} migrated, ${batch.files.length - passedCount} left as JS`,
        ) ?? "none";
      for (const from of batch.files) {
        delete state.files[from]!.originalB64;
        delete state.files[from]!.writtenHash;
      }
      save();
    }

    // ---- 5. Final whole-project check (the only basis for "every file passes") ----
    const migrated = migratedTargets(state);
    const final = checker.checkProject(migrated);
    state.finalProjectCheck = {
      ok: final.ok,
      errorCount: final.diagnostics.length + final.escapeHatchCount,
      filesWithErrors: [...new Set(final.diagnostics.map((d) => d.file))].sort(),
    };
    if (runTests && !config.testEachBatch) {
      state.finalTest = batchTest(absRoot, config, state.testBaseline ?? undefined, options.testRunner);
    }
    state.done = true;
    save();
  } finally {
    checker.dispose();
  }

  const records = Object.values(state.files);
  return {
    state,
    passed: records.filter((r) => r.status === "passed"),
    failed: records.filter((r) => r.status !== "passed"),
  };
}

/** One student attempt for one file: prompt, call, the shared checks. */
async function migrateFile(
  absRoot: string,
  state: PipelineState,
  rec: FileRecord,
  recipeText: string,
  checker: CheckService,
  student: ModelProvider,
  save: () => void,
): Promise<void> {
  const abs = path.join(absRoot, ...rec.from.split("/"));
  const attempt = rec.attempts + 1;
  const log = (result: "passed" | "failed" | "error" | "needs-human", response: CompleteResponse | undefined, latencyMs: number) =>
    appendAttempt(absRoot, {
      timestamp: new Date().toISOString(),
      file: rec.from,
      target: rec.target,
      batch: rec.batch,
      attempt,
      role: "student",
      model: response?.modelUsed ?? null,
      modelClass: response?.modelClass ?? null,
      costUsd: response?.costUsd ?? null,
      costSource: response?.costSource ?? null,
      latencyMs,
      result,
      reasons: rec.reasons,
    });

  if (!fs.existsSync(abs)) {
    rec.status = "failed";
    rec.reasons = [`${rec.from} no longer exists`];
    rec.attempts = attempt;
    log("failed", undefined, 0);
    save();
    return;
  }
  const source = fs.readFileSync(abs, "utf8");
  const bytes = fs.readFileSync(abs).toString("base64");
  const rename = planRename(rec.from, source);
  if (!rename.ok) {
    rec.status = "needs-human";
    rec.reasons = [rename.message];
    rec.attempts = attempt;
    log("needs-human", undefined, 0);
    save();
    return;
  }

  const imports = rec.imports.flatMap((imp) => {
    const target = state.coveringTargets[imp] ?? (state.files[imp]?.status === "passed" ? state.files[imp]!.target : undefined);
    if (target === undefined) return [];
    const targetAbs = path.join(absRoot, ...target.split("/"));
    if (!fs.existsSync(targetAbs)) return [];
    return [{ path: target, context: importContext(target, fs.readFileSync(targetAbs, "utf8")) }];
  });
  const system = studentSystemPrompt();
  const user = studentUserPrompt({ recipe: recipeText, path: rec.from, source, target: rename.to, imports });

  const started = Date.now();
  let response: CompleteResponse;
  try {
    response = await student.complete({
      role: "student",
      system,
      messages: [{ role: "user", content: user }],
      maxTokens: scaledMaxTokens(system + user),
      files: [rename.to],
    });
  } catch (err) {
    const latencyMs = Date.now() - started;
    if (err instanceof UsageLimitError) throw new PipelineStopped(err.message, "usage-limit");
    if (err instanceof CostLimitError) throw new PipelineStopped(err.message, "cost-limit");
    if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
      throw new PipelineStopped(`Authentication failed (${err.status}): ${err.message}`, "auth");
    }
    rec.status = "failed";
    rec.reasons = [err instanceof TruncatedResponseError ? `truncated: ${err.message}` : `model error: ${err instanceof Error ? err.message : String(err)}`];
    rec.attempts = attempt;
    log("error", undefined, latencyMs);
    save();
    return;
  }
  const latencyMs = Date.now() - started;

  const blocks = parseTeacherBlocks(response.text);
  const content = (blocks.files.find((f) => f.path === rename.to)?.content ?? `${stripCodeFence(response.text)}\n`);

  // Synchronous from here: baseline, guarded write, checks, maybe restore.
  const guard = new FileGuard(absRoot, { [rec.from]: source }, {}, { [rec.from]: bytes });
  const baseline = importerBaseline(checker, rec.from);
  guard.verify([{ from: rec.from, target: rename.to }]); // DriftError: stop, nothing changed
  guard.write(rec.from, rename.to, content);
  const evaluation = evaluateMigration({
    checker,
    absRoot,
    from: rec.from,
    target: rename.to,
    originalText: source,
    baseline,
  });
  rec.target = rename.to;
  rec.attempts = attempt;
  if (evaluation.fail !== undefined) {
    guard.rollback([rec.from]); // stays as the original JS, byte for byte
    rec.status = "failed";
    rec.reasons = [
      ...evaluation.fail.diagnostics.slice(0, 8).map((d) => `${d.file}${d.line > 0 ? `:${d.line}` : ""} TS${d.code}: ${d.message}`),
      ...evaluation.fail.escapeHatches.map((h) => `escape hatch ${h.kind} at line ${h.line}: ${h.text}`),
    ];
    log("failed", response, latencyMs);
  } else {
    rec.status = "passed";
    rec.reasons = [];
    rec.originalB64 = bytes;
    rec.writtenHash = contentHash(content);
    if (evaluation.runtime !== undefined) recordRuntimeChecks(path.join(absRoot, ".lithify"), [evaluation.runtime]);
    log("passed", response, latencyMs);
  }
  save();
}

/**
 * Whole-project check after a batch. A file of THIS batch with errors in its
 * own file (not passed per file, but broken in the whole program) is
 * reverted to its original and marked failed; repeat until stable.
 */
function projectCheckWithReverts(
  absRoot: string,
  state: PipelineState,
  batch: BatchRecord,
  checker: CheckService,
  save: () => void,
): { ok: boolean; errorCount: number; filesWithErrors: string[] } {
  for (;;) {
    const result = checker.checkProject(migratedTargets(state));
    const withErrors = new Set(result.diagnostics.map((d) => d.file));
    const offenders = batch.files
      .map((f) => state.files[f]!)
      .filter((r) => r.status === "passed" && withErrors.has(r.target));
    if (offenders.length === 0) {
      return {
        ok: result.ok,
        errorCount: result.diagnostics.length + result.escapeHatchCount,
        filesWithErrors: [...withErrors].sort(),
      };
    }
    for (const rec of offenders) {
      const original = Buffer.from(rec.originalB64 ?? "", "base64").toString("utf8");
      const guard = new FileGuard(
        absRoot,
        { [rec.from]: original },
        rec.writtenHash !== undefined ? { [rec.target]: rec.writtenHash } : {},
        rec.originalB64 !== undefined ? { [rec.from]: rec.originalB64 } : {},
      );
      guard.rollback([rec.from]);
      const first = result.diagnostics.find((d) => d.file === rec.target);
      rec.status = "failed";
      rec.reasons = [`project check: ${first !== undefined ? `${first.file}:${first.line} TS${first.code}: ${first.message}` : "errors in the whole-program check"}`];
      delete rec.originalB64;
      delete rec.writtenHash;
    }
    save();
  }
}

function migratedTargets(state: PipelineState): string[] {
  return [
    ...Object.values(state.coveringTargets),
    ...Object.values(state.files).filter((r) => r.status === "passed").map((r) => r.target),
  ];
}

/** Run up to `limit` tasks at once; a failing task stops new starts, waits
 *  for the in-flight ones, then rethrows the first error. */
async function runPool<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (firstError === undefined && next < items.length) {
      const item = items[next++]!;
      try {
        await task(item);
      } catch (err) {
        firstError ??= err;
      }
    }
  });
  await Promise.all(workers);
  if (firstError !== undefined) throw firstError;
}

function testCommandFor(absRoot: string, config: LithifyConfig): { command: string; adapt: boolean } | undefined {
  if (config.testCommand !== null) return { command: config.testCommand, adapt: false };
  const command = detectTestCommand(absRoot);
  return command === undefined ? undefined : { command, adapt: true };
}

function baselineTest(
  absRoot: string,
  config: LithifyConfig,
  runner: CommandRunner | undefined,
): TestRunResult | null {
  const test = testCommandFor(absRoot, config);
  if (test === undefined) return null;
  // Baseline: the configured command, or the repo's script exactly as written.
  return runTestCommand(absRoot, test.command, { adapt: false, ...(runner !== undefined ? { runner } : {}) });
}

function batchTest(
  absRoot: string,
  config: LithifyConfig,
  baseline: TestRunResult | undefined,
  runner: CommandRunner | undefined,
): BatchTestResult {
  const test = testCommandFor(absRoot, config);
  if (test === undefined) {
    return { command: "(none)", verdict: "unknown", ok: false, exitCode: null, passed: null, failed: null };
  }
  const run = runTestCommand(absRoot, test.command, { adapt: test.adapt, ...(runner !== undefined ? { runner } : {}) });
  return {
    command: run.command,
    verdict: classifyTestResult(baseline, run),
    ok: run.ok,
    exitCode: run.exitCode,
    passed: run.passed,
    failed: run.failed,
  };
}

function summarizeTest(run: { ok: boolean; exitCode: number | null; passed: number | null; failed: number | null }): string {
  return `exit ${run.exitCode ?? "?"}, ${run.passed ?? "?"} passing, ${run.failed ?? "?"} failing`;
}

/** Paths a resumed run may find modified: files Lithify itself touches. */
function allowedDirty(absRoot: string, state: PipelineState): Set<string> {
  const allowed = new Set<string>(["tsconfig.json", "package.json", "package-lock.json"]);
  for (const [from, target] of Object.entries(state.coveringTargets)) {
    allowed.add(from);
    allowed.add(target);
  }
  for (const rec of Object.values(state.files)) {
    allowed.add(rec.from);
    allowed.add(rec.target);
  }
  // Covering files the recipe step wrote while it is still in progress
  // (e.g. waiting for a handoff response).
  const runStateFile = path.join(absRoot, ".lithify", "run-state.json");
  if (fs.existsSync(runStateFile)) {
    const runState = JSON.parse(fs.readFileSync(runStateFile, "utf8")) as { targets?: Record<string, string> };
    for (const [from, target] of Object.entries(runState.targets ?? {})) {
      allowed.add(from);
      allowed.add(target);
    }
  }
  return allowed;
}

/** A fresh pipeline owns its recipe step: refuse an unfinished standalone
 *  recipe, and set a finished one aside so the recipe reruns on this branch. */
function prepareFreshRecipeState(absRoot: string): void {
  const runStateFile = path.join(absRoot, ".lithify", "run-state.json");
  if (!fs.existsSync(runStateFile)) return;
  const runState = JSON.parse(fs.readFileSync(runStateFile, "utf8")) as { stepPosition?: string };
  if (runState.stepPosition !== "done") {
    throw new PipelineError(
      "A standalone `lithify recipe` step is still in progress (.lithify/run-state.json). Finish it with `lithify resume`, or delete .lithify/run-state.json.",
    );
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fs.renameSync(runStateFile, path.join(absRoot, ".lithify", `run-state.previous-${stamp}.json`));
  const teacherDir = path.join(absRoot, ".lithify", "teacher");
  if (fs.existsSync(teacherDir)) fs.renameSync(teacherDir, path.join(absRoot, ".lithify", `teacher.previous-${stamp}`));
}

export { DriftError };
