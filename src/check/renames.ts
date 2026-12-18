import path from "node:path";
import ts from "typescript";

export type TargetExtension = ".ts" | ".tsx" | ".mts" | ".cts";

export type RenamePlan =
  | { ok: true; from: string; to: string; extension: TargetExtension }
  | { ok: false; from: string; reason: "jsx-in-module-file" | "unsupported-extension"; message: string };

/**
 * Decide the TypeScript target for a JS source file:
 *
 * - `.js`  → `.ts`, or `.tsx` when the file contains JSX
 * - `.jsx` → `.tsx`
 * - `.mjs` → `.mts`
 * - `.cjs` → `.cts`
 * - JSX inside `.mjs`/`.cjs` cannot be represented (`.mts`/`.cts` cannot hold
 *   JSX) → needs-human.
 */
export function planRename(filePath: string, source: string): RenamePlan {
  const ext = path.posix.extname(filePath).toLowerCase();
  const stem = filePath.slice(0, filePath.length - ext.length);

  switch (ext) {
    case ".js":
      return plan(filePath, stem, containsJsx(filePath, source) ? ".tsx" : ".ts");
    case ".jsx":
      return plan(filePath, stem, ".tsx");
    case ".mjs":
    case ".cjs": {
      if (containsJsx(filePath, source)) {
        return {
          ok: false,
          from: filePath,
          reason: "jsx-in-module-file",
          message: `${filePath} contains JSX but ${ext} can only become ${ext === ".mjs" ? ".mts" : ".cts"}, which cannot hold JSX. Needs human.`,
        };
      }
      return plan(filePath, stem, ext === ".mjs" ? ".mts" : ".cts");
    }
    default:
      return {
        ok: false,
        from: filePath,
        reason: "unsupported-extension",
        message: `${filePath} is not a .js/.jsx/.mjs/.cjs file.`,
      };
  }
}

function plan(from: string, stem: string, extension: TargetExtension): RenamePlan {
  return { ok: true, from, to: `${stem}${extension}`, extension };
}

/** True when the source parses with any JSX element/fragment node. Parses as
 *  TSX so JSX is recognised regardless of the file's real extension. */
export function containsJsx(fileName: string, source: string): boolean {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    switch (node.kind) {
      case ts.SyntaxKind.JsxElement:
      case ts.SyntaxKind.JsxSelfClosingElement:
      case ts.SyntaxKind.JsxFragment:
        found = true;
        return;
      default:
        ts.forEachChild(node, visit);
    }
  };
  visit(sourceFile);
  return found;
}
