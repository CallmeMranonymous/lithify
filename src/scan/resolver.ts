import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { detectRepoKind } from "../check/repoKind.ts";

/** Non-code imports (styles, images, data, fonts, media). Not errors. */
export const ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".styl",
  ".stylus",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".avif",
  ".ico",
  ".bmp",
  ".json",
  ".webmanifest",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".otf",
  ".mp4",
  ".webm",
  ".mp3",
  ".wav",
  ".ogg",
  ".wasm",
]);

export type ResolvedImport =
  | { kind: "local"; path: string }
  | { kind: "package" }
  | { kind: "asset"; extension: string }
  | { kind: "unresolved" };

export interface Resolver {
  repoRoot: string;
  options: ts.CompilerOptions;
  /** Resolve a specifier as written in `fromRelPath` (repo-relative, posix). */
  resolve(fromRelPath: string, specifier: string): ResolvedImport;
}

/**
 * Create an import resolver for a repo. Uses the TypeScript compiler's own
 * `ts.resolveModuleName` with `allowJs` and the repo's tsconfig.json /
 * jsconfig.json (paths, baseUrl, package.json "imports", moduleResolution)
 * when present. Module settings are chosen from the repo kind otherwise:
 * NodeNext for Node-style packages, Bundler for Vite/webpack-style repos.
 *
 * A small fallback layer covers what TS does not resolve for plain JS:
 * extensionless `.mjs`/`.cjs` files and directory imports (`./lib/`, `.`, `..`).
 */
export function createResolver(repoRoot: string, knownFiles: ReadonlySet<string>): Resolver {
  const absRoot = path.resolve(repoRoot);
  const options = loadResolutionOptions(absRoot);
  const host = ts.sys;
  const cache = ts.createModuleResolutionCache(absRoot, (f) => f, options);
  const packageImports = readPackageImports(absRoot);

  function resolve(fromRelPath: string, specifier: string): ResolvedImport {
    const fromAbs = path.join(absRoot, ...fromRelPath.split("/"));

    // Vite-style query suffixes ("./style.css?raw") — but never strip a
    // leading "#" (that is a package.json "imports" specifier).
    let spec = specifier;
    if (!spec.startsWith("#")) {
      const query = spec.indexOf("?");
      if (query >= 0) spec = spec.slice(0, query);
    }

    // 1. The compiler's resolver: handles extensionless resolution, .js
    //    specifiers, index files, tsconfig paths/baseUrl aliases, and
    //    package.json "imports"/"exports".
    const resolution = ts.resolveModuleName(spec, fromAbs, options, host, cache).resolvedModule;
    if (resolution !== undefined) {
      if (resolution.isExternalLibraryImport) return { kind: "package" };
      const rel = toPosix(path.relative(absRoot, resolution.resolvedFileName));
      if (knownFiles.has(rel)) return { kind: "local", path: rel };
      if (rel.endsWith(".d.ts")) return { kind: "package" };
      const ext = path.posix.extname(rel).toLowerCase();
      if (ASSET_EXTENSIONS.has(ext)) return { kind: "asset", extension: ext };
      if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
        // Existing TypeScript source outside the scanned JS set.
        return { kind: "package" };
      }
      // Resolved to a JS file that is not part of the scan (e.g. gitignored).
      return { kind: "unresolved" };
    }

    // 2. package.json "imports" fallback (for repos whose resolution mode
    //    does not implement the "imports" field).
    if (spec.startsWith("#")) {
      const mapped = resolvePackageImport(packageImports, spec, knownFiles);
      return mapped !== undefined ? { kind: "local", path: mapped } : { kind: "unresolved" };
    }

    const ext = path.posix.extname(spec).toLowerCase();

    // 3. Relative imports TS could not resolve.
    if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
      // Assets are never code: "./style.css" must never become "style.js".
      if (ASSET_EXTENSIONS.has(ext)) return { kind: "asset", extension: ext };

      const base = relativeBase(fromRelPath, spec);
      const candidates = fallbackCandidates(base, spec);
      for (const candidate of candidates) {
        if (knownFiles.has(candidate)) return { kind: "local", path: candidate };
      }
      return { kind: "unresolved" };
    }

    // 4. Bare specifiers: assets are noted, everything else is a package.
    if (ASSET_EXTENSIONS.has(ext)) return { kind: "asset", extension: ext };
    return { kind: "package" };
  }

  return { repoRoot: absRoot, options, resolve };
}

