import fs from "node:fs";
import path from "node:path";
import { LITHIFY_DIAG, diag, evaluateMigration, importerBaseline } from "../apply/evaluate.ts";
import { DriftError, FileGuard, contentHash } from "../apply/guard.ts";
import { migratedImports } from "../apply/migratedImports.ts";
import { CheckService } from "../check/checker.ts";
import type { DiagnosticInfo } from "../check/checker.ts";
import { detectDevDependencies, installDevDependencies } from "../check/deps.ts";
import type { InstallRunner } from "../check/deps.ts";
import { ensureGitExclude } from "../check/gitExclude.ts";
import { planRename } from "../check/renames.ts";
import { classifyTestResult, detectTestCommand, runTestCommand } from "../check/testRunner.ts";
import type { CommandRunner, TestRunResult } from "../check/testRunner.ts";
import { setupTsconfig } from "../check/tsconfig.ts";
import type { LithifyConfig } from "../config.ts";
import {
  CostLimitError,
  HttpError,
  TransientCallError,
  TruncatedResponseError,
  UsageLimitError,
} from "../providers/http.ts";
import type { TruncatedCallInfo } from "../providers/http.ts";
import { MAX_MAX_TOKENS, scaledMaxTokens } from "../providers/teacher.ts";
import type { TeacherChannel } from "../providers/teacher.ts";
import { parseTeacherBlocks, stripCodeFence } from "../providers/teacherResponse.ts";
import type { CompleteResponse, ModelProvider } from "../providers/types.ts";
import { studentSystemPrompt, studentUserPrompt } from "../prompts/student.ts";
import { currentRecipe, rejudgeConflicts } from "../recipe/learn.ts";
import { recordRuntimeChecks, runRecipeStep } from "../recipe/recipe.ts";
import { repairFailedFiles, unusableReason } from "../repair/batchRepair.ts";
import { scanRepo } from "../scan/scan.ts";
import { branchName, commitAll, createBranch, currentBranch, dirtyPaths, headCommit, isGitRepo } from "./git.ts";
import { MIGRATED, appendAttempt, readPipelineState, saveCandidate, writePipelineState } from "./state.ts";
import type { BatchRecord, BatchTestResult, FileRecord, PipelineState } from "./state.ts";
import type { PipelineLiveEvent } from "../ui/events.ts";
import { PipelineError, PipelineStopped, STOPPED_EXIT_CODE } from "./errors.ts";

export { PipelineError, PipelineStopped, STOPPED_EXIT_CODE };

/** Interval between "Waiting for N in-flight call(s)" lines while stopping. */
export const STOP_WAIT_LOG_MS = 30_000;

/**
 * Coordinates stopping a run with calls in flight: says why at once, cancels
 * the calls by aborting their signals and names them, and prints a waiting
 * line every `waitLogMs` for any call that has not settled yet.
 */
export class RunControl {
  private readonly inflight = new Map<number, { file: string; controller: AbortController }>();
  private nextId = 1;
  private stopError: PipelineStopped | undefined;
  private waitTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly progress: (message: string) => void,
    private readonly waitLogMs: number = STOP_WAIT_LOG_MS,
  ) {}

  get stopping(): boolean {
    return this.stopError !== undefined;
  }

  get stopFailure(): PipelineStopped | undefined {
    return this.stopError;
  }

  register(file: string, controller: AbortController): number {
    const id = this.nextId++;
    this.inflight.set(id, { file, controller });
    if (this.stopError !== undefined) controller.abort();
    return id;
  }

  unregister(id: number): void {
    this.inflight.delete(id);
    if (this.inflight.size === 0) this.clearTimer();
  }

  private names(): string[] {
    return [...this.inflight.values()].map((call) => call.file);
  }

  /** Record why the run is stopping; first call wins. Returns the error. */
  stop(err: PipelineStopped): PipelineStopped {
    if (this.stopError === undefined) {
      this.stopError = err;
      const names = this.names();
      this.progress(`Stopping: ${err.message}`);
      if (names.length > 0) {
        this.progress(`Cancelling ${names.length} in-flight call(s): ${names.join(", ")}`);
        for (const call of this.inflight.values()) call.controller.abort();
        this.startTimer();
      }
    }
    return this.stopError;
  }

  private startTimer(): void {
    if (this.waitTimer !== undefined) return;
    this.waitTimer = setInterval(() => {
      const names = this.names();
      if (names.length === 0) {
        this.clearTimer();
        return;
      }
      this.progress(`Waiting for ${names.length} in-flight call(s): ${names.join(", ")}`);
    }, this.waitLogMs);
    this.waitTimer.unref?.();
  }

  private clearTimer(): void {
    if (this.waitTimer !== undefined) {
      clearInterval(this.waitTimer);
      this.waitTimer = undefined;
    }
  }
}

