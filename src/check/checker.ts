import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { findEscapeHatches, findTypeWorkarounds, strictnessScore } from "./escapeHatches.ts";
import type { EscapeHatch, TypeWorkaround } from "./escapeHatches.ts";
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
  /** `as never` type workarounds in the changed files (reported, not failing). */
  typeWorkarounds: TypeWorkaround[];
  typeWorkaroundCount: number;
}

/**
 * The full strictness family, enforced in code on every check regardless of
 * what the repo's own tsconfig says. `strict: true` alone can be weakened by
 * an explicit `strictNullChecks: false` (etc.) further down the config chain.
 * `checkJs` stays false so errors in *unmigrated* JavaScript never fail a
 * migrated file.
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
  checkJs: false,
} as const;

export function enforceStrictOptions(options: ts.CompilerOptions): ts.CompilerOptions {
  return { ...options, ...STRICT_OVERRIDES, allowJs: true, noEmit: true };
}

/**
 * Reads and hashes each file at most once per (mtime, size): the language
 * service asks for a version *and* a snapshot of every script file, and the
 * escape-hatch pass re-reads the changed files — all through this cache, so a
 * run touches each file's contents once even when it is checked, hashed and
 * snapshot at different points.
 */
class ScriptFileCache {
  private readonly entries = new Map<
    string,
    { mtimeMs: number; size: number; content: string; hash: string }
  >();

  constructor(private readonly readFile: (file: string) => string) {}

  get(fileName: string): { content: string; hash: string } | undefined {
    const key = canonicalKey(fileName);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fileName);
    } catch {
      return undefined;
    }
    const cached = this.entries.get(key);
    if (
      cached !== undefined &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached;
    }
    let content: string;
    try {
      content = this.readFile(fileName);
    } catch {
      return undefined;
    }
    const entry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      content,
      hash: createHash("sha1").update(content).digest("hex"),
    };
    this.entries.set(key, entry);
    return entry;
  }
}

function canonicalKey(fileName: string): string {
  const resolved = path.resolve(fileName);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function defaultReadFile(file: string): string {
  return fs.readFileSync(file, "utf8");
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
export interface CheckServiceOptions {
  /** File reader, overridable for tests (read counting). Default: fs. */
  readFile?: (file: string) => string;
}

export class CheckService {
  private readonly absRoot: string;
  private languageService: ts.LanguageService | undefined;
  private documentRegistry: ts.DocumentRegistry | undefined;
  private readonly scripts: ScriptFileCache;
  /** Updated before every run; the host closure reads these, so a long-lived
   *  service always sees the current root names and options. */
  private currentRootNames: string[] = [];
  private currentOptions: ts.CompilerOptions = {};

  constructor(repoRoot: string, options: CheckServiceOptions = {}) {
    this.absRoot = path.resolve(repoRoot);
    this.scripts = new ScriptFileCache(options.readFile ?? defaultReadFile);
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

    // Semantic diagnostics are only meaningful for checked TypeScript files:
    // checkJs is forced false (STRICT_OVERRIDES), so errors in unmigrated
    // JavaScript never fail a migrated file.
    const semanticFor = (fileName: string): boolean => /\.(ts|tsx|mts|cts)$/i.test(fileName);

    // Program-level diagnostics: the language service's own diagnostic
    // methods re-synchronise the host on every call (re-reading every file
    // per checked file); the program's methods do not.
    for (const [k, rel] of checkedKeys) {
      const sf = sourceFileByKey.get(k);
      if (sf === undefined) continue;
      const all = [
        ...program.getSyntacticDiagnostics(sf),
        ...(semanticFor(sf.fileName) ? program.getSemanticDiagnostics(sf) : []),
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
    diagnostics.sort(
      (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.code - b.code,
    );

    // Escape hatches are evaluated on the changed/migrated files only. The
    // contents come through the script cache, so a changed file that was
    // already read for the check is not read again.
    const escapeHatches: EscapeHatch[] = [];
    const typeWorkarounds: TypeWorkaround[] = [];
    const perFileScore: number[] = [];
    for (const abs of changedAbs) {
      const cached = this.scripts.get(abs);
      if (!presentKeys.has(this.key(abs)) || cached === undefined) {
        perFileScore.push(0);
        continue;
      }
      const hatches = findEscapeHatches(abs, cached.content);
      escapeHatches.push(...hatches);
      typeWorkarounds.push(...findTypeWorkarounds(abs, cached.content));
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
      typeWorkarounds,
      typeWorkaroundCount: typeWorkarounds.length,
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
      getScriptVersion: (fileName) => this.scripts.get(fileName)?.hash ?? "0",
      getScriptSnapshot: (fileName) => {
        const entry = this.scripts.get(fileName);
        return entry !== undefined ? ts.ScriptSnapshot.fromString(entry.content) : undefined;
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
