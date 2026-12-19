import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { detectRepoKind } from "./repoKind.ts";
import type { RepoKind } from "./repoKind.ts";

export type ModuleSetting = "NodeNext" | "Bundler";

export interface TsconfigSetupOptions {
  /** Force JSX handling on/off. Default: on when any .jsx/.tsx file exists. */
  hasJsx?: boolean;
}

export interface TsconfigSetupResult {
  repoKind: RepoKind;
  moduleSetting: ModuleSetting;
  /** The config file the checker parses (absolute). */
  configPath: string;
  /** Existing repo config we extend, if there was one. */
  extendsExisting: string | undefined;
  /** True when Lithify created the repo's root tsconfig.json. */
  createdRootTsconfig: boolean;
  /** Files written or rewritten. */
  wrote: string[];
}

export interface CheckProject {
  configPath: string;
  options: ts.CompilerOptions;
  fileNames: string[];
}

const CHECK_CONFIG_REL = path.join(".lithify", "tsconfig.check.json");

/** The full strictness family, written into every config Lithify generates.
 *  The checker also enforces these in code (STRICT_OVERRIDES), so a repo
 *  config that weakens one of them further down the chain cannot weaken a
 *  Lithify check. */
const STRICT_FAMILY = {
  strict: true,
  noImplicitAny: true,
  strictNullChecks: true,
  strictFunctionTypes: true,
  strictBindCallApply: true,
  strictPropertyInitialization: true,
  noImplicitThis: true,
  useUnknownInCatchVariables: true,
  alwaysStrict: true,
} as const;

const SOURCE_GLOBS = [
  "**/*.ts",
  "**/*.tsx",
  "**/*.mts",
  "**/*.cts",
  "**/*.js",
  "**/*.jsx",
  "**/*.mjs",
  "**/*.cjs",
];

const DEFAULT_EXCLUDE = ["node_modules", "dist", "build", "coverage", ".lithify"];

/**
 * Prepare TypeScript for a target repo.
 *
 * - Module settings are chosen per repo kind: NodeNext for Node-style
 *   ESM/CJS packages, Bundler for Vite/webpack-style repos.
 * - If the repo has no tsconfig.json/jsconfig.json, Lithify writes a strict
 *   tsconfig.json at the repo root.
 * - If it already has one, it is left untouched: Lithify writes
 *   `.lithify/tsconfig.check.json` that *extends* it and layers on the
 *   checking overrides (strict, allowJs, noEmit). Never overwrites.
 */
export function setupTsconfig(repoRoot: string, options: TsconfigSetupOptions = {}): TsconfigSetupResult {
  const absRoot = path.resolve(repoRoot);
  const repoKind = detectRepoKind(absRoot);
  const moduleSetting: ModuleSetting = repoKind === "bundler" ? "Bundler" : "NodeNext";
  const hasJsx = options.hasJsx ?? repoHasJsx(absRoot);

  const existing = findExistingConfig(absRoot);
  const wrote: string[] = [];

  if (existing === undefined) {
    const configPath = path.join(absRoot, "tsconfig.json");
    const compilerOptions: Record<string, unknown> = {
      target: "ES2022",
      module: moduleSetting === "Bundler" ? "ESNext" : "NodeNext",
      moduleResolution: moduleSetting,
      ...STRICT_FAMILY,
      allowJs: true,
      noEmit: true,
      esModuleInterop: true,
      skipLibCheck: true,
      forceConsistentCasingInFileNames: true,
      resolveJsonModule: true,
      ...(hasJsx ? { jsx: "react-jsx" } : {}),
    };
    const tsconfig = {
      compilerOptions,
      include: SOURCE_GLOBS,
      exclude: DEFAULT_EXCLUDE,
    };
    fs.writeFileSync(configPath, JSON.stringify(tsconfig, null, 2) + "\n", "utf8");
    wrote.push(configPath);
    return {
      repoKind,
      moduleSetting,
      configPath,
      extendsExisting: undefined,
      createdRootTsconfig: true,
      wrote,
    };
  }

  // Extend the existing config from a Lithify-owned file instead of editing it.
  const existingAbs = path.join(absRoot, existing);
  const existingJson = readJsonc(existingAbs) ?? {};
  const existingOptions = isObject(existingJson["compilerOptions"]) ? existingJson["compilerOptions"] : {};
  const hasInclude =
    existingJson["include"] !== undefined ||
    existingJson["files"] !== undefined ||
    existingJson["extends"] !== undefined;

  const overrideOptions: Record<string, unknown> = {
    ...STRICT_FAMILY,
    allowJs: true,
    noEmit: true,
    skipLibCheck: true,
  };
  // Keep the repo's module settings only when they pin a modern resolution.
  // `module` alone (e.g. jsconfig's "system", "es6", "esnext") implies the
  // legacy Classic resolution, which cannot resolve the repo's imports the
  // way its bundler or Node does — so Lithify chooses per repo kind.
  const existingModule = String(existingOptions["module"] ?? "").toLowerCase();
  const modernModule = ["node16", "node18", "nodenext", "preserve"].includes(existingModule);
  if (existingOptions["moduleResolution"] === undefined && !modernModule) {
    overrideOptions["module"] = moduleSetting === "Bundler" ? "ESNext" : "NodeNext";
    overrideOptions["moduleResolution"] = moduleSetting;
  }
  if (hasJsx && existingOptions["jsx"] === undefined) {
    overrideOptions["jsx"] = "react-jsx";
  }
  // The check config uses at least ES2022 (standard library and syntax) even
  // when the repo's own config targets something older (e.g. jsconfig with
  // target ES6). The repo's config itself is never edited.
  applyMinimumEs2022(existingOptions, overrideOptions);

  const checkConfig: Record<string, unknown> = {
    extends: `../${existing}`,
    compilerOptions: overrideOptions,
  };
  if (!hasInclude) {
    checkConfig["include"] = SOURCE_GLOBS.map((glob) => `../${glob}`);
    checkConfig["exclude"] = DEFAULT_EXCLUDE.map((dir) => `../${dir}`);
  }

  const checkConfigPath = path.join(absRoot, CHECK_CONFIG_REL);
  fs.mkdirSync(path.dirname(checkConfigPath), { recursive: true });
  fs.writeFileSync(checkConfigPath, JSON.stringify(checkConfig, null, 2) + "\n", "utf8");
  wrote.push(checkConfigPath);

  return {
    repoKind,
    moduleSetting,
    configPath: checkConfigPath,
    extendsExisting: existing,
    createdRootTsconfig: false,
    wrote,
  };
}