export interface PipelineOptions {
  config: LithifyConfig;
  teacher: TeacherChannel;
  student: ModelProvider;
  /** Migrate only the next N student files (dependency order). */
  limit?: number | undefined;
  /** A finished run may continue with new files (`lithify run` again). */
  continueRun?: boolean;
  /** Repair failed files from earlier batches only — no student calls. */
  repairOnly?: boolean;
  /** Install dev dependencies in the target (default true). */
  installDeps?: boolean;
  installRunner?: InstallRunner;
  /** Run the repo's tests (baseline + after batches). Default true. */
  runTests?: boolean;
  testRunner?: CommandRunner;
  now?: () => Date;
  onProgress?: (message: string) => void;
  /** How often to print a waiting line while a stopping run drains in-flight
   *  calls (default 30 s; tests may shorten it). */
  stopWaitLogMs?: number;
  /** Live UI hook: receives structured events as the run progresses. */
  onEvent?: (event: PipelineLiveEvent) => void;
}

export interface PipelineResult {
  state: PipelineState;
  /** Student first-try passes. */
  passed: FileRecord[];
  /** Student passes that needed a retry (cut-off retry): never first-try. */
  passedOnRetry: FileRecord[];
  /** Teacher repairs that passed. */
  repaired: FileRecord[];
  /** Given up: original JS in place, reasons recorded. */
  needsHuman: FileRecord[];
  /** Still waiting for a repair round (e.g. stopped between steps). */
  failed: FileRecord[];
  /** Not attempted yet. */
  pending: FileRecord[];
}

/**
 * The full pipeline on a target repo (BRIEF.md §4–6): branch
 * `lithify/<timestamp>`, TypeScript setup, the teacher recipe step, then
 * per batch: student attempts → teacher repairs (grouped, max 2 rounds) →
 * whole-project check → tests → one commit.
 *
 * Every step saves progress to `.lithify/pipeline.json`; `lithify resume`
 * continues where it stopped without repeating finished work. A finished
 * run continues with new files on the same branch and recipe (`continueRun`).
 */
export async function runPipeline(repoRoot: string, options: PipelineOptions): Promise<PipelineResult> {
  const absRoot = path.resolve(repoRoot);
  const { config } = options;
  const now = options.now ?? (() => new Date());
  const progress = options.onProgress ?? (() => {});
  const runTests = options.runTests ?? true;

  if (!isGitRepo(absRoot)) throw new PipelineError(`${absRoot} is not a git working tree.`);
  ensureGitExclude(absRoot);

  // ---- Start (clean repo, new branch), resume, or continue ----
  let state = readPipelineState(absRoot);
  let recheckCandidates = false;
  if (state === undefined) {
    if (options.repairOnly === true) throw new PipelineError("Nothing to repair: there is no Lithify run in this repo yet.");
    state = startFresh(absRoot, options, now);
    progress(`Created branch ${state.branch} (from ${state.baseBranch} @ ${state.baseCommit.slice(0, 8)}).`);
  } else {
    checkResumable(absRoot, state);
    if (state.recipeDone) rejudgeLoggedConflicts(absRoot, state, config, now(), progress);
    recheckCandidates = options.repairOnly === true || !state.done;
    if (state.done && options.repairOnly !== true) {
      if (options.continueRun !== true) {
        throw new PipelineError(
          `The Lithify run on ${state.branch} is finished. Continue it with new files: lithify run <repo> [--limit N]`,
        );
      }
      state.done = false;
      delete state.finalProjectCheck;
      delete state.finalTest;
      state.options.limit = options.limit ?? null;
      state.activeCommand = "run";
      state.plan = state.plan ?? { batches: [], excludedByLimit: 0 };
      writePipelineState(absRoot, state);
      const added = extendPlan(absRoot, state, config, options.limit);
      writePipelineState(absRoot, state);
      progress(
        added > 0
          ? `Continuing on ${state.branch} with recipe v${currentRecipe(absRoot).version}: ${added} new file(s)` +
              (state.plan.excludedByLimit > 0 ? `; ${state.plan.excludedByLimit} more left for later.` : ".")
          : "No new files to migrate.",
      );
    }
    delete state.stopped;
  }
  const finalState = state;
  const save = (): void => writePipelineState(absRoot, finalState);
  finalState.activeCommand = options.repairOnly === true ? "repair-only" : "run";
  finalState.options.provider = config.provider;
  finalState.options.teacherMode = config.teacherMode;
  save();

  const checker = new CheckService(absRoot);
  try {
    if (options.repairOnly === true) {
      await repairOnly(absRoot, finalState, options, checker, save, progress, recheckCandidates);
    } else {
      await fullRun(absRoot, finalState, options, checker, save, progress, runTests, recheckCandidates);
    }
  } catch (err) {
    if (err instanceof PipelineStopped) {
      finalState.stopped = err.message;
      save();
    }
    throw err;
  } finally {
    checker.dispose();
  }
  return resultOf(finalState);
}

