import fs from "node:fs";
import path from "node:path";

export type RepoKind = "node" | "bundler";

/** Packages whose presence means the repo is bundled by Vite/webpack/etc. */
const BUNDLER_PACKAGES: ReadonlySet<string> = new Set([
  "vite",
  "webpack",
  "webpack-cli",
  "parcel",
  "parcel-bundler",
  "esbuild",
  "rollup",
  "react-scripts",
  "next",
  "nuxt",
  "astro",
  "svelte",
  "snowpack",
  "gatsby",
  "craco",
  "tsup",
  "rspack",
  "@rspack/core",
]);

const BUNDLER_CONFIG_FILES: readonly RegExp[] = [
  /^vite\.config\.[cm]?[jt]s$/,
  /^webpack\.config\.[cm]?[jt]s$/,
  /^rollup\.config\.[cm]?[jt]s$/,
  /^esbuild\.config\.[cm]?[jt]s$/,
  /^snowpack\.config\.[cm]?[jt]s$/,
];

/**
 * Decide whether a repo is a Node-style package (ESM/CJS run directly by
 * Node → NodeNext module settings) or a Vite/webpack-style bundled app
 * (→ Bundler module settings).
 */
export function detectRepoKind(repoRoot: string): RepoKind {
  const pkg = readPackageJson(repoRoot);
  if (pkg !== undefined) {
    const deps = {
      ...(pkg["dependencies"] as Record<string, unknown> | undefined),
      ...(pkg["devDependencies"] as Record<string, unknown> | undefined),
      ...(pkg["peerDependencies"] as Record<string, unknown> | undefined),
    };
    for (const name of Object.keys(deps)) {
      if (BUNDLER_PACKAGES.has(name) || name.startsWith("@vitejs/") || name.startsWith("@webpack/")) {
        return "bundler";
      }
    }
  }
  try {
    const entries = fs.readdirSync(repoRoot);
    if (entries.some((name) => BUNDLER_CONFIG_FILES.some((re) => re.test(name)))) {
      return "bundler";
    }
  } catch {
    // Unreadable directory: fall through to the default.
  }
  return "node";
}

function readPackageJson(repoRoot: string): Record<string, unknown> | undefined {
  const file = path.join(repoRoot, "package.json");
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
