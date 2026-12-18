/**
 * Shared contracts of the workstation: task states, actions, plan documents,
 * reports, review records, and settings. Host and Client programs import from
 * this module only; it has no runtime dependencies.
 *
 * @module dsh-workstation/shared/types
 */

/** One task state; the board merges these into eight visible columns. */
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

/** A legal state-changing action. Actions are code-defined; states cannot be dragged. */
export type TaskAction =
  | 'write_plan'
  | 'dispatch'
  | 'start'
  | 'report_progress'
  | 'ask_main'
  | 'answer'
  | 'submit_review'
  | 'start_review'
  | 'pass'
  | 'reject'
  | 'rework'
  | 'escalate'
  | 'merge'
  | 'archive'
  | 'continue'
  | 'terminate'
  | 'fail'
  | 'cancel'

/** Deliverable kinds used for mechanical commit/merge decisions. */
export type DeliverableKind = 'code' | 'doc' | 'data'

/** One deliverable line parsed from the plan's `## 交付物` section. */
export interface Deliverable {
  readonly kind: DeliverableKind
  readonly text: string
}

/** Model and context-budget snapshot recorded on a task. */
export interface ModelSnapshot {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
  /** Per-session input-context budget in tokens; compaction must keep requests below it. */
  readonly contextBudget?: number
}

/** Parsed plan (task book) document. */
export interface PlanDocument {
  readonly id: string
  readonly title: string
  /** User-chosen absolute directory; must exist and be inside a git work tree. */
  readonly workdir: string
  /** Repository root resolved from `workdir`. */
  readonly repoRoot: string
  /** HEAD recorded when the plan is dispatched. */
  readonly baseRef?: string
  readonly baseCommit?: string
  readonly createdAt: string
  readonly status: TaskState
  readonly model: ModelSnapshot
  readonly deliverables: readonly Deliverable[]
  /** The five required sections, in order. */
  readonly goal: string
  readonly scope: string
  readonly deliverablesText: string
  readonly acceptance: string
  readonly constraints: string
  /** Absolute paths copied into the task attachment directory. */
  readonly attachments: readonly string[]
}

/** Worker report submitted through `report_task`. */
export interface TaskReport {
  readonly at: string
  readonly kind: 'progress' | 'blocked' | 'done' | 'failed'
  readonly summary: string
  readonly artifacts: readonly string[]
  readonly verification: readonly string[]
  readonly nextStep?: string
  readonly question?: string
  /** True when the turn ended without `report_task` and the system captured the last message. */
  readonly unstructured?: boolean
}

/** One checklist line judged by the reviewer. */
export interface ReviewCheck {
  readonly text: string
  readonly ok: boolean
  readonly evidence?: string
}

/** One reviewer verdict. */
export interface ReviewRecord {
  readonly at: string
  readonly round: number
  readonly verdict: 'pass' | 'reject'
  readonly reason: string
  readonly evidence: readonly string[]
  readonly checks: readonly ReviewCheck[]
}

/** A task as stored in the ledger. */
export interface TaskRecord {
  readonly id: string
  readonly title: string
  readonly workdir: string
  readonly repoRoot: string
  readonly state: TaskState
  readonly createdAt: string
  readonly updatedAt: string
  readonly planPath: string
  readonly model: ModelSnapshot
  readonly baseRef?: string
  readonly baseCommit?: string
  readonly branch?: string
  readonly worktree?: string
  readonly workerSessionId?: string
  readonly reviewerSessionId?: string
  readonly reviewRound: number
  readonly lastActivityAt: string
  readonly lastReport?: TaskReport
  readonly reviews: readonly ReviewRecord[]
  readonly mergeCommit?: string
}

/** Board filter and paging. */
export interface BoardQuery {
  readonly states?: readonly TaskState[]
  readonly workdir?: string
  readonly limit?: number
  readonly offset?: number
}

/** Board page returned to tools and the Client. */
export interface BoardPage {
  readonly items: readonly TaskRecord[]
  readonly total: number
  readonly nextOffset?: number
}

/** User-owned defaults for the three roles. */
export interface RoleDefaults {
  readonly model: ModelSnapshot
}

