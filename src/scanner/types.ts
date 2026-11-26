export interface ProjectFile {
  path: string;
  content: string;
}

export type FindingSeverity = "info" | "warning" | "critical";

export type FindingCategory =
  | "entrypoint"
  | "oak"
  | "cron"
  | "env"
  | "kv"
  | "filesystem"
  | "import"
  | "isolate-leak"
  | "unsupported";

export interface Finding {
  id: string;
  file: string;
  line: number;
  column: number;
  category: FindingCategory;
  severity: FindingSeverity;
  symbol: string;
  message: string;
  recommendation: string;
  autoMigratable: boolean;
}

export type KvRiskLevel = "none" | "low" | "medium" | "critical";
export type KvTarget = "none" | "workers_kv" | "durable_objects_sqlite";

export type KvOperationName =
  | "openKv"
  | "get"
  | "getMany"
  | "set"
  | "delete"
  | "list"
  | "atomic"
  | "check"
  | "sum"
  | "min"
  | "max"
  | "commit"
  | "versionstamp"
  | "expireIn"
  | "KvU64";

export interface KvCallSite {
  file: string;
  line: number;
  column: number;
  operation: KvOperationName;
  detail: string;
}

export interface KvAudit {
  usesKv: boolean;
  riskLevel: KvRiskLevel;
  recommendedTarget: KvTarget;
  summary: string;
  whyWorkersKvFails: string;
  counts: {
    openKv: number;
    atomic: number;
    versionstamp: number;
    expireIn: number;
    kvU64: number;
    list: number;
    simpleReadWrite: number;
  };
  callSites: KvCallSite[];
}

export interface CostUsageInput {
  monthlyRequests: number;
  egressGb: number;
  kvReadsMillions: number;
  kvWritesMillions: number;
  storageGb: number;
  usesDurableObjectKv: boolean;
}

export interface CostEstimate {
  usage: CostUsageInput;
  denoDeployMonthlyUsd: number;
  cloudflareMonthlyUsd: number;
  monthlySavingsUsd: number;
  annualSavingsUsd: number;
  breakdown: {
    denoComputeAndRequestsUsd: number;
    denoEgressAndKvUsd: number;
    cfWorkersUsd: number;
    cfKvOrDoUsd: number;
  };
  assumptionsNote: string;
}

export interface DetectedCron {
  name: string;
  schedule: string;
  file: string;
  line: number;
}

export interface DetectedDependency {
  specifier: string;
  resolvedName: string;
  kind: "jsr" | "npm" | "deno_x" | "https" | "std";
  file: string;
}

export interface UnconvertedItem {
  file: string;
  line: number;
  reason: string;
  /** Short category: serve, cron, env, kv, kv-unsupported, oak, fs, deno. */
  kind: string;
  /** True when the construct runs at import time and would stop the Worker from starting. */
  startupCrash: boolean;
}

export interface ScanReport {
  sourceLabel: string;
  scannedAt: string;
  /** Month only (YYYY-MM): Deno gives no day for the Deno Deploy sunset. */
  sunsetDate: string;
  runtimeMaintenanceDate: string;
  /** Approximate: days until the end of the sunset month. */
  daysUntilSunset: number;
  readinessScore: number;
  estimatedTier: "starter" | "pro";
  routeCount: number;
  detectedEntrypoints: string[];
  detectedEnvVars: string[];
  detectedCrons: DetectedCron[];
  detectedDependencies: DetectedDependency[];
  hasStaticAssets: boolean;
  staticAssetsDir: string | null;
  kvAudit: KvAudit;
  findings: Finding[];
  costEstimate: CostEstimate;
  /** Constructs the codemod left in the output for manual work. Absent on older stored reports. */
  unconvertedCount?: number;
  unconvertedItems?: UnconvertedItem[];
  /** Set when the project uses a framework the migration cannot convert (for example "fresh"). */
  unsupportedFramework?: string | null;
}

export interface DiffLine {
  type: "context" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  originalPath: string | null;
  status: "added" | "modified" | "deleted" | "unchanged";
  before: string;
  after: string;
  hunks: DiffHunk[];
}

export interface ManualReviewItem {
  file: string;
  line: number;
  reason: string;
  snippet: string;
}

export type MigrationTier = "free_preview" | "starter" | "pro" | "agency";

export interface MigrationOptions {
  tier?: MigrationTier;
  workerName?: string;
  includeRedirectCutover?: boolean;
  sourceDomain?: string;
  targetDomain?: string;
  enforceRouteLimit?: boolean;
  sourceLabel?: string;
  now?: Date;
}

/** A source file that is deliberately not part of the Worker (tests, tooling scripts, editor settings). */
export interface ExcludedFile {
  path: string;
  reason: string;
}

export interface MigrationResult {
  scan: ScanReport;
  outputFiles: ProjectFile[];
  /** Files left out of the Worker project, listed so the report can say what was not migrated. */
  excludedFiles: ExcludedFile[];
  diffs: FileDiff[];
  manualReviews: ManualReviewItem[];
  summary: {
    filesCreated: number;
    filesModified: number;
    routesMigrated: number;
    cronsMigrated: number;
    kvTarget: KvTarget;
    todoCount: number;
    unconvertedCount: number;
  };
}
