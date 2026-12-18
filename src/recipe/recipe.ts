import fs from "node:fs";
import path from "node:path";
import { applyEdits } from "../apply/edits.ts";
import { LITHIFY_DIAG, diag, evaluateMigration, importerBaseline } from "../apply/evaluate.ts";
import { DriftError, FileGuard, readBytesB64 } from "../apply/guard.ts";
import type { PlannedWrite, RollbackResult } from "../apply/guard.ts";
import { originalDeclarationText } from "../apply/integrity.ts";
import { CheckService } from "../check/checker.ts";
import type { DiagnosticInfo } from "../check/checker.ts";
import { ensureGitExclude } from "../check/gitExclude.ts";
import { planRename } from "../check/renames.ts";
import type { RuntimeCheck } from "../check/runtimeEquivalence.ts";
import { loadTargetConfig } from "../config.ts";
import type { LithifyConfig } from "../config.ts";
import { estimateTokens } from "../providers/cost.ts";
import { CostLimitError, UsageLimitError } from "../providers/http.ts";
import { TeacherHandoffInterrupt, clearRunState } from "../providers/handoff.ts";
import type { FailInfo, RunState } from "../providers/handoff.ts";
import { createMockProvider } from "../providers/mock.ts";
import { createApiTeacherChannel, scaledMaxTokens } from "../providers/teacher.ts";
import type { TeacherChannel, TeacherReply, TeacherRequest } from "../providers/teacher.ts";
import { analyzeSource } from "../scan/patterns.ts";
import { coveringSystemPrompt, coveringUserPrompt } from "../prompts/migrate.ts";
import { repairSystemPrompt, repairUserPrompt } from "../prompts/repair.ts";
import type { RepairFileInput } from "../prompts/repair.ts";
import { recipeSystemPrompt, recipeUserPrompt } from "../prompts/recipe.ts";
import type { MigrationPair } from "../prompts/recipe.ts";
import { scanRepo } from "../scan/scan.ts";
import { selectCoveringSet } from "./covering.ts";

export { LITHIFY_DIAG };

export interface RecipeFileOutcome {
  from: string;
  to: string;
  /** 1 = passed first try; 2+ = needed repairs. */
  attempts: number;
  passed: boolean;
  diagnostics: DiagnosticInfo[];
  escapeHatches: FailInfo["escapeHatches"];
  /** Behaviour check: types stripped vs the original. */
  runtime?: RuntimeCheck;
  /** Set when repairs ran out: the original was restored. */
  needsHuman?: string;
}

export interface RecipeStepResult {
  repoRoot: string;
  coveringSet: string[];
  files: RecipeFileOutcome[];
  recipePath: string;
  recipeVersion: number;
  recipeText: string;
  recipeTokenEstimate: number;
}

export interface RecipeStepOptions {
  /** Teacher channel (API or handoff). Default: API channel over the mock provider. */
  teacher?: TeacherChannel;
  /** Override covering-set selection (tests). */
  coveringSet?: readonly string[];
  config?: LithifyConfig;
}

/** The step failed; originals were restored and generated files removed. */
export class RecipeStepFailure extends Error {
  override name = "RecipeStepFailure";
  constructor(message: string, readonly rollback: RollbackResult) {
    super(message);
  }
}

/** The handoff channel's state capabilities (compile-time only). */
interface HandoffChannel extends TeacherChannel {
  readState(): RunState | undefined;
  writeState(state: RunState): void;
}

const RUNTIME_CHECK_FILE = "runtime-check.json";

/**
 * The recipe step (teacher, once per repo), grouped for handoff mode:
 *
 * 1. Scan, then pick the covering set (2–3 files, never tests).
 * 2. ONE teacher request migrates all covering files (full files). Every
 *    model-written file goes through the shared evaluator (integrity,
 *    compiler with per-file blame, escape hatches, runtime equivalence).
 *    Failures go to grouped repair rounds (all failing files in one request,
 *    search/replace edits only), up to `maxRepairAttempts`. A file that
 *    still fails is marked needs-human and its original restored; the step
 *    continues with the files that passed (and fails only if none did).
 * 3. ONE teacher request writes recipe.md from the actual migrations.
 *
 * Safety: every write/delete is guarded against outside changes (DriftError:
 * nothing changed); on failure the originals are restored byte for byte,
 * generated files removed and the run state cleared for a clean restart.
 * Waiting for a handoff is not a failure. `.lithify/` is kept out of git via
 * .git/info/exclude.
 */