/** Workstation settings persisted outside DSH's own settings. */
export interface WorkstationSettings {
  /**
   * Absolute directory the main session starts in and browses projects from.
   * Task books pick their `workdir` below this root; the workbench data
   * directory is never the browsing root.
   */
  readonly workspaceRoot: string
  readonly roles: {
    readonly main: RoleDefaults
    readonly worker: RoleDefaults
    readonly reviewer: RoleDefaults
  }
  /** Global review rules appended to the reviewer system prompt. */
  readonly reviewRules: string
  /** Plan validation knobs; defaults live in code. */
  readonly planValidation: {
    readonly minSectionChars: number
    readonly minConstraintsChars: number
    readonly minChecklistItems: number
    readonly forbiddenTerms: readonly string[]
  }
  /** Minutes between passive ledger reminders on the main session. */
  readonly ledgerReminderMinutes: number
  /** Minutes without task progress before an active wake-up. */
  readonly staleTaskMinutes: number
  /**
   * Open-task states that may trigger an active stale reminder. Empty disables
   * active stale reminders; `submitted`/`reviewing` are excluded by default
   * because the main session cannot advance those states itself.
   */
  readonly staleReminderStates: readonly TaskState[]
  /**
   * Task-id whitelist for active stale reminders. Empty means every task that
   * matches {@link staleReminderStates}; a non-empty list restricts reminders
   * to exactly these tasks.
   */
  readonly staleReminderTaskWhitelist: readonly string[]
  /** Minimum minutes between two active stale reminders. */
  readonly staleReminderCooldownMinutes: number
  /**
   * Whether `write_plan` initializes a git repository when the task's
   * `workdir` exists but is not yet inside one.
   *
   * A successful initialization records a baseline commit so task worktrees
   * start from a clean history. A directory above {@link autoInitMaxFiles} or
   * {@link autoInitMaxBytes}, or one containing Windows-illegal names, is
   * refused with `auto_init_failed` and nothing is written. Default: on.
   */
  readonly autoInitRepo: boolean
  /**
   * File-count ceiling for automatic repository creation.
   *
   * Ceiling is checked before `.git` is created. Default: 50,000 files. Saving
   * settings requires a positive integer.
   */
  readonly autoInitMaxFiles: number
  /**
   * Total-byte ceiling for automatic repository creation.
   *
   * Ceiling is checked before `.git` is created. Default: 5,368,709,120 bytes
   * (5 GiB). Saving settings requires a positive integer.
   */
  readonly autoInitMaxBytes: number
  /**
   * Whether a task entering 待验收、阻塞、升级、已完成 时 raises a desktop toast.
   *
   * Only Windows raises them (`process.platform === 'win32'`); the switch is
   * stored on every platform so a settings document moved between machines
   * keeps the user's choice instead of silently reverting to the default.
   */
  readonly notifications: boolean
  /**
   * Tool names the user explicitly authorized on top of each role's built-in
   * list.
   *
   * A plugin registers its tools globally, but no role session sees one until
   * the user names it here for that role: an installed plugin must not widen
   * the main, worker, or reviewer catalog just by being present. Names are
   * matched against the live registry when a session is confined, so a name no
   * mounted plugin provides is ignored instead of failing the session.
   */
  readonly extraTools: {
    readonly main: readonly string[]
    readonly worker: readonly string[]
    readonly reviewer: readonly string[]
  }
}

/** State-transition table: an action is legal only from the listed states. */
export const TRANSITIONS: Readonly<Record<TaskAction, { readonly from: readonly TaskState[]; readonly to: TaskState }>> = {
  write_plan: { from: [], to: 'draft' },
  dispatch: { from: ['draft'], to: 'queued' },
  start: { from: ['queued'], to: 'running' },
  report_progress: { from: ['running'], to: 'running' },
  ask_main: { from: ['running'], to: 'blocked' },
  answer: { from: ['blocked'], to: 'running' },
  submit_review: { from: ['running', 'rejected'], to: 'submitted' },
  start_review: { from: ['submitted'], to: 'reviewing' },
  pass: { from: ['reviewing'], to: 'passed' },
  reject: { from: ['reviewing'], to: 'rejected' },
  rework: { from: ['rejected'], to: 'running' },
  escalate: { from: ['rejected'], to: 'escalated' },
  merge: { from: ['passed'], to: 'done' },
  archive: { from: ['passed'], to: 'done' },
  continue: { from: ['escalated'], to: 'running' },
  terminate: { from: ['draft', 'queued', 'running', 'submitted', 'reviewing', 'rejected', 'blocked', 'escalated', 'failed'], to: 'cancelled' },
  fail: { from: ['running', 'reviewing'], to: 'failed' },
  cancel: { from: ['draft', 'queued', 'running', 'submitted', 'reviewing', 'rejected', 'blocked', 'escalated', 'failed'], to: 'cancelled' },
}

/** The eight visible board columns, in display order. */
export const BOARD_COLUMNS: ReadonlyArray<{ readonly key: string; readonly label: string; readonly states: readonly TaskState[] }> = [
  { key: 'draft', label: '待派发', states: ['draft'] },
  { key: 'queued', label: '排队', states: ['queued'] },
  { key: 'running', label: '执行中', states: ['running'] },
  { key: 'submitted', label: '待验收', states: ['submitted', 'reviewing'] },
  { key: 'rejected', label: '返工', states: ['rejected'] },
  { key: 'blocked', label: '阻塞/需决策', states: ['blocked', 'escalated'] },
  { key: 'done', label: '已完成', states: ['passed', 'done'] },
  { key: 'failed', label: '异常', states: ['failed', 'cancelled'] },
]

/** States that count as unfinished; the board shows these by default. */
export const OPEN_STATES: readonly TaskState[] = ['draft', 'queued', 'running', 'submitted', 'reviewing', 'rejected', 'blocked', 'escalated']

/** Return whether `action` may run on `state`. */
export function canTransition(state: TaskState, action: TaskAction): boolean {
  return TRANSITIONS[action].from.includes(state)
}

/**
 * One live statistics sample of the main conversation, rendered under the
 * composer. Every figure describes the main session's whole durable log, not
 * just what the page has paged in, so a reload or a compaction never changes it.
 */
export interface ChatStats {
  /** Turns opened by the session (`turn/start` events). */
  readonly turns: number
  /** Steps opened by the session (`step/start` events); one step is one model call. */
  readonly steps: number
  /** Billed tokens of the whole log: uncached input plus cache traffic plus output. */
  readonly tokens: number
  /** Prompt-side tokens the provider served from its cache. */
  readonly cachedTokens: number
  /** `cachedTokens / billedInput` in 0..1; no billed input reads 0. */
  readonly cacheHitRate: number
  /** Latest provider-reported prompt size; 0 until the first usage sample. */
  readonly contextTokens: number
  /** Route capacity of the latest request; 0 when the adapter advertises none. */
  readonly contextWindow: number
  /** `contextTokens / contextWindow` in 0..1; an unknown window reads 0. */
  readonly contextRatio: number
  /** Epoch milliseconds at which this sample was taken. */
  readonly sampledAt: number
}
