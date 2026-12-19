export {
  CONFIG_FILE_NAME,
  ConfigError,
  DEFAULT_CONFIG,
  loadConfig,
  loadCredentials,
  mergeConfig,
  parseEnvFile,
} from "./config.ts";
export type {
  Credentials,
  LithifyConfig,
  LoadConfigOptions,
  ModelIds,
  ModelPricing,
  ProviderName,
  TeacherMode,
} from "./config.ts";
export {
  appendCall,
  classifyModel,
  computeCost,
  CostLimitError,
  CostTracker,
  createDirectProvider,
  createMockProvider,
  createNexusProvider,
  estimateTokens,
  formatCostUsd,
  formatLocalTime,
  fromAnthropicUsage,
  fromOpenAIUsage,
  getProvider,
  HttpError,
  parseUsageLimit,
  postJson,
  readCalls,
  redact,
  TransientCallError,
  resolveCost,
  USAGE_LIMIT_CODE,
  UsageLimitError,
  usageLimitMessage,
} from "./providers/index.ts";
export type {
  AnthropicUsage,
  DirectProviderOptions,
  FetchLike,
  ModelClass,
  NexusProviderOptions,
  OpenAIUsage,
  TokenUsage,
} from "./providers/index.ts";
export {
  PipelineError,
  PipelineStopped,
  RunControl,
  STOPPED_EXIT_CODE,
  STOP_WAIT_LOG_MS,
  runPipeline,
} from "./pipeline/run.ts";
export type { PipelineOptions, PipelineResult } from "./pipeline/run.ts";
export { readAttempts, readCandidate, readPipelineState, saveCandidate, upgradePipelineState } from "./pipeline/state.ts";
export type {
  AttemptRecord,
  BatchRecord,
  FileRecord,
  FileStatus,
  PipelineState,
} from "./pipeline/state.ts";
export { evaluateMigration, importerBaseline } from "./apply/evaluate.ts";
export type { EvaluationResult } from "./apply/evaluate.ts";
export { extractSignatures, importContext } from "./apply/signatures.ts";
export { studentSystemPrompt, studentUserPrompt } from "./prompts/student.ts";
export { loadTargetConfig } from "./config.ts";
export { checkIntegrity, originalDeclarationText } from "./apply/integrity.ts";
export type { IntegrityResult } from "./apply/integrity.ts";
export { applyEdits, EDIT_FORMAT_EXAMPLE, parseEdits } from "./apply/edits.ts";
export type { ApplyEditsResult, EditError, SearchReplaceEdit } from "./apply/edits.ts";
export { DriftError, FileGuard, sha256 } from "./apply/guard.ts";
export { findEscapeHatches, findTypeWorkarounds, strictnessScore } from "./check/escapeHatches.ts";
export type { EscapeHatch, EscapeHatchKind, TypeWorkaround } from "./check/escapeHatches.ts";
export type { PlannedWrite, RollbackResult } from "./apply/guard.ts";
export { compareRuntime, lineDiff, normalize as normalizeRuntime } from "./check/runtimeEquivalence.ts";
export type { RuntimeCheck, RuntimeStatus } from "./check/runtimeEquivalence.ts";
export { selectCoveringSet, MAX_COVERING_SET_SIZE } from "./recipe/covering.ts";
export { LITHIFY_DIAG, RecipeStepFailure, runRecipeStep } from "./recipe/recipe.ts";
export type {
  RecipeFileOutcome,
  RecipeStepOptions,
  RecipeStepResult,
} from "./recipe/recipe.ts";
export {
  coveringSystemPrompt,
  coveringUserPrompt,
  TARGET_SOURCE_CLOSE,
  TARGET_SOURCE_OPEN,
  TEACHER_FILE_CLOSE,
  TEACHER_FILE_OPEN,
} from "./prompts/migrate.ts";
export type { CoveringFileInput } from "./prompts/migrate.ts";
export { repairSystemPrompt, repairUserPrompt } from "./prompts/repair.ts";
export type { RepairFileInput } from "./prompts/repair.ts";
export { recipeSystemPrompt, recipeUserPrompt } from "./prompts/recipe.ts";
export {
  discoverSourceFiles,
  SOURCE_EXTENSIONS,
} from "./scan/discover.ts";
export { buildImportGraph } from "./scan/importGraph.ts";
export type { GraphInputFile, ImportGraph } from "./scan/importGraph.ts";
export {
  ASSET_EXTENSIONS,
  createResolver,
  loadResolutionOptions,
  resolvePackageImport,
} from "./scan/resolver.ts";
export type { ResolvedImport, Resolver } from "./scan/resolver.ts";
export { analyzeSource, scriptKindFor } from "./scan/patterns.ts";
export type { SourceAnalysis } from "./scan/patterns.ts";
export { isTestFile } from "./scan/testFiles.ts";
export { formatScanSummary, persistScan, scanRepo } from "./scan/scan.ts";
export type { ScanOptions } from "./scan/scan.ts";
export { orderBatches } from "./graph/order.ts";
export type { OrderResult } from "./graph/order.ts";
export { PATTERN_KEYS, SCAN_DIR, SCAN_FILE } from "./scan/types.ts";
export type {
  AssetImportRef,
  Batch,
  ImportRef,
  PatternKey,
  ScanFile,
  ScanResult,
  ScanStats,
} from "./scan/types.ts";
export { detectRepoKind } from "./check/repoKind.ts";
export type { RepoKind } from "./check/repoKind.ts";
export { loadCheckProject, setupTsconfig } from "./check/tsconfig.ts";
export type {
  CheckProject,
  ModuleSetting,
  TsconfigSetupOptions,
  TsconfigSetupResult,
} from "./check/tsconfig.ts";
export { containsJsx, planRename } from "./check/renames.ts";
export type { RenamePlan, TargetExtension } from "./check/renames.ts";
export {
  CheckService,
  checkFile,
  checkFiles,
  checkProject,
  enforceStrictOptions,
  STRICT_OVERRIDES,
} from "./check/checker.ts";
export type { CheckResult, DiagnosticInfo } from "./check/checker.ts";
export {
  buildInstallArgs,
  detectDevDependencies,
  detectReactMajor,
  installDevDependencies,
  lithifyTypescriptVersion,
  npmInvocation,
  quoteForCmd,
  typescriptSpec,
  typesReactDomSpec,
  typesReactSpec,
} from "./check/deps.ts";
export type { InstallResult, InstallRunner } from "./check/deps.ts";
export {
  adaptTestCommand,
  classifyTestResult,
  detectTestCommand,
  isNodeTestCommand,
  parseTestSummary,
  readTestBaseline,
  recordTestBaseline,
  runTestCommand,
  stripAnsi,
  withParsedCounts,
} from "./check/testRunner.ts";
export type {
  CommandRunner,
  RunTestOptions,
  RunnerResult,
  TestBaseline,
  TestRunResult,
  TestVerdict,
} from "./check/testRunner.ts";
export { ensureGitExclude, LITHIFY_EXCLUDE_ENTRY } from "./check/gitExclude.ts";
export type { GitExcludeResult } from "./check/gitExclude.ts";
export type {
  CallLogEntry,
  CompleteRequest,
  CompleteResponse,
  ModelProvider,
  ModelRole,
  Msg,
  ProviderOptions,
} from "./providers/index.ts";
export { createApiTeacherChannel, scaledMaxTokens } from "./providers/teacher.ts";
export { estimateCallCostUsd } from "./providers/tracker.ts";
export type { Reservation } from "./providers/tracker.ts";
export { runAccountedCall } from "./providers/accounting.ts";
export { TruncatedResponseError } from "./providers/http.ts";
export { clearRunState } from "./providers/handoff.ts";
export type { FailInfo } from "./providers/handoff.ts";
export type {
  TeacherChannel,
  TeacherReply,
  TeacherRequest,
  TeacherRequestKind,
} from "./providers/teacher.ts";
export {
  HANDOFF_EXIT_CODE,
  TeacherHandoffInterrupt,
  createHandoffTeacherChannel,
} from "./providers/handoff.ts";
export type { HandoffTeacherOptions, PendingRequest, RunState } from "./providers/handoff.ts";
export {
  parseRuleProposals,
  parseTeacherBlocks,
  parseTeacherResponse,
  stripCodeFence,
} from "./providers/teacherResponse.ts";
export { readPendingRequest } from "./providers/handoff.ts";
export {
  currentRecipe,
  learnRules,
  rejudgeConflicts,
  isNegated,
  readRuleDecisions,
} from "./recipe/learn.ts";
export type { RuleDecision, RuleOutcome, RuleProposal } from "./recipe/learn.ts";
export { MAX_REPAIR_ROUNDS, repairFailedFiles, unusableReason } from "./repair/batchRepair.ts";
export type { RepairContext, RepairSummary } from "./repair/batchRepair.ts";
export type {
  ParsedTeacherResponse,
  ParseTeacherResponseResult,
  TeacherFileBlock,
} from "./providers/teacherResponse.ts";

export {
  buildReport,
  parseSessionCosts,
  readSessionCostsFile,
  renderReportMarkdown,
  resolveRunPaths,
  writeReport,
} from "./report/report.ts";
export type {
  BatchSummary,
  FileSummary,
  ModelCallSummary,
  Report,
  ReportOptions,
  SessionCostEntry,
  SessionCosts,
  WriteReportResult,
} from "./report/report.ts";

export { buildReplayData, buildPublicReplayData, redactReason } from "./ui/events.ts";
export type {
  BuildReplayOptions,
  DiffLine,
  PipelineLiveEvent,
  ReplayData,
  ReplayFile,
  TimelineEvent,
} from "./ui/events.ts";
export { assetsDir, buildStaticSite, openBrowser, startUiServer } from "./ui/server.ts";
export type { UiServer, UiServerOptions } from "./ui/server.ts";
