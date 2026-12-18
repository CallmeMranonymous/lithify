import ts from "typescript";

export type RuntimeStatus = "runtime identical" | "runtime changed";

export interface RuntimeCheck {
  from: string;
  to: string;
  status: RuntimeStatus;
  /** Changed lines of the normalised code: "- " original, "+ " migrated. */
  diff: string[];
}

/**
 * Behaviour check (report only, never blocks): strip types from the migrated
 * file with ts.transpileModule, normalise both versions (no comments, no
 * redundant parentheses, one canonical printing) and compare them with the
 * original. Identical output means the migration only added types.
 */
export function compareRuntime(
  fromPath: string,
  originalSource: string,
  toPath: string,
  migratedSource: string,
): RuntimeCheck {
  const before = normalize(fromPath, originalSource);
  const after = normalize(toPath, migratedSource);
  if (before === after) {
    return { from: fromPath, to: toPath, status: "runtime identical", diff: [] };
  }
  return { from: fromPath, to: toPath, status: "runtime changed", diff: lineDiff(before, after) };
}

/** Strip types (if any), then print canonically without comments. */
export function normalize(fileName: string, source: string): string {
  const stripped = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: false,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.Preserve,
      jsx: ts.JsxEmit.Preserve,
      removeComments: true,
      allowJs: true,
      isolatedModules: true,
      verbatimModuleSyntax: false,
    },
  }).outputText;

  const sf = ts.createSourceFile("normalized.jsx", stripped, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
  const result = ts.transform(sf, [unwrapParens, dropEmptyExports]);
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const printed = printer.printFile(result.transformed[0]!);
  result.dispose();
  return printed;
}

/** Remove parentheses everywhere; the factory's update functions put back
 *  only the ones precedence requires, so `(x as T)` and `x` print the same. */
const unwrapParens: ts.TransformerFactory<ts.SourceFile> = (context) => {
  const visit = (node: ts.Node): ts.Node => {
    if (ts.isParenthesizedExpression(node)) {
      return ts.visitNode(node.expression, visit) as ts.Expression;
    }
    return ts.visitEachChild(node, visit, context);
  };
  return (sf) => ts.visitNode(sf, visit) as ts.SourceFile;
};

/** transpileModule can add `export {}` to keep a file a module. */
const dropEmptyExports: ts.TransformerFactory<ts.SourceFile> = (context) => (sf) =>
  context.factory.updateSourceFile(
    sf,
    sf.statements.filter(
      (s) =>
        !(
          ts.isExportDeclaration(s) &&
          s.moduleSpecifier === undefined &&
          s.exportClause !== undefined &&
          ts.isNamedExports(s.exportClause) &&
          s.exportClause.elements.length === 0
        ),
    ),
  );

/** Minimal LCS line diff: only changed lines, "- " / "+ " prefixed. */
export function lineDiff(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > 4_000_000) {
    return [...a.map((l) => `- ${l}`), ...b.map((l) => `+ ${l}`)];
  }
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push(`- ${a[i]}`);
      i++;
    } else {
      out.push(`+ ${b[j]}`);
      j++;
    }
  }
  while (i < a.length) out.push(`- ${a[i++]}`);
  while (j < b.length) out.push(`+ ${b[j++]}`);
  return out;
}
