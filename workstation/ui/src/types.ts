/** Types shared with the Host API. The UI is standalone; these mirror the wire values. */

export type TaskState =
  | 'draft'
  | 'queued'
  | 'running'
  | 'submitted'
  | 'reviewing'
  | 'rejected'
  | 'passed'
  | 'done'
  | 'blocked'
  | 'escalated'
  | 'failed'
  | 'cancelled'

export interface ModelSnapshot {
  provider: string
  model: string
  reasoningEffort?: string
  contextBudget?: number
}

export interface TaskReport {
  at: string
  kind: 'progress' | 'blocked' | 'done' | 'failed'
  summary: string
  artifacts: string[]
  verification: string[]
  nextStep?: string
  question?: string
  unstructured?: boolean
}

export interface ReviewCheck {
  text: string
  ok: boolean
  evidence?: string
}

export interface ReviewRecord {
  at: string
  round: number
  verdict: 'pass' | 'reject'
  reason: string
  evidence: string[]
  checks: ReviewCheck[]
}

export interface TaskRecord {
  id: string
  title: string
  workdir: string
  repoRoot: string
  state: TaskState
  createdAt: string
  updatedAt: string
  planPath: string
  model: ModelSnapshot
  baseRef?: string
  baseCommit?: string
  branch?: string
  worktree?: string
  workerSessionId?: string
  reviewerSessionId?: string
  reviewRound: number
  lastActivityAt: string
  lastReport?: TaskReport
  reviews: ReviewRecord[]
  mergeCommit?: string
}

export interface BoardPage {
  items: TaskRecord[]
  total: number
  nextOffset?: number
}

export interface TaskDetail {
  task: TaskRecord
  reports: TaskReport[]
  reviews: ReviewRecord[]
  events: { id: number; taskId: string; action: string; from: TaskState | null; to: TaskState; at: string; detail?: string }[]
}

export interface WorkstationSettings {
  /** Absolute directory the main session starts in and browses projects from. */
  workspaceRoot: string
  roles: {
    main: { model: ModelSnapshot }
    worker: { model: ModelSnapshot }
    reviewer: { model: ModelSnapshot }
  }
  reviewRules: string
  planValidation: {
    minSectionChars: number
    minConstraintsChars: number
    minChecklistItems: number
    forbiddenTerms: string[]
  }
  ledgerReminderMinutes: number
  staleTaskMinutes: number
  /** Open-task states that may trigger an active stale reminder; empty disables them. */
  staleReminderStates: TaskState[]
  /** Task ids eligible for active stale reminders; empty means every task. */
  staleReminderTaskWhitelist: string[]
  /** Minimum minutes between two active stale reminders. */
  staleReminderCooldownMinutes: number
  /**
   * Whether the Host initializes a git repository when a task's `workdir`
   * exists but is not yet inside one.
   *
   * The Host scans the directory first and refuses an oversized directory,
   * Windows-illegal paths, or a failing git step with one structured error.
   * Default: on.
   */
  autoInitRepo: boolean
  /**
   * File-count ceiling for automatic repository creation. Default: 50,000.
   *
   * The Host requires a positive integer when saving.
   */
  autoInitMaxFiles: number
  /**
   * Total-byte ceiling for automatic repository creation.
   * Default: 5,368,709,120 bytes (5 GiB).
   *
   * The Host requires a positive integer when saving.
   */
  autoInitMaxBytes: number
  /**
   * Whether the Host raises a desktop notification when a task enters
   * 待验收、阻塞、升级、已完成.
   *
   * Stored on every platform (the Host only shows toasts on Windows), so a
   * settings document moved between machines keeps the user's choice.
   */
  notifications: boolean
  /**
   * Third-party tools each role session is explicitly allowed to load.
   *
   * Role sessions start without third-party tools; a name listed here is the
   * only way one of them joins that role's session.
   */
  extraTools: {
    main: string[]
    worker: string[]
    reviewer: string[]
  }
}

