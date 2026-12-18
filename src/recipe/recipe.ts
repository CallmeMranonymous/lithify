import fs from "node:fs";
import path from "node:path";
import { CheckService } from "../check/checker.ts";
import type { CheckResult, DiagnosticInfo } from "../check/checker.ts";
import { planRename } from "../check/renames.ts";
import type { EscapeHatch } from "../check/escapeHatches.ts";
import { CONFIG_FILE_NAME, loadConfig } from "../config.ts";
import type { LithifyConfig } from "../config.ts";
import { estimateTokens } from "../providers/cost.ts";
import { createMockProvider } from "../providers/mock.ts";
import type { ModelProvider } from "../providers/types.ts";
import { migrateSystemPrompt, migrateUserPrompt } from "../prompts/migrate.ts";
import { repairSystemPrompt, repairUserPrompt } from "../prompts/repair.ts";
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
  /** Teacher+student provider. Default: the mock provider (offline). */
  provider?: ModelProvider;
  /** Override covering-set selection (tests). */
  coveringSet?: readonly string[];
  config?: LithifyConfig;
}

/**
 * The recipe step (teacher, once per repo):
 *
 * 1. Scan, then pick the covering set (2–3 files whose patterns cover the
 *    most pattern types; never test files).
 * 2. The teacher migrates each covering file to .ts/.tsx/.mts/.cts; the file
 *    must pass the strict checker, with up to `maxRepairAttempts` repair
 *    rounds (teacher, from diagnostics + failing regions).
 * 3. The teacher writes recipe.md for the repo from the actual migrations,
 *    under the recipe token budget.
 * 4. Everything is saved under `.lithify/` with a version history.
 */
export async function runRecipeStep(repoRoot: string, options: RecipeStepOptions = {}): Promise<RecipeStepResult> {
  const absRoot = path.resolve(repoRoot);
  const config =
    options.config ??
    loadConfig({ dir: fs.existsSync(path.join(absRoot, CONFIG_FILE_NAME)) ? absRoot : process.cwd() });
  const provider = options.provider ?? createMockProvider(config);

  const scan = scanRepo(absRoot, { migrateTests: config.migrateTests });
  const coveringSet = [...(options.coveringSet ?? selectCoveringSet(scan.files))].sort();
  if (coveringSet.length === 0) {
    throw new Error("No files to build a covering set from: nothing to migrate.");
  }

  const checker = new CheckService(absRoot);
  try {
    const outcomes: RecipeFileOutcome[] = [];
    const pairs: MigrationPair[] = [];

    for (const relPath of coveringSet) {
      const { before, ...outcome } = await migrateOne(absRoot, relPath, provider, checker, config);
      outcomes.push(outcome);
      if (outcome.passed) {
        pairs.push({
          path: outcome.from,
          before,
          after: fs.readFileSync(path.join(absRoot, ...outcome.to.split("/")), "utf8"),
        });
      }
    }

    const coveringPassed = outcomes.every((o) => o.passed);
    if (!coveringPassed) {
      const failed = outcomes.filter((o) => !o.passed).map((o) => o.from);
      throw new Error(
        `Covering-set files did not pass the strict checker: ${failed.join(", ")}. ` +
          "The recipe is not written when the teacher's own migrations fail.",
      );
    }

    // The recipe, written from the actual migrations.
    const patterns = [
      ...new Set(
        scan.files.filter((f) => coveringSet.includes(f.path)).flatMap((f) => f.patterns),
      ),
    ].sort();
    let recipeText = await askTeacher(provider, {
      system: recipeSystemPrompt(),
      user: recipeUserPrompt({ pairs, patterns, tokenBudget: config.recipeTokenBudget }),
    });
    let tokenEstimate = estimateTokens(recipeText);
    if (tokenEstimate > config.recipeTokenBudget) {
      recipeText = await askTeacher(provider, {
        system: recipeSystemPrompt(),
        user:
          recipeUserPrompt({ pairs, patterns, tokenBudget: config.recipeTokenBudget }) +
          `\n\nYour previous attempt was ~${tokenEstimate} tokens, over budget. Rewrite it shorter, keeping every rule.`,
      });
      tokenEstimate = estimateTokens(recipeText);
    }

    const version = nextRecipeVersion(absRoot);
    const lithifyDir = path.join(absRoot, ".lithify");
    fs.mkdirSync(lithifyDir, { recursive: true });
    const versionedPath = path.join(lithifyDir, `recipe.v${version}.md`);
    fs.writeFileSync(versionedPath, recipeText.endsWith("\n") ? recipeText : recipeText + "\n", "utf8");
    const recipePath = path.join(lithifyDir, "recipe.md");
    fs.writeFileSync(recipePath, recipeText.endsWith("\n") ? recipeText : recipeText + "\n", "utf8");

    return {
      repoRoot: absRoot,
      coveringSet,
      files: outcomes,
      recipePath,
      recipeVersion: version,
      recipeText,
      recipeTokenEstimate: tokenEstimate,
    };
  } finally {
    checker.dispose();
  }
}