/**
 * Compiler options for module resolution: repo tsconfig.json / jsconfig.json
 * when present, with `allowJs` forced on; module settings chosen from the
 * repo kind when the config does not set moduleResolution.
 */
export function loadResolutionOptions(repoRoot: string): ts.CompilerOptions {
  let options: ts.CompilerOptions = {};
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const configPath = path.join(repoRoot, name);
    if (!fs.existsSync(configPath)) continue;
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error !== undefined || read.config === undefined) break;
    const parsed = ts.parseJsonConfigFileContent(
      read.config,
      ts.sys,
      path.dirname(configPath),
      undefined,
      configPath,
    );
    options = parsed.options;
    break;
  }

  const resolved: ts.CompilerOptions = { ...options, allowJs: true, noEmit: true };
  if (resolved.moduleResolution === undefined) {
    if (detectRepoKind(repoRoot) === "bundler") {
      resolved.moduleResolution = ts.ModuleResolutionKind.Bundler;
      resolved.module ??= ts.ModuleKind.ESNext;
    } else {
      resolved.moduleResolution = ts.ModuleResolutionKind.NodeNext;
      resolved.module ??= ts.ModuleKind.NodeNext;
    }
  }
  return resolved;
}

/** Fallback candidates for a relative specifier, tried in order. Never swaps
 *  a real extension (so "user.service" only tries "user.service.<ext>"). */
function fallbackCandidates(base: string, spec: string): string[] {
  const isDirectorySpec = spec.endsWith("/") || spec === "." || spec === "..";
  const exts = [".js", ".jsx", ".mjs", ".cjs"];
  if (isDirectorySpec) {
    return exts.map((e) => `${base}/index${e}`);
  }
  return [
    base,
    ...exts.map((e) => base + e),
    ...exts.map((e) => `${base}/index${e}`),
  ];
}

function relativeBase(fromRelPath: string, spec: string): string {
  const joined = path.posix.join(path.posix.dirname(fromRelPath), spec);
  const normalized = path.posix.normalize(joined).replace(/\/+$/, "");
  return normalized === "" ? "." : normalized;
}

function readPackageImports(repoRoot: string): Record<string, unknown> | undefined {
  const file = path.join(repoRoot, "package.json");
  if (!fs.existsSync(file)) return undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as { imports?: unknown };
    return typeof pkg.imports === "object" && pkg.imports !== null && !Array.isArray(pkg.imports)
      ? (pkg.imports as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a package.json "imports" specifier ("#lib/util.js") against the
 * scanned file set. Supports exact entries and single-"*" patterns; local
 * targets must start with "./".
 */
export function resolvePackageImport(
  imports: Record<string, unknown> | undefined,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | undefined {
  if (imports === undefined) return undefined;
  const targets: string[] = [];

  const collect = (value: unknown): void => {
    if (typeof value === "string") targets.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
  };

  collect(imports[specifier]);
  for (const [key, value] of Object.entries(imports)) {
    const star = key.indexOf("*");
    if (star < 0 || key.indexOf("*", star + 1) >= 0) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
      const before: string[] = [];
      const collectPattern = (v: unknown): void => {
        if (typeof v === "string") before.push(v.replace("*", matched));
        else if (Array.isArray(v)) v.forEach(collectPattern);
      };
      collectPattern(value);
      targets.push(...before);
    }
  }

  for (const target of targets) {
    if (!target.startsWith("./")) continue;
    const rel = path.posix.normalize(target.slice(2)).replace(/\/+$/, "");
    if (knownFiles.has(rel)) return rel;
    for (const ext of [".js", ".jsx", ".mjs", ".cjs"]) {
      if (knownFiles.has(rel + ext)) return rel + ext;
    }
  }
  return undefined;
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}
