import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { findEscapeHatches, strictnessScore } from "./escapeHatches.ts";
import type { EscapeHatch } from "./escapeHatches.ts";
import { loadCheckProject } from "./tsconfig.ts";

export interface DiagnosticInfo {
  /** Repo-relative path (or "(config)" for project-level diagnostics). */
  file: string;
  /** 1-based line (0 for project-level diagnostics). */
  line: number;
  /** 1-based column (0 for project-level diagnostics). */
  column: number;
  code: number;
  message: string;
}

export interface CheckResult {
  /** Passes only with zero compiler errors AND zero escape hatches. */
  ok: boolean;
  /** The files that were asked to be checked. */
  changedFiles: string[];
  /** Changed files plus every project file that imports one of them. */
  checkedFiles: string[];
  diagnostics: DiagnosticInfo[];
  /** Escape hatches in the changed files. */
  escapeHatches: EscapeHatch[];
  escapeHatchCount: number;
  /** 0–100, averaged over the changed files (100 = no escape hatches). */
  strictnessScore: number;
}

const SOURCE_EXTS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const SKIPPED_DIRS = new Set(["node_modules", ".git", ".lithify", "dist", "build", "coverage"]);

/**
 * Type-check `changedFiles` (repo-relative) with the compiler API and detect
 * escape hatches. Diagnostics are collected for the changed files *and* the
 * files that import them, because a change to one file's types can break its
 * importers. A file passes only with zero errors and zero escape hatches.
 */
export function checkFiles(repoRoot: string, changedFiles: readonly string[]): CheckResult {
  const absRoot = path.resolve(repoRoot);
  const changedAbs = changedFiles.map((f) => path.join(absRoot, ...f.split("/")));
  const changedSet = new Set(changedAbs);

  const project = loadCheckProject(absRoot);
  const options: ts.CompilerOptions = project?.options ?? defaultCheckOptions(absRoot);
  const rootNames = project !== undefined && project.fileNames.length > 0
    ? project.fileNames
    : collectProjectFiles(absRoot);

  const program = ts.createProgram(rootNames, options);
  const compilerOptions = program.getCompilerOptions();
  const cache = ts.createModuleResolutionCache(absRoot, (f) => f, compilerOptions);

  // Importers: project files that resolve an import to a changed file.
  const checkedAbs = new Set(changedAbs);
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    if (checkedAbs.has(sourceFile.fileName)) continue;
    const { importedFiles } = ts.preProcessFile(sourceFile.text, /* readImportFiles */ true, /* readTypeReferenceDirective */ true);
    for (const imported of importedFiles) {
      const resolved = ts.resolveModuleName(
        imported.fileName,
        sourceFile.fileName,
        compilerOptions,
        ts.sys,
        cache,
      ).resolvedModule;
      if (resolved !== undefined && changedSet.has(path.resolve(resolved.resolvedFileName))) {
        checkedAbs.add(sourceFile.fileName);
        break;
      }
    }
  }

  const diagnostics: DiagnosticInfo[] = [];
  const toRel = (abs: string): string => path.relative(absRoot, abs).split(path.sep).join("/");

  for (const abs of checkedAbs) {
    const sourceFile = program.getSourceFile(abs);
    if (sourceFile === undefined) continue;
    const fileDiagnostics = [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile),
    ];
    for (const d of fileDiagnostics) {
      if (d.category !== ts.DiagnosticCategory.Error) continue;
      let line = 0;
      let column = 0;
      if (d.file !== undefined && d.start !== undefined) {
        const pos = d.file.getLineAndCharacterOfPosition(d.start);
        line = pos.line + 1;
        column = pos.character + 1;
      }
      diagnostics.push({
        file: toRel(abs),
        line,
        column,
        code: d.code,
        message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
      });
    }
  }
  for (const d of program.getOptionsDiagnostics()) {
    if (d.category !== ts.DiagnosticCategory.Error) continue;
    diagnostics.push({
      file: "(config)",
      line: 0,
      column: 0,
      code: d.code,
      message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    });
  }
  diagnostics.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.code - b.code);

  // Escape hatches are evaluated on the changed files only.
  const escapeHatches: EscapeHatch[] = [];
  const perFileScore: number[] = [];
  for (const abs of changedAbs) {
    if (!fs.existsSync(abs)) {
      perFileScore.push(100);
      continue;
    }
    const hatches = findEscapeHatches(abs, fs.readFileSync(abs, "utf8"));
    escapeHatches.push(...hatches);
    perFileScore.push(strictnessScore(hatches.length));
  }
  const score =
    perFileScore.length === 0
      ? 100
      : Math.round(perFileScore.reduce((a, b) => a + b, 0) / perFileScore.length);

  const ok = diagnostics.length === 0 && escapeHatches.length === 0;

  return {
    ok,
    changedFiles: [...changedFiles],
    checkedFiles: [...checkedAbs].map(toRel).sort(),
    diagnostics,
    escapeHatches,
    escapeHatchCount: escapeHatches.length,
    strictnessScore: score,
  };
}

/** Convenience wrapper for a single changed file. */
export function checkFile(repoRoot: string, changedFile: string): CheckResult {
  return checkFiles(repoRoot, [changedFile]);
}

function defaultCheckOptions(absRoot: string): ts.CompilerOptions {
  const bundler = hasBundlerMarker(absRoot);
  return {
    target: ts.ScriptTarget.ES2022,
    module: bundler ? ts.ModuleKind.ESNext : ts.ModuleKind.NodeNext,
    moduleResolution: bundler ? ts.ModuleResolutionKind.Bundler : ts.ModuleResolutionKind.NodeNext,
    strict: true,
    allowJs: true,
    noEmit: true,
    esModuleInterop: true,
    skipLibCheck: true,
    jsx: ts.JsxEmit.ReactJSX,
    resolveJsonModule: true,
  };
}

function hasBundlerMarker(absRoot: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(absRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return Object.keys(deps).some((n) => n === "vite" || n === "webpack" || n.startsWith("@vitejs/"));
  } catch {
    return false;
  }
}

function collectProjectFiles(absRoot: string): string[] {
  const out: string[] = [];
  const stack = [absRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) stack.push(abs);
      } else if (SOURCE_EXTS.has(path.extname(entry.name).toLowerCase())) {
        out.push(abs);
      }
    }
  }
  return out.sort();
}
