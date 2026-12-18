import fs from "node:fs";
import path from "node:path";
import { CheckService } from "../check/checker.ts";
import type { CheckResult, DiagnosticInfo } from "../check/checker.ts";
import { planRename } from "../check/renames.ts";
import type { EscapeHatch } from "../check/escapeHatches.ts";
import { CONFIG_FILE_NAME, loadConfig } from "../config.ts";
import type { LithifyConfig } from "../config.ts";
import { estimateTokens } from "../providers/cost.ts";
import type { RunState } from "../providers/handoff.ts";
import { createMockProvider } from "../providers/mock.ts";
import { createApiTeacherChannel } from "../providers/teacher.ts";
import type { TeacherChannel, TeacherReply } from "../providers/teacher.ts";
import { analyzeSource } from "../scan/patterns.ts";
import { coveringSystemPrompt, coveringUserPrompt } from "../prompts/migrate.ts";
import type { CoveringFileInput } from "../prompts/migrate.ts";
import { repairSystemPrompt, repairUserPrompt } from "../prompts/repair.ts";
import type { RepairFileInput } from "../prompts/repair.ts";
import { recipeSystemPrompt, recipeUserPrompt } from "../prompts/recipe.ts";
import type { MigrationPair } from "../prompts/recipe.ts";
import { scanRepo } from "../scan/scan.ts";
import { selectCoveringSet } from "./covering.ts";

