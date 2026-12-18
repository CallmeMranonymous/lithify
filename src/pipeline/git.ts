import { execFileSync } from "node:child_process";

/** Thin git wrapper for the target repo. Never pushes. */

const FALLBACK_IDENTITY = ["-c", "user.name=Lithify", "-c", "user.email=lithify@localhost"];

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function isGitRepo(repoRoot: string): boolean {
  try {
    return git(repoRoot, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    return false;
  }
}

/** Paths with uncommitted or untracked changes (`.lithify/` excluded via
 *  .git/info/exclude). */
export function dirtyPaths(repoRoot: string): string[] {
  const out = git(repoRoot, ["status", "--porcelain", "--untracked-files=all"]);
  return out
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const p = line.slice(3).trim();
      const arrow = p.indexOf(" -> ");
      return (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"|"$/g, "");
    });
}

export function currentBranch(repoRoot: string): string {
  return git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
}

export function headCommit(repoRoot: string): string {
  return git(repoRoot, ["rev-parse", "HEAD"]).trim();
}

export function createBranch(repoRoot: string, name: string): void {
  git(repoRoot, ["checkout", "-q", "-b", name]);
}

/** `lithify/<YYYYMMDD-HHMMSS>` (UTC). */
export function branchName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `lithify/${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

/**
 * Stage everything (respecting .gitignore and .git/info/exclude) and commit.
 * Uses the repo's configured identity; falls back to "Lithify" only when none
 * is configured. Returns the new commit hash, or undefined if nothing changed.
 */
export function commitAll(repoRoot: string, message: string): string | undefined {
  git(repoRoot, ["add", "-A"]);
  const staged = git(repoRoot, ["diff", "--cached", "--name-only"]).trim();
  if (staged === "") return undefined;
  const identity = hasIdentity(repoRoot) ? [] : FALLBACK_IDENTITY;
  git(repoRoot, [...identity, "commit", "-q", "-m", message]);
  return headCommit(repoRoot);
}

function hasIdentity(repoRoot: string): boolean {
  try {
    return git(repoRoot, ["config", "user.email"]).trim() !== "" && git(repoRoot, ["config", "user.name"]).trim() !== "";
  } catch {
    return false;
  }
}