export async function runRecipeStep(repoRoot: string, options: RecipeStepOptions = {}): Promise<RecipeStepResult> {
  const absRoot = path.resolve(repoRoot);
  const config = options.config ?? loadTargetConfig(absRoot);
  const teacher = options.teacher ?? createApiTeacherChannel(createMockProvider(config));
  const handoff = teacher.mode === "handoff" ? (teacher as HandoffChannel) : undefined;

  ensureGitExclude(absRoot);

  let state = handoff?.readState();
  if (state !== undefined && state.phase !== "recipe") {
    throw new Error(`Run state belongs to a different phase (${state.phase}); nothing to resume here.`);
  }
  if (state?.stepPosition === "done") return resultFromDoneState(absRoot, state);

  const checker = new CheckService(absRoot);

  // ---- Initialise (fresh) or restore (resume) ----
  let coveringSet: string[];
  let targets: Record<string, string>;
  let originals: Record<string, string>;
  let originalBytes: Record<string, string>;
  let baselines: Record<string, string[]>;
  let attempts: Record<string, number>;
  const needsHuman: Record<string, string> = { ...(state?.needsHuman ?? {}) };
  if (state !== undefined) {
    ({ coveringSet, targets, originals, attempts } = state);
    originalBytes = state.originalBytes ?? {};
    baselines = state.importerBaseline ?? {};
  } else {
    const scan = scanRepo(absRoot, { migrateTests: config.migrateTests, exclude: config.exclude });
    coveringSet = [...(options.coveringSet ?? selectCoveringSet(scan.files))].sort();
    if (coveringSet.length === 0) {
      checker.dispose();
      throw new Error("No files to build a covering set from: nothing to migrate.");
    }
    targets = {};
    originals = {};
    originalBytes = {};
    baselines = {};
    attempts = {};
    for (const from of coveringSet) {
      const abs = path.join(absRoot, ...from.split("/"));
      if (!fs.existsSync(abs)) {
        checker.dispose();
        throw new Error(`Covering-set file ${from} does not exist.`);
      }
      const source = fs.readFileSync(abs, "utf8");
      const rename = planRename(from, source);
      if (!rename.ok) {
        checker.dispose();
        throw new Error(`Covering-set file cannot be migrated: ${rename.message}`);
      }
      originals[from] = source;
      originalBytes[from] = readBytesB64(abs);
      targets[from] = rename.to;
    }
    // Importer diagnostics BEFORE any covering file changes: later, only new
    // importer errors are blamed on a covering file.
    for (const from of coveringSet) baselines[from] = importerBaseline(checker, from);
  }

  const guard = new FileGuard(absRoot, originals, state?.written ?? {}, originalBytes);
  if (handoff !== undefined && state === undefined) {
    state = {
      phase: "recipe",
      stepPosition: "covering",
      teacherMode: "handoff",
      startedAt: new Date().toISOString(),
      coveringSet,
      targets,
      originals,
      originalBytes,
      importerBaseline: baselines,
      written: {},
      attempts,
    };
    handoff.writeState(state);
  }
  const saveState = (): void => {
    if (handoff === undefined || state === undefined) return;
    state.attempts = attempts;
    state.written = guard.writtenHashes();
    state.needsHuman = needsHuman;
    handoff.writeState(state);
  };

  // Files already given up (needs-human) during this step, for the final report.
  const restoredSoFar: RollbackResult = { restored: [], removed: [], skipped: [] };
  try {
    const failing = new Map<string, FailInfo>();
    const evaluate = (from: string): FailInfo | undefined =>
      evaluateMigration({
        checker,
        absRoot,
        from,
        target: targets[from]!,
        originalText: originals[from]!,
        baseline: baselines[from] ?? [],
      }).fail;

    // ---- Covering set + grouped repair rounds ----
    if (state === undefined || state.stepPosition !== "recipe") {
      let failed: Set<string>;
      if (state === undefined || state.stepPosition === "covering") {
        failed = new Set(coveringSet.filter((p) => needsHuman[p] === undefined));
      } else {
        // Resumed mid-repair: use the failures the pending request was built
        // from, so the regenerated request matches it byte for byte.
        failed = new Set(Object.keys(state.failing ?? {}));
        for (const [from, info] of Object.entries(state.failing ?? {})) failing.set(from, info);
      }

      const maxRounds = 1 + Math.max(0, config.maxRepairAttempts);
      let round = Math.max(0, (state?.repairRound ?? 1) - 1);

      while (failed.size > 0 && round < maxRounds) {
        round += 1;
        const failedList = coveringSet.filter((p) => failed.has(p));
        const request = round === 1
          ? coveringRequest(failedList, originals, targets)
          : repairRequest(failedList, originals, targets, failing, guard);

        if (state !== undefined) {
          state.stepPosition = round === 1 ? "covering" : "covering-repair";
          state.repairRound = round;
          state.failing = Object.fromEntries(
            failedList.flatMap((p) => (failing.has(p) ? [[p, failing.get(p)!] as const] : [])),
          );
        }
        saveState();
        const reply = await teacher.ask(request);

        // Candidate contents: full files (round 1) or edits (repairs).
        const problems = new Map<string, DiagnosticInfo[]>();
        const candidates = round === 1
          ? fileCandidates(reply, failedList, targets, problems)
          : editCandidates(reply, failedList, targets, guard, problems);

        // Drift check for EVERYTHING first; then write. Nothing on drift.
        const planned: PlannedWrite[] = [...candidates.keys()].map((from) => ({ from, target: targets[from]! }));
        guard.verify(planned);
        for (const [from, content] of candidates) guard.write(from, targets[from]!, content);

        const nextFailed = new Set<string>();
        for (const from of failedList) {
          attempts[from] = round;
          const info = evaluate(from);
          const extra = problems.get(from) ?? [];
          if (info === undefined && extra.length === 0) {
            failing.delete(from);
            continue;
          }
          failing.set(from, {
            diagnostics: [...extra, ...(info?.diagnostics ?? [])],
            escapeHatches: info?.escapeHatches ?? [],
            missingExports: info?.missingExports ?? [],
            missingDeclarations: info?.missingDeclarations ?? [],
            ...(info?.runtimeDiff !== undefined ? { runtimeDiff: info.runtimeDiff } : {}),
          });
          nextFailed.add(from);
        }
        failed = nextFailed;
      }

      // Repairs ran out: give those files up (needs-human, original
      // restored) and re-check the rest, which may have relied on them.
      let giveUp = [...failed];
      while (giveUp.length > 0) {
        for (const from of giveUp) {
          needsHuman[from] = failing.get(from)?.diagnostics[0]?.message ?? "failed after repairs";
        }
        mergeRollback(restoredSoFar, guard.rollback(giveUp));
        giveUp = coveringSet.filter((p) => needsHuman[p] === undefined && evaluate(p) !== undefined);
      }

      const passed = coveringSet.filter((p) => needsHuman[p] === undefined);
      if (passed.length === 0) {
        const details = coveringSet.map((from) => `  ${targets[from]}: ${needsHuman[from]}`).join("\n");
        throw new Error(`Covering-set files did not pass after ${maxRounds} round(s):\n${details}`);
      }
      if (state !== undefined) {
        state.stepPosition = "recipe";
        delete state.repairRound;
        delete state.failing;
        delete state.pending;
      }
      saveState();
    }

    // ---- The recipe itself, from the files that passed ----
    const passed = coveringSet.filter((p) => needsHuman[p] === undefined);
    const pairs: MigrationPair[] = passed.map((p) => ({
      path: p,
      before: originals[p]!,
      after: guard.readTarget(targets[p]!),
    }));
    const patterns = [...new Set(passed.flatMap((p) => analyzeSource(p, originals[p]!).patterns))].sort();
    const recipeUser = recipeUserPrompt({ pairs, patterns, tokenBudget: config.recipeTokenBudget });
    let recipeText = (await teacher.ask(recipeRequest(recipeUser))).text;
    let tokenEstimate = estimateTokens(recipeText);
    if (tokenEstimate > config.recipeTokenBudget) {
      recipeText = (
        await teacher.ask(
          recipeRequest(
            `${recipeUser}\n\nYour previous attempt was ~${tokenEstimate} tokens, over budget. Rewrite it shorter, keeping every rule.`,
          ),
        )
      ).text;
      tokenEstimate = estimateTokens(recipeText);
    }

    const version = nextRecipeVersion(absRoot);
    const lithifyDir = path.join(absRoot, ".lithify");
    fs.mkdirSync(lithifyDir, { recursive: true });
    const withNewline = recipeText.endsWith("\n") ? recipeText : recipeText + "\n";
    fs.writeFileSync(path.join(lithifyDir, `recipe.v${version}.md`), withNewline, "utf8");
    const recipePath = path.join(lithifyDir, "recipe.md");
    fs.writeFileSync(recipePath, withNewline, "utf8");

    const runtime = new Map(
      passed.map((from) => [
        from,
        evaluateMigration({
          checker,
          absRoot,
          from,
          target: targets[from]!,
          originalText: originals[from]!,
          baseline: baselines[from] ?? [],
        }).runtime!,
      ]),
    );
    recordRuntimeChecks(lithifyDir, [...runtime.values()]);

    if (state !== undefined) {
      state.stepPosition = "done";
      delete state.pending;
      saveState();
    }

    return {
      repoRoot: absRoot,
      coveringSet,
      files: coveringSet.map((from) => ({
        from,
        to: targets[from]!,
        attempts: attempts[from] ?? 1,
        passed: needsHuman[from] === undefined,
        diagnostics: needsHuman[from] === undefined ? [] : failing.get(from)?.diagnostics ?? [],
        escapeHatches: needsHuman[from] === undefined ? [] : failing.get(from)?.escapeHatches ?? [],
        ...(runtime.has(from) ? { runtime: runtime.get(from)! } : {}),
        ...(needsHuman[from] !== undefined ? { needsHuman: needsHuman[from] } : {}),
      })),
      recipePath,
      recipeVersion: version,
      recipeText,
      recipeTokenEstimate: tokenEstimate,
    };
  } catch (err) {
    // Waiting for a handoff is not a failure: keep everything as it is.
    if (err instanceof TeacherHandoffInterrupt) throw err;
    // Outside changes: stop and change nothing (the run can be resumed once
    // the files are restored).
    if (err instanceof DriftError) throw err;
    // Usage/cost limit: roll back cleanly, then let the caller print the one
    // short line (with the local reset time) instead of a failure dump.
    if (err instanceof UsageLimitError || err instanceof CostLimitError) {
      mergeRollback(restoredSoFar, guard.rollback());
      clearRunState(absRoot);
      throw err;
    }
    const rollback = mergeRollback(restoredSoFar, guard.rollback());
    const archived = clearRunState(absRoot);
    const message = err instanceof Error ? err.message : String(err);
    throw new RecipeStepFailure(
      [
        message,
        `Rolled back: restored ${rollback.restored.length} original file(s), removed ${rollback.removed.length} generated file(s).`,
        ...(rollback.skipped.length > 0 ? [`Left untouched (changed outside Lithify): ${rollback.skipped.join("; ")}`] : []),
        ...(archived !== undefined ? [`Teacher files moved to ${archived}.`] : []),
        "You can rerun the step from a clean state.",
      ].join("\n"),
      rollback,
    );
  } finally {
    checker.dispose();
  }
}

