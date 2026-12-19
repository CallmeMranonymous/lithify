#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderName, TeacherMode } from "./config.ts";
import { loadTargetConfig } from "./config.ts";
import type { LithifyConfig } from "./config.ts";
import {
  PipelineStopped,
  STOPPED_EXIT_CODE,
  runPipeline,
} from "./pipeline/run.ts";
import type { PipelineResult } from "./pipeline/run.ts";
import { readPipelineState } from "./pipeline/state.ts";
import { UsageLimitError } from "./providers/http.ts";
import {
  HANDOFF_EXIT_CODE,
  TeacherHandoffInterrupt,
  createHandoffTeacherChannel,
} from "./providers/handoff.ts";
import type { PendingRequest, RunState } from "./providers/handoff.ts";
import { parseTeacherResponse } from "./providers/teacherResponse.ts";
import { createApiTeacherChannel } from "./providers/teacher.ts";
import type { TeacherChannel } from "./providers/teacher.ts";
import { getProvider } from "./providers/index.ts";
import { runRecipeStep } from "./recipe/recipe.ts";
import { readSessionCostsFile, resolveRunPaths, writeReport } from "./report/report.ts";
import { formatScanSummary, persistScan, scanRepo } from "./scan/scan.ts";
import { buildStaticSite, startUiServer } from "./ui/server.ts";

interface ParsedArgs {
  command: string | undefined;
  positional: string[];
  flags: Map<string, string | boolean>;
}

const VERSION = readVersion();

const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  "provider",
  "teacher",
  "ui",
  "limit",
  "measure-baseline",
  "repair-only",
  "speed",
  "out",
  "session-costs",
  "port",
  "no-open",
  "version",
  "help",
]);

