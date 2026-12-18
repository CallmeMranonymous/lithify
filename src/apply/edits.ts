/**
 * Search/replace edits for repairs. A repair never asks for a whole file back
 * (the prompt may show only parts of a large file). Each edit names a file,
 * an exact SEARCH text and its REPLACE text:
 *
 *   <lithify-edit path="src/lib/math.ts">
 *   <<<<<<< SEARCH
 *   export function clamp(value, min, max) {
 *   =======
 *   export function clamp(value: number, min: number, max: number): number {
 *   >>>>>>> REPLACE
 *   </lithify-edit>
 *
 * Every SEARCH text must match exactly once in the file's current content
 * (applied in order). If any edit in a reply fails, nothing at all is written.
 */
export interface SearchReplaceEdit {
  path: string;
  search: string;
  replace: string;
}

export interface EditError {
  path: string;
  /** 1-based index of the edit within its file. */
  index: number;
  message: string;
}

export type ApplyEditsResult =
  | { ok: true; contents: Map<string, string> }
  | { ok: false; errors: EditError[] };

export const EDIT_FORMAT_EXAMPLE = [
  '<lithify-edit path="src/lib/example.ts">',
  "<<<<<<< SEARCH",
  "exact text copied from the current code",
  "=======",
  "replacement text",
  ">>>>>>> REPLACE",
  "</lithify-edit>",
].join("\n");

const EDIT_BLOCK_RE = /<lithify-edit path="([^"]+)">\r?\n?([\s\S]*?)<\/lithify-edit>/g;
const PAIR_RE = /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n?>>>>>>> REPLACE/g;

export function parseEdits(text: string): SearchReplaceEdit[] {
  const edits: SearchReplaceEdit[] = [];
  for (const block of text.matchAll(EDIT_BLOCK_RE)) {
    const editPath = block[1];
    if (editPath === undefined) continue;
    for (const pair of (block[2] ?? "").matchAll(PAIR_RE)) {
      edits.push({ path: editPath, search: pair[1] ?? "", replace: pair[2] ?? "" });
    }
  }
  return edits;
}

/**
 * Apply edits to the given current contents (path -> content). All-or-nothing:
 * on any failure the result carries every error and no contents.
 */
export function applyEdits(
  current: ReadonlyMap<string, string>,
  edits: readonly SearchReplaceEdit[],
): ApplyEditsResult {
  const errors: EditError[] = [];
  const working = new Map<string, string>();
  const indexByPath = new Map<string, number>();

  for (const edit of edits) {
    const index = (indexByPath.get(edit.path) ?? 0) + 1;
    indexByPath.set(edit.path, index);

    const base = working.get(edit.path) ?? current.get(edit.path);
    if (base === undefined) {
      errors.push({ path: edit.path, index, message: `edit ${index} targets ${edit.path}, which is not one of the files under repair` });
      continue;
    }
    if (edit.search === "") {
      errors.push({ path: edit.path, index, message: `edit ${index} has an empty SEARCH text` });
      continue;
    }
    // Match the file's line endings so LF edits apply to CRLF files.
    const crlf = base.includes("\r\n");
    const search = crlf ? edit.search.replace(/\r?\n/g, "\r\n") : edit.search;
    const replace = crlf ? edit.replace.replace(/\r?\n/g, "\r\n") : edit.replace;

    const count = countOccurrences(base, search);
    if (count !== 1) {
      errors.push({
        path: edit.path,
        index,
        message: `edit ${index} SEARCH text matched ${count} times in ${edit.path} (must match exactly once)`,
      });
      continue;
    }
    working.set(edit.path, base.replace(search, () => replace));
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, contents: working };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + 1;
  }
}
