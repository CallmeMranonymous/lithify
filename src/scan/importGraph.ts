import path from "node:path";

/** A node per file, an edge for every local (relative) import. Package
 *  imports are ignored. Edges point from importer to imported dependency. */
export interface ImportGraph {
  /** file path -> set of local files it imports. */
  edges: Map<string, Set<string>>;
  /** Relative specifiers that could not be resolved to a known file. */
  unresolved: Array<{ from: string; specifier: string }>;
}

export interface GraphInputFile {
  path: string;
  specifiers: string[];
}

/**
 * Build the import graph over the scanned file set. A specifier is local iff
 * it starts with `.` or `.` `/`; everything else is a package import.
 */
export function buildImportGraph(files: readonly GraphInputFile[]): ImportGraph {
  const paths = new Set(files.map((f) => f.path));
  const edges = new Map<string, Set<string>>();
  const unresolved: Array<{ from: string; specifier: string }> = [];

  for (const file of files) {
    const deps = new Set<string>();
    for (const specifier of file.specifiers) {
      if (!specifier.startsWith(".")) continue; // package import
      const resolved = resolveSpecifier(file.path, specifier, paths);
      if (resolved === undefined) {
        unresolved.push({ from: file.path, specifier });
      } else if (resolved !== file.path) {
        deps.add(resolved);
      }
    }
    edges.set(file.path, deps);
  }

  return { edges, unresolved };
}

/** Resolve a relative import specifier against the known file set. Handles
 *  exact paths, extensionless imports, index files, and bundler-style
 *  extension swaps (`.js` specifier resolving to a `.jsx`/`.mjs`/`.cjs` file). */
export function resolveSpecifier(
  fromFile: string,
  specifier: string,
  paths: ReadonlySet<string>,
): string | undefined {
  const joined = posixNormalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  const candidates = candidatePaths(joined);
  for (const candidate of candidates) {
    if (paths.has(candidate)) return candidate;
  }
  return undefined;
}

function candidatePaths(base: string): string[] {
  const ext = path.posix.extname(base);
  if (ext !== "") {
    // Exact match first, then the same basename with sibling extensions
    // (a `./Foo.js` specifier in a bundler project may point at Foo.jsx).
    const stem = base.slice(0, -ext.length);
    return [base, `${stem}.js`, `${stem}.jsx`, `${stem}.mjs`, `${stem}.cjs`];
  }
  // Extensionless: try each extension, then index files.
  const extensions = [".js", ".jsx", ".mjs", ".cjs"];
  return [
    ...extensions.map((e) => base + e),
    ...extensions.map((e) => `${base}/index${e}`),
  ];
}

function posixNormalize(p: string): string {
  return p === "" ? "." : p;
}