function mergeRollback(into: RollbackResult, add: RollbackResult): RollbackResult {
  into.restored.push(...add.restored);
  into.removed.push(...add.removed);
  into.skipped.push(...add.skipped);
  return into;
}

function coveringRequest(
  failedList: readonly string[],
  originals: Record<string, string>,
  targets: Record<string, string>,
): TeacherRequest {
  const system = coveringSystemPrompt();
  const user = coveringUserPrompt(
    failedList.map((p) => ({ path: p, source: originals[p]!, target: targets[p]! })),
  );
  return {
    kind: "covering-set",
    system,
    user,
    maxTokens: scaledMaxTokens(system + user),
    files: failedList.map((p) => targets[p]!),
  };
}

function repairRequest(
  failedList: readonly string[],
  originals: Record<string, string>,
  targets: Record<string, string>,
  failing: ReadonlyMap<string, FailInfo>,
  guard: FileGuard,
): TeacherRequest {
  const inputs: RepairFileInput[] = failedList.map((from) => {
    const target = targets[from]!;
    const info = failing.get(from);
    const missing = [...(info?.missingExports ?? []), ...(info?.missingDeclarations ?? [])];
    // A target that was never produced has no code to show; drift throws.
    const source = guard.readTargetIfProduced(target) ?? "";
    return {
      path: target,
      source,
      diagnostics: info?.diagnostics ?? [],
      escapeHatches: info?.escapeHatches ?? [],
      missingExports: info?.missingExports ?? [],
      missingDeclarations: info?.missingDeclarations ?? [],
      originalDeclarations: originalDeclarationText(from, originals[from]!, missing),
      ...(info?.runtimeDiff !== undefined ? { runtimeDiff: info.runtimeDiff } : {}),
    };
  });
  const system = repairSystemPrompt();
  const user = repairUserPrompt(inputs);
  return {
    kind: "covering-repair",
    system,
    user,
    maxTokens: scaledMaxTokens(system + user),
    files: failedList.map((p) => targets[p]!),
  };
}

