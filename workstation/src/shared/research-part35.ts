/**
 * Shared contracts for the Part 3.5 (KV Cache layer-sensitivity) research
 * project migration and its imported external run. Additive to research.ts;
 * the simulated KV adapter contracts there stay untouched.
 *
 * @module dsh-workstation/shared/research-part35
 */
import type {
  ResearchCheck, ResearchReportView, ResearchTaskState, ResearchVerificationState,
} from './research.ts'

/** Where the measurements came from. Never shown as 'executed here' for imports. */
export type ResearchOrigin = 'workstation_executed' | 'imported_external_run'
/** Execution completeness, kept separate from the scientific verdict. */
export type ResearchIntegrity = 'not_run' | 'running' | 'interrupted' | 'complete' | 'needs_review'
/** Scientific criterion outcome, never derived from execution success. */
export type ResearchScientific = 'passed' | 'not_passed' | 'interval_crosses_zero' | 'not_registered'
export type ResearchManualReview = 'not_reviewed' | 'reviewed'

export const RESEARCH_ORIGIN_LABELS: Readonly<Record<ResearchOrigin, string>> = {
  workstation_executed: '本工作台执行',
  imported_external_run: '外部已完成运行（导入）',
}
export const RESEARCH_INTEGRITY_LABELS: Readonly<Record<ResearchIntegrity, string>> = {
  not_run: '未运行',
  running: '进行中',
  interrupted: '中断',
  complete: '完整',
  needs_review: '需核验',
}
export const RESEARCH_SCIENTIFIC_LABELS: Readonly<Record<ResearchScientific, string>> = {
  passed: '判据通过',
  not_passed: '判据未通过',
  interval_crosses_zero: '区间跨零',
  not_registered: '未登记判据',
}
export const RESEARCH_MANUAL_REVIEW_LABELS: Readonly<Record<ResearchManualReview, string>> = {
  not_reviewed: '未人工复核',
  reviewed: '已人工复核',
}

/** One row of the project stage table shown on the project card. */
export interface ResearchStageRow {
  readonly stage: string
  readonly status: string
  readonly note: string
}

/** Local research project entity (stable id; data lives outside the git worktree). */
export interface ResearchProjectProfile {
  readonly id: string
  readonly name: string
  readonly sourceRoot: string
  readonly managedDir: string
  readonly owner?: string
  readonly privacy: string
  readonly createdAt: string
  readonly importedAt?: string
  readonly stage: string
  readonly question?: string
  readonly hypothesis?: string
  readonly restorePoint?: string
  readonly planPath?: string
  readonly planSha256?: string
  readonly methodVersion?: string
  readonly dataManifestPath?: string
  readonly dataManifestSha256?: string
  readonly model?: string
  readonly revision?: string
  readonly weightsSha256?: string
  readonly dtype?: string
  readonly attention?: string
  readonly tokenizerSha256?: string
  readonly software?: Readonly<Record<string, string>>
  readonly device?: string
  readonly simulated?: boolean
  readonly interpreterPath: string
  readonly stageTable?: readonly ResearchStageRow[]
  readonly notes?: readonly string[]
}

/** Model weight asset referenced in place (never copied into git). */
export interface ResearchModelAsset {
  readonly modelId: string
  readonly revision: string
  readonly weightsSha256: string
  readonly sizeBytes: number
  readonly path: string
  readonly licensePath?: string
  readonly readOnly: boolean
  readonly note?: string
}

/** One bootstrap-style interval comparison, copied from analysis.json. */
export interface ResearchComparison {
  readonly mean: number
  readonly median?: number
  readonly lo95: number
  readonly hi95: number
}

/** Structured scientific criteria summary; only verified fields, no prose guessing. */
export interface ResearchCriteriaSummary {
  readonly claim: string
  readonly passed: boolean
  readonly verdict: string
  readonly comparisons: Readonly<Record<string, ResearchComparison>>
  readonly tableSha256?: Readonly<Record<string, string>>
  readonly sampleNote?: string
  readonly limits?: readonly string[]
}

/** Provenance of an imported external run (never claimed as workstation-executed). */
export interface ResearchExternalRun {
  readonly gpu?: string
  readonly cuda?: string
  readonly ranAt?: string
  readonly runPath?: string
  readonly completedPath?: string
  readonly completedEntries?: number
  readonly sourceRoot: string
  readonly devicePath?: string
}

/** Part 3.5 subtask names (natural text and paired retrieval). */
export type ResearchPart35SubtaskName = 'natural' | 'retrieval'
/** Part 3.5 action name; the frozen launcher only accepts the single 'test' action. */
export type ResearchPart35ActionName = 'test'

/** Anomaly for the Part 3.5 adapter (subtask names are part35-local). */
export interface ResearchPart35Anomaly {
  readonly code: string
  readonly message: string
  readonly subtask?: ResearchPart35SubtaskName
  readonly itemId?: string
  readonly path?: string
  readonly row?: number
  readonly preserved: boolean
}

