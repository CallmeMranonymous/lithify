import fs from "node:fs";
import path from "node:path";
import ignore from "ignore";
import type { Ignore } from "ignore";

export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/** Minified bundles (*.min.js and friends) are generated, never migrated. */
const MINIFIED_FILE = /\.min\.[cm]?jsx?$/i;

/** Directories that are never scanned: dependencies, vendored code, build
 *  output, and Lithify's own state directory. */
const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".lithify",
  "vendor",
  "third_party",
  "bower_components",
  "jspm_packages",
  "dist",
  "build",
  "out",
  "coverage",
  ".cache",
  ".next",
  ".nuxt",
  ".turbo",
  ".output",
]);

interface IgnoreLayer {
  /** Repo-root-relative directory the .gitignore lives in ("." for root). */
  dir: string;
  ig: Ignore;
}

/**
 * Find all `.js`/`.jsx`/`.mjs`/`.cjs` source files under `repoRoot`,
 * respecting `.gitignore` files (root and nested) and always skipping the
 * directories in SKIPPED_DIRS. Returns repo-root-relative paths with forward
 * slashes, sorted — discovery is deterministic.
 */
export function discoverSourceFiles(repoRoot: string): string[] {
  const found: string[] = [];
  const rootLayer = loadIgnoreLayer(repoRoot, ".");
  walk(repoRoot, ".", [rootLayer], found);
  return found.sort();
}

function walk(absDir: string, relDir: string, parentLayers: readonly IgnoreLayer[], found: string[]): void {
  const layers = [...parentLayers];
  if (relDir !== ".") {
    layers.push(loadIgnoreLayer(absDir, relDir));
  }

  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return; // Unreadable directory: skip rather than fail the scan.
  }

  for (const dirent of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relDir === "." ? dirent.name : `${relDir}/${dirent.name}`;
    // Symlinks can create cycles; never follow them.
    if (dirent.isSymbolicLink()) continue;

    if (dirent.isDirectory()) {
      if (SKIPPED_DIRS.has(dirent.name)) continue;
      if (isIgnored(layers, rel, true)) continue;
      walk(path.join(absDir, dirent.name), rel, layers, found);
    } else if (dirent.isFile()) {
      const ext = path.posix.extname(dirent.name);
      if (!SOURCE_EXTENSIONS.has(ext)) continue;
      if (MINIFIED_FILE.test(dirent.name)) continue;
      if (isIgnored(layers, rel, false)) continue;
      found.push(rel);
    }
  }
}

function isIgnored(layers: readonly IgnoreLayer[], relPath: string, isDir: boolean): boolean {
  // Each layer's rules are anchored to its own directory, so test the path
  // relative to that directory. A trailing slash lets `dir/` patterns match.
  for (const layer of layers) {
    const relToLayer =
      layer.dir === "." ? relPath : relPath.startsWith(`${layer.dir}/`) ? relPath.slice(layer.dir.length + 1) : undefined;
    if (relToLayer === undefined || relToLayer === "") continue;
    if (layer.ig.ignores(isDir ? `${relToLayer}/` : relToLayer)) {
      return true;
    }
  }
  return false;
}

function loadIgnoreLayer(absDir: string, relDir: string): IgnoreLayer {
  const gitignorePath = path.join(absDir, ".gitignore");
  const ig = ignore();
  if (fs.existsSync(gitignorePath)) {
    try {
      ig.add(fs.readFileSync(gitignorePath, "utf8"));
    } catch {
      // Unreadable .gitignore: treat as no rules.
    }
  }
  return { dir: relDir, ig };
}