export interface RecipeFileOutcome {
  from: string;
  to: string;
  /** 1 = passed first try; 2+ = needed repairs. */
  attempts: number;
  passed: boolean;
  diagnostics: DiagnosticInfo[];
  escapeHatches: EscapeHatch[];
  /** Set when the file cannot be migrated at all (e.g. JSX in .mjs). */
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

/** The handoff channel's state capabilities (compile-time only). */
interface HandoffChannel extends TeacherChannel {
  readState(): RunState | undefined;
  writeState(state: RunState): void;
}

/**
 * The recipe step (teacher, once per repo), grouped for handoff mode:
 *
 * 1. Scan, then pick the covering set (2–3 files, never tests).
 * 2. ONE teacher request migrates all covering files; each must pass the
 *    strict checker, with up to `maxRepairAttempts` grouped repair rounds
 *    (all failing files in one request, with exact diagnostics).
 * 3. ONE teacher request writes recipe.md from the actual migrations.
 *
 * In handoff mode every request is replayable from `.lithify/run-state.json`
 * + `.lithify/teacher/response-NNN.md`, so an interrupted run resumes without
 * repeating finished work.
 */
export async function runRecipeStep(repoRoot: string, options: RecipeStepOptions = {}): Promise<RecipeStepResult> {
  const absRoot = path.resolve(repoRoot);
  const config =
    options.config ??
    loadConfig({ dir: fs.existsSync(path.join(absRoot, CONFIG_FILE_NAME)) ? absRoot : process.cwd() });
  const teacher = options.teacher ?? createApiTeacherChannel(createMockProvider(config));
  const isHandoff = teacher.mode === "handoff";

  // ---- Resume or initialise the handoff run state ----
  let state: RunState | undefined;
  if (isHandoff) {
    const channel = teacher as HandoffChannel;
    state = channel.readState();
    if (state !== undefined && state.phase !== "recipe") {
      throw new Error(`Run state belongs to a different phase (${state.phase}); nothing to resume here.`);
    }
    if (state?.stepPosition === "done") {
      // Idempotent rerun: report what already happened.
      return resultFromDoneState(absRoot, state);
    }
  }

  const checker = new CheckService(absRoot);
  try {
    let coveringSet: string[];
    let targets: Record<string, string>;
    let originals: Record<string, string>;
    let attemptsByFile: Record<string, number>;

    if (state !== undefined) {
      coveringSet = state.coveringSet;
      targets = state.targets;
      originals = state.originals;
      attemptsByFile = state.attempts;
    } else {
      const scan = scanRepo(absRoot, { migrateTests: config.migrateTests });
      coveringSet = [...(options.coveringSet ?? selectCoveringSet(scan.files))].sort();
      if (coveringSet.length === 0) {
        throw new Error("No files to build a covering set from: nothing to migrate.");
      }
      targets = {};
      originals = {};
      attemptsByFile = {};
      for (const relPath of coveringSet) {
        const abs = path.join(absRoot, ...relPath.split("/"));
        if (!fs.existsSync(abs)) {
          throw new Error(`Covering-set file ${relPath} does not exist.`);
        }
        const source = fs.readFileSync(abs, "utf8");
        const rename = planRename(relPath, source);
        if (!rename.ok) {
          throw new Error(`Covering-set file cannot be migrated: ${rename.message}`);
        }
        originals[relPath] = source;
        targets[relPath] = rename.to;
      }
      if (isHandoff) {
        const channel = teacher as HandoffChannel;
        state = {
          phase: "recipe",
          stepPosition: "covering",
          teacherMode: "handoff",
          startedAt: new Date().toISOString(),
          coveringSet,
          targets,
          originals,
          attempts: attemptsByFile,
        };
        channel.writeState(state);
      }
    }

    const saveState = (): void => {
      if (state === undefined) return;
      const channel = teacher as HandoffChannel;
      state.attempts = attemptsByFile;
      channel.writeState(state);
    };

    // ---- Covering set + grouped repair rounds ----
    const outcomes = new Map<string, { diagnostics: DiagnosticInfo[]; hatches: EscapeHatch[] }>();
    if (state === undefined || state.stepPosition !== "recipe") {
      let failed: Set<string>;
      if (state === undefined || state.stepPosition === "covering") {
        failed = new Set(coveringSet);
      } else {
        // Resumed mid-repair: re-derive which files still fail — and their
        // exact diagnostics — from disk, so the regenerated repair request is
        // byte-identical to the pending one (same id and inputHash).
        failed = rederiveFailures(checker, targets, coveringSet, outcomes);
      }

      const maxRounds = 1 + Math.max(0, config.maxRepairAttempts);
      // state.repairRound is the round whose request is pending; resuming
      // re-issues (and replays) that same round rather than skipping past it.
      let round = Math.max(0, (state?.repairRound ?? 1) - 1);

      while (failed.size > 0 && round < maxRounds) {
        round += 1;
        const request =
          round === 1
            ? {
                kind: "covering-set" as const,
                system: coveringSystemPrompt(),
                user: coveringUserPrompt(
                  coveringSet
                    .filter((p) => round === 1 || failed.has(p))
                    .map((p) => ({
                      path: p,
                      source: originals[p]!,
                      target: targets[p]!,
                    })) satisfies CoveringFileInput[],
                ),
                maxTokens: 8000,
                expectedFiles: [...failed].map((p) => targets[p]!),
              }
            : {
                kind: "covering-repair" as const,
                system: repairSystemPrompt(),
                user: repairUserPrompt(
                  [...failed].map((p) => ({
                    path: targets[p]!,
                    source: fs.readFileSync(path.join(absRoot, ...targets[p]!.split("/")), "utf8"),
                    diagnostics: outcomes.get(p)?.diagnostics ?? [],
                  })) satisfies RepairFileInput[],
                ),
                maxTokens: 8000,
                expectedFiles: [...failed].map((p) => targets[p]!),
              };
        if (state !== undefined) {
          state.stepPosition = round === 1 ? "covering" : "covering-repair";
          state.repairRound = round;
        }
        saveState();
        const reply = await teacher.ask(request);
        applyReply(absRoot, targets, failed, reply);

        const nextFailed = new Set<string>();
        for (const p of failed) {
          const check = checker.checkFiles([targets[p]!]);
          if (check.ok) {
            attemptsByFile[p] = round;
          } else {
            attemptsByFile[p] = round;
            outcomes.set(p, { diagnostics: check.diagnostics, hatches: check.escapeHatches });
            nextFailed.add(p);
          }
        }
        failed = nextFailed;
      }

      if (failed.size > 0) {
        if (state !== undefined) {
          // Leave the state mid-step so a fresh `lithify recipe` can restart;
          // the covering files never passed, so nothing is considered done.
          saveState();
        }
        throw new Error(
          `Covering-set files did not pass the strict checker after ${maxRounds} round(s): ${[...failed].join(", ")}. ` +
            "The recipe is not written when the teacher's own migrations fail.",
        );
      }
      if (state !== undefined) {
        state.stepPosition = "recipe";
        delete state.repairRound;
        delete state.pending;
      }
      saveState();
    }

    // ---- The recipe itself ----
    const pairs: MigrationPair[] = coveringSet.map((p) => ({
      path: p,
      before: originals[p]!,
      after: fs.readFileSync(path.join(absRoot, ...targets[p]!.split("/")), "utf8"),
    }));
    const patterns = [
      ...new Set(coveringSet.flatMap((p) => analyzeSource(p, originals[p]!).patterns)),
    ].sort();

    let recipeText = (await teacher.ask({
      kind: "recipe",
      system: recipeSystemPrompt(),
      user: recipeUserPrompt({ pairs, patterns, tokenBudget: config.recipeTokenBudget }),
      maxTokens: 8000,
    })).text;
    let tokenEstimate = estimateTokens(recipeText);
    if (tokenEstimate > config.recipeTokenBudget) {
      recipeText = (await teacher.ask({
        kind: "recipe",
        system: recipeSystemPrompt(),
        user:
          recipeUserPrompt({ pairs, patterns, tokenBudget: config.recipeTokenBudget }) +
          `\n\nYour previous attempt was ~${tokenEstimate} tokens, over budget. Rewrite it shorter, keeping every rule.`,
        maxTokens: 8000,
      })).text;
      tokenEstimate = estimateTokens(recipeText);
    }

    const version = nextRecipeVersion(absRoot);
    const lithifyDir = path.join(absRoot, ".lithify");
    fs.mkdirSync(lithifyDir, { recursive: true });
    const withNewline = recipeText.endsWith("\n") ? recipeText : recipeText + "\n";
    fs.writeFileSync(path.join(lithifyDir, `recipe.v${version}.md`), withNewline, "utf8");
    const recipePath = path.join(lithifyDir, "recipe.md");
    fs.writeFileSync(recipePath, withNewline, "utf8");

    if (state !== undefined) {
      state.stepPosition = "done";
      delete state.pending;
      saveState();
    }

    return {
      repoRoot: absRoot,
      coveringSet,
      files: coveringSet.map((p) => ({
        from: p,
        to: targets[p]!,
        attempts: attemptsByFile[p] ?? 1,
        passed: true,
        diagnostics: outcomes.get(p)?.diagnostics ?? [],
        escapeHatches: outcomes.get(p)?.hatches ?? [],
      })),
      recipePath,
      recipeVersion: version,
      recipeText,
      recipeTokenEstimate: tokenEstimate,
    };
  } finally {
    checker.dispose();
  }
}

function applyReply(
  absRoot: string,
  targets: Record<string, string>,
  failed: ReadonlySet<string>,
  reply: TeacherReply,
): void {
  for (const from of failed) {
    const target = targets[from]!;
    const block = reply.files.find((f) => f.path === target) ?? reply.files.find((f) => f.path === from);
    if (block === undefined) continue; // missing block: the check will fail it
    const targetAbs = path.join(absRoot, ...target.split("/"));
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.writeFileSync(targetAbs, block.content, "utf8");
    const fromAbs = path.join(absRoot, ...from.split("/"));
    if (from !== target && fs.existsSync(fromAbs)) fs.rmSync(fromAbs);
  }
}

function rederiveFailures(
  checker: CheckService,
  targets: Record<string, string>,
  coveringSet: readonly string[],
  outcomes: Map<string, { diagnostics: DiagnosticInfo[]; hatches: EscapeHatch[] }>,
): Set<string> {
  const failed = new Set<string>();
  for (const p of coveringSet) {
    const check = checker.checkFiles([targets[p]!]);
    if (!check.ok) {
      failed.add(p);
      outcomes.set(p, { diagnostics: check.diagnostics, hatches: check.escapeHatches });
    }
  }
  return failed;
}

function resultFromDoneState(absRoot: string, state: RunState): RecipeStepResult {
  const recipePath = path.join(absRoot, ".lithify", "recipe.md");
  const recipeText = fs.existsSync(recipePath) ? fs.readFileSync(recipePath, "utf8") : "";
  return {
    repoRoot: absRoot,
    coveringSet: state.coveringSet,
    files: state.coveringSet.map((p) => ({
      from: p,
      to: state.targets[p]!,
      attempts: state.attempts[p] ?? 1,
      passed: true,
      diagnostics: [],
      escapeHatches: [],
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
