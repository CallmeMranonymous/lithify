import path from "node:path";
import ts from "typescript";

export type EscapeHatchKind =
  | "any"
  | "as-any"
  | "as-unknown-as"
  | "ts-ignore"
  | "ts-expect-error"
  | "ts-nocheck";

export interface EscapeHatch {
  kind: EscapeHatchKind;
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
  /** Source text of the offending construct. */
  text: string;
}

/**
 * Find escape hatches with the compiler API — never with regexes on raw
 * source:
 *
 * - `any` as a type annotation / type argument (`AnyKeyword` AST nodes).
 *   The word "any" in a comment or a string literal is not a type node and
 *   never counts.
 * - `as any` (an `AsExpression` whose type is `any`) — counted once as
 *   "as-any", not again as "any".
 * - `as unknown as X` (an `AsExpression` to `unknown` that is itself the
 *   operand of another `AsExpression`) — counted once as "as-unknown-as".
 * - `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck` in comment tokens.
 */
export function findEscapeHatches(fileName: string, source: string): EscapeHatch[] {
  const scriptKind = path.posix.extname(fileName).toLowerCase() === ".tsx"
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind);
  const hatches: EscapeHatch[] = [];

  const position = (pos: number): { line: number; column: number } => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
    return { line: line + 1, column: character + 1 };
  };

  const add = (kind: EscapeHatchKind, pos: number, length: number): void => {
    hatches.push({
      kind,
      ...position(pos),
      text: source.slice(pos, pos + length).replace(/\s+/g, " "),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isAsExpression(node)) {
      if (node.type.kind === ts.SyntaxKind.AnyKeyword) {
        add("as-any", node.getStart(sourceFile), node.getEnd() - node.getStart(sourceFile));
        visit(node.expression);
        return;
      }
      if (
        node.type.kind === ts.SyntaxKind.UnknownKeyword &&
        node.parent !== undefined &&
        ts.isAsExpression(node.parent)
      ) {
        add("as-unknown-as", node.parent.getStart(sourceFile), node.parent.getEnd() - node.parent.getStart(sourceFile));
        visit(node.expression);
        return;
      }
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      add("any", node.getStart(sourceFile), node.getEnd() - node.getStart(sourceFile));
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  // Comment directives, found on comment tokens from the compiler's scanner.
  const variant =
    scriptKind === ts.ScriptKind.TSX ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, /* skipTrivia */ false, variant, source);
  const directives: ReadonlyArray<{ pattern: RegExp; kind: EscapeHatchKind }> = [
    { pattern: /@ts-ignore\b/g, kind: "ts-ignore" },
    { pattern: /@ts-expect-error\b/g, kind: "ts-expect-error" },
    { pattern: /@ts-nocheck\b/g, kind: "ts-nocheck" },
  ];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (
      token !== ts.SyntaxKind.SingleLineCommentTrivia &&
      token !== ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      continue;
    }
    const commentText = scanner.getTokenText();
    const commentStart = scanner.getTokenPos();
    for (const { pattern, kind } of directives) {
      pattern.lastIndex = 0;
      for (let m = pattern.exec(commentText); m !== null; m = pattern.exec(commentText)) {
        add(kind, commentStart + m.index, m[0].length);
      }
    }
  }

  return hatches.sort((a, b) => a.line - b.line || a.column - b.column);
}

/**
 * Strictness score per file, 0–100: 100 with no escape hatches, minus 25 per
 * hatch (floor 0). Zero hatches is the only passing score for the checker.
 */
export function strictnessScore(hatchCount: number): number {
  return hatchCount === 0 ? 100 : Math.max(0, 100 - 25 * hatchCount);
}