/** Flags that consume the next argument as their value. `--measure-baseline`
 * is deliberately NOT here: it is a plain on/off flag whose sample size comes
 * from config, so it can never swallow the repo path. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "provider",
  "teacher",
  "limit",
  "speed",
  "out",
  "session-costs",
  "port",
]);

const PROVIDERS: readonly ProviderName[] = ["nexus", "direct", "mock"];
const TEACHER_MODES: readonly TeacherMode[] = ["api", "handoff"];

const USAGE = `Lithify turns loose JavaScript into solid TypeScript.

Usage: lithify <command> [repo] [options]

Commands:
  scan <repo>       Scan and order only. No model calls.
  recipe <repo>     Scan plus teacher recipe.
  resume <repo>     Continue after a teacher handoff response was written.
  run <repo>        The full pipeline.
  replay <dir>      Replay a finished run from .lithify/ logs in the local app.
  report <dir>      Re-print the report.
  build-site <dir>  Build the public static replay site (no source code).

Options:
  --provider <name> nexus | direct | mock
  --teacher <mode>  api | handoff (default api). In handoff mode a person does
                    the teacher work in their own Claude Code session; Lithify
                    writes request files, waits (exit code ${HANDOFF_EXIT_CODE}),
                    and validates the response files. Student calls unchanged.
  --ui              Open the local UI while running
  --limit <n>       Migrate at most n files. A finished limited run continues
                    with the next n files on the same branch and recipe.
  --repair-only     Repair failed files from an earlier run with the teacher;
                    no student calls.
  --measure-baseline  Estimate an all-teacher cost from a sample (sample size
                      comes from config.baselineSampleSize)
  --out <dir>       Write report.json + LITHIFY_REPORT.md (or a static site) to dir
  --session-costs <file>
                    User-entered Claude session costs per teacher request (report)
  --port <n>        Port for the UI server (default config.uiPort = 4319)
  --no-open         Do not open a browser (replay / --ui)
  --speed <n>       Replay speed multiplier (replay only)
  --version         Print the version
  --help            Print this help
`;

export class CliError extends Error {
  override name = "CliError";
}

export async function main(argv: readonly string[]): Promise<number> {
  // Help wins over every other error, even a bad flag.
  if (argv.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof CliError) {
      process.stderr.write(`Error: ${err.message}\n\n${USAGE}`);
      return 1;
    }
    throw err;
  }

  if (parsed.flags.get("version") === true) {
    process.stdout.write(`lithify ${VERSION}\n`);
    return 0;
  }
  const flagError = validateFlags(parsed.flags);
  if (flagError !== undefined) {
    process.stderr.write(`Error: ${flagError}\n\n${USAGE}`);
    return 1;
  }

  const { command, positional } = parsed;
  if (command === undefined) {
    process.stdout.write(USAGE);
    return 1;
  }

  switch (command) {
    case "scan":
    case "recipe":
    case "resume":
    case "run":
    case "replay":
    case "report":
    case "build-site": {
      const target = positional[0];
      if (target === undefined) {
        process.stderr.write(`Error: ${command} requires a path argument.\n\n`);
        process.stderr.write(USAGE);
        return 1;
      }
      if (positional.length > 1) {
        process.stderr.write(`Error: ${command} takes exactly one path argument.\n\n`);
        process.stderr.write(USAGE);
        return 1;
      }
      if (command === "report") {
        return runReport(target, parsed.flags);
      }
      if (command === "build-site") {
        return runBuildSite(target, parsed.flags);
      }
      if (command === "replay") {
        return runReplay(target, parsed.flags);
      }
      const repoRoot = path.resolve(target);
      if (!fs.existsSync(repoRoot)) {
        process.stderr.write(`Error: no such directory: ${repoRoot}\n`);
        return 1;
      }
      if (command === "scan") return runScan(repoRoot);
      if (command === "recipe") return runRecipe(repoRoot, parsed.flags);
      if (command === "run") return runRun(repoRoot, parsed.flags);
      return runResume(repoRoot);
    }
    default:
      process.stderr.write(`Error: unknown command "${command}".\n\n`);
      process.stderr.write(USAGE);
      return 1;
  }
}

function runScan(repoRoot: string): number {
  try {
    const config = configFor(repoRoot);
    const result = scanRepo(repoRoot, { migrateTests: config.migrateTests, exclude: config.exclude });
    const scanFile = persistScan(result);
    process.stdout.write(formatScanSummary(result));
    process.stdout.write(`\nWrote ${scanFile}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`Scan failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function runRecipe(repoRoot: string, flags: Map<string, string | boolean>): Promise<number> {
  const config = configFor(repoRoot, flags);
  const teacher = teacherChannelFor(repoRoot, config);
  try {
    const result = await runRecipeStep(repoRoot, { teacher, config });
    process.stdout.write(formatRecipeResult("Recipe step complete", result));
    return 0;
  } catch (err) {
    if (err instanceof TeacherHandoffInterrupt) {
      printHandoffInstructions(err);
      return HANDOFF_EXIT_CODE;
    }
    if (err instanceof UsageLimitError) {
      process.stdout.write(`${err.message}\n`);
      return STOPPED_EXIT_CODE;
    }
    process.stderr.write(`Recipe step failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function runRun(repoRoot: string, flags: Map<string, string | boolean>): Promise<number> {
  const existing = readPipelineState(repoRoot);
  const saved =
    existing !== undefined
      ? {
          provider: existing.options.provider as ProviderName,
          teacherMode: existing.options.teacherMode as TeacherMode,
        }
      : undefined;
  if (flags.get("repair-only") === true) {
    if (existing === undefined) {
      process.stderr.write(`Nothing to repair: there is no Lithify run in ${repoRoot} yet.\n`);
      return 1;
    }
    return runPipelineCli(repoRoot, configFor(repoRoot, flags, saved), undefined, {
      repairOnly: true,
      ...(flags.get("ui") === true ? { ui: true, noOpen: flags.get("no-open") === true } : {}),
    });
  }
  if (existing !== undefined && !existing.done) {
    process.stderr.write(
      `A Lithify run is already in progress on branch ${existing.branch}. Continue it with:\n  lithify resume <repo>\n`,
    );
    return 1;
  }
  const limitFlag = flags.get("limit");
  const limit = typeof limitFlag === "string" ? Number(limitFlag) : undefined;
  // A finished run (e.g. a --limit run) continues on the same branch and
  // recipe, attempting only files not planned before — never a new recipe.
  const continueRun = existing !== undefined && existing.done;
  return runPipelineCli(repoRoot, configFor(repoRoot, flags, saved), limit, {
    continueRun,
    ...(flags.get("ui") === true ? { ui: true, noOpen: flags.get("no-open") === true } : {}),
  });
}

async function runPipelineCli(
  repoRoot: string,
  config: ReturnType<typeof configFor>,
  limit: number | undefined,
  runOptions: { continueRun?: boolean; repairOnly?: boolean; ui?: boolean; noOpen?: boolean } = {},
): Promise<number> {
  const teacher = teacherChannelFor(repoRoot, config);
  const student = getProvider(config, { lithifyDir: path.join(repoRoot, ".lithify") });
  let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
  if (runOptions.ui === true) {
    try {
      ui = await startUiServer({
        repoRoot,
        mode: "live",
        port: config.uiPort,
        includeCode: true,
        openBrowser: runOptions.noOpen !== true,
      });
      process.stdout.write(`Lithify live UI: ${ui.url} (Ctrl+C to stop the server)\n`);
    } catch (err) {
      process.stderr.write(`Could not start the UI on port ${config.uiPort}: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }
  try {
    const result = await runPipeline(repoRoot, {
      config,
      teacher,
      student,
      limit,
      ...(runOptions.continueRun === true ? { continueRun: true } : {}),
      ...(runOptions.repairOnly === true ? { repairOnly: true } : {}),
      onProgress: (message) => process.stdout.write(`${message}\n`),
      ...(ui !== undefined ? { onEvent: (event) => ui.broadcast(event) } : {}),
    });
    process.stdout.write(formatPipelineResult(result));
    if (ui !== undefined) process.stdout.write(`Live UI still open: ${ui.url}\n`);
    return 0;
  } catch (err) {
    if (ui !== undefined) await ui.close();
    if (err instanceof TeacherHandoffInterrupt) {
      printHandoffInstructions(err);
      return HANDOFF_EXIT_CODE;
    }
    if (err instanceof PipelineStopped) {
      if (err.reason === "usage-limit") {
        process.stdout.write(`${err.message}\n`);
      } else {
        process.stdout.write(
          `Stopped cleanly (${err.reason}): ${err.message}\n` +
            "Progress is saved; finished files will not be repeated. Continue with:\n  lithify resume <repo>\n",
        );
      }
      return STOPPED_EXIT_CODE;
    }
    if (err instanceof UsageLimitError) {
      process.stdout.write(`${err.message}\n`);
      return STOPPED_EXIT_CODE;
    }
    process.stderr.write(`Run failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

function formatPipelineResult(result: PipelineResult): string {
  const { state } = result;
  const lines = [
    "",
    `Run complete on branch ${state.branch} (base ${state.baseBranch} @ ${state.baseCommit.slice(0, 8)}).`,
    `  teacher (covering set): ${Object.keys(state.coveringTargets).length} migrated` +
      (Object.keys(state.coveringNeedsHuman).length > 0 ? `, ${Object.keys(state.coveringNeedsHuman).length} needs-human` : ""),
    `  student: ${result.passed.length} first-try` +
      (result.passedOnRetry.length > 0 ? `, ${result.passedOnRetry.length} passed on retry` : "") +
      `, ${result.repaired.length} repaired, ${result.needsHuman.length} needs-human` +
      (result.failed.length > 0 ? `, ${result.failed.length} awaiting repair` : "") +
      ((state.plan?.excludedByLimit ?? 0) > 0 ? `; ${state.plan!.excludedByLimit} not attempted (--limit)` : ""),
  ];
  if (state.testBaseline !== undefined && state.testBaseline !== null) {
    lines.push(`  tests before migration: exit ${state.testBaseline.exitCode}, ${state.testBaseline.passed ?? "?"} passing, ${state.testBaseline.failed ?? "?"} failing`);
  }
  const lastTest = [...(state.plan?.batches ?? [])].reverse().find((b) => b.test !== undefined)?.test ?? state.finalTest;
  if (lastTest !== undefined) {
    lines.push(`  tests after last batch: ${lastTest.verdict} — exit ${lastTest.exitCode}, ${lastTest.passed ?? "?"} passing, ${lastTest.failed ?? "?"} failing`);
  }
  if (state.finalProjectCheck !== undefined) {
    lines.push(
      `  whole-project check: ${state.finalProjectCheck.ok ? "every migrated file passes" : `${state.finalProjectCheck.errorCount} problem(s) in ${state.finalProjectCheck.filesWithErrors.join(", ")}`}`,
    );
  }
  if (result.failed.length > 0) {
    lines.push("", "Failed, waiting for a teacher repair:");
    for (const rec of result.failed) lines.push(`  ${rec.from} [${rec.status}]: ${rec.reasons[0] ?? "failed"}`);
  }
  if (result.needsHuman.length > 0) {
    lines.push("", "Needs human (original JS restored):");
    for (const rec of result.needsHuman) lines.push(`  ${rec.from} [${rec.status}]: ${rec.reasons[0] ?? "failed"}`);
  }
  if (result.pending.length > 0) {
    lines.push("", "Pending (left as JS after a timeout or network error; retried on resume):");
    for (const rec of result.pending) lines.push(`  ${rec.from}`);
  }
  if (!state.done && state.stopped !== undefined) {
    lines.push("", `Run not finished: ${state.stopped}`);
  }
  lines.push("", "Per-attempt log: .lithify/attempts.jsonl; calls: .lithify/calls.jsonl", "");
  return lines.join("\n");
}

async function runResume(repoRoot: string): Promise<number> {
  const pipeline = readPipelineState(repoRoot);
  const state = readRunState(repoRoot);

  // A pipeline run (`lithify run`, or a `--repair-only` pass) in progress or
  // paused at a handoff: validate any pending teacher response, then continue
  // with its saved options.
  const repairOnly = pipeline?.activeCommand === "repair-only";
  if (pipeline !== undefined && (!pipeline.done || repairOnly)) {
    // No response validation before resuming the pipeline: saved failed
    // versions are rechecked first, and a pending request that no longer
    // matches is replaced by the handoff channel (which re-prints the steps).
    const config = configFor(repoRoot, undefined, {
      provider: pipeline.options.provider as ProviderName,
      teacherMode: pipeline.options.teacherMode as TeacherMode,
    });
    return runPipelineCli(repoRoot, config, pipeline.options.limit ?? undefined, {
      ...(repairOnly ? { repairOnly: true } : {}),
      ...(!repairOnly && pipeline.done ? { continueRun: true } : {}),
    });
  }

  if (state === undefined) {
    process.stderr.write(
      `Nothing to resume: no .lithify/run-state.json or pipeline in ${repoRoot}. Start first, e.g.\n` +
        `  lithify run <repo> --teacher handoff\n`,
    );
    return 1;
  }
  if (state.stepPosition === "done") {
    process.stdout.write("Recipe step already complete; nothing to resume.\n");
    return 0;
  }
  const pending = state.pending;
  if (pending === undefined) {
    process.stderr.write(
      `No pending teacher request (run state is at step "${state.stepPosition}"). ` +
        `Rerun the step: lithify recipe <repo> --teacher handoff\n`,
    );
    return 1;
  }
  const invalid = validatePendingResponse(repoRoot, pending);
  if (invalid !== undefined) return invalid;

  if (state.phase === "recipe") {
    const config = configFor(repoRoot);
    const teacher = createHandoffTeacherChannel(repoRoot, {
      config,
      lithifyDir: path.join(repoRoot, ".lithify"),
    });
    try {
      const result = await runRecipeStep(repoRoot, { teacher, config });
      process.stdout.write(formatRecipeResult("Resumed run complete", result));
      return 0;
    } catch (err) {
      if (err instanceof TeacherHandoffInterrupt) {
        printHandoffInstructions(err);
        return HANDOFF_EXIT_CODE;
      }
      if (err instanceof UsageLimitError) {
        process.stdout.write(`${err.message}\n`);
        return STOPPED_EXIT_CODE;
      }
      process.stderr.write(`Resume failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  process.stderr.write(`Cannot resume phase "${state.phase}" yet.\n`);
  return 1;
}

/** Check the pending handoff response before re-entering any step.
 *  Returns an exit code when it is missing/malformed/stale. */