async function migrateOne(
  absRoot: string,
  relPath: string,
  provider: ModelProvider,
  checker: CheckService,
  config: LithifyConfig,
): Promise<RecipeFileOutcome & { before: string }> {
  const absFrom = path.join(absRoot, ...relPath.split("/"));
  if (!fs.existsSync(absFrom)) {
    throw new Error(`Covering-set file ${relPath} does not exist.`);
  }
  const before = fs.readFileSync(absFrom, "utf8");
  const rename = planRename(relPath, before);
  if (!rename.ok) {
    return {
      from: relPath,
      to: relPath,
      attempts: 0,
      passed: false,
      diagnostics: [],
      escapeHatches: [],
      needsHuman: rename.message,
      before,
    };
  }

  const maxAttempts = 1 + Math.max(0, config.maxRepairAttempts);
  let lastCheck: CheckResult | undefined;
  let attempt = 0;

  while (attempt < maxAttempts) {
    attempt += 1;
    const isFirst = attempt === 1;
    const system = isFirst ? migrateSystemPrompt() : repairSystemPrompt();
    const user = isFirst
      ? migrateUserPrompt({ path: relPath, source: before, targetExtension: rename.extension })
      : repairUserPrompt({
          path: rename.to,
          source: fs.readFileSync(path.join(absRoot, ...rename.to.split("/")), "utf8"),
          diagnostics: lastCheck?.diagnostics ?? [],
        });

    const text = await askTeacher(provider, { system, user });
    fs.writeFileSync(path.join(absRoot, ...rename.to.split("/")), text, "utf8");
    if (isFirst && fs.existsSync(absFrom) && rename.to !== relPath) {
      fs.rmSync(absFrom);
    }

    lastCheck = checker.checkFiles([rename.to]);
    if (lastCheck.ok) {
      return {
        from: relPath,
        to: rename.to,
        attempts: attempt,
        passed: true,
        diagnostics: lastCheck.diagnostics,
        escapeHatches: lastCheck.escapeHatches,
        before,
      };
    }
  }

  const failed = lastCheck;
  return {
    from: relPath,
    to: rename.to,
    attempts: attempt,
    passed: false,
    diagnostics: failed !== undefined ? failed.diagnostics : [],
    escapeHatches: failed !== undefined ? failed.escapeHatches : [],
    before,
  };
}

async function askTeacher(
  provider: ModelProvider,
  prompt: { system: string; user: string },
): Promise<string> {
  const response = await provider.complete({
    role: "teacher",
    system: prompt.system,
    messages: [{ role: "user", content: prompt.user }],
    maxTokens: 8000,
  });
  return stripCodeFence(response.text);
}

/** Models love wrapping output in ``` fences despite instructions. */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fence = /^```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed);
  return fence !== null ? (fence[1] ?? trimmed) : trimmed;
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