/** One process attempt of a Part 3.5 batch. */
export interface ResearchPart35AttemptView {
  readonly id: string
  readonly action: ResearchPart35ActionName
  readonly attemptNo: number
  readonly status: 'running' | 'exited' | 'interrupted' | 'failed' | 'verified' | 'unknown'
  readonly pid?: number
  readonly startedAt: string
  readonly endedAt?: string
  readonly exitCode?: number
  readonly message?: string
  readonly evidencePaths: readonly string[]
  readonly evidenceChecksums?: Readonly<Record<string, string>>
  readonly processIdentity?: { readonly pid: number; readonly creationDate: string; readonly commandLine: string; readonly executablePath?: string }
}

/** One authorization entry of a Part 3.5 batch. */
export interface ResearchPart35AuthorizationView {
  readonly id: string
  readonly action: ResearchPart35ActionName
  readonly resources: readonly string[]
  readonly grantedAt: string
  readonly consumedAt?: string
  readonly consumedByAttemptId?: string
}
export const RESEARCH_PART35_SUBTASKS: readonly ResearchPart35SubtaskName[] = ['natural', 'retrieval']
export const RESEARCH_PART35_SUBTASK_LABELS: Readonly<Record<ResearchPart35SubtaskName, string>> = {
  natural: '自然文本 32 篇 × 16 条件',
  retrieval: '配对检索 32 对 × 2 版 × 8 条件',
}

export interface ResearchPart35SubtaskView {
  readonly name: ResearchPart35SubtaskName
  readonly expectedItems: number
  readonly verifiedItems: number
  readonly expectedRows: number
  readonly verifiedRows: number
  readonly missingItems: readonly string[]
  readonly anomalies: readonly ResearchPart35Anomaly[]
  readonly evidencePaths: readonly string[]
  readonly lastProgressAt?: string
  readonly blockedReason?: string
  readonly verification: ResearchVerificationState
}

/** One Part 3.5 task card = one frozen plan's single imported batch. */
export interface ResearchPart35BatchView {
  readonly id: string
  readonly projectId: string
  readonly title: string
  readonly adapter: 'part35'
  readonly origin: ResearchOrigin
  readonly integrity: ResearchIntegrity
  readonly scientific: ResearchScientific
  readonly manualReview: ResearchManualReview
  readonly state: ResearchTaskState
  readonly model: string
  readonly revision: string
  readonly dtype: string
  readonly attention: string
  readonly tag: string
  readonly split: string
  readonly seed?: number
  readonly planSha256: string
  readonly frozenSha256: string
  readonly schemeSha256: string
  readonly dataSha256: string
  readonly implementation: Readonly<Record<string, string>>
  readonly runDir: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly expectedItems: number
  readonly expectedRows: number
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly anomalies: number
  readonly subtasks: readonly ResearchPart35SubtaskView[]
  readonly attempts: readonly ResearchPart35AttemptView[]
  readonly authorizations: readonly ResearchPart35AuthorizationView[]
  readonly checks: readonly ResearchCheck[]
  readonly reports: readonly ResearchReportView[]
  readonly criteria?: ResearchCriteriaSummary
  readonly externalRun?: ResearchExternalRun
  readonly blockedReason?: string
  readonly programCompletion: 'pending' | 'pass' | 'fail'
  readonly researchInterpretation: 'not_evaluated'
  readonly lastArtifactAt?: string
  readonly recoveryAdvice?: string
}

/** Project + its single imported batch + the model registry. */
export interface ResearchPart35BoardView {
  readonly enabled: boolean
  readonly project?: ResearchProjectProfile
  readonly batch?: ResearchPart35BatchView
  readonly models: readonly ResearchModelAsset[]
}

export interface ResearchPart35DetailView {
  readonly batch: ResearchPart35BatchView
  readonly project?: ResearchProjectProfile
  readonly events: readonly { readonly at: string; readonly kind: string; readonly detail: string }[]
}

/** One migration-source entry; written by the migration manifest builder. */
export interface MigrationEntry {
  readonly path: string
  readonly size: number
  readonly sha256: string
  readonly category: string
  readonly active: boolean
  readonly excluded: boolean
  readonly exclusionReason?: string
  readonly licenseHint?: string
}

export interface MigrationSourceManifest {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly sourceRoot: string
  readonly totalFiles: number
  readonly totalBytes: number
  readonly categories: Readonly<Record<string, { readonly files: number; readonly bytes: number }>>
  readonly excluded: readonly { readonly path: string; readonly reason: string }[]
  readonly entries: readonly MigrationEntry[]
  readonly retiredDrafts: readonly string[]
}

export interface MigrationVerificationReport {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly sourceRoot: string
  readonly destinationRoot: string
  readonly copiedFiles: number
  readonly copiedBytes: number
  readonly mismatches: readonly { readonly path: string; readonly expected: string; readonly actual: string }[]
  readonly ok: boolean
  readonly sourceUnchanged: boolean
  readonly checks: readonly ResearchCheck[]
}