function validatePendingResponse(repoRoot: string, pending: PendingRequest): number | undefined {
  const responseAbs = path.join(repoRoot, ...pending.responseFile.split("/"));
  if (!fs.existsSync(responseAbs)) {
    process.stderr.write(
      [
        `Missing teacher response: ${pending.responseFile}`,
        "",
        "Do the teacher work in YOUR Claude Code session (Lithify never reads your",
        "credentials and never launches the claude CLI):",
        `  1. Read the request file: ${pending.requestFile}`,
        `  2. Write ONLY ${pending.responseFile}, in the format the request describes.`,
        "     Change nothing else.",
        "  3. Then rerun: lithify resume <repo>",
        "",
      ].join("\n"),
    );
    return 1;
  }
  const parsed = parseTeacherResponse(fs.readFileSync(responseAbs, "utf8"));
  if (!parsed.ok) {
    process.stderr.write(
      `Malformed teacher response in ${pending.responseFile}: ${parsed.error}\n` +
        `The request file ${pending.requestFile} describes the exact expected format.\n`,
    );
    return 1;
  }
  if (parsed.value.id !== pending.requestId || parsed.value.inputHash !== pending.inputHash) {
    process.stderr.write(
      `Stale teacher response in ${pending.responseFile}: its id/inputHash do not match the ` +
        `pending request ${pending.requestId}.\n` +
        "The repo probably changed after the request was written. Delete the .lithify directory " +
        "and rerun the step.\n",
    );
    return 1;
  }
  return undefined;
}

