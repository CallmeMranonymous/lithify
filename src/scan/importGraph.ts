import { createResolver } from "./resolver.ts";

/** A node per file, an edge for every local import. Package imports are
 *  ignored. Edges point from importer to imported dependency. */
export interface ImportGraph {
  /** file path -> set of local files it imports. */
  edges: Map<string, Set<string>>;
  /** Code imports that could not be resolved to a known file. */
  unresolved: Array<{ from: string; specifier: string }>;
  /** Non-code imports (styles, images, JSON, …) — recorded, never errors. */
  assetImports: Array<{ from: string; specifier: string; extension: string }>;
}

export interface GraphInputFile {
  path: string;
  specifiers: string[];
}

/**
 * Build the import graph over the scanned file set. Resolution is done by the
 * TypeScript compiler (`ts.resolveModuleName`, allowJs) with the repo's
 * tsconfig/jsconfig when present — see resolver.ts.
 */
export function buildImportGraph(
  repoRoot: string,
  files: readonly GraphInputFile[],
): ImportGraph {
  const paths = new Set(files.map((f) => f.path));
  const resolver = createResolver(repoRoot, paths);
  const edges = new Map<string, Set<string>>();
  const unresolved: ImportGraph["unresolved"] = [];
  const assetImports: ImportGraph["assetImports"] = [];

  for (const file of files) {
    const deps = new Set<string>();
    for (const specifier of file.specifiers) {
      const resolved = resolver.resolve(file.path, specifier);
      switch (resolved.kind) {
        case "local":
          if (resolved.path !== file.path) deps.add(resolved.path);
          break;
        case "asset":
          assetImports.push({ from: file.path, specifier, extension: resolved.extension });
          break;
        case "unresolved":
          unresolved.push({ from: file.path, specifier });
          break;
        case "package":
          break;
      }
    }
    edges.set(file.path, deps);
  }

  return { edges, unresolved, assetImports };
}