function startFresh(absRoot: string, options: PipelineOptions, now: () => Date): PipelineState {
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
  const state: PipelineState = {
    version: 1,
    branch,
    baseBranch,
    baseCommit,
    startedAt: now().toISOString(),
    options: {
      provider: options.config.provider,
      teacherMode: options.config.teacherMode,
      limit: options.limit ?? null,
    },
    activeCommand: "run",
    recipeDone: false,
    coveringTargets: {},
    coveringNeedsHuman: {},
    files: {},
    done: false,
  };
  writePipelineState(absRoot, state);
  return state;
}

/** Resume / continue: rules once rejected as "conflict" are judged again
 *  (the conflict check may have been fixed since). Runs before any student
 *  call, so the next attempts already see the new recipe version. */
function rejudgeLoggedConflicts(
  absRoot: string,
  state: PipelineState,
  config: LithifyConfig,
  at: Date,
  progress: (m: string) => void,
): void {
  const passed = [
    ...Object.values(state.files).filter((r) => MIGRATED.has(r.status)).map((r) => r.target),
    ...Object.values(state.coveringTargets),
  ];
  const result = rejudgeConflicts(absRoot, passed, config, at);
  if (result.newVersion !== undefined) {
    const added = result.decisions.filter((d) => d.outcome === "added").length;
    progress(`Recipe v${result.newVersion}: ${added} rule(s) re-judged and added (earlier logged as conflicts).`);
  }
}

function checkResumable(absRoot: string, state: PipelineState): void {
  const branch = currentBranch(absRoot);
  if (branch !== state.branch) {
    throw new PipelineError(`This run lives on branch ${state.branch}, but ${branch} is checked out. Run: git checkout ${state.branch}`);
  }
  const allowed = allowedDirty(absRoot, state);
  const unexpected = dirtyPaths(absRoot).filter((p) => !allowed.has(p));
  if (unexpected.length > 0) {
    throw new PipelineError(`Refusing to continue: files changed outside Lithify:\n${unexpected.map((p) => `  ${p}`).join("\n")}`);
  }
}

