import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { findEscapeHatches, strictnessScore } from "./escapeHatches.ts";
import type { EscapeHatch } from "./escapeHatches.ts";
import { detectRepoKind } from "./repoKind.ts";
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
  /** For checkFiles: changed files plus every project file importing one of
   *  them. For checkProject: every source file in the program. */
  checkedFiles: string[];
  diagnostics: DiagnosticInfo[];
  /** Escape hatches in the changed/migrated files. */
  escapeHatches: EscapeHatch[];
  escapeHatchCount: number;
  /** 0–100, averaged over the changed files (100 = no escape hatches). */
  strictnessScore: number;
}

/**
 * The full strictness family, enforced in code on every check regardless of
 * what the repo's own tsconfig says. `strict: true` alone can be weakened by
 * an explicit `strictNullChecks: false` (etc.) further down the config chain.
 */
export const STRICT_OVERRIDES = {
  strict: true,
  noImplicitAny: true,
  strictNullChecks: true,
  strictFunctionTypes: true,
  strictBindCallApply: true,
  strictPropertyInitialization: true,
  noImplicitThis: true,
  useUnknownInCatchVariables: true,
  alwaysStrict: true,
} as const;

export function enforceStrictOptions(options: ts.CompilerOptions): ts.CompilerOptions {
  return { ...options, ...STRICT_OVERRIDES, allowJs: true, noEmit: true };
}

const SOURCE_EXTS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const SKIPPED_DIRS = new Set(["node_modules", ".git", ".lithify", "dist", "build", "coverage"]);

/** Lithify diagnostic code for synthetic (non-compiler) failures. */
const LITHIFY_CODE = 9001;

type Scope = "importers" | "project";

/**
 * A long-lived checker for one repo. Holds one language service and document
 * registry for its lifetime, so repeated checks reuse the ASTs of unchanged
 * files instead of rebuilding the whole program every time. Files are
 * content-hashed for versioning, so edits are always picked up.
 */
export class CheckService {
  private readonly absRoot: string;
  private languageService: ts.LanguageService | undefined;
  private documentRegistry: ts.DocumentRegistry | undefined;
  /** Updated before every run; the host closure reads these, so a long-lived
   *  service always sees the current root names and options. */
  private currentRootNames: string[] = [];
  private currentOptions: ts.CompilerOptions = {};

  constructor(repoRoot: string) {
    this.absRoot = path.resolve(repoRoot);
  }

  /** Check specific files plus their direct importers. */
  checkFiles(changedFiles: readonly string[]): CheckResult {
    return this.run(changedFiles, "importers");
  }

  /**
   * Check every migrated file across the whole program. This is the only
   * result a run may use to claim "every file passes": direct-importer checks
   * miss errors two or more imports away.
   */
  checkProject(migratedFiles: readonly string[]): CheckResult {
    return this.run(migratedFiles, "project");
  }

  /** Drop all cached state; the next check rebuilds from scratch. */
  invalidate(): void {
    this.dispose();
  }

  dispose(): void {
    this.languageService?.dispose();
    this.languageService = undefined;
    this.documentRegistry = undefined;
  }