function formatRecipeResult(title: string, result: Awaited<ReturnType<typeof runRecipeStep>>): string {
  return [
    `${title} (${result.coveringSet.length} covering files).`,
    ...result.files.map((f) => {
      const runtime = f.runtime !== undefined ? `; ${f.runtime.status}` : "";
      return `  ${f.from} -> ${f.to}: ${f.passed ? "passed" : "FAILED"} (${f.attempts} round(s)${runtime})`;
    }),
    `Recipe: ${result.recipePath} (v${result.recipeVersion}, ~${result.recipeTokenEstimate} tokens)`,
    ...(result.files.some((f) => f.runtime?.status === "runtime changed")
      ? ["Behaviour check: see .lithify/runtime-check.json for the per-file diff (reported, not blocking)."]
      : []),
    "",
  ].join("\n");
}

function printHandoffInstructions(err: TeacherHandoffInterrupt): void {
  const responseAbs = path.join(err.repoRoot, ...err.pending.responseFile.split("/"));
  const requestAbs = path.join(err.repoRoot, ...err.pending.requestFile.split("/"));
  process.stdout.write(
    [
      ...(err.replaced !== undefined
        ? [
            `Replaced pending teacher request ${err.replaced.requestId} (${err.replaced.requestFile}): ` +
              "it no longer matches the current state. Do not use its response; use the new request below.",
          ]
        : []),
      `Teacher handoff required (request ${err.pending.requestId}, kind: ${err.pending.kind}).`,
      "",
      "Do the teacher work in YOUR Claude Code session — Lithify never reads,",
      "stores or uses Claude login credentials, and never launches the claude CLI:",
      `  1. Read the request file: ${requestAbs}`,
      `  2. Write ONLY ${responseAbs}, in the exact format the request describes`,
      "     (header with id, inputHash and the model you used). Change nothing else.",
      "  3. Then rerun: lithify resume <repo>",
      "",
      `Run state saved. Exiting with code ${HANDOFF_EXIT_CODE} until the response is in place.`,
      "",
    ].join("\n"),
  );
}

