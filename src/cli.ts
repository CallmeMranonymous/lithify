#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderName } from "./config.ts";
import { CONFIG_FILE_NAME, loadConfig } from "./config.ts";
import { formatScanSummary, persistScan, scanRepo } from "./scan/scan.ts";

interface ParsedArgs {
  command: string | undefined;
  positional: string[];
  flags: Map<string, string | boolean>;
}

const VERSION = readVersion();

const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  "provider",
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
const VALUE_FLAGS: ReadonlySet<string> = new Set(["provider", "limit", "speed"]);

const PROVIDERS: readonly ProviderName[] = ["nexus", "direct", "mock"];

const USAGE = `Lithify turns loose JavaScript into solid TypeScript.

Usage: lithify <command> [repo] [options]

Commands:
  scan <repo>       Scan and order only. No model calls.
  recipe <repo>     Scan plus teacher recipe.
  run <repo>        The full pipeline.
  replay <dir>      Replay a finished run from .lithify/ logs.
  report <dir>      Re-print the report.

Options:
  --provider <name> nexus | direct | mock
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

export function main(argv: readonly string[]): number {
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

  if (parsed.flags.get("help") === true) {
    process.stdout.write(USAGE);
    return 0;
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
    case "scan": {
      const target = positional[0];
      if (target === undefined) {
        process.stderr.write(`Error: scan requires a path argument.\n\n`);
        process.stderr.write(USAGE);
        return 1;
      }
      if (positional.length > 1) {
        process.stderr.write(`Error: scan takes exactly one path argument.\n\n`);
        process.stderr.write(USAGE);
        return 1;
      }
      return runScan(target);
    }
    case "recipe":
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
      return notImplemented(command, target, parsed.flags);
    }
    default:
      process.stderr.write(`Error: unknown command "${command}".\n\n`);
      process.stderr.write(USAGE);
      return 1;
  }
}

function runScan(target: string): number {
  const repoRoot = path.resolve(target);
  if (!fs.existsSync(repoRoot)) {
    process.stderr.write(`Error: no such directory: ${repoRoot}\n`);
    return 1;
  }
  try {
    // Config: the target repo's lithify.config.json if present, else cwd's.
    const repoConfig = path.join(repoRoot, CONFIG_FILE_NAME);
    const config = loadConfig({
      dir: fs.existsSync(repoConfig) ? repoRoot : process.cwd(),
    });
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

function notImplemented(
  command: string,
  target: string,
  flags: Map<string, string | boolean>,
): number {
  const milestone: Record<string, string> = {
    scan: "milestone 2",
    recipe: "milestone 4",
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
if (process.argv[1] !== undefined) {
  if (isDirectExecution(process.argv[1], import.meta.url)) {
    process.exitCode = main(process.argv.slice(2));
  }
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