async function fullRun(
  absRoot: string,
  state: PipelineState,
  options: PipelineOptions,
  checker: CheckService,
  save: () => void,
  progress: (m: string) => void,
  runTests: boolean,
  recheckCandidates: boolean,
): Promise<void> {
  const { config } = options;
  const control = new RunControl(progress, options.stopWaitLogMs ?? STOP_WAIT_LOG_MS);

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

  // ---- 2. Teacher recipe (once per run; never redone) ----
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
    if (options.onEvent !== undefined) {
      for (const f of recipe.files) {
        if (!f.passed) continue;
        options.onEvent({
          type: "covering_pass",
          file: f.from,
          target: f.to,
          result: "passed",
          model: "claude",
          modelClass: "closed",
          costDeltaUsd: 0,
          attempt: 1,
          firstTry: true,
        });
      }
      options.onEvent({ type: "recipe_version", version: recipe.recipeVersion, ok: true, costDeltaUsd: 0 });
    }
  }

  // ---- 3. Plan: dependency-ordered batches, optional --limit ----
  if (state.plan === undefined) {
    state.plan = { batches: [], excludedByLimit: 0 };
    const added = extendPlan(absRoot, state, config, options.limit);
    save();
    progress(
      `Plan: ${added} file(s) in ${state.plan.batches.length} batch(es)` +
        (state.plan.excludedByLimit > 0 ? `; ${state.plan.excludedByLimit} more left for later (--limit).` : "."),
    );
  }

  // ---- 4. Per batch: student → repair → project check → tests → commit ----
  for (const batch of state.plan.batches) {
    if (batch.committed !== undefined) continue;
    const recipe = currentRecipe(absRoot); // later batches use the newest recipe
    const pending = batch.files.filter((f) => state.files[f]!.status === "pending");
    if (pending.length > 0) {
      progress(`Batch ${batch.index + 1}/${state.plan.batches.length} (depth ${batch.depth}): ${pending.length} file(s), recipe v${recipe.version}.`);
      await runPool(pending, config.concurrency, (from) =>
        migrateFile(absRoot, state, state.files[from]!, recipe, checker, options.student, save, {
          config,
          control,
          progress,
          onEvent: options.onEvent,
        }),
      ).catch((err: unknown) => {
        save();
        throw err;
      });
    }

    projectCheckWithReverts(absRoot, state, batch.files, checker, save, "failed");
    const failedHere = batch.files.filter((f) => state.files[f]!.status === "failed");
    if (failedHere.length > 0) {
      const repair = await repairFailedFiles(
        {
          absRoot,
          state,
          teacher: options.teacher,
          checker,
          config,
          save,
          progress,
          recheckCandidates,
          ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
        },
        failedHere,
      );
      progress(
        `Repairs: ${repair.repaired.length} repaired, ${repair.needsHuman.length} needs-human` +
          (repair.rechecked.length > 0
            ? `, ${repair.rechecked.length} rechecked and accepted (${repair.recheckedFirstTry.length} first-try)`
            : "") +
          ".",
      );
    }
    batch.projectCheck = projectCheckWithReverts(absRoot, state, batch.files, checker, save, "needs-human");

    if (runTests && config.testEachBatch) {
      batch.test = batchTest(absRoot, config, state.testBaseline ?? undefined, options.testRunner);
      progress(`Tests after batch ${batch.index + 1}: ${batch.test.verdict} (${summarizeTest(batch.test)})`);
    }
    if (options.onEvent !== undefined) {
      options.onEvent({
        type: "batch_check",
        batch: batch.index,
        depth: batch.depth,
        files: batch.files,
        ok: batch.projectCheck?.ok ?? true,
        errorCount: batch.projectCheck?.errorCount ?? 0,
        test:
          batch.test === undefined
            ? null
            : { verdict: batch.test.verdict, passed: batch.test.passed, failed: batch.test.failed },
        costDeltaUsd: 0,
      });
    }
    const records = batch.files.map((f) => state.files[f]!);
    const counts = countStatuses(records);
    const firstTry = records.filter(isFirstTry).length;
    const onRetry = records.filter((r) => r.status === "passed" && !isFirstTry(r)).length;
    const pendingLeft = records.filter((r) => r.status === "pending");
    const commit = commitAll(
      absRoot,
      `lithify: batch ${batch.index + 1}/${state.plan.batches.length} (depth ${batch.depth}): ` +
        `${firstTry} first-try${onRetry > 0 ? `, ${onRetry} passed on retry` : ""}, ` +
        `${counts.repaired} repaired, ${counts["needs-human"]} needs-human`,
    );
    // A batch with files left pending (timeout / network error) stays open so
    // `lithify resume` retries them; passed files were still committed.
    if (pendingLeft.length === 0) batch.committed = commit ?? "none";
    for (const from of batch.files) {
      delete state.files[from]!.originalB64;
      delete state.files[from]!.writtenHash;
    }
    save();
  }

  // ---- 5. Final whole-project check (the only basis for "every file passes") ----
  const final = checker.checkProject(migratedTargets(state));
  state.finalProjectCheck = {
    ok: final.ok,
    errorCount: final.diagnostics.length + final.escapeHatchCount,
    filesWithErrors: [...new Set(final.diagnostics.map((d) => d.file))].sort(),
  };
  const stillPending = Object.values(state.files).filter((r) => r.status === "pending");
  if (stillPending.length > 0) {
    state.stopped = `${stillPending.length} file(s) left pending after a timeout or network error. Continue with: lithify resume <repo>`;
    state.done = false;
    save();
    options.onEvent?.({ type: "run_done", ok: false, costDeltaUsd: 0 });
    return;
  }
  if (runTests && !config.testEachBatch) {
    state.finalTest = batchTest(absRoot, config, state.testBaseline ?? undefined, options.testRunner);
  }
  state.done = true;
  save();
  options.onEvent?.({ type: "run_done", ok: true, costDeltaUsd: 0 });
}

/** --repair-only: repair every failed file from earlier batches, then one
 *  commit. No student calls; pending files are left for `resume`. */
