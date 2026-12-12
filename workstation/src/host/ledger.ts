/**
 * Durable task ledger: one SQLite database holding tasks, state transitions,
 * worker reports, and reviewer verdicts. The ledger is the source of truth for
 * the board and for restart recovery; plans themselves stay as Markdown files.
 *
 * @module dsh-workstation/host/ledger
 */
import { DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import type { ModelSnapshot, ReviewRecord, TaskRecord, TaskReport, TaskState } from '../shared/types.ts'

/** Current schema version; only increases, with forward migrations. */
export const LEDGER_SCHEMA_VERSION = 1

/** One audited state change. */
export interface StateEvent {
  readonly id: number
  readonly taskId: string
  readonly action: string
  readonly from: TaskState | null
  readonly to: TaskState
  readonly at: string
  readonly detail?: string
}

/** A task plus its ledger-owned fields. */
export interface TaskRow {
  readonly id: string
  readonly title: string
  readonly workdir: string
  readonly repoRoot: string
  readonly state: TaskState
  readonly createdAt: string
  readonly updatedAt: string
  readonly planPath: string
  readonly model: ModelSnapshot
  readonly baseRef: string | null
  readonly baseCommit: string | null
  readonly branch: string | null
  readonly worktree: string | null
  readonly workerSessionId: string | null
  readonly reviewerSessionId: string | null
  readonly reviewRound: number
  readonly lastActivityAt: string
  readonly mergeCommit: string | null
}

/** Input used when a plan becomes a task. */
export interface NewTask {
  readonly id: string
  readonly title: string
  readonly workdir: string
  readonly repoRoot: string
  readonly planPath: string
  readonly model: ModelSnapshot
  readonly baseRef?: string
  readonly baseCommit?: string
}

/** Fields updated as a task moves through its lifecycle. */
export interface TaskPatch {
  readonly state?: TaskState
  readonly baseRef?: string | null
  readonly baseCommit?: string | null
  readonly branch?: string | null
  readonly worktree?: string | null
  readonly workerSessionId?: string | null
  readonly reviewerSessionId?: string | null
  readonly reviewRound?: number
  readonly mergeCommit?: string | null
  readonly lastActivityAt?: string
}

/** Open the ledger at `path`, creating the directory and schema when absent. */
export function openLedger(path: string): Ledger {
  mkdirSync(dirname(path), { recursive: true })
  return new Ledger(path)
}

/** Thin SQLite wrapper; one instance per process. */
export class Ledger {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.migrate()
  }

  /** Create tables and record the schema version. */
  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workdir TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        plan_path TEXT NOT NULL,
        model_json TEXT NOT NULL,
        base_ref TEXT,
        base_commit TEXT,
        branch TEXT,
        worktree TEXT,
        worker_session_id TEXT,
        reviewer_session_id TEXT,
        review_round INTEGER NOT NULL DEFAULT 0,
        last_activity_at TEXT NOT NULL,
        merge_commit TEXT
      );
      CREATE INDEX IF NOT EXISTS task_state ON task(state, updated_at);
      CREATE TABLE IF NOT EXISTS event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        action TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        at TEXT NOT NULL,
        detail TEXT
      );
      CREATE INDEX IF NOT EXISTS event_task ON event(task_id, id);
      CREATE TABLE IF NOT EXISTS report (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        artifacts_json TEXT NOT NULL,
        verification_json TEXT NOT NULL,
        next_step TEXT,
        question TEXT,
        unstructured INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS report_task ON report(task_id, id);
      CREATE TABLE IF NOT EXISTS review (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        at TEXT NOT NULL,
        round INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        reason TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        checks_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS review_task ON review(task_id, round);
    `)
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as { value?: string } | undefined
    if (row?.value === undefined) {
      this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema_version', String(LEDGER_SCHEMA_VERSION))
    }
  }

  /** Close the database. */
  close(): void {
    this.db.close()
  }

  /** Insert a new task in `draft`. */
  create(input: NewTask, at: string): TaskRow {
    this.db.prepare(`
      INSERT INTO task(id, title, workdir, repo_root, state, created_at, updated_at, plan_path, model_json,
        base_ref, base_commit, review_round, last_activity_at)
      VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(input.id, input.title, input.workdir, input.repoRoot, at, at, input.planPath, JSON.stringify(input.model),
      input.baseRef ?? null, input.baseCommit ?? null, at)
    return this.get(input.id) as TaskRow
  }

  /** Read one task, or `undefined`. */
  get(id: string): TaskRow | undefined {
    const row = this.db.prepare('SELECT * FROM task WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapRow(row)
  }

  /** The highest task id ever stored, for the next monotonic id. */
  lastTaskId(): string | undefined {
    const row = this.db.prepare('SELECT id FROM task ORDER BY id DESC LIMIT 1').get() as { id?: string } | undefined
    return row?.id
  }

  /** Update mutable fields and `updated_at`/`last_activity_at`. */
  patch(id: string, patch: TaskPatch, at: string): TaskRow {
    const current = this.get(id)
    if (current === undefined) throw new Error(`task not found: ${id}`)
    const next = {
      state: patch.state ?? current.state,
      baseRef: patch.baseRef === undefined ? current.baseRef : patch.baseRef,
      baseCommit: patch.baseCommit === undefined ? current.baseCommit : patch.baseCommit,
      branch: patch.branch === undefined ? current.branch : patch.branch,
      worktree: patch.worktree === undefined ? current.worktree : patch.worktree,
      workerSessionId: patch.workerSessionId === undefined ? current.workerSessionId : patch.workerSessionId,
      reviewerSessionId: patch.reviewerSessionId === undefined ? current.reviewerSessionId : patch.reviewerSessionId,
      reviewRound: patch.reviewRound ?? current.reviewRound,
      mergeCommit: patch.mergeCommit === undefined ? current.mergeCommit : patch.mergeCommit,
      lastActivityAt: patch.lastActivityAt ?? at,
    }
    this.db.prepare(`
      UPDATE task SET state = ?, base_ref = ?, base_commit = ?, branch = ?, worktree = ?, worker_session_id = ?,
        reviewer_session_id = ?, review_round = ?, merge_commit = ?, last_activity_at = ?, updated_at = ? WHERE id = ?
    `).run(next.state, next.baseRef, next.baseCommit, next.branch, next.worktree, next.workerSessionId,
      next.reviewerSessionId, next.reviewRound, next.mergeCommit, next.lastActivityAt, at, id)
    return this.get(id) as TaskRow
  }

  /** Append one audited state transition. */
  appendEvent(event: Omit<StateEvent, 'id' | 'at'>, at: string): void {
    this.db.prepare('INSERT INTO event(task_id, action, from_state, to_state, at, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(event.taskId, event.action, event.from, event.to, at, event.detail ?? null)
  }

  /** Append a worker report. */
  appendReport(taskId: string, report: TaskReport): void {
    this.db.prepare(`
      INSERT INTO report(task_id, at, kind, summary, artifacts_json, verification_json, next_step, question, unstructured)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(taskId, report.at, report.kind, report.summary, JSON.stringify(report.artifacts), JSON.stringify(report.verification),
      report.nextStep ?? null, report.question ?? null, report.unstructured === true ? 1 : 0)
  }

  /** Append a reviewer verdict. */
  appendReview(taskId: string, review: ReviewRecord): void {
    this.db.prepare(`
      INSERT INTO review(task_id, at, round, verdict, reason, evidence_json, checks_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(taskId, review.at, review.round, review.verdict, review.reason, JSON.stringify(review.evidence), JSON.stringify(review.checks))
  }

  /** List tasks in `states`, newest activity first, with paging. */
  list(states: readonly TaskState[], limit: number, offset: number): { readonly rows: readonly TaskRow[]; readonly total: number } {
    const placeholders = states.map(() => '?').join(',')
    const where = states.length === 0 ? '' : `WHERE state IN (${placeholders})`
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM task ${where}`).get(...states) as { n: number }).n
    const rows = this.db.prepare(`SELECT * FROM task ${where} ORDER BY last_activity_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...states, limit, offset) as Record<string, unknown>[]
    return { rows: rows.map(mapRow), total }
  }

  /** List unfinished tasks for ledger reminders. */
  openTasks(): readonly TaskRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM task WHERE state IN ('draft','queued','running','submitted','reviewing','rejected','blocked','escalated')
      ORDER BY last_activity_at ASC
    `).all() as Record<string, unknown>[]
    return rows.map(row => toTaskRecord(mapRow(row)))
  }

  /** Read reports of one task, oldest first. */
  reports(taskId: string): readonly TaskReport[] {
    const rows = this.db.prepare('SELECT * FROM report WHERE task_id = ? ORDER BY id').all(taskId) as Record<string, unknown>[]
    return rows.map(row => ({
      at: String(row['at']),
      kind: String(row['kind']) as TaskReport['kind'],
      summary: String(row['summary']),
      artifacts: JSON.parse(String(row['artifacts_json'])) as string[],
      verification: JSON.parse(String(row['verification_json'])) as string[],
      ...(row['next_step'] === null ? {} : { nextStep: String(row['next_step']) }),
      ...(row['question'] === null ? {} : { question: String(row['question']) }),
      ...(Number(row['unstructured']) === 1 ? { unstructured: true } : {}),
    }))
  }

  /** Read review records of one task, oldest first. */
  reviews(taskId: string): readonly ReviewRecord[] {
    const rows = this.db.prepare('SELECT * FROM review WHERE task_id = ? ORDER BY round, id').all(taskId) as Record<string, unknown>[]
    return rows.map(row => ({
      at: String(row['at']),
      round: Number(row['round']),
      verdict: String(row['verdict']) as ReviewRecord['verdict'],
      reason: String(row['reason']),
      evidence: JSON.parse(String(row['evidence_json'])) as string[],
      checks: JSON.parse(String(row['checks_json'])) as ReviewRecord['checks'],
    }))
  }

  /** Read the audit trail of one task. */
  events(taskId: string): readonly StateEvent[] {
    const rows = this.db.prepare('SELECT * FROM event WHERE task_id = ? ORDER BY id').all(taskId) as Record<string, unknown>[]
    return rows.map(row => ({
      id: Number(row['id']),
      taskId: String(row['task_id']),
      action: String(row['action']),
      from: row['from_state'] === null ? null : String(row['from_state']) as TaskState,
      to: String(row['to_state']) as TaskState,
      at: String(row['at']),
      ...(row['detail'] === null ? {} : { detail: String(row['detail']) }),
    }))
  }
}

/** Map a raw SQLite row to its typed shape. */
function mapRow(row: Record<string, unknown>): TaskRow {
  return {
    id: String(row['id']),
    title: String(row['title']),
    workdir: String(row['workdir']),
    repoRoot: String(row['repo_root']),
    state: String(row['state']) as TaskState,
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    planPath: String(row['plan_path']),
    model: JSON.parse(String(row['model_json'])) as ModelSnapshot,
    baseRef: row['base_ref'] === null ? null : String(row['base_ref']),
    baseCommit: row['base_commit'] === null ? null : String(row['base_commit']),
    branch: row['branch'] === null ? null : String(row['branch']),
    worktree: row['worktree'] === null ? null : String(row['worktree']),
    workerSessionId: row['worker_session_id'] === null ? null : String(row['worker_session_id']),
    reviewerSessionId: row['reviewer_session_id'] === null ? null : String(row['reviewer_session_id']),
    reviewRound: Number(row['review_round']),
    lastActivityAt: String(row['last_activity_at']),
    mergeCommit: row['merge_commit'] === null ? null : String(row['merge_commit']),
  }
}

/** Compose the board record exposed to tools and the Client. */
export function toTaskRecord(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    title: row.title,
    workdir: row.workdir,
    repoRoot: row.repoRoot,
    state: row.state,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    planPath: row.planPath,
    model: row.model,
    ...(row.baseRef === null ? {} : { baseRef: row.baseRef }),
    ...(row.baseCommit === null ? {} : { baseCommit: row.baseCommit }),
    ...(row.branch === null ? {} : { branch: row.branch }),
    ...(row.worktree === null ? {} : { worktree: row.worktree }),
    ...(row.workerSessionId === null ? {} : { workerSessionId: row.workerSessionId }),
    ...(row.reviewerSessionId === null ? {} : { reviewerSessionId: row.reviewerSessionId }),
    reviewRound: row.reviewRound,
    lastActivityAt: row.lastActivityAt,
    reviews: [],
    ...(row.mergeCommit === null ? {} : { mergeCommit: row.mergeCommit }),
  }
}
