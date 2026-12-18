import fs from "node:fs";
import path from "node:path";
import { analyzeSource } from "../scan/patterns.ts";
import { createResolver } from "../scan/resolver.ts";
import { importContext } from "./signatures.ts";

export interface MigratedImport {
  /** Repo-relative path of the already-migrated file. */
  path: string;
  /** Its source (small files) or .d.ts-style signatures. */
  context: string;
}

/**
 * Already-migrated local imports of a file (resolved against the files on
 * disk now, so covering-set and earlier-batch targets are found): each one's
 * source or extracted types.
 */
export function migratedImports(absRoot: string, from: string, source: string): MigratedImport[] {
  const { specifiers } = analyzeSource(from, source);
  const known = new Set(listSourceFiles(absRoot));
  const resolver = createResolver(absRoot, known);
  const out: MigratedImport[] = [];
  for (const spec of specifiers) {
    const resolved = resolver.resolve(from, spec);
    if (resolved.kind !== "local" || !/\.(m|c)?tsx?$/.test(resolved.path)) continue;
    if (out.some((o) => o.path === resolved.path)) continue;
    const abs = path.join(absRoot, ...resolved.path.split("/"));
    if (!fs.existsSync(abs)) continue;
    out.push({ path: resolved.path, context: importContext(resolved.path, fs.readFileSync(abs, "utf8")) });
  }
  return out;
}

export function listSourceFiles(absRoot: string): string[] {
  const out: string[] = [];
  const skip = new Set(["node_modules", ".git", ".lithify", "dist", "build", "coverage"]);
  const walk = (dir: string, rel: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(path.join(dir, entry.name), childRel);
      } else if (/\.(m|c)?[jt]sx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        out.push(childRel);
      }
    }
  };
  walk(absRoot, "");
  return out;
}