async function repairOnly(
  absRoot: string,
  state: PipelineState,
  options: PipelineOptions,
  checker: CheckService,
  save: () => void,
  progress: (m: string) => void,
  recheckCandidates: boolean,
): Promise<void> {
  if (!state.recipeDone) throw new PipelineError("Nothing to repair yet: the recipe step has not finished. Use `lithify resume <repo>`.");
  const failed = Object.values(state.files).filter((r) => r.status === "failed").map((r) => r.from);
  const pending = Object.values(state.files).filter((r) => r.status === "pending").length;
  if (failed.length === 0) {
    progress(`No failed files to repair.${pending > 0 ? ` ${pending} file(s) are still pending a student attempt — continue with: lithify resume <repo>` : ""}`);
    state.activeCommand = "run";
    save();
    return;
  }
  const summary = await repairFailedFiles(
    {
      absRoot,
      state,
      teacher: options.teacher,
      checker,
      config: options.config,
      save,
      progress,
      recheckCandidates,
      ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
    },
    failed,
  );
  projectCheckWithReverts(absRoot, state, failed, checker, save, "needs-human");
  const repaired = failed.filter((f) => state.files[f]!.status === "repaired").length;
  const needsHuman = failed.filter((f) => state.files[f]!.status === "needs-human").length;
  const commit = commitAll(absRoot, `lithify: repairs: ${repaired} repaired, ${needsHuman} needs-human`);
  if (commit !== undefined) (state.repairCommits ??= []).push(commit);
  for (const from of failed) {
    delete state.files[from]!.originalB64;
    delete state.files[from]!.writtenHash;
  }
  const final = checker.checkProject(migratedTargets(state));
  state.finalProjectCheck = {
    ok: final.ok,
    errorCount: final.diagnostics.length + final.escapeHatchCount,
    filesWithErrors: [...new Set(final.diagnostics.map((d) => d.file))].sort(),
  };
  state.activeCommand = "run";
  save();
  progress(`Repair-only pass: ${summary.repaired.length} repaired, ${summary.needsHuman.length} needs-human.`);
}

/**
 * Add new batches for files not yet in the run (dependency order), up to
 * `limit`. Returns how many files were added. Already-attempted files —
 * including failed and needs-human ones — are never re-planned.
 */
function extendPlan(absRoot: string, state: PipelineState, config: LithifyConfig, limit: number | undefined): number {
  const plan = state.plan!;
  const scan = scanRepo(absRoot, { migrateTests: config.migrateTests, exclude: config.exclude });
  const skip = new Set([...Object.keys(state.coveringTargets), ...Object.keys(state.coveringNeedsHuman), ...Object.keys(state.files)]);
  const importsOf = new Map(scan.files.map((f) => [f.path, f.imports]));
  let remaining = limit ?? Number.POSITIVE_INFINITY;
  let excluded = 0;
  let added = 0;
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
    const index = plan.batches.length;
    plan.batches.push({ index, depth: batch.depth, files });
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
        repairRounds: 0,
      };
      added += 1;
    }
  }
  plan.excludedByLimit = excluded;
  return added;
}

/** One student attempt for one file: prompt, call, the shared checks. A reply
 *  cut off at max tokens is retried once with double the limit (recorded as a
 *  second attempt, never first-try). */