/** Config for a target repo (`<repo>/lithify.config.json`, else
 *  `<repo>/.lithify/lithify.config.json`, else cwd's), with saved options and
 *  then --provider/--teacher flags applied last. */
function configFor(
  repoRoot: string,
  flags?: Map<string, string | boolean>,
  saved?: { provider: ProviderName; teacherMode: TeacherMode },
): LithifyConfig {
  const config = loadTargetConfig(repoRoot);
  const provider = flags?.get("provider");
  const teacher = flags?.get("teacher");
  return {
    ...config,
    provider: typeof provider === "string" ? (provider as ProviderName) : saved?.provider ?? config.provider,
    teacherMode: typeof teacher === "string" ? (teacher as TeacherMode) : saved?.teacherMode ?? config.teacherMode,
  };
}

function teacherChannelFor(repoRoot: string, config: LithifyConfig): TeacherChannel {
  if (config.teacherMode === "handoff") {
    return createHandoffTeacherChannel(repoRoot, {
      config,
      lithifyDir: path.join(repoRoot, ".lithify"),
    });
  }
  return createApiTeacherChannel(getProvider(config));
}

function readRunState(repoRoot: string): RunState | undefined {
  const file = path.join(repoRoot, ".lithify", "run-state.json");
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as RunState;
  } catch {
    return undefined;
  }
}