  private run(changedFiles: readonly string[], scope: Scope): CheckResult {
    const diagnostics: DiagnosticInfo[] = [];
    const changedAbs: string[] = [];
    const displayOf = new Map<string, string>();

    for (const rel of changedFiles) {
      const abs = path.join(this.absRoot, ...rel.split("/"));
      changedAbs.push(abs);
      displayOf.set(this.key(abs), rel);
    }
    const changedKeys = new Set(changedAbs.map((abs) => this.key(abs)));

    const project = loadCheckProject(this.absRoot);
    const options = enforceStrictOptions(project?.options ?? defaultCheckOptions(this.absRoot));
    this.currentOptions = options;
    this.currentRootNames = this.rootNames(project, changedAbs);

    const languageService = this.getLanguageService();
    const program = languageService.getProgram();
    if (program === undefined) {
      throw new Error("Failed to create the TypeScript program for checking.");
    }

    // Files by canonical key.
    const sourceFileByKey = new Map<string, ts.SourceFile>();
    for (const sf of program.getSourceFiles()) sourceFileByKey.set(this.key(sf.fileName), sf);

    const toRel = (absPath: string): string =>
      path.relative(this.absRoot, absPath).split(path.sep).join("/");

    // A file that was not actually checked must never pass. Missing on disk
    // or absent from the program => a clear diagnostic and a failed check.
    const presentKeys = new Set<string>();
    for (const abs of changedAbs) {
      const k = this.key(abs);
      const rel = displayOf.get(k)!;
      if (!fs.existsSync(abs)) {
        diagnostics.push({
          file: rel,
          line: 0,
          column: 0,
          code: LITHIFY_CODE,
          message: `${rel} was not found on disk; it was not checked.`,
        });
      } else if (!sourceFileByKey.has(k)) {
        diagnostics.push({
          file: rel,
          line: 0,
          column: 0,
          code: LITHIFY_CODE,
          message: `${rel} is not part of the TypeScript program (excluded by the repo tsconfig?); it was not checked.`,
        });
      } else {
        presentKeys.add(k);
      }
    }

    // Which files get diagnostics collected.
    const checkedKeys = new Map<string, string>(); // key -> display path
    const addChecked = (absPath: string): void => {
      const k = this.key(absPath);
      if (!checkedKeys.has(k)) checkedKeys.set(k, toRel(absPath));
    };

    if (scope === "project") {
      for (const sf of program.getSourceFiles()) {
        if (!sf.isDeclarationFile) addChecked(sf.fileName);
      }
    } else {
      const compilerOptions = program.getCompilerOptions();
      const cache = ts.createModuleResolutionCache(this.absRoot, (f) => f, compilerOptions);
      for (const sf of program.getSourceFiles()) {
        if (sf.isDeclarationFile) continue;
        if (changedKeys.has(this.key(sf.fileName))) {
          addChecked(sf.fileName);
          continue;
        }
        const { importedFiles } = ts.preProcessFile(sf.text, true, true);
        for (const imported of importedFiles) {
          const resolved = ts.resolveModuleName(
            imported.fileName,
            sf.fileName,
            compilerOptions,
            ts.sys,
            cache,
          ).resolvedModule;
          if (
            resolved !== undefined &&
            changedKeys.has(this.key(path.resolve(resolved.resolvedFileName)))
          ) {
            addChecked(sf.fileName);
            break;
          }
        }
      }
    }

    // Semantic diagnostics are only meaningful for checked TypeScript files
    // (JS is unchecked without checkJs) — or wherever the repo enables checkJs.
    const checkJs = options.checkJs === true;
    const semanticFor = (fileName: string): boolean =>
      checkJs || /\.(ts|tsx|mts|cts)$/i.test(fileName);

    for (const [k, rel] of checkedKeys) {
      const sf = sourceFileByKey.get(k);
      if (sf === undefined) continue;
      const all = [
        ...languageService.getSyntacticDiagnostics(sf.fileName),
        ...(semanticFor(sf.fileName) ? languageService.getSemanticDiagnostics(sf.fileName) : []),
      ];
      for (const d of all) {
        if (d.category !== ts.DiagnosticCategory.Error) continue;
        let line = 0;
        let column = 0;
        if (d.file !== undefined && d.start !== undefined) {
          const pos = d.file.getLineAndCharacterOfPosition(d.start);
          line = pos.line + 1;
          column = pos.character + 1;
        }
        diagnostics.push({
          file: rel,
          line,
          column,
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
        });
      }
    }
    for (const d of languageService.getCompilerOptionsDiagnostics()) {
      if (d.category !== ts.DiagnosticCategory.Error) continue;
      diagnostics.push({
        file: "(config)",
        line: 0,
        column: 0,
        code: d.code,
        message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
      });
    }
    diagnostics.sort(
      (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.code - b.code,
    );

    // Escape hatches are evaluated on the changed/migrated files only.
    const escapeHatches: EscapeHatch[] = [];
    const perFileScore: number[] = [];
    for (const abs of changedAbs) {
      if (!presentKeys.has(this.key(abs))) {
        perFileScore.push(0);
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
      checkedFiles: [...checkedKeys.values()].sort(),
      diagnostics,
      escapeHatches,
      escapeHatchCount: escapeHatches.length,
      strictnessScore: score,
    };
  }

  /**
   * Root names for the program: the repo config's files, plus the changed
   * files (always, even when the config's include only matches *.js), plus a
   * filesystem walk when the config yields nothing.
   */
  private rootNames(project: ReturnType<typeof loadCheckProject>, changedAbs: readonly string[]): string[] {
    const byKey = new Map<string, string>();
    for (const name of project?.fileNames ?? []) byKey.set(this.key(name), name);
    for (const abs of changedAbs) {
      if (fs.existsSync(abs)) byKey.set(this.key(abs), abs);
    }
    if (byKey.size === 0) {
      for (const file of collectProjectFiles(this.absRoot)) byKey.set(this.key(file), file);
    }
    return [...byKey.values()];
  }

  private getLanguageService(): ts.LanguageService {
    if (this.languageService !== undefined) return this.languageService;
    const absRoot = this.absRoot;

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => this.currentRootNames,
      getScriptVersion: (fileName) => {
        try {
          return createHash("sha1").update(fs.readFileSync(fileName, "utf8")).digest("hex");
        } catch {
          return "0";
        }
      },
      getScriptSnapshot: (fileName) => {
        try {
          return ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, "utf8"));
        } catch {
          return undefined;
        }
      },
      getCompilationSettings: () => this.currentOptions,
      getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
      getCurrentDirectory: () => absRoot,
      fileExists: ts.sys.fileExists,
      readFile: ts.sys.readFile,
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
      ...(ts.sys.realpath !== undefined ? { realpath: ts.sys.realpath } : {}),
    };