async function migrateFile(
  absRoot: string,
  state: PipelineState,
  rec: FileRecord,
  recipe: { text: string; version: number },
  checker: CheckService,
  student: ModelProvider,
  save: () => void,
  run: {
    config: LithifyConfig;
    control: RunControl;
    progress: (message: string) => void;
    onEvent?: ((event: PipelineLiveEvent) => void) | undefined;
  },
): Promise<void> {
  const { config, control, progress } = run;
  const emit = run.onEvent ?? (() => {});
  const abs = path.join(absRoot, ...rec.from.split("/"));
  const log = (
    attempt: number,
    result: "passed" | "failed" | "error" | "needs-human",
    response: CompleteResponse | undefined,
    latencyMs: number,
    info?: TruncatedCallInfo,
    reasonsOverride?: string[],
  ) =>
    appendAttempt(absRoot, {
      timestamp: new Date().toISOString(),
      file: rec.from,
      target: rec.target,
      batch: rec.batch,
      attempt,
      role: "student",
      model: response?.modelUsed ?? info?.modelUsed ?? null,
      modelClass: response?.modelClass ?? info?.modelClass ?? null,
      costUsd: response !== undefined ? response.costUsd : info?.costUsd ?? null,
      costSource: response?.costSource ?? info?.costSource ?? null,
      latencyMs,
      result,
      reasons: reasonsOverride ?? rec.reasons,
      recipeVersion: recipe.version,
      ...(response !== undefined
        ? {
            inputTokens: response.inputTokens,
            outputTokens: response.outputTokens,
            cacheReadTokens: response.cacheReadTokens ?? 0,
            cacheWriteTokens: response.cacheWriteTokens ?? 0,
          }
        : info !== undefined
          ? {
              inputTokens: info.inputTokens,
              outputTokens: info.outputTokens,
              cacheReadTokens: info.cacheReadTokens ?? 0,
              cacheWriteTokens: info.cacheWriteTokens ?? 0,
            }
          : {}),
      ...(result === "passed" ? { firstTry: attempt === 1 } : {}),
    });

  let attemptNumber = rec.attempts + 1;
  if (!fs.existsSync(abs)) {
    rec.status = "needs-human";
    rec.reasons = [`${rec.from} no longer exists`];
    rec.attempts = attemptNumber;
    log(attemptNumber, "needs-human", undefined, 0);
    save();
    progress(`Done ${rec.from}: needs-human (${rec.from} no longer exists)`);
    return;
  }
  const source = fs.readFileSync(abs, "utf8");
  const bytes = fs.readFileSync(abs).toString("base64");
  const rename = planRename(rec.from, source);
  if (!rename.ok) {
    rec.status = "needs-human";
    rec.reasons = [rename.message];
    rec.attempts = attemptNumber;
    log(attemptNumber, "needs-human", undefined, 0);
    save();
    progress(`Done ${rec.from}: needs-human (${rename.message})`);
    return;
  }

  const system = studentSystemPrompt();
  const user = studentUserPrompt({
    recipe: recipe.text,
    path: rec.from,
    source,
    target: rename.to,
    imports: migratedImports(absRoot, rec.from, source),
  });

  let maxTokens = scaledMaxTokens(system + user, "student");
  let retried = false;
  let response: CompleteResponse | undefined;
  let latencyMs = 0;
  for (;;) {
    if (control.stopping) {
      save();
      throw control.stopFailure ?? new PipelineStopped("Run stopped.", "cost-limit");
    }
    const controller = new AbortController();
    const callId = control.register(rename.to, controller);
    emit({ type: "student_start", file: rec.from, target: rename.to, attempt: attemptNumber, costDeltaUsd: 0 });
    const started = Date.now();
    let timedOut = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new TransientCallError(`per-attempt deadline of ${config.timeoutMs}ms exceeded`, "timeout"));
      }, config.timeoutMs);
    });
    deadline.catch(() => {});
    try {
      const call = student.complete({
        role: "student",
        system,
        messages: [{ role: "user", content: user }],
        maxTokens,
        files: [rename.to],
        signal: controller.signal,
      });
      call.catch(() => {});
      response = await Promise.race([call, deadline]);
      latencyMs = Date.now() - started;
      break;
    } catch (err) {
      latencyMs = Date.now() - started;
      if (err instanceof UsageLimitError) {
        control.unregister(callId); // this call has already ended; do not name it as in flight
        throw control.stop(new PipelineStopped(err.message, "usage-limit"));
      }
      if (err instanceof CostLimitError) {
        control.unregister(callId);
        throw control.stop(new PipelineStopped(err.message, "cost-limit"));
      }
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
        control.unregister(callId);
        throw control.stop(new PipelineStopped(`Authentication failed (${err.status}).`, "auth"));
      }
      if (control.stopping) {
        // Cancelled because another call stopped the run: leave the file pending.
        save();
        throw control.stopFailure ?? new PipelineStopped("Run stopped.", "cost-limit");
      }
      const message = err instanceof Error ? err.message : String(err);
      if (timedOut || err instanceof TransientCallError) {
        // Timeout or network error: not a failed file. It stays pending so the
        // next attempt (on resume) starts fresh as a first attempt.
        rec.status = "pending";
        rec.reasons = [];
        delete rec.fail;
        delete rec.unusable;
        delete rec.candidateFile;
        delete rec.candidateFirstTry;
        log(attemptNumber, "error", undefined, latencyMs, undefined, [
          timedOut ? `timeout: ${message}` : `transient: ${message}`,
        ]);
        save();
        progress(`Pending ${rec.from} -> ${rec.target}: ${message} (left pending; not counted as failed)`);
        emit({
          type: "student_result",
          file: rec.from,
          target: rec.target,
          attempt: attemptNumber,
          result: "error",
          model: null,
          modelClass: null,
          costUsd: null,
          costDeltaUsd: 0,
          firstTry: false,
          reasons: [timedOut ? `timeout: ${message}` : `transient: ${message}`],
        });
        return;
      }
      // No usable output: the repair asks the teacher for the whole file.
      const truncated = err instanceof TruncatedResponseError;
      const info = truncated ? err.info : undefined;
      rec.status = "failed";
      rec.target = rename.to;
      rec.attempts = attemptNumber;
      rec.reasons = [truncated ? `truncated: ${message}` : `model error: ${message}`];
      rec.fail = {
        diagnostics: [diag(rename.to, truncated ? LITHIFY_DIAG.truncated : LITHIFY_DIAG.modelError, rec.reasons[0]!)],
        escapeHatches: [],
        missingExports: [],
        missingDeclarations: [],
      };
      rec.unusable = truncated ? "the student's reply was cut off" : "the student call failed";
      delete rec.candidateFile;
      log(attemptNumber, "error", undefined, latencyMs, info);
      if (truncated && !retried) {
        retried = true;
        attemptNumber += 1;
        maxTokens = Math.min(MAX_MAX_TOKENS, maxTokens * 2);
        save();
        continue;
      }
      progress(`Done ${rec.from} -> ${rec.target}: failed (${response?.modelUsed ?? "no reply"}): ${rec.reasons[0] ?? "failed"}`);
      emit({
        type: "student_result",
        file: rec.from,
        target: rec.target,
        attempt: attemptNumber,
        result: "error",
        model: info?.modelUsed ?? null,
        modelClass: info?.modelClass ?? null,
        costUsd: info?.costUsd ?? null,
        costDeltaUsd: info?.costUsd ?? 0,
        firstTry: false,
        reasons: rec.reasons,
      });
      save();
      return;
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      control.unregister(callId);
    }
  }

  const blocks = parseTeacherBlocks(response.text);
  const content = blocks.files.find((f) => f.path === rename.to)?.content ?? `${stripCodeFence(response.text)}\n`;

  // Synchronous from here: baseline, guarded write, checks, maybe restore.
  const guard = new FileGuard(absRoot, { [rec.from]: source }, {}, { [rec.from]: bytes });
  const baseline = importerBaseline(checker, rec.from);
  guard.verify([{ from: rec.from, target: rename.to }]); // DriftError: stop, nothing changed
  guard.write(rec.from, rename.to, content);
  const evaluation = evaluateMigration({ checker, absRoot, from: rec.from, target: rename.to, originalText: source, baseline });
  rec.target = rename.to;
  rec.attempts = attemptNumber;
  if (evaluation.fail !== undefined) {
    guard.rollback([rec.from]); // stays as the original JS, byte for byte
    rec.status = "failed";
    rec.fail = evaluation.fail;
    rec.candidateFile = saveCandidate(absRoot, rename.to, content);
    rec.candidateFirstTry = attemptNumber === 1;
    const unusable = unusableReason(evaluation.fail, content);
    if (unusable !== undefined) rec.unusable = unusable;
    else delete rec.unusable;
    rec.reasons = [
      ...evaluation.fail.diagnostics.slice(0, 8).map((d) => `${d.file}${d.line > 0 ? `:${d.line}` : ""} TS${d.code}: ${d.message}`),
      ...evaluation.fail.escapeHatches.map((h) => `escape hatch ${h.kind} at line ${h.line}: ${h.text}`),
    ];
    log(attemptNumber, "failed", response, latencyMs);
    progress(
      `Done ${rec.from} -> ${rec.target}: failed (${response.modelUsed}, ${formatCallCost(response.costUsd)}): ${rec.reasons[0] ?? "failed"}`,
    );
    emit({
      type: "student_result",
      file: rec.from,
      target: rename.to,
      attempt: attemptNumber,
      result: "failed",
      model: response.modelUsed,
      modelClass: response.modelClass ?? null,
      costUsd: response.costUsd,
      costDeltaUsd: response.costUsd ?? 0,
      firstTry: false,
      reasons: rec.reasons,
    });
  } else {
    rec.status = "passed";
    rec.firstTry = attemptNumber === 1;
    rec.reasons = [];
    rec.recipeVersion = recipe.version;
    rec.originalB64 = bytes;
    rec.writtenHash = contentHash(content);
    delete rec.candidateFile;
    delete rec.candidateFirstTry;
    delete rec.rechecked;
    if (evaluation.runtime !== undefined) recordRuntimeChecks(path.join(absRoot, ".lithify"), [evaluation.runtime]);
    log(attemptNumber, "passed", response, latencyMs);
    progress(
      `Done ${rec.from} -> ${rec.target}: passed (${attemptNumber === 1 ? "first try" : "retry"}, ${response.modelUsed}, ${formatCallCost(response.costUsd)})`,
    );
    emit({
      type: "student_result",
      file: rec.from,
      target: rename.to,
      attempt: attemptNumber,
      result: "passed",
      model: response.modelUsed,
      modelClass: response.modelClass ?? null,
      costUsd: response.costUsd,
      costDeltaUsd: response.costUsd ?? 0,
      firstTry: attemptNumber === 1,
      reasons: [],
    });
  }
  save();
}

