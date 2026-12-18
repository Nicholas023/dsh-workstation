/**
 * Durable research ledger: research-only tables in the existing
 * <dataDir>/workstation.sqlite. The task ledger tables are never touched.
 *
 * All writes are append-only audit rows or narrowly scoped state updates.
 * SQLite runs in WAL mode with a busy timeout so two short-lived connections
 * (for example a backup reader) never see a half-written research record.
 *
 * @module dsh-workstation/host/research-ledger
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  ResearchActionName, ResearchAnomaly, ResearchCheck, ResearchConfig, ResearchProcessIdentity, ResearchSubtaskName, ResearchTaskState, ResearchVerificationState,
} from '../shared/research.ts'

export const RESEARCH_SCHEMA_VERSION = 1

export interface ResearchProjectRow {
  readonly id: string
  readonly name: string
  readonly root: string
  readonly rootKey: string
  readonly simulated: boolean
  readonly interpreterPath: string
  readonly createdAt: string
}

export interface ResearchBatchRow {
  readonly id: string
  readonly idempotencyKey: string
  readonly projectId: string
  readonly title: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly state: ResearchTaskState
  readonly model: string
  readonly revision: string
  readonly dtype: string
  readonly tag: string
  readonly split: string
  readonly seed?: number
  readonly planFile: string
  readonly planSha256: string
  readonly dataSha256: string
  readonly manifestPath: string
  readonly implementation: Readonly<Record<string, string>>
  readonly runDir: string
  readonly derived: unknown
  readonly expectedItems: number
  readonly expectedRows: number
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly anomalies: number
  readonly blockedReason?: string
  readonly programCompletion: 'pending' | 'pass' | 'fail'
  readonly lastReminderAt?: string
  readonly lastScanAt?: string
}

export interface ResearchSubtaskRow {
  readonly batchId: string
  readonly name: ResearchSubtaskName
  readonly action: 'stage1' | 'stage2'
  readonly verification: ResearchVerificationState
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly missingItems: readonly string[]
  readonly anomalies: readonly ResearchAnomaly[]
  readonly evidencePaths: readonly string[]
  readonly lastProgressAt?: string
  readonly blockedReason?: string
}

export interface ResearchAttemptRow {
  readonly id: string
  readonly batchId: string
  readonly action: ResearchActionName
  readonly attemptNo: number
  readonly status: 'running' | 'exited' | 'interrupted' | 'failed' | 'verified' | 'unknown'
  readonly pid?: number
  readonly startedAt: string
  readonly endedAt?: string
  readonly exitCode?: number
  readonly message?: string
  readonly evidencePaths: readonly string[]
  readonly evidenceChecksums: Readonly<Record<string, string>>
  readonly processIdentity?: ResearchProcessIdentity
  readonly authorizationId?: string
}

export interface ResearchAuthorizationRow {
  readonly id: string
  readonly batchId: string
  readonly action: ResearchActionName
  readonly resources: readonly string[]
  readonly grantedAt: string
  readonly consumedAt?: string
  readonly consumedByAttemptId?: string
}

export interface ResearchEventRow {
  readonly at: string
  readonly kind: string
  readonly detail: string
}

export interface ResearchReportRow {
  readonly id: string
  readonly batchId: string
  readonly kind: 'batch' | 'anomaly'
  readonly createdAt: string
  readonly path: string
  readonly sha256: string
  readonly summaryStatus: 'disabled' | 'ok' | 'failed' | 'timeout'
  readonly summaryNote?: string
}

export interface ResearchBatchPatch {
  readonly state?: ResearchTaskState
  readonly updatedAt?: string
  readonly verifiedItems?: number
  readonly verifiedRows?: number
  readonly anomalies?: number
  readonly blockedReason?: string | null
  readonly programCompletion?: 'pending' | 'pass' | 'fail'
  readonly lastReminderAt?: string | null
  readonly lastScanAt?: string | null
  readonly title?: string
}

export interface ResearchSubtaskPatch {
  readonly verification?: ResearchVerificationState
  readonly verifiedItems?: number
  readonly verifiedRows?: number
  readonly missingItems?: readonly string[]
  readonly anomalies?: readonly ResearchAnomaly[]
  readonly evidencePaths?: readonly string[]
  readonly lastProgressAt?: string | null
  readonly blockedReason?: string | null
}

export interface ResearchAttemptPatch {
  readonly status?: ResearchAttemptRow['status']
  readonly pid?: number | null
  readonly endedAt?: string | null
  readonly exitCode?: number | null
  readonly message?: string | null
  readonly evidencePaths?: readonly string[]
  readonly evidenceChecksums?: Readonly<Record<string, string>>
  readonly processIdentity?: ResearchProcessIdentity
}

export interface ResearchReportPatch {
  readonly summaryStatus?: 'disabled' | 'ok' | 'failed' | 'timeout'
  readonly summaryNote?: string | null
}

export interface NewResearchBatch {
  readonly id: string
  readonly idempotencyKey: string
  readonly projectId: string
  readonly title: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly state: ResearchTaskState
  readonly model: string
  readonly revision: string
  readonly dtype: string
  readonly tag: string
  readonly split: string
  readonly seed?: number
  readonly planFile: string
  readonly planSha256: string
  readonly dataSha256: string
  readonly manifestPath: string
  readonly implementation: Readonly<Record<string, string>>
  readonly runDir: string
  readonly derived: unknown
  readonly expectedItems: number
  readonly expectedRows: number
}

export interface NewResearchAttempt {
  readonly id: string
  readonly batchId: string
  readonly action: ResearchActionName
  readonly attemptNo: number
  readonly status: ResearchAttemptRow['status']
  readonly pid?: number
  readonly startedAt: string
  readonly evidencePaths?: readonly string[]
  readonly evidenceChecksums?: Readonly<Record<string, string>>
  readonly processIdentity?: ResearchProcessIdentity
  readonly authorizationId?: string
}

export interface NewResearchReport {
  readonly id: string
  readonly batchId: string
  readonly kind: 'batch' | 'anomaly'
  readonly createdAt: string
  readonly path: string
  readonly sha256: string
  readonly summaryStatus: 'disabled' | 'ok' | 'failed' | 'timeout'
  readonly summaryNote?: string
}

interface DbConfig { enabled: boolean; summaryEnabled: boolean }

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function mapProject(row: Record<string, unknown>): ResearchProjectRow {
  return {
    id: String(row['id']),
    name: String(row['name']),
    root: String(row['root']),
    rootKey: String(row['root_key']),
    simulated: Number(row['simulated']) === 1,
    interpreterPath: String(row['interpreter_path']),
    createdAt: String(row['created_at']),
  }
}

function mapBatch(row: Record<string, unknown>): ResearchBatchRow {
  const seed = numberOrUndefined(row['seed'])
  const blockedReason = stringOrUndefined(row['blocked_reason'])
  const lastReminderAt = stringOrUndefined(row['last_reminder_at'])
  const lastScanAt = stringOrUndefined(row['last_scan_at'])
  return {
    id: String(row['id']),
    idempotencyKey: String(row['idempotency_key']),
    projectId: String(row['project_id']),
    title: String(row['title']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    state: String(row['state']) as ResearchTaskState,
    model: String(row['model']),
    revision: String(row['revision']),
    dtype: String(row['dtype']),
    tag: String(row['tag']),
    split: String(row['split']),
    ...(seed === undefined ? {} : { seed }),
    planFile: String(row['plan_file']),
    planSha256: String(row['plan_sha256']),
    dataSha256: String(row['data_sha256']),
    manifestPath: String(row['manifest_path']),
    implementation: parseJson<Record<string, string>>(row['implementation_json'], {}),
    runDir: String(row['run_dir']),
    derived: parseJson<unknown>(row['derived_json'], null),
    expectedItems: Number(row['expected_items']),
    expectedRows: Number(row['expected_rows']),
    verifiedItems: Number(row['verified_items']),
    verifiedRows: Number(row['verified_rows']),
    anomalies: Number(row['anomalies']),
    ...(blockedReason === undefined ? {} : { blockedReason }),
    programCompletion: String(row['program_completion']) as 'pending' | 'pass' | 'fail',
    ...(lastReminderAt === undefined ? {} : { lastReminderAt }),
    ...(lastScanAt === undefined ? {} : { lastScanAt }),
  }
}

function mapSubtask(row: Record<string, unknown>): ResearchSubtaskRow {
  const lastProgressAt = stringOrUndefined(row['last_progress_at'])
  const blockedReason = stringOrUndefined(row['blocked_reason'])
  return {
    batchId: String(row['batch_id']),
    name: String(row['name']) as ResearchSubtaskName,
    action: String(row['action']) as 'stage1' | 'stage2',
    verification: String(row['verification']) as ResearchVerificationState,
    verifiedItems: Number(row['verified_items']),
    verifiedRows: Number(row['verified_rows']),
    missingItems: parseJson<string[]>(row['missing_items_json'], []),
    anomalies: parseJson<ResearchAnomaly[]>(row['anomalies_json'], []),
    evidencePaths: parseJson<string[]>(row['evidence_json'], []),
    ...(lastProgressAt === undefined ? {} : { lastProgressAt }),
    ...(blockedReason === undefined ? {} : { blockedReason }),
  }
}

function mapAttempt(row: Record<string, unknown>): ResearchAttemptRow {
  const pid = numberOrUndefined(row['pid'])
  const endedAt = stringOrUndefined(row['ended_at'])
  const exitCode = numberOrUndefined(row['exit_code'])
  const message = stringOrUndefined(row['message'])
  const authorizationId = stringOrUndefined(row['authorization_id'])
  const processIdentity = parseJson<ResearchProcessIdentity | null>(row['process_identity_json'], null)
  return {
    id: String(row['id']),
    batchId: String(row['batch_id']),
    action: String(row['action']) as ResearchActionName,
    attemptNo: Number(row['attempt_no']),
    status: String(row['status']) as ResearchAttemptRow['status'],
    ...(pid === undefined ? {} : { pid }),
    startedAt: String(row['started_at']),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(message === undefined ? {} : { message }),
    evidencePaths: parseJson<string[]>(row['evidence_json'], []),
    evidenceChecksums: parseJson<Record<string, string>>(row['evidence_checksums_json'], {}),
    ...(processIdentity === null ? {} : { processIdentity }),
    ...(authorizationId === undefined ? {} : { authorizationId }),
  }
}

function mapAuthorization(row: Record<string, unknown>): ResearchAuthorizationRow {
  const consumedAt = stringOrUndefined(row['consumed_at'])
  const consumedByAttemptId = stringOrUndefined(row['consumed_by_attempt_id'])
  return {
    id: String(row['id']),
    batchId: String(row['batch_id']),
    action: String(row['action']) as ResearchActionName,
    resources: parseJson<string[]>(row['resources_json'], []),
    grantedAt: String(row['granted_at']),
    ...(consumedAt === undefined ? {} : { consumedAt }),
    ...(consumedByAttemptId === undefined ? {} : { consumedByAttemptId }),
  }
}

function mapReport(row: Record<string, unknown>): ResearchReportRow {
  const summaryNote = stringOrUndefined(row['summary_note'])
  return {
    id: String(row['id']),
    batchId: String(row['batch_id']),
    kind: String(row['kind']) as 'batch' | 'anomaly',
    createdAt: String(row['created_at']),
    path: String(row['path']),
    sha256: String(row['sha256']),
    summaryStatus: String(row['summary_status']) as ResearchReportRow['summaryStatus'],
    ...(summaryNote === undefined ? {} : { summaryNote }),
  }
}

/** SQLite ledger owning only tables whose names start with research_. */
export class ResearchLedger {
  readonly db: DatabaseSync
  private inTransaction = false
  private closed = false

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.migrate()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  /** Run fn in one immediate transaction; a nested call joins the outer one. */
  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.inTransaction = true
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* keep the original failure */ }
      throw error
    } finally {
      this.inTransaction = false
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS research_config (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS research_project (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root TEXT NOT NULL,
        root_key TEXT NOT NULL UNIQUE,
        simulated INTEGER NOT NULL,
        interpreter_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS research_batch (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        state TEXT NOT NULL,
        model TEXT NOT NULL,
        revision TEXT NOT NULL,
        dtype TEXT NOT NULL,
        tag TEXT NOT NULL,
        split TEXT NOT NULL,
        seed INTEGER,
        plan_file TEXT NOT NULL,
        plan_sha256 TEXT NOT NULL,
        data_sha256 TEXT NOT NULL,
        manifest_path TEXT NOT NULL,
        implementation_json TEXT NOT NULL,
        run_dir TEXT NOT NULL,
        derived_json TEXT NOT NULL,
        expected_items INTEGER NOT NULL,
        expected_rows INTEGER NOT NULL,
        verified_items INTEGER NOT NULL DEFAULT 0,
        verified_rows INTEGER NOT NULL DEFAULT 0,
        anomalies INTEGER NOT NULL DEFAULT 0,
        blocked_reason TEXT,
        program_completion TEXT NOT NULL DEFAULT 'pending',
        last_reminder_at TEXT,
        last_scan_at TEXT
      );
      CREATE INDEX IF NOT EXISTS research_batch_state ON research_batch(state, updated_at);
      CREATE INDEX IF NOT EXISTS research_batch_run_dir ON research_batch(run_dir);
      CREATE TABLE IF NOT EXISTS research_subtask (
        batch_id TEXT NOT NULL,
        name TEXT NOT NULL,
        action TEXT NOT NULL,
        verification TEXT NOT NULL,
        verified_items INTEGER NOT NULL DEFAULT 0,
        verified_rows INTEGER NOT NULL DEFAULT 0,
        missing_items_json TEXT NOT NULL DEFAULT '[]',
        anomalies_json TEXT NOT NULL DEFAULT '[]',
        evidence_json TEXT NOT NULL DEFAULT '[]',
        last_progress_at TEXT,
        blocked_reason TEXT,
        PRIMARY KEY (batch_id, name)
      );
      CREATE TABLE IF NOT EXISTS research_attempt (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        action TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        status TEXT NOT NULL,
        pid INTEGER,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        exit_code INTEGER,
        message TEXT,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        evidence_checksums_json TEXT NOT NULL DEFAULT '{}',
        process_identity_json TEXT,
        authorization_id TEXT,
        UNIQUE (batch_id, attempt_no)
      );
      CREATE INDEX IF NOT EXISTS research_attempt_batch ON research_attempt(batch_id, attempt_no);
      CREATE INDEX IF NOT EXISTS research_attempt_status ON research_attempt(status);
      CREATE TABLE IF NOT EXISTS research_authorization (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resources_json TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        consumed_at TEXT,
        consumed_by_attempt_id TEXT
      );
      CREATE INDEX IF NOT EXISTS research_auth_batch ON research_authorization(batch_id, action);
      CREATE TABLE IF NOT EXISTS research_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS research_event_batch ON research_event(batch_id, id);
      CREATE TABLE IF NOT EXISTS research_check (
        batch_id TEXT NOT NULL,
        id TEXT NOT NULL,
        label TEXT NOT NULL,
        scope TEXT NOT NULL,
        ok INTEGER NOT NULL,
        evidence_json TEXT NOT NULL,
        note TEXT,
        PRIMARY KEY (batch_id, id)
      );
      CREATE TABLE IF NOT EXISTS research_report (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        summary_status TEXT NOT NULL DEFAULT 'disabled',
        summary_note TEXT
      );
      CREATE INDEX IF NOT EXISTS research_report_batch ON research_report(batch_id, id);
      CREATE TABLE IF NOT EXISTS research_archive (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT NOT NULL,
        at TEXT NOT NULL,
        archive_dir TEXT NOT NULL,
        manifest_path TEXT NOT NULL,
        file_count INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS research_archive_batch ON research_archive(batch_id, id);
    `)
    this.db.prepare('INSERT OR IGNORE INTO research_config(key, value_json) VALUES (?, ?)')
      .run('schema_version', JSON.stringify(RESEARCH_SCHEMA_VERSION))
    // Existing research DBs from an earlier build predate per-attempt checksums.
    const attemptCols = this.db.prepare('PRAGMA table_info(research_attempt)').all() as { name?: string }[]
    if (!attemptCols.some(col => col.name === 'evidence_checksums_json')) {
      this.db.exec("ALTER TABLE research_attempt ADD COLUMN evidence_checksums_json TEXT NOT NULL DEFAULT '{}'")
    }
    if (!attemptCols.some(col => col.name === 'process_identity_json')) {
      this.db.exec('ALTER TABLE research_attempt ADD COLUMN process_identity_json TEXT')
    }
  }

  config(): ResearchConfig {
    const row = this.db.prepare('SELECT value_json FROM research_config WHERE key = ?').get('config') as { value_json?: string } | undefined
    const value = parseJson<Partial<DbConfig>>(row?.value_json, {})
    return {
      enabled: value.enabled === true,
      summaryEnabled: value.summaryEnabled === true,
    }
  }

  saveConfig(config: DbConfig): void {
    this.db.prepare('INSERT INTO research_config(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run('config', JSON.stringify({ enabled: config.enabled, summaryEnabled: config.summaryEnabled }))
  }

  insertProject(row: ResearchProjectRow): void {
    this.db.prepare('INSERT INTO research_project(id, name, root, root_key, simulated, interpreter_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.name, row.root, row.rootKey, row.simulated ? 1 : 0, row.interpreterPath, row.createdAt)
  }

  getProject(id: string): ResearchProjectRow | undefined {
    const row = this.db.prepare('SELECT * FROM research_project WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapProject(row)
  }

  projectByRoot(rootKey: string): ResearchProjectRow | undefined {
    const row = this.db.prepare('SELECT * FROM research_project WHERE root_key = ?').get(rootKey) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapProject(row)
  }

  listProjects(): readonly ResearchProjectRow[] {
    return (this.db.prepare('SELECT * FROM research_project ORDER BY rowid').all() as Record<string, unknown>[]).map(mapProject)
  }

  insertBatch(row: NewResearchBatch): void {
    this.db.prepare(`
      INSERT INTO research_batch(id, idempotency_key, project_id, title, created_at, updated_at, state, model, revision,
        dtype, tag, split, seed, plan_file, plan_sha256, data_sha256, manifest_path, implementation_json, run_dir,
        derived_json, expected_items, expected_rows, verified_items, verified_rows, anomalies, program_completion)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'pending')
    `).run(row.id, row.idempotencyKey, row.projectId, row.title, row.createdAt, row.updatedAt, row.state, row.model,
      row.revision, row.dtype, row.tag, row.split, row.seed ?? null, row.planFile, row.planSha256, row.dataSha256,
      row.manifestPath, JSON.stringify(row.implementation), row.runDir, JSON.stringify(row.derived), row.expectedItems,
      row.expectedRows)
  }

  getBatch(id: string): ResearchBatchRow | undefined {
    const row = this.db.prepare('SELECT * FROM research_batch WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapBatch(row)
  }

  getBatchByKey(idempotencyKey: string): ResearchBatchRow | undefined {
    const row = this.db.prepare('SELECT * FROM research_batch WHERE idempotency_key = ?').get(idempotencyKey) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapBatch(row)
  }

  listBatches(): readonly ResearchBatchRow[] {
    return (this.db.prepare('SELECT * FROM research_batch ORDER BY updated_at DESC, rowid DESC').all() as Record<string, unknown>[]).map(mapBatch)
  }

  updateBatch(id: string, patch: ResearchBatchPatch): void {
    const sets: string[] = []
    const values: (string | number | null)[] = []
    const add = (column: string, value: string | number | null): void => { sets.push(column + ' = ?'); values.push(value) }
    if (patch.state !== undefined) add('state', patch.state)
    if (patch.updatedAt !== undefined) add('updated_at', patch.updatedAt)
    if (patch.verifiedItems !== undefined) add('verified_items', patch.verifiedItems)
    if (patch.verifiedRows !== undefined) add('verified_rows', patch.verifiedRows)
    if (patch.anomalies !== undefined) add('anomalies', patch.anomalies)
    if (patch.blockedReason !== undefined) add('blocked_reason', patch.blockedReason)
    if (patch.programCompletion !== undefined) add('program_completion', patch.programCompletion)
    if (patch.lastReminderAt !== undefined) add('last_reminder_at', patch.lastReminderAt)
    if (patch.lastScanAt !== undefined) add('last_scan_at', patch.lastScanAt)
    if (patch.title !== undefined) add('title', patch.title)
    if (sets.length === 0) return
    values.push(id)
    this.db.prepare('UPDATE research_batch SET ' + sets.join(', ') + ' WHERE id = ?').run(...values)
  }

  insertSubtask(row: ResearchSubtaskRow): void {
    this.db.prepare(`
      INSERT INTO research_subtask(batch_id, name, action, verification, verified_items, verified_rows, missing_items_json,
        anomalies_json, evidence_json, last_progress_at, blocked_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.batchId, row.name, row.action, row.verification, row.verifiedItems, row.verifiedRows,
      JSON.stringify(row.missingItems), JSON.stringify(row.anomalies), JSON.stringify(row.evidencePaths),
      row.lastProgressAt ?? null, row.blockedReason ?? null)
  }

  getSubtasks(batchId: string): readonly ResearchSubtaskRow[] {
    return (this.db.prepare('SELECT * FROM research_subtask WHERE batch_id = ?').all(batchId) as Record<string, unknown>[]).map(mapSubtask)
  }

  getSubtask(batchId: string, name: string): ResearchSubtaskRow | undefined {
    const row = this.db.prepare('SELECT * FROM research_subtask WHERE batch_id = ? AND name = ?').get(batchId, name) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapSubtask(row)
  }

  updateSubtask(batchId: string, name: string, patch: ResearchSubtaskPatch): void {
    const sets: string[] = []
    const values: (string | number | null)[] = []
    const add = (column: string, value: string | number | null): void => { sets.push(column + ' = ?'); values.push(value) }
    if (patch.verification !== undefined) add('verification', patch.verification)
    if (patch.verifiedItems !== undefined) add('verified_items', patch.verifiedItems)
    if (patch.verifiedRows !== undefined) add('verified_rows', patch.verifiedRows)
    if (patch.missingItems !== undefined) add('missing_items_json', JSON.stringify(patch.missingItems))
    if (patch.anomalies !== undefined) add('anomalies_json', JSON.stringify(patch.anomalies))
    if (patch.evidencePaths !== undefined) add('evidence_json', JSON.stringify(patch.evidencePaths))
    if (patch.lastProgressAt !== undefined) add('last_progress_at', patch.lastProgressAt)
    if (patch.blockedReason !== undefined) add('blocked_reason', patch.blockedReason)
    if (sets.length === 0) return
    values.push(batchId, name)
    this.db.prepare('UPDATE research_subtask SET ' + sets.join(', ') + ' WHERE batch_id = ? AND name = ?').run(...values)
  }

  insertAttempt(row: NewResearchAttempt): void {
    this.db.prepare(`
      INSERT INTO research_attempt(id, batch_id, action, attempt_no, status, pid, started_at, evidence_json, evidence_checksums_json, process_identity_json, authorization_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.batchId, row.action, row.attemptNo, row.status, row.pid ?? null, row.startedAt,
      JSON.stringify(row.evidencePaths ?? []), JSON.stringify(row.evidenceChecksums ?? {}), row.processIdentity === undefined ? null : JSON.stringify(row.processIdentity), row.authorizationId ?? null)
  }

  getAttempt(id: string): ResearchAttemptRow | undefined {
    const row = this.db.prepare('SELECT * FROM research_attempt WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapAttempt(row)
  }

  listAttempts(batchId: string): readonly ResearchAttemptRow[] {
    return (this.db.prepare('SELECT * FROM research_attempt WHERE batch_id = ? ORDER BY attempt_no').all(batchId) as Record<string, unknown>[]).map(mapAttempt)
  }

  listAttemptsByStatus(status: ResearchAttemptRow['status']): readonly ResearchAttemptRow[] {
    return (this.db.prepare('SELECT * FROM research_attempt WHERE status = ? ORDER BY started_at').all(status) as Record<string, unknown>[]).map(mapAttempt)
  }

  listActiveAttempts(): readonly ResearchAttemptRow[] {
    return (this.db.prepare("SELECT * FROM research_attempt WHERE status = 'running' ORDER BY started_at, attempt_no").all() as Record<string, unknown>[]).map(mapAttempt)
  }

  maxAttemptNo(batchId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(attempt_no), 0) AS n FROM research_attempt WHERE batch_id = ?').get(batchId) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }

  updateAttempt(id: string, patch: ResearchAttemptPatch): void {
    const sets: string[] = []
    const values: (string | number | null)[] = []
    const add = (column: string, value: string | number | null): void => { sets.push(column + ' = ?'); values.push(value) }
    if (patch.status !== undefined) add('status', patch.status)
    if (patch.pid !== undefined) add('pid', patch.pid)
    if (patch.endedAt !== undefined) add('ended_at', patch.endedAt)
    if (patch.exitCode !== undefined) add('exit_code', patch.exitCode)
    if (patch.message !== undefined) add('message', patch.message)
    if (patch.evidencePaths !== undefined) add('evidence_json', JSON.stringify(patch.evidencePaths))
    if (patch.evidenceChecksums !== undefined) add('evidence_checksums_json', JSON.stringify(patch.evidenceChecksums))
    if (patch.processIdentity !== undefined) add('process_identity_json', JSON.stringify(patch.processIdentity))
    if (sets.length === 0) return
    values.push(id)
    this.db.prepare('UPDATE research_attempt SET ' + sets.join(', ') + ' WHERE id = ?').run(...values)
  }

  insertAuthorization(row: ResearchAuthorizationRow): void {
    this.db.prepare('INSERT INTO research_authorization(id, batch_id, action, resources_json, granted_at) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, row.batchId, row.action, JSON.stringify(row.resources), row.grantedAt)
  }

  listAuthorizations(batchId: string): readonly ResearchAuthorizationRow[] {
    return (this.db.prepare('SELECT * FROM research_authorization WHERE batch_id = ? ORDER BY rowid').all(batchId) as Record<string, unknown>[]).map(mapAuthorization)
  }

  unusedAuthorizations(batchId: string): readonly ResearchAuthorizationRow[] {
    return (this.db.prepare('SELECT * FROM research_authorization WHERE batch_id = ? AND consumed_at IS NULL ORDER BY rowid').all(batchId) as Record<string, unknown>[]).map(mapAuthorization)
  }

  consumeAuthorization(id: string, attemptId: string, at: string): void {
    this.db.prepare('UPDATE research_authorization SET consumed_at = ?, consumed_by_attempt_id = ? WHERE id = ? AND consumed_at IS NULL')
      .run(at, attemptId, id)
  }

  appendEvent(batchId: string | null, at: string, kind: string, detail: string): void {
    this.db.prepare('INSERT INTO research_event(batch_id, at, kind, detail) VALUES (?, ?, ?, ?)').run(batchId, at, kind, detail)
  }

  listEvents(batchId: string): readonly ResearchEventRow[] {
    return (this.db.prepare('SELECT at, kind, detail FROM research_event WHERE batch_id = ? ORDER BY id').all(batchId) as Record<string, unknown>[])
      .map(row => ({ at: String(row['at']), kind: String(row['kind']), detail: String(row['detail']) }))
  }

  listChecks(batchId: string): readonly ResearchCheck[] {
    const rows = this.db.prepare('SELECT * FROM research_check WHERE batch_id = ? ORDER BY id').all(batchId) as Record<string, unknown>[]
    const priority: Readonly<Record<string, number>> = { 'PC-01': 1, 'PC-02': 2, 'PC-03': 3, 'PC-04': 4, 'PC-05': 5, 'PC-06': 6, 'PC-07': 7, 'PC-08': 8, 'PC-09': 9 }
    return rows.map(row => {
      const note = stringOrUndefined(row['note'])
      return {
        id: String(row['id']),
        label: String(row['label']),
        scope: 'program_completion' as const,
        ok: Number(row['ok']) === 1,
        evidence: parseJson<string[]>(row['evidence_json'], []),
        ...(note === undefined ? {} : { note }),
      }
    }).sort((a, b) => (priority[a.id] ?? 999) - (priority[b.id] ?? 999) || a.id.localeCompare(b.id))
  }

  replaceChecks(batchId: string, checks: readonly ResearchCheck[]): void {
    this.db.prepare('DELETE FROM research_check WHERE batch_id = ?').run(batchId)
    const insert = this.db.prepare('INSERT INTO research_check(batch_id, id, label, scope, ok, evidence_json, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const check of checks) {
      insert.run(batchId, check.id, check.label, check.scope, check.ok ? 1 : 0, JSON.stringify(check.evidence), check.note ?? null)
    }
  }

  insertReport(row: NewResearchReport): void {
    this.db.prepare('INSERT INTO research_report(id, batch_id, kind, created_at, path, sha256, summary_status, summary_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.batchId, row.kind, row.createdAt, row.path, row.sha256, row.summaryStatus, row.summaryNote ?? null)
  }

  listReports(batchId: string): readonly ResearchReportRow[] {
    return (this.db.prepare('SELECT * FROM research_report WHERE batch_id = ? ORDER BY rowid').all(batchId) as Record<string, unknown>[]).map(mapReport)
  }

  insertArchive(batchId: string, at: string, archiveDir: string, manifestPath: string, fileCount: number): void {
    this.db.prepare('INSERT INTO research_archive(batch_id, at, archive_dir, manifest_path, file_count) VALUES (?, ?, ?, ?, ?)')
      .run(batchId, at, archiveDir, manifestPath, fileCount)
  }

  /** Tables owned by this module (also used by a read-only self check). */
  researchTables(): readonly string[] {
    return (this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'research_%' ORDER BY name").all() as { name: string }[])
      .map(row => row.name)
  }
}
