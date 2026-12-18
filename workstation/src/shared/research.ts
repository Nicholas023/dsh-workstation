/**
 * Shared contracts for the independently enabled research mode.
 *
 * The scientific program owns raw measurements; the workstation only stores
 * indexes, evidence hashes, authorization, and verification verdicts.
 * Nothing in this module imports Node or the UI.
 *
 * @module dsh-workstation/shared/research
 */

export type ResearchActionName = 'pilot' | 'stage1' | 'stage2'
export type ResearchTaskState = 'awaiting_authorization' | 'running' | 'interrupted' | 'verifying' | 'completed' | 'needs_attention'
export type ResearchSubtaskName = 'history' | 'recall' | 'layers' | 'select' | 'retrieval'
export type ResearchVerificationState = 'pending' | 'data_only' | 'verified' | 'failed'

export const RESEARCH_ACTIONS: readonly ResearchActionName[] = ['pilot', 'stage1', 'stage2']
export const RESEARCH_SUBTASKS: readonly ResearchSubtaskName[] = ['history', 'recall', 'layers', 'select', 'retrieval']
export const RESEARCH_STATE_LABELS: Readonly<Record<ResearchTaskState, string>> = {
  awaiting_authorization: '等待授权',
  running: '运行中',
  interrupted: '中断',
  verifying: '核验中',
  completed: '完成',
  needs_attention: '需人工处理',
}
export const RESEARCH_ACTION_LABELS: Readonly<Record<ResearchActionName, string>> = {
  pilot: '首篇试跑 (pilot)',
  stage1: '第一阶段 (stage1)',
  stage2: '第二阶段 (stage2)',
}
export const RESEARCH_SUBTASK_LABELS: Readonly<Record<ResearchSubtaskName, string>> = {
  history: 'history 长短前文',
  recall: 'recall 配对检索',
  layers: 'layers 逐层截断',
  select: 'select 选块对照',
  retrieval: 'retrieval 配对选块',
}

/** One schema-level anomaly, always tied to preserved evidence. */
export interface ResearchAnomaly {
  readonly code: string
  readonly message: string
  readonly subtask?: ResearchSubtaskName
  readonly itemId?: string
  readonly path?: string
  readonly row?: number
  readonly preserved: boolean
}

/** Per-subtask view rendered on the research task card. */
export interface ResearchSubtaskView {
  readonly name: ResearchSubtaskName
  readonly action: 'stage1' | 'stage2'
  readonly expectedItems: number
  readonly verifiedItems: number
  readonly expectedRows: number
  readonly verifiedRows: number
  readonly missingItems: readonly string[]
  readonly anomalies: readonly ResearchAnomaly[]
  readonly evidencePaths: readonly string[]
  readonly lastProgressAt?: string
  readonly blockedReason?: string
  readonly verification: ResearchVerificationState
}

/** One entry in the append-only authorization log. */
export interface ResearchAuthorizationView {
  readonly id: string
  readonly action: ResearchActionName
  readonly resources: readonly string[]
  readonly grantedAt: string
  readonly consumedAt?: string
  readonly consumedByAttemptId?: string
}

/** One process attempt, including the evidence needed after a restart. */
/** OS-owned evidence that an observed PID is still the process we started. */
export interface ResearchProcessIdentity {
  readonly pid: number
  /** Provider creation time, treated as an opaque comparable string. */
  readonly creationDate: string
  readonly commandLine: string
  readonly executablePath?: string
}

export interface ResearchAttemptView {
  readonly id: string
  readonly action: ResearchActionName
  readonly attemptNo: number
  readonly status: 'running' | 'exited' | 'interrupted' | 'failed' | 'verified' | 'unknown'
  readonly pid?: number
  readonly startedAt: string
  readonly endedAt?: string
  readonly exitCode?: number
  readonly message?: string
  readonly evidencePaths: readonly string[]
  /** SHA-256 per recorded evidence path, captured when the attempt is verified. */
  readonly evidenceChecksums?: Readonly<Record<string, string>>
  /** Persisted OS process identity; used to reject PID reuse on recovery. */
  readonly processIdentity?: ResearchProcessIdentity
}

/** A numbered, evidence-bound verification item. */
export interface ResearchCheck {
  readonly id: string
  readonly label: string
  readonly scope: 'program_completion'
  readonly ok: boolean
  readonly evidence: readonly string[]
  readonly note?: string
}

/** A locally produced report and optional, user-enabled model summary. */
export interface ResearchReportView {
  readonly id: string
  readonly kind: 'batch' | 'anomaly'
  readonly createdAt: string
  readonly path: string
  readonly sha256: string
  readonly summaryStatus?: 'disabled' | 'ok' | 'failed' | 'timeout'
  readonly summaryNote?: string
}

/** Research-only settings; independent from the general workbench switch. */
export interface ResearchConfig {
  readonly enabled: boolean
  readonly summaryEnabled: boolean
}

/** Summary record for one research batch (one task card = one batch). */
export interface ResearchBatchView {
  readonly id: string
  readonly title: string
  readonly projectId: string
  readonly projectName: string
  readonly simulated: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly state: ResearchTaskState
  readonly model: string
  readonly revision: string
  readonly dtype: string
  readonly tag: string
  readonly split: string
  readonly seed?: number
  readonly planSha256: string
  readonly dataSha256: string
  readonly implementation: Readonly<Record<string, string>>
  readonly runDir: string
  readonly expectedItems: number
  readonly expectedRows: number
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly anomalies: number
  readonly subtasks: readonly ResearchSubtaskView[]
  readonly attempts: readonly ResearchAttemptView[]
  readonly authorizations: readonly ResearchAuthorizationView[]
  readonly checks: readonly ResearchCheck[]
  readonly reports: readonly ResearchReportView[]
  readonly blockedReason?: string
  readonly programCompletion: 'pending' | 'pass' | 'fail'
  /** Research interpretation is never inferred from metric direction by the Host. */
  readonly researchInterpretation: 'not_evaluated'
}

/** Board payload for the research mode. */
export interface ResearchBoardView {
  readonly enabled: boolean
  readonly summaryEnabled: boolean
  readonly batches: readonly ResearchBatchView[]
}

/** Detail payload: the batch view plus append-only audit rows. */
export interface ResearchDetailView {
  readonly batch: ResearchBatchView
  readonly events: readonly { readonly at: string; readonly kind: string; readonly detail: string }[]
}