function formatCallCost(costUsd: number | null): string {
  return costUsd === null ? "unpriced" : `$${costUsd.toFixed(4)}`;
}

/**
 * Whole-project check. A migrated file (of `files`) with errors in ITS OWN
 * file is reverted to its original: before repairs it becomes "failed" (so
 * the teacher can repair it); after repairs it becomes "needs-human".
 */
function projectCheckWithReverts(
  absRoot: string,
  state: PipelineState,
  files: readonly string[],
  checker: CheckService,
  save: () => void,
  revertTo: "failed" | "needs-human",
): { ok: boolean; errorCount: number; filesWithErrors: string[] } {
  for (;;) {
    const result = checker.checkProject(migratedTargets(state));
    const withErrors = new Set(result.diagnostics.map((d) => d.file));
    const offenders = files
      .map((f) => state.files[f]!)
      .filter((r) => MIGRATED.has(r.status) && withErrors.has(r.target));
    if (offenders.length === 0) {
      return {
        ok: result.ok,
        errorCount: result.diagnostics.length + result.escapeHatchCount,
        filesWithErrors: [...withErrors].sort(),
      };
    }
    for (const rec of offenders) {
      const targetAbs = path.join(absRoot, ...rec.target.split("/"));
      const content = fs.existsSync(targetAbs) ? fs.readFileSync(targetAbs, "utf8") : undefined;
      const original = Buffer.from(rec.originalB64 ?? "", "base64").toString("utf8");
      const guard = new FileGuard(
        absRoot,
        { [rec.from]: original },
        rec.writtenHash !== undefined ? { [rec.target]: rec.writtenHash } : {},
        rec.originalB64 !== undefined ? { [rec.from]: rec.originalB64 } : {},
      );
      guard.rollback([rec.from]);
      const own: DiagnosticInfo[] = result.diagnostics.filter((d) => d.file === rec.target);
      const reason = own[0] !== undefined ? `project check: ${own[0].file}:${own[0].line} TS${own[0].code}: ${own[0].message}` : "project check failed";
      const wasFirstTry = rec.status === "passed" && (rec.firstTry ?? rec.attempts === 1);
      rec.status = revertTo;
      rec.candidateFirstTry = wasFirstTry;
      delete rec.firstTry;
      rec.reasons = [reason];
      rec.fail = {
        diagnostics: own.length > 0 ? own : [diag(rec.target, LITHIFY_DIAG.projectCheck, reason)],
        escapeHatches: [],
        missingExports: [],
        missingDeclarations: [],
      };
      if (content !== undefined) rec.candidateFile = saveCandidate(absRoot, rec.target, content);
      delete rec.unusable;
      delete rec.originalB64;
      delete rec.writtenHash;
    }
    save();
  }
}

