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
  fromAnthropicUsage,
  fromOpenAIUsage,
  getProvider,
  HttpError,
  postJson,
  readCalls,
  redact,
  resolveCost,
  UsageLimitError,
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
export { selectCoveringSet, MAX_COVERING_SET_SIZE } from "./recipe/covering.ts";
export { runRecipeStep } from "./recipe/recipe.ts";
export type {
  RecipeFileOutcome,
  RecipeStepOptions,
  RecipeStepResult,
} from "./recipe/recipe.ts";
export {
  migrateSystemPrompt,
  migrateUserPrompt,
  TARGET_SOURCE_CLOSE,
  TARGET_SOURCE_OPEN,
} from "./prompts/migrate.ts";
export { repairSystemPrompt, repairUserPrompt } from "./prompts/repair.ts";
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
export { findEscapeHatches, strictnessScore } from "./check/escapeHatches.ts";
export type { EscapeHatch, EscapeHatchKind } from "./check/escapeHatches.ts";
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
