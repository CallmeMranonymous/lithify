/** Parsing of handoff teacher response files (and the file/edit blocks
 *  inside teacher replies generally). */
import { parseEdits } from "../apply/edits.ts";
import type { SearchReplaceEdit } from "../apply/edits.ts";

export interface TeacherFileBlock {
  /** Path exactly as requested (the migration target, e.g. src/lib/math.ts). */
  path: string;
  content: string;
}

export interface ParsedTeacherResponse {
  id: string;
  inputHash: string;
  /** Model name as reported by the person who did the work. */
  model: string;
  /** The body after the header: recipe text, and/or file/edit blocks. */
  body: string;
  files: TeacherFileBlock[];
  edits: SearchReplaceEdit[];
  rules: string[];
}

export type ParseTeacherResponseResult =
  | { ok: true; value: ParsedTeacherResponse }
  | { ok: false; error: string };

const HEADER_RE = /<!--\s*lithify-teacher-response\s*\r?\n([\s\S]*?)\r?\n?-->/;
const KEY_RE = /^([a-zA-Z-]+):\s*(.*)$/;

/**
 * Parse a handoff response file. The header must carry `id`, `inputHash` and
 * `model`. Everything after the header is the body.
 */
export function parseTeacherResponse(text: string): ParseTeacherResponseResult {
  const header = HEADER_RE.exec(text);
  if (header === null) {
    return {
      ok: false,
      error:
        "missing the header comment. The file must start with " +
        "<!-- lithify-teacher-response\\nid: …\\ninputHash: …\\nmodel: …\\n-->",
    };
  }
  const fields: Record<string, string> = {};
  for (const line of (header[1] ?? "").split(/\r?\n/)) {
    const match = KEY_RE.exec(line.trim());
    if (match) fields[match[1]!.toLowerCase()] = match[2]!.trim();
  }
  if (fields["id"] === undefined || fields["id"] === "") {
    return { ok: false, error: "the header is missing the id field." };
  }
  if (fields["inputhash"] === undefined || fields["inputhash"] === "") {
    return { ok: false, error: "the header is missing the inputHash field." };
  }
  if (fields["model"] === undefined || fields["model"] === "") {
    return { ok: false, error: "the header is missing the model field (the model name you used)." };
  }

  const body = text.slice((header.index ?? 0) + header[0].length).trim();
  const { files, edits, rules } = parseTeacherBlocks(body);
  return {
    ok: true,
    value: {
      id: fields["id"],
      inputHash: fields["inputhash"],
      model: fields["model"],
      body,
      files,
      edits,
      rules,
    },
  };
}

const FILE_BLOCK_RE = /<lithify-file path="([^"]+)">\r?\n?([\s\S]*?)\r?\n?<\/lithify-file>/g;
const RULE_BLOCK_RE = /<lithify-recipe-rule(?:\s+file="([^"]*)")?\s*>\r?\n?([\s\S]*?)\r?\n?<\/lithify-recipe-rule>/g;

/** Rule blocks with the file that taught them, when named. */
export function parseRuleProposals(body: string): Array<{ rule: string; file?: string }> {
  const out: Array<{ rule: string; file?: string }> = [];
  for (const match of body.matchAll(RULE_BLOCK_RE)) {
    const rule = (match[2] ?? "").trim();
    if (rule === "") continue;
    const file = match[1]?.trim();
    out.push(file !== undefined && file !== "" ? { rule, file } : { rule });
  }
  return out;
}

/** Parse `<lithify-file path="…">`, `<lithify-edit path="…">` and
 *  `<lithify-recipe-rule>` blocks from a teacher reply body. Code fences
 *  inside file blocks are stripped. */
export function parseTeacherBlocks(body: string): {
  files: TeacherFileBlock[];
  edits: SearchReplaceEdit[];
  rules: string[];
} {
  const files: TeacherFileBlock[] = [];
  for (const match of body.matchAll(FILE_BLOCK_RE)) {
    const content = stripCodeFence((match[2] ?? "").trim());
    if (match[1] !== undefined && content !== "") {
      files.push({ path: match[1], content: content.endsWith("\n") ? content : content + "\n" });
    }
  }
  const rules = parseRuleProposals(body).map((p) => p.rule);
  return { files, edits: parseEdits(body), rules };
}

/** Models love wrapping output in ``` fences despite instructions. */
export function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fence = /^```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed);
  return fence !== null ? (fence[1] ?? trimmed) : trimmed;
}