/**
 * Parse the config the checker should use: `.lithify/tsconfig.check.json` if
 * present, else the repo's tsconfig.json/jsconfig.json. Returns undefined when
 * the repo has no TypeScript config at all.
 */
export function loadCheckProject(repoRoot: string): CheckProject | undefined {
  const absRoot = path.resolve(repoRoot);
  const candidates = [CHECK_CONFIG_REL, "tsconfig.json", "jsconfig.json"];
  for (const rel of candidates) {
    const configPath = path.join(absRoot, rel);
    if (!fs.existsSync(configPath)) continue;
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error !== undefined || read.config === undefined) continue;
    const parsed = ts.parseJsonConfigFileContent(
      read.config,
      ts.sys,
      path.dirname(configPath),
      undefined,
      configPath,
    );
    return {
      configPath,
      options: { ...parsed.options, allowJs: true, noEmit: true },
      fileNames: parsed.fileNames,
    };
  }
  return undefined;
}

/** ES2022 is the minimum target and lib level for the check config. */
const MIN_ES_YEAR = 2022;
const ESNEXT_YEAR = 9999;

/** Year of an ES lib/target name ("ES6" = 2015, "ESNext" = newest), or
 *  undefined when the name is not an ES target/lib entry (e.g. "DOM"). */
function esYear(name: unknown): number | undefined {
  if (typeof name !== "string") return undefined;
  const match = /^es(\d+)?(?:\.|$)/i.exec(name.trim());
  if (!match) return undefined;
  if (match[1] === undefined) {
    // "ESNext" (no digits) is newer than any year; bare "ES" is not a name TS accepts.
    return /^esnext$/i.test(name.trim()) ? ESNEXT_YEAR : undefined;
  }
  const digits = Number(match[1]);
  if (digits === 6) return 2015; // legacy alias
  if (digits < 100) return digits; // ES3, ES5
  return digits;
}

/**
 * Layer a minimum ES2022 target/lib onto the Lithify check config only
 * (never the repo's own file): lower `target` becomes ES2022; any explicit
 * `lib` entries below ES2022 are upgraded to ES2022 while non-ES entries
 * (DOM, DOM.Iterable, …) and newer entries are kept.
 */
function applyMinimumEs2022(
  existingOptions: Record<string, unknown>,
  overrideOptions: Record<string, unknown>,
): void {
  const existingTargetYear = esYear(existingOptions["target"]);
  if (existingTargetYear === undefined || existingTargetYear < MIN_ES_YEAR) {
    overrideOptions["target"] = `ES${MIN_ES_YEAR}`;
  }
  const existingLib = existingOptions["lib"];
  if (Array.isArray(existingLib)) {
    let upgraded = false;
    const mapped: string[] = [];
    for (const entry of existingLib) {
      const year = esYear(entry);
      if (year !== undefined && year < MIN_ES_YEAR) {
        upgraded = true;
        if (!mapped.includes(`ES${MIN_ES_YEAR}`)) mapped.push(`ES${MIN_ES_YEAR}`);
      } else if (typeof entry === "string" && !mapped.includes(entry)) {
        mapped.push(entry);
      }
    }
    if (upgraded) overrideOptions["lib"] = mapped;
  }
}

function findExistingConfig(absRoot: string): string | undefined {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    if (fs.existsSync(path.join(absRoot, name))) return name;
  }
  return undefined;
}

/** True when the repo has any .jsx/.tsx file (a hint that JSX is used). */
function repoHasJsx(absRoot: string): boolean {
  const stack = [absRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (DEFAULT_EXCLUDE.includes(entry.name) || entry.name === ".git") continue;
        stack.push(path.join(dir, entry.name));
      } else if (/\.(jsx|tsx)$/i.test(entry.name)) {
        return true;
      }
    }
  }
  return false;
}

function readJsonc(file: string): Record<string, unknown> | undefined {
  const parsed = ts.parseConfigFileTextToJson(file, fs.readFileSync(file, "utf8"));
  return isObject(parsed.config) ? parsed.config : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
