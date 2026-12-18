import fs from "node:fs";
import path from "node:path";

export const LITHIFY_EXCLUDE_ENTRY = ".lithify/";

export interface GitExcludeResult {
  /** True when the entry was added. */
  updated: boolean;
  /** Path of `.git/info/exclude` when the repo is a git working tree. */
  excludePath: string | undefined;
  reason?: string;
}

/**
 * Keep `.lithify/` out of the target repo's commits by adding it to
 * `.git/info/exclude` — never by editing the repo's `.gitignore`, which is
 * tracked project content. Idempotent.
 */
export function ensureGitExclude(repoRoot: string): GitExcludeResult {
  const absRoot = path.resolve(repoRoot);
  const gitDir = path.join(absRoot, ".git");
  if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) {
    return { updated: false, excludePath: undefined, reason: "not a git working tree" };
  }

  const excludePath = path.join(gitDir, "info", "exclude");
  let existing = "";
  if (fs.existsSync(excludePath)) {
    existing = fs.readFileSync(excludePath, "utf8");
  }

  const alreadyListed = existing
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === ".lithify/" || line === ".lithify" || line === "/.lithify/" || line === "/.lithify");
  if (alreadyListed) {
    return { updated: false, excludePath };
  }

  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const prefix = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
  fs.writeFileSync(excludePath, `${prefix}${LITHIFY_EXCLUDE_ENTRY}\n`, "utf8");
  return { updated: true, excludePath };
}
