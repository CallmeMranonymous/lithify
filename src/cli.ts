#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import { DEFAULT_CONFIG } from "./config.ts";

interface ParsedArgs {
  command: string | undefined;
  positional: string[];
  flags: Map<string, string | boolean>;
}

const USAGE = `Lithify turns loose JavaScript into solid TypeScript.

Usage: lithify <command> [repo] [options]

Commands:
  scan <repo>       Scan and order only. No model calls.
  recipe <repo>     Scan plus teacher recipe.
  run <repo>        The full pipeline.
  replay <dir>      Replay a finished run from .lithify/ logs.
  report <dir>      Re-print the report.

Options:
  --provider <name> nexus | direct | mock (default: ${DEFAULT_CONFIG.provider})
  --ui              Open the local UI while running
  --limit <n>       Migrate at most n files
  --measure-baseline  Sample n files to estimate an all-teacher cost
  --speed <n>       Replay speed multiplier (replay only)
  --version         Print the version
  --help            Print this help
`;

export function main(argv: readonly string[]): number {
  const { command, positional, flags } = parseArgs(argv);

  if (flags.get("help") === true || command === undefined) {
    process.stdout.write(USAGE);
    return command === undefined ? 1 : 0;
  }
  if (flags.get("version") === true) {
    process.stdout.write(`${versionString()}\n`);
    return 0;
  }

  switch (command) {
    case "scan":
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
      return notImplemented(command, target, flags);
    }
    default:
      process.stderr.write(`Error: unknown command "${command}".\n\n`);
      process.stderr.write(USAGE);
      return 1;
  }
}

function notImplemented(command: string, target: string, flags: Map<string, string | boolean>): number {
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

/** Flag parsing: `--flag`, `--flag value`, `--flag=value`; everything else positional. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  const valueFlags = new Set(["provider", "limit", "speed", "measure-baseline"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        const key = arg.slice(2, eq);
        flags.set(key, arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (valueFlags.has(key) && next !== undefined && !next.startsWith("--")) {
          flags.set(key, next);
          i++;
        } else {
          flags.set(key, true);
        }
      }
    } else {
      positional.push(arg);
    }
  }

  return { command: positional.shift(), positional, flags };
}

function versionString(): string {
  // Replaced by the real version source once the pipeline lands.
  return "lithify 0.1.0";
}

// Direct execution (`node dist/cli.js` / `npx lithify`), not import from tests.
if (process.argv[1] !== undefined) {
  const invokedAs = pathToFileURL(process.argv[1]).href;
  if (invokedAs === import.meta.url) {
    process.exitCode = main(process.argv.slice(2));
  }
}
