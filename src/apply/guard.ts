import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * A file on disk changed since Lithify saved its original (or since Lithify
 * wrote it). Nothing is written or deleted when this is thrown.
 */
export class DriftError extends Error {
  override name = "DriftError";
  constructor(readonly problems: string[]) {
    super(
      "Stopped: files changed outside Lithify since the request was written. Nothing was changed.\n" +
        problems.map((p) => `  - ${p}`).join("\n") +
        "\nRestore those files (or delete .lithify/ and start the step again).",
    );
  }
}

export interface PlannedWrite {
  /** Original JS path (deleted after the target is written). */
  from: string;
  /** Target TS path. */
  target: string;
}

export interface RollbackResult {
  restored: string[];
  removed: string[];
  /** Files left alone because they changed outside Lithify. */
  skipped: string[];
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** CRLF and LF are the same content for change detection (git autocrlf,
 *  editors). Restores still write the exact saved bytes. */
export function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** Hash used for "what Lithify wrote": line-ending insensitive. */
export function contentHash(text: string): string {
  return sha256(normalizeEol(text));
}

/**
 * Guards every write and delete in the target repo:
 *
 * - An original JS file is only deleted if it still equals the saved
 *   original (ignoring CRLF/LF differences).
 * - A target file is only overwritten (or read for edits) if it equals what
 *   Lithify last wrote; a target that already existed is never clobbered.
 * - `verify` checks a whole set of planned writes first, so a drift anywhere
 *   means nothing is changed at all.
 * - `rollback` restores originals byte for byte (when the original bytes were
 *   saved) and removes generated files — but leaves any file that changed
 *   outside Lithify untouched.
 */
export class FileGuard {
  private readonly absRoot: string;
  private readonly written: Record<string, string>;

  constructor(
    repoRoot: string,
    private readonly originals: Readonly<Record<string, string>>,
    written: Readonly<Record<string, string>> = {},
    /** from -> base64 of the original file's exact bytes. */
    private readonly originalBytes: Readonly<Record<string, string>> = {},
  ) {
    this.absRoot = path.resolve(repoRoot);
    this.written = { ...written };
  }

  /** target -> content hash of what Lithify wrote (persisted in run state). */
  writtenHashes(): Record<string, string> {
    return { ...this.written };
  }

  /** Throws DriftError if any planned write would clobber an outside change. */
  verify(planned: readonly PlannedWrite[]): void {
    const problems: string[] = [];
    for (const { from, target } of planned) {
      problems.push(...this.originalProblems(from));
      problems.push(...this.targetProblems(target));
    }
    if (problems.length > 0) throw new DriftError(problems);
  }

  /** Like readTarget, but returns undefined for a target that was never
   *  produced (absent, and never written by Lithify). */
  readTargetIfProduced(target: string): string | undefined {
    if (!fs.existsSync(this.abs(target)) && this.written[target] === undefined) return undefined;
    return this.readTarget(target);
  }

  /** Read a target Lithify wrote earlier, refusing if it changed since. */
  readTarget(target: string): string {
    const problems = this.targetProblems(target);
    if (problems.length > 0) throw new DriftError(problems);
    return fs.readFileSync(this.abs(target), "utf8");
  }

  /** Write a target and delete its original. Call `verify` first. */
  write(from: string, target: string, content: string): void {
    const targetAbs = this.abs(target);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    fs.writeFileSync(targetAbs, content, "utf8");
    this.written[target] = contentHash(content);
    const fromAbs = this.abs(from);
    if (from !== target && fs.existsSync(fromAbs)) fs.rmSync(fromAbs);
  }

  /** Undo everything this guard wrote (optionally only some originals). */
  rollback(only?: readonly string[]): RollbackResult {
    const result: RollbackResult = { restored: [], removed: [], skipped: [] };
    const froms = Object.keys(this.originals).filter((from) => only === undefined || only.includes(from));
    const targets = Object.entries(this.written).filter(([target]) =>
      only === undefined ? true : froms.some((from) => this.targetFor(from) === target),
    );
    for (const [target, hash] of targets) {
      const targetAbs = this.abs(target);
      if (fs.existsSync(targetAbs)) {
        if (contentHash(fs.readFileSync(targetAbs, "utf8")) === hash) {
          fs.rmSync(targetAbs);
          result.removed.push(target);
        } else {
          result.skipped.push(`${target} (edited outside Lithify; left in place)`);
          continue;
        }
      }
      delete this.written[target];
    }
    for (const from of froms) {
      const fromAbs = this.abs(from);
      if (!fs.existsSync(fromAbs)) {
        fs.mkdirSync(path.dirname(fromAbs), { recursive: true });
        const bytes = this.originalBytes[from];
        if (bytes !== undefined) fs.writeFileSync(fromAbs, Buffer.from(bytes, "base64"));
        else fs.writeFileSync(fromAbs, this.originals[from]!, "utf8");
        result.restored.push(from);
      } else if (this.originalProblems(from).length > 0) {
        result.skipped.push(`${from} (changed outside Lithify; left in place)`);
      }
    }
    return result;
  }

  /** Map a from-path to the target this guard wrote for it, if any. */
  private targetFor(from: string): string | undefined {
    const stem = from.replace(/\.(m|c)?jsx?$/, "");
    return Object.keys(this.written).find((target) => target.replace(/\.(m|c)?tsx?$/, "") === stem);
  }

  private originalProblems(from: string): string[] {
    const fromAbs = this.abs(from);
    const original = this.originals[from];
    if (original === undefined || !fs.existsSync(fromAbs)) return [];
    return normalizeEol(fs.readFileSync(fromAbs, "utf8")) !== normalizeEol(original)
      ? [`${from} changed since its original was saved`]
      : [];
  }

  private targetProblems(target: string): string[] {
    const targetAbs = this.abs(target);
    if (!fs.existsSync(targetAbs)) {
      return this.written[target] !== undefined ? [`${target} was deleted after Lithify wrote it`] : [];
    }
    const expected = this.written[target];
    if (expected === undefined) {
      return [`${target} already exists and was not written by Lithify`];
    }
    if (contentHash(fs.readFileSync(targetAbs, "utf8")) !== expected) {
      return [`${target} was edited after Lithify wrote it`];
    }
    return [];
  }

  private abs(rel: string): string {
    return path.join(this.absRoot, ...rel.split("/"));
  }
}

/** Read a file's exact bytes as base64 (for byte-for-byte restores). */
export function readBytesB64(absPath: string): string {
  return fs.readFileSync(absPath).toString("base64");
}
