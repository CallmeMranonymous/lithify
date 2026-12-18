#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderName, TeacherMode } from "./config.ts";
import { CONFIG_FILE_NAME, loadConfig } from "./config.ts";
import {
  HANDOFF_EXIT_CODE,
  TeacherHandoffInterrupt,
  createHandoffTeacherChannel,
} from "./providers/handoff.ts";
import type { RunState } from "./providers/handoff.ts";
import { parseTeacherResponse } from "./providers/teacherResponse.ts";
import { createApiTeacherChannel } from "./providers/teacher.ts";
import type { TeacherChannel } from "./providers/teacher.ts";
import { getProvider } from "./providers/index.ts";
import { runRecipeStep } from "./recipe/recipe.ts";
import { formatScanSummary, persistScan, scanRepo } from "./scan/scan.ts";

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
  "speed",
  "version",
  "help",
]);

/** Flags that consume the next argument as their value. `--measure-baseline`
 * is deliberately NOT here: it is a plain on/off flag whose sample size comes
 * from config, so it can never swallow the repo path. */
const VALUE_FLAGS: ReadonlySet<string> = new Set(["provider", "teacher", "limit", "speed"]);

const PROVIDERS: readonly ProviderName[] = ["nexus", "direct", "mock"];
const TEACHER_MODES: readonly TeacherMode[] = ["api", "handoff"];

const USAGE = `Lithify turns loose JavaScript into solid TypeScript.

Usage: lithify <command> [repo] [options]

Commands:
  scan <repo>       Scan and order only. No model calls.
  recipe <repo>     Scan plus teacher recipe.
  resume <repo>     Continue after a teacher handoff response was written.
  run <repo>        The full pipeline.
  replay <dir>      Replay a finished run from .lithify/ logs.
  report <dir>      Re-print the report.

Options:
  --provider <name> nexus | direct | mock
  --teacher <mode>  api | handoff (default api). In handoff mode a person does
                    the teacher work in their own Claude Code session; Lithify
                    writes request files, waits (exit code ${HANDOFF_EXIT_CODE}),
                    and validates the response files. Student calls unchanged.
  --ui              Open the local UI while running
  --limit <n>       Migrate at most n files
  --measure-baseline  Estimate an all-teacher cost from a sample (sample size
                      comes from config.baselineSampleSize)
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
    case "report": {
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
      if (command === "run" || command === "replay" || command === "report") {
        return notImplemented(command, target, parsed.flags);
      }
      const repoRoot = path.resolve(target);
      if (!fs.existsSync(repoRoot)) {
        process.stderr.write(`Error: no such directory: ${repoRoot}\n`);
        return 1;
      }
      if (command === "scan") return runScan(repoRoot);
      if (command === "recipe") return runRecipe(repoRoot, parsed.flags);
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
    const result = scanRepo(repoRoot, { migrateTests: config.migrateTests });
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
  const teacher = teacherChannelFor(repoRoot, config, flags);
  try {
    const result = await runRecipeStep(repoRoot, { teacher, config });
    process.stdout.write(formatRecipeResult("Recipe step complete", result));
    return 0;
  } catch (err) {
    if (err instanceof TeacherHandoffInterrupt) {
      printHandoffInstructions(err);
      return HANDOFF_EXIT_CODE;
    }
    process.stderr.write(`Recipe step failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

async function runResume(repoRoot: string): Promise<number> {
  const state = readRunState(repoRoot);
  if (state === undefined) {
    process.stderr.write(
      `Nothing to resume: no .lithify/run-state.json in ${repoRoot}. Start the step first, e.g.\n` +
        `  lithify recipe <repo> --teacher handoff\n`,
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

  // Validate the response file BEFORE re-entering the pipeline.
  const responseAbs = path.join(repoRoot, ...pending.responseFile.split("/"));
  const requestAbs = path.join(repoRoot, ...pending.requestFile.split("/"));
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
      process.stderr.write(`Resume failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  process.stderr.write(`Cannot resume phase "${state.phase}" yet.\n`);
  return 1;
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

/** Config for a target repo: the repo's lithify.config.json if present, else
 *  cwd's, with --provider/--teacher flags applied last. */
function configFor(repoRoot: string, flags?: Map<string, string | boolean>) {
  const repoConfig = path.join(repoRoot, CONFIG_FILE_NAME);
  const config = loadConfig({
    dir: fs.existsSync(repoConfig) ? repoRoot : process.cwd(),
  });
  const provider = flags?.get("provider");
  const teacher = flags?.get("teacher");
  return {
    ...config,
    provider: typeof provider === "string" ? (provider as ProviderName) : config.provider,
    teacherMode: typeof teacher === "string" ? (teacher as TeacherMode) : config.teacherMode,
  };
}

function teacherChannelFor(
  repoRoot: string,
  config: ReturnType<typeof configFor>,
  _flags: Map<string, string | boolean>,
): TeacherChannel {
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

function notImplemented(
  command: string,
  target: string,
  flags: Map<string, string | boolean>,
): number {
  const milestone: Record<string, string> = {
    run: "milestone 5",
    replay: "milestone 8",
    report: "milestone 7",
  };
  process.stdout.write(
    `"${command} ${target}" is not implemented yet (planned for ${milestone[command] ?? "a later milestone"}).\n` +
      `Flags received: ${[...flags.entries()].map(([k, v]) => (v === true ? k : `${k}=${v}`)).join(" ") || "(none)"}\n`,
  );
  return 0;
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