export interface ModelInfo {
  provider: string
  providerName: string
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  efforts: { id: string; name: string; default?: boolean }[]
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  /**
   * Thinking folded above the answer, replayed from the session log.
   *
   * Absent for user messages and for assistant messages that reasoned nothing;
   * never an empty string, so `reasoning === undefined` is the whole test.
   */
  reasoning?: string
  at: string
}

/** One transcript delta of the live assistant stream. */
export interface ChatDelta {
  /** `text` is answer copy; `reasoning` is the model's thinking, folded separately. */
  kind: 'text' | 'reasoning'
  /** Incremental text appended to the matching kind of the same step. */
  text: string
  /** Turn owning the attempt that produced this delta. */
  turn: number
  /** Step owning the attempt that produced this delta. */
  step: number
}

/**
 * Whole-log statistics of the main conversation, rendered under the composer.
 * Mirrors the Host's `ChatStats`; a session that never ran reads all zeros.
 */
export interface ChatStats {
  turns: number
  steps: number
  tokens: number
  cachedTokens: number
  /** Cached share of billed input, 0..1. */
  cacheHitRate: number
  /** Latest provider-reported prompt size. */
  contextTokens: number
  /** Route capacity of the latest request; 0 when unknown. */
  contextWindow: number
  /** `contextTokens / contextWindow`, 0..1. */
  contextRatio: number
  /** Epoch milliseconds at which the Host took this sample. */
  sampledAt: number
}

export interface ChatEvent {
  type: 'message' | 'delta' | 'turn-end' | 'board'
  data: unknown
}

/** Visible board columns, in display order. */
export const BOARD_COLUMNS: { key: string; label: string; states: TaskState[] }[] = [
  { key: 'draft', label: '待派发', states: ['draft'] },
  { key: 'queued', label: '排队', states: ['queued'] },
  { key: 'running', label: '执行中', states: ['running'] },
  { key: 'submitted', label: '待验收', states: ['submitted', 'reviewing'] },
  { key: 'rejected', label: '返工', states: ['rejected'] },
  { key: 'blocked', label: '阻塞 / 需决策', states: ['blocked', 'escalated'] },
  { key: 'done', label: '已完成', states: ['passed', 'done'] },
  { key: 'failed', label: '异常', states: ['failed', 'cancelled'] },
]

export const STATE_LABELS: Record<TaskState, string> = {
  draft: '草稿',
  queued: '排队',
  running: '执行中',
  submitted: '待验收',
  reviewing: '验收中',
  rejected: '已驳回',
  passed: '验收通过',
  done: '完成',
  blocked: '阻塞',
  escalated: '需决策',
  failed: '失败',
  cancelled: '已取消',
}

export const OPEN_STATES: TaskState[] = ['draft', 'queued', 'running', 'submitted', 'reviewing', 'rejected', 'blocked', 'escalated']

/** Every ledger state, used when the board or state machine asks for the complete record. */
export const ALL_STATES: TaskState[] = BOARD_COLUMNS.flatMap(column => column.states)

/** Legal transitions shown by the read-only state machine page. */
export const TRANSITIONS: { from: TaskState; to: TaskState; action: string }[] = [
  { from: 'draft', to: 'queued', action: '派发' },
  { from: 'queued', to: 'running', action: '启动' },
  { from: 'running', to: 'running', action: '汇报进展' },
  { from: 'running', to: 'blocked', action: '提问' },
  { from: 'blocked', to: 'running', action: '答复' },
  { from: 'running', to: 'submitted', action: '提交验收' },
  { from: 'rejected', to: 'submitted', action: '提交验收' },
  { from: 'rejected', to: 'running', action: '返工' },
  { from: 'submitted', to: 'reviewing', action: '开始验收' },
  { from: 'reviewing', to: 'passed', action: '通过' },
  { from: 'reviewing', to: 'rejected', action: '驳回' },
  { from: 'rejected', to: 'escalated', action: '升级' },
  { from: 'escalated', to: 'running', action: '继续' },
  { from: 'passed', to: 'done', action: '合并' },
  { from: 'passed', to: 'done', action: '归档' },
  { from: 'running', to: 'failed', action: '失败' },
  { from: 'reviewing', to: 'failed', action: '失败' },
]