function recipeRequest(user: string): TeacherRequest {
  const system = recipeSystemPrompt();
  return {
    kind: "recipe",
    system,
    user,
    maxTokens: scaledMaxTokens(system + user),
    files: [".lithify/recipe.md"],
  };
}

/** Round 1: one complete file block per failed file. */
function fileCandidates(
  reply: TeacherReply,
  failedList: readonly string[],
  targets: Record<string, string>,
  problems: Map<string, DiagnosticInfo[]>,
): Map<string, string> {
  const candidates = new Map<string, string>();
  for (const from of failedList) {
    const target = targets[from]!;
    const block = reply.files.find((f) => f.path === target) ?? reply.files.find((f) => f.path === from);
    if (block === undefined) {
      problems.set(from, [diag(target, LITHIFY_DIAG.noFileBlock, `The reply had no <lithify-file path="${target}"> block.`)]);
    } else {
      candidates.set(from, block.content);
    }
  }
  return candidates;
}

/** Repairs: search/replace edits; any failing edit means nothing is written. */
function editCandidates(
  reply: TeacherReply,
  failedList: readonly string[],
  targets: Record<string, string>,
  guard: FileGuard,
  problems: Map<string, DiagnosticInfo[]>,
): Map<string, string> {
  const fromByTarget = new Map(failedList.map((from) => [targets[from]!, from]));
  const current = new Map<string, string>();
  for (const [target] of fromByTarget) {
    const content = guard.readTargetIfProduced(target); // drift throws
    if (content !== undefined) current.set(target, content);
  }

  const result = applyEdits(current, reply.edits);
  if (!result.ok) {
    for (const error of result.errors) {
      const from = fromByTarget.get(error.path);
      const key = from ?? failedList[0]!;
      const list = problems.get(key) ?? [];
      list.push(diag(error.path, LITHIFY_DIAG.editFailed, `${error.message}; no edits were written.`));
      problems.set(key, list);
    }
    return new Map();
  }
  const candidates = new Map<string, string>();
  for (const [target, content] of result.contents) {
    const from = fromByTarget.get(target);
    if (from !== undefined) candidates.set(from, content);
  }
  return candidates;
}

