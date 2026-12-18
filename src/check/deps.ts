import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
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
 * The exact TypeScript version Lithify itself runs on. `ts.version` (not a
 * path into node_modules, which does not exist for a global install). The
 * target repo gets the same version so the compiler that checks files
 * behaves identically to Lithify's.
 */
export function lithifyTypescriptVersion(): string {
  return ts.version;
}

/** `typescript@<exact Lithify version>`. */
export function typescriptSpec(): string {
  return `typescript@${lithifyTypescriptVersion()}`;
}

/** Major version of React the repo uses: the installed package first, then
 *  the range declared in package.json dependencies. */
export function detectReactMajor(repoRoot: string): number | undefined {
  const absRoot = path.resolve(repoRoot);
  const installed = path.join(absRoot, "node_modules", "react", "package.json");
  if (fs.existsSync(installed)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(installed, "utf8")) as { version?: string };
      const major = leadingMajor(pkg.version);
      if (major !== undefined) return major;
    } catch {
      // fall through to package.json
    }
  }
  const pkg = readPackageJson(absRoot);
  const deps = (pkg?.["dependencies"] ?? {}) as Record<string, unknown>;
  const peerDeps = (pkg?.["peerDependencies"] ?? {}) as Record<string, unknown>;
  const declared = deps["react"] ?? peerDeps["react"];
  return leadingMajor(typeof declared === "string" ? declared : undefined);
}

/** `@types/react@^<major>` matching the installed React major version. */
export function typesReactSpec(repoRoot: string): string {
  const major = detectReactMajor(repoRoot);
  return major !== undefined ? `@types/react@^${major}` : "@types/react";
}

/** `@types/react-dom@^<major>` matching the installed React major version. */
export function typesReactDomSpec(repoRoot: string): string {
  const major = detectReactMajor(repoRoot);
  return major !== undefined ? `@types/react-dom@^${major}` : "@types/react-dom";
}

/**
 * Dev dependencies a target repo needs for strict TypeScript checking:
 * - `typescript` pinned to the exact version Lithify uses;
 * - `@types/react` / `@types/react-dom` matched to the installed React major
 *   version (`@types/react-dom` only when react-dom is actually used);
 * - `@types/prop-types`, `@types/node` based on what the source uses;
 * - `tsx` when the repo's test command is Node-based (to run tests against
 *   migrated .ts files).
 */
export function detectDevDependencies(repoRoot: string): string[] {
  const absRoot = path.resolve(repoRoot);
  const deps = new Set<string>([typescriptSpec()]);
  const pkg = readPackageJson(absRoot);
  const declaredDeps = {
    ...(pkg?.dependencies as Record<string, unknown> | undefined),
    ...(pkg?.devDependencies as Record<string, unknown> | undefined),
  };

  let reactComponent = false;
  let reactHook = false;
  let propTypes = false;
  let usesNode = false;
  let importsReactDom = false;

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
    if (specifiers.some((s) => s === "react-dom" || s.startsWith("react-dom/"))) {
      importsReactDom = true;
    }
  }

  if (reactComponent || reactHook) deps.add(typesReactSpec(absRoot));
  // Only add @types/react-dom when react-dom is actually used (declared or imported).
  if (reactComponent && (importsReactDom || declaredDeps["react-dom"] !== undefined)) {
    deps.add(typesReactDomSpec(absRoot));
  }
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

function leadingMajor(version: string | undefined): number | undefined {
  if (typeof version !== "string") return undefined;
  const match = /(\d+)/.exec(version);
  return match ? Number(match[1]) : undefined;
}

function readPackageJson(absRoot: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(absRoot, "package.json"), "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface NpmInvocation {
  command: string;
  args: string[];
}

/**
 * How to run npm without passing unescaped arguments through a shell
 * (Node's DEP0190). npm is run as `node npm-cli.js …` — npm's own entry
 * point — so no shell is involved, on Windows too (where `npm` is a .cmd
 * file that would otherwise need one). The last-resort Windows fallback
 * runs cmd.exe directly (shell: false) with ONE pre-quoted command string,
 * never separate unescaped arguments through a shell.
 */
export function npmInvocation(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): NpmInvocation {
  const candidates = [
    env["npm_execpath"],
    path.join(path.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && /npm-cli\.js$/i.test(candidate) && fs.existsSync(candidate)) {
      return { command: process.execPath, args: [candidate, ...args] };
    }
  }
  if (platform !== "win32") return { command: "npm", args: [...args] };
  return {
    command: env["ComSpec"] ?? "cmd.exe",
    args: ["/d", "/s", "/c", ["npm.cmd", ...args.map(quoteForCmd)].join(" ")],
  };
}

/** Quote one argument for cmd.exe (standard Windows command-line quoting). */
export function quoteForCmd(arg: string): string {
  if (/^[A-Za-z0-9@._/:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
}

function defaultInstallRunner(
  _command: string,
  args: readonly string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const npm = npmInvocation(args);
  const res = spawnSync(npm.command, npm.args, {
    cwd,
    encoding: "utf8",
    timeout: 300_000,
    env: process.env,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}