function runReport(target: string, flags: Map<string, string | boolean>): number {
  try {
    const paths = resolveRunPaths(target);
    const sessionFlag = flags.get("session-costs");
    const sessionCosts = typeof sessionFlag === "string" ? readSessionCostsFile(path.resolve(sessionFlag)) : undefined;
    const outFlag = flags.get("out");
    const outDir = typeof outFlag === "string" ? path.resolve(outFlag) : undefined;
    const result = writeReport({
      repoRoot: paths.repoRoot,
      ...(sessionCosts !== undefined ? { sessionCosts } : {}),
      ...(outDir !== undefined ? { outDir } : {}),
    });
    const r = result.report;
    process.stdout.write(
      [
        `Report for ${r.repo.name} (${r.repo.branch}):`,
        `  files: ${r.files.total} (${r.files.covering} covering + ${r.files.student} student) — ` +
          `${r.files.passedFirstTry} first-try, ${r.files.passedOnRetry} on retry, ${r.files.repaired} repaired, ` +
          `${r.files.needsHuman} needs-human` +
          (r.files.pending > 0 ? `, ${r.files.pending} pending` : ""),
        `  escape hatches: ${r.escapeHatches.count}; as never workarounds: ${r.typeWorkarounds.count} in ${r.typeWorkarounds.files.length} file(s)`,
        `  tests: ${r.tests.final?.passed ?? "?"} passing, ${r.tests.final?.failed ?? "?"} failing`,
        `  student API: $${r.costs.studentApi.usd.toFixed(4)}; teacher estimate: $${r.costs.teacherEstimate.usd.toFixed(4)}; ` +
          `API-equivalent total: $${r.costs.lithifyApiEquivalent.usd.toFixed(4)}`,
        `  all-teacher estimate (range): $${r.costs.allTeacherEstimate.lowUsd.toFixed(4)}–` +
          `$${r.costs.allTeacherEstimate.highUsd.toFixed(4)} (estimate; low = one-pass output from the final .ts files, ` +
          "high = every logged call's tokens at teacher list prices)",
        `  session costs: $${r.costs.sessionCosts.knownUsd.toFixed(2)} known — ${r.costs.sessionCosts.complete ? "complete" : "INCOMPLETE"}`,
        `Wrote ${result.reportJsonPath}`,
        `Wrote ${result.reportMarkdownPath}`,
        "",
      ].join("\n"),
    );
    return 0;
  } catch (err) {
    process.stderr.write(`Report failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function runReplay(target: string, flags: Map<string, string | boolean>): Promise<number> {
  try {
    const absTarget = path.resolve(target);
    const isJsonFile = absTarget.toLowerCase().endsWith(".json") && fs.existsSync(absTarget) && fs.statSync(absTarget).isFile();
    const sessionFlag = flags.get("session-costs");
    const sessionCosts = typeof sessionFlag === "string" ? readSessionCostsFile(path.resolve(sessionFlag)) : undefined;
    const speedFlag = flags.get("speed");
    const speed = typeof speedFlag === "string" ? Number(speedFlag) : 4;
    const portFlag = flags.get("port");
    if (isJsonFile) {
      const port = typeof portFlag === "string" ? Number(portFlag) : 4319;
      const ui = await startUiServer({
        repoRoot: process.cwd(),
        replayFile: absTarget,
        mode: "replay",
        port,
        speed,
        includeCode: true,
        openBrowser: flags.get("no-open") !== true,
      });
      process.stdout.write(
        `Replaying ${absTarget} at ${ui.url} (speed ${speed}×; the app has play/pause, 1×/4×/16× and a scrubber).\n` +
          "Press Ctrl+C to stop.\n",
      );
      return 0;
    }
    const paths = resolveRunPaths(target);
    const config = loadTargetConfig(paths.repoRoot);
    const port = typeof portFlag === "string" ? Number(portFlag) : config.uiPort;
    const ui = await startUiServer({
      repoRoot: paths.repoRoot,
      mode: "replay",
      port,
      speed,
      includeCode: true,
      openBrowser: flags.get("no-open") !== true,
      ...(sessionCosts !== undefined ? { sessionCosts } : {}),
    });
    process.stdout.write(
      `Replaying ${paths.repoRoot} at ${ui.url} (speed ${speed}×; the app has play/pause, 1×/4×/16× and a scrubber).\n` +
        "Press Ctrl+C to stop.\n",
    );
    return 0;
  } catch (err) {
    process.stderr.write(`Replay failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

function runBuildSite(target: string, flags: Map<string, string | boolean>): number {
  try {
    const paths = resolveRunPaths(target);
    const sessionFlag = flags.get("session-costs");
    const sessionCosts = typeof sessionFlag === "string" ? readSessionCostsFile(path.resolve(sessionFlag)) : undefined;
    const outFlag = flags.get("out");
    const outDir = typeof outFlag === "string" ? path.resolve(outFlag) : path.resolve("site");
    const result = buildStaticSite({
      repoRoot: paths.repoRoot,
      outDir,
      ...(sessionCosts !== undefined ? { sessionCosts } : {}),
    });
    process.stdout.write(
      `Public static replay site written to ${result.outDir}\n` +
        `  ${result.data.meta.totalFiles} files, ${result.data.timeline.length} events; no source code, no recipe text, no diagnostics with code.\n` +
        `  Open ${path.join(result.outDir, "index.html")} (works offline).\n`,
    );
    return 0;
  } catch (err) {
    process.stderr.write(`build-site failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

/**
 * Flag parsing: `--flag`, `--flag value`, `--flag=value`; everything else is
 * positional. Unknown flags throw, so typos fail loudly instead of being
 * silently dropped.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      const name = eq >= 0 ? body.slice(0, eq) : body;
      if (!KNOWN_FLAGS.has(name)) {
        throw new CliError(`unknown flag "--${name}".`);
      }
      if (eq >= 0) {
        flags.set(name, body.slice(eq + 1));
      } else if (VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new CliError(`flag "--${name}" requires a value.`);
        }
        flags.set(name, next);
        i++;
      } else {
        flags.set(name, true);
      }
    } else {
      positional.push(arg);
    }
  }

  return { command: positional.shift(), positional, flags };
}

function validateFlags(flags: Map<string, string | boolean>): string | undefined {
  const provider = flags.get("provider");
  if (
    provider !== undefined &&
    (typeof provider !== "string" || !PROVIDERS.includes(provider as ProviderName))
  ) {
    return `--provider must be one of ${PROVIDERS.join(", ")} (got ${JSON.stringify(provider)}).`;
  }
  const teacher = flags.get("teacher");
  if (
    teacher !== undefined &&
    (typeof teacher !== "string" || !TEACHER_MODES.includes(teacher as TeacherMode))
  ) {
    return `--teacher must be one of ${TEACHER_MODES.join(", ")} (got ${JSON.stringify(teacher)}).`;
  }
  for (const numericFlag of ["limit", "speed"] as const) {
    const value = flags.get(numericFlag);
    if (value !== undefined) {
      if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) < 1) {
        return `--${numericFlag} must be a positive integer (got ${JSON.stringify(value)}).`;
      }
    }
  }
  const port = flags.get("port");
  if (port !== undefined) {
    if (typeof port !== "string" || !/^\d+$/.test(port) || Number(port) > 65535) {
      return `--port must be a port number 0-65535 (got ${JSON.stringify(port)}).`;
    }
  }
  return undefined;
}

function readVersion(): string {
  try {
    // Works from src/ (tsx) and dist/ — package.json is one level up from both.
    const pkg = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// Direct execution (`node dist/cli.js`, `npx lithify`, npm link symlinks) —
// not when imported by tests. Compare real paths: npx and npm link invoke the
// CLI through a symlink, so the raw process.argv[1] never matches.
if (process.argv[1] !== undefined && isDirectExecution(process.argv[1], import.meta.url)) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

/**
 * True when the CLI module was invoked directly. Symlink-aware: npx and
 * `npm link` run the CLI through a symlink, so both sides are resolved with
 * `fs.realpathSync` before comparing.
 */
export function isDirectExecution(argv1: string, moduleUrl: string): boolean {
  return realpathOrSelf(argv1) === realpathOrSelf(fileURLToPath(moduleUrl));
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}