export function recordRuntimeChecks(lithifyDir: string, checks: readonly RuntimeCheck[]): void {
  const file = path.join(lithifyDir, RUNTIME_CHECK_FILE);
  let existing: Record<string, RuntimeCheck> = {};
  if (fs.existsSync(file)) {
    try {
      existing = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, RuntimeCheck>;
    } catch {
      existing = {};
    }
  }
  for (const check of checks) existing[check.from] = check;
  fs.mkdirSync(lithifyDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(existing, null, 2) + "\n", "utf8");
}

function resultFromDoneState(absRoot: string, state: RunState): RecipeStepResult {
  const recipePath = path.join(absRoot, ".lithify", "recipe.md");
  const recipeText = fs.existsSync(recipePath) ? fs.readFileSync(recipePath, "utf8") : "";
  const needsHuman = state.needsHuman ?? {};
  return {
    repoRoot: absRoot,
    coveringSet: state.coveringSet,
    files: state.coveringSet.map((p) => ({
      from: p,
      to: state.targets[p]!,
      attempts: state.attempts[p] ?? 1,
      passed: needsHuman[p] === undefined,
      diagnostics: [],
      escapeHatches: [],
      ...(needsHuman[p] !== undefined ? { needsHuman: needsHuman[p] } : {}),
    })),
    recipePath,
    recipeVersion: nextRecipeVersion(absRoot) - 1,
    recipeText,
    recipeTokenEstimate: estimateTokens(recipeText),
  };
}

function nextRecipeVersion(absRoot: string): number {
  const lithifyDir = path.join(absRoot, ".lithify");
  let highest = 0;
  try {
    for (const entry of fs.readdirSync(lithifyDir)) {
      const match = /^recipe\.v(\d+)\.md$/.exec(entry);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
  } catch {
    // No .lithify directory yet.
  }
  return highest + 1;
}
