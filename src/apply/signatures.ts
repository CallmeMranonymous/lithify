import ts from "typescript";

/** Migrated imports up to this many lines are given to the student whole. */
export const INLINE_SOURCE_MAX_LINES = 80;

/**
 * What the student sees of an already-migrated file it imports: the source
 * itself when small, otherwise `.d.ts`-style signatures generated with the
 * compiler API — function and method bodies dropped, variable initialisers
 * replaced by their declared types where they have one, types and interfaces
 * kept as written.
 */
export function importContext(fileName: string, source: string): string {
  const lines = source.split(/\r?\n/).length;
  return lines <= INLINE_SOURCE_MAX_LINES ? source : extractSignatures(fileName, source);
}

export function extractSignatures(fileName: string, source: string): string {
  const kind = /\.tsx$/i.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const f = ts.factory;
  const out: ts.Statement[] = [];

  const declareModifiers = (node: ts.Node): ts.ModifierLike[] => {
    const existing = ts.canHaveModifiers(node) ? [...(ts.getModifiers(node) ?? [])] : [];
    const kept = existing.filter((m) => m.kind !== ts.SyntaxKind.AsyncKeyword && m.kind !== ts.SyntaxKind.DeclareKeyword);
    const hasExport = kept.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const exportMods = kept.filter((m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword);
    const rest = kept.filter((m) => m.kind !== ts.SyntaxKind.ExportKeyword && m.kind !== ts.SyntaxKind.DefaultKeyword);
    // `export default declare function` is invalid; only add `declare` when not default.
    const isDefault = kept.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    return [...(hasExport ? exportMods : []), ...(isDefault ? [] : [f.createModifier(ts.SyntaxKind.DeclareKeyword)]), ...rest];
  };

  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) ||
      ts.isInterfaceDeclaration(stmt) ||
      ts.isEnumDeclaration(stmt) ||
      ts.isExportDeclaration(stmt)
    ) {
      out.push(stmt);
      continue;
    }
    if (ts.isFunctionDeclaration(stmt)) {
      out.push(
        f.updateFunctionDeclaration(
          stmt,
          declareModifiers(stmt).filter(ts.isModifier),
          stmt.asteriskToken,
          stmt.name,
          stmt.typeParameters,
          stmt.parameters.map((p) => f.updateParameterDeclaration(p, p.modifiers, p.dotDotDotToken, p.name, p.questionToken ?? (p.initializer !== undefined ? f.createToken(ts.SyntaxKind.QuestionToken) : undefined), p.type, undefined)),
          stmt.type,
          undefined,
        ),
      );
      continue;
    }
    if (ts.isClassDeclaration(stmt)) {
      const members = stmt.members.flatMap((m): ts.ClassElement[] => {
        if (ts.isMethodDeclaration(m)) {
          return [f.updateMethodDeclaration(m, m.modifiers, m.asteriskToken, m.name, m.questionToken, m.typeParameters, m.parameters, m.type, undefined)];
        }
        if (ts.isConstructorDeclaration(m)) {
          return [f.updateConstructorDeclaration(m, m.modifiers, m.parameters, undefined)];
        }
        if (ts.isPropertyDeclaration(m)) {
          return [f.updatePropertyDeclaration(m, m.modifiers, m.name, m.questionToken ?? m.exclamationToken, m.type, undefined)];
        }
        if (ts.isGetAccessorDeclaration(m)) {
          return [f.updateGetAccessorDeclaration(m, m.modifiers, m.name, m.parameters, m.type, undefined)];
        }
        return [];
      });
      out.push(
        f.updateClassDeclaration(stmt, declareModifiers(stmt), stmt.name, stmt.typeParameters, stmt.heritageClauses, members),
      );
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      const decls = stmt.declarationList.declarations.map((d) =>
        f.updateVariableDeclaration(d, d.name, d.exclamationToken, d.type, d.type === undefined ? d.initializer : undefined),
      );
      const typedOnly = decls.every((d) => d.initializer === undefined);
      out.push(
        f.updateVariableStatement(
          stmt,
          typedOnly ? declareModifiers(stmt) : stmt.modifiers,
          f.updateVariableDeclarationList(stmt.declarationList, decls),
        ),
      );
      continue;
    }
    if (ts.isExportAssignment(stmt)) {
      out.push(stmt);
    }
  }

  const printer = ts.createPrinter({ removeComments: false, newLine: ts.NewLineKind.LineFeed });
  return printer.printFile(f.updateSourceFile(sf, out));
}