    this.documentRegistry = ts.createDocumentRegistry(
      /* useCaseSensitiveFileNames */ process.platform !== "win32",
      absRoot,
    );
    this.languageService = ts.createLanguageService(host, this.documentRegistry);
    return this.languageService;
  }

  /** Canonical comparison key: resolved and, on Windows, case-folded, so the
   *  same file is never added or compared twice under different separators. */
  private key(p: string): string {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }
}

/** One-shot check of specific files plus their direct importers. */
export function checkFiles(repoRoot: string, changedFiles: readonly string[]): CheckResult {
  const service = new CheckService(repoRoot);
  try {
    return service.checkFiles(changedFiles);
  } finally {
    service.dispose();
  }
}

/** One-shot check of a single file. */
export function checkFile(repoRoot: string, changedFile: string): CheckResult {
  return checkFiles(repoRoot, [changedFile]);
}

/** One-shot whole-project check of every migrated file (see CheckService.checkProject). */
export function checkProject(repoRoot: string, migratedFiles: readonly string[]): CheckResult {
  const service = new CheckService(repoRoot);
  try {
    return service.checkProject(migratedFiles);
  } finally {
    service.dispose();
  }
}

function defaultCheckOptions(absRoot: string): ts.CompilerOptions {
  const bundler = detectRepoKind(absRoot) === "bundler";
  return enforceStrictOptions({
    target: ts.ScriptTarget.ES2022,
    module: bundler ? ts.ModuleKind.ESNext : ts.ModuleKind.NodeNext,
    moduleResolution: bundler ? ts.ModuleResolutionKind.Bundler : ts.ModuleResolutionKind.NodeNext,
    esModuleInterop: true,
    skipLibCheck: true,
    jsx: ts.JsxEmit.ReactJSX,
    resolveJsonModule: true,
  });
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