function migratedTargets(state: PipelineState): string[] {
  return [
    ...Object.values(state.coveringTargets),
    ...Object.values(state.files).filter((r) => MIGRATED.has(r.status)).map((r) => r.target),
  ];
}

function countStatuses(records: readonly FileRecord[]): Record<FileRecord["status"], number> {
  const counts = { pending: 0, passed: 0, failed: 0, repaired: 0, "needs-human": 0 };
  for (const r of records) counts[r.status] += 1;
  return counts;
}

function isFirstTry(rec: FileRecord): boolean {
  return rec.status === "passed" && (rec.firstTry ?? rec.attempts === 1);
}

function resultOf(state: PipelineState): PipelineResult {
  const records = Object.values(state.files);
  return {
    state,
    passed: records.filter(isFirstTry),
    passedOnRetry: records.filter((r) => r.status === "passed" && !isFirstTry(r)),
    repaired: records.filter((r) => r.status === "repaired"),
    needsHuman: records.filter((r) => r.status === "needs-human"),
    failed: records.filter((r) => r.status === "failed"),
    pending: records.filter((r) => r.status === "pending"),
  };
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

function baselineTest(absRoot: string, config: LithifyConfig, runner: CommandRunner | undefined): TestRunResult | null {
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

export function summarizeTest(run: { ok: boolean; exitCode: number | null; passed: number | null; failed: number | null }): string {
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
