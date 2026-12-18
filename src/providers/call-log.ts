import fs from "node:fs";
import path from "node:path";

export interface CallLogEntry {
  timestamp: string;
  role: "teacher" | "student";
  model: string;
  /** Fresh input tokens, excluding cache reads/writes (see TokenUsage). */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  costUsd: number | null;
  costSource?: "api" | "config" | "unpriced" | "handoff-estimate" | undefined;
  modelClass?: "open" | "closed" | undefined;
  /** "handoff" marks teacher work done by a person, not a real API charge. */
  mode?: "api" | "handoff" | undefined;
  latencyMs: number;
  /** Target-repo file the call was made for (single-file calls). */
  file?: string | undefined;
  /** Every target-repo file the call was made for (grouped calls too). */
  files?: string[] | undefined;
}

/** `file` + `files` log fields for a call's target files. */
export function fileFields(files: readonly string[] | undefined): Pick<CallLogEntry, "file" | "files"> {
  if (files === undefined || files.length === 0) return {};
  return files.length === 1 ? { file: files[0], files: [...files] } : { files: [...files] };
}

export const CALL_LOG_FILE = "calls.jsonl";

/**
 * Append one call record to `.lithify/calls.jsonl`, creating the directory if
 * needed. The log is the source of truth for cost reporting and UI replay.
 */
export function appendCall(lithifyDir: string, entry: CallLogEntry): void {
  fs.mkdirSync(lithifyDir, { recursive: true });
  const line = JSON.stringify(entry) + "\n";
  fs.appendFileSync(path.join(lithifyDir, CALL_LOG_FILE), line, "utf8");
}

export function readCalls(lithifyDir: string): CallLogEntry[] {
  const file = path.join(lithifyDir, CALL_LOG_FILE);
  if (!fs.existsSync(file)) return [];
  const entries: CallLogEntry[] = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    entries.push(JSON.parse(line) as CallLogEntry);
  }
  return entries;
}
