import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { discoverSourceFiles } from "../scan/discover.ts";
import { analyzeSource } from "../scan/patterns.ts";
import { detectTestCommand, isNodeTestCommand } from "./testRunner.ts";

const NODE_BUILTINS: ReadonlySet<string> = new Set(builtinModules);

export interface InstallResult {
  ok: boolean;
  /** The command line that was run. */
  command: string;
  packages: string[];
  outputTail: string;
}

export type InstallRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => { status: number | null; stdout: string; stderr: string };

/**
 * Dev dependencies a target repo needs for strict TypeScript checking:
 * `typescript` always, `@types/*` based on what the source actually uses, and
 * `tsx` when the repo's test command is Node-based (needed to run the tests
 * against migrated .ts files).
 */
export function detectDevDependencies(repoRoot: string): string[] {
  const absRoot = path.resolve(repoRoot);
  const deps = new Set<string>(["typescript"]);
  let reactComponent = false;
  let reactHook = false;
  let propTypes = false;
  let usesNode = false;

  for (const rel of discoverSourceFiles(absRoot)) {
    const source = fs.readFileSync(path.join(absRoot, ...rel.split("/")), "utf8");
    const { patterns, specifiers } = analyzeSource(rel, source);
    if (patterns.includes("react-component")) reactComponent = true;
    if (patterns.includes("react-hook")) reactHook = true;
    if (patterns.includes("prop-types")) propTypes = true;
    if (
      specifiers.some(
        (s) => s.startsWith("node:") || NODE_BUILTINS.has(s.replace(/^node:/, "")),
      )
    ) {
      usesNode = true;
    }
  }

  if (reactComponent || reactHook) deps.add("@types/react");
  if (reactComponent) deps.add("@types/react-dom");
  if (propTypes) deps.add("@types/prop-types");
  if (usesNode) deps.add("@types/node");
  const testCommand = detectTestCommand(absRoot);
  if (testCommand !== undefined && isNodeTestCommand(testCommand)) deps.add("tsx");

  return [...deps].sort();
}

/** npm arguments for installing dev dependencies without running lifecycle
 *  scripts (`--ignore-scripts`: never execute the target repo's code). */
export function buildInstallArgs(packages: readonly string[]): string[] {
  return ["install", "--save-dev", "--ignore-scripts", ...packages];
}

export function installDevDependencies(
  repoRoot: string,
  packages: readonly string[],
  runner: InstallRunner = defaultInstallRunner,
): InstallResult {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = buildInstallArgs(packages);
  const command = `${npm} ${args.join(" ")}`;
  if (packages.length === 0) {
    return { ok: true, command, packages: [], outputTail: "" };
  }
  const result = runner(npm, args, repoRoot);
  const output = `${result.stdout}\n${result.stderr}`.trim();
  return {
    ok: result.status === 0,
    command,
    packages: [...packages],
    outputTail: output.length <= 2000 ? output : output.slice(output.length - 2000),
  };
}

function defaultInstallRunner(
  command: string,
  args: readonly string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    timeout: 300_000,
    shell: process.platform === "win32",
    env: process.env,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}
