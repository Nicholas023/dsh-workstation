/**
 * Durable Part 3.5 ledger: p35_* tables in the existing
 * <dataDir>/workstation.sqlite. Existing research_* tables are never rewritten;
 * the shared research_config row is read and updated only through the same
 * key=config JSON so the research switch stays a single source of truth.
 *
 * SQLite runs in WAL mode with a busy timeout. Writes are narrow state
 * updates and append-only audit rows.
 *
 * @module dsh-workstation/host/research-part35-ledger
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type {
  ResearchCheck, ResearchConfig, ResearchProcessIdentity, ResearchTaskState, ResearchVerificationState,
} from '../shared/research.ts'
import type {
  ResearchCriteriaSummary, ResearchExternalRun, ResearchIntegrity, ResearchManualReview, ResearchModelAsset,
  ResearchOrigin, ResearchPart35Anomaly, ResearchPart35SubtaskName, ResearchProjectProfile, ResearchScientific,
} from '../shared/research-part35.ts'
import type { P35Derived } from './research-part35-adapter.ts'

export interface P35ProjectRow {
  readonly id: string
  readonly profile: ResearchProjectProfile
  readonly createdAt: string
  readonly updatedAt: string
}

export interface P35BatchRow {
  readonly id: string
  readonly projectId: string
  readonly idempotencyKey: string
  readonly title: string
  readonly state: ResearchTaskState
  readonly origin: ResearchOrigin
  readonly integrity: ResearchIntegrity
  readonly scientific: ResearchScientific
  readonly manualReview: ResearchManualReview
  readonly model: string
  readonly revision: string
  readonly dtype: string
  readonly attention: string
  readonly tag: string
  readonly split: string
  readonly seed?: number
  readonly planPath: string
  readonly frozenPath: string
  readonly manifestPath: string
  readonly schemePath?: string
  readonly reportPath?: string
  readonly planSha256: string
  readonly frozenSha256: string
  readonly schemeSha256: string
  readonly dataSha256: string
  readonly weightsSha256?: string
  readonly implementation: Readonly<Record<string, string>>
  readonly runDir: string
  readonly derived: P35Derived
  readonly expectedItems: number
  readonly expectedRows: number
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly anomalies: number
  readonly anomalyList: readonly ResearchPart35Anomaly[]
  readonly blockedReason?: string
  readonly programCompletion: 'pending' | 'pass' | 'fail'
  readonly criteria?: ResearchCriteriaSummary
  readonly externalRun?: ResearchExternalRun
  readonly lastArtifactAt?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastReminderAt?: string
  readonly lastScanAt?: string
}

export interface P35SubtaskRow {
  readonly batchId: string
  readonly name: ResearchPart35SubtaskName
  readonly verification: ResearchVerificationState
  readonly expectedItems: number
  readonly expectedRows: number
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly missingItems: readonly string[]
  readonly anomalies: readonly ResearchPart35Anomaly[]
  readonly evidencePaths: readonly string[]
  readonly lastProgressAt?: string
  readonly blockedReason?: string
}

export interface P35AttemptRow {
  readonly id: string
  readonly batchId: string
  readonly action: 'test'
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

export interface P35AuthorizationRow {
  readonly id: string
  readonly batchId: string
  readonly action: 'test'
  readonly resources: readonly string[]
  readonly grantedAt: string
  readonly consumedAt?: string
  readonly consumedByAttemptId?: string
  readonly planSha256?: string
  readonly scriptSha256?: string
  readonly outputDir?: string
}

export interface P35EventRow {
  readonly at: string
  readonly kind: string
  readonly detail: string
}

export interface P35ReportRow {
  readonly id: string
  readonly batchId: string
  readonly kind: 'batch' | 'anomaly'
  readonly createdAt: string
  readonly path: string
  readonly sha256: string
}

export interface P35BatchPatch {
  readonly state?: ResearchTaskState
  readonly integrity?: ResearchIntegrity
  readonly scientific?: ResearchScientific
  readonly manualReview?: ResearchManualReview
  readonly verifiedItems?: number
  readonly verifiedRows?: number
  readonly anomalies?: number
  readonly anomalyList?: readonly ResearchPart35Anomaly[]
  readonly blockedReason?: string | null
  readonly programCompletion?: 'pending' | 'pass' | 'fail'
  readonly criteria?: ResearchCriteriaSummary | null
  readonly externalRun?: ResearchExternalRun | null
  readonly lastArtifactAt?: string | null
  readonly lastReminderAt?: string | null
  readonly lastScanAt?: string | null
  readonly updatedAt?: string
  readonly title?: string
}

export interface P35SubtaskPatch {
  readonly verification?: ResearchVerificationState
  readonly verifiedItems?: number
  readonly verifiedRows?: number
  readonly missingItems?: readonly string[]
  readonly anomalies?: readonly ResearchPart35Anomaly[]
  readonly evidencePaths?: readonly string[]
  readonly lastProgressAt?: string | null
  readonly blockedReason?: string | null
}

export interface P35AttemptPatch {
  readonly status?: P35AttemptRow['status']
  readonly pid?: number | null
  readonly endedAt?: string | null
  readonly exitCode?: number | null
  readonly message?: string | null
  readonly evidencePaths?: readonly string[]
  readonly evidenceChecksums?: Readonly<Record<string, string>>
  readonly processIdentity?: ResearchProcessIdentity
}

export interface NewP35Batch {
  readonly id: string
  readonly projectId: string
  readonly idempotencyKey: string
  readonly title: string
  readonly state: ResearchTaskState
  readonly origin: ResearchOrigin
  readonly integrity: ResearchIntegrity
  readonly scientific: ResearchScientific
  readonly manualReview: ResearchManualReview
  readonly model: string
  readonly revision: string
  readonly dtype: string
  readonly attention: string
  readonly tag: string
  readonly split: string
  readonly seed?: number
  readonly planPath: string
  readonly frozenPath: string
  readonly manifestPath: string
  readonly schemePath?: string
  readonly reportPath?: string
  readonly planSha256: string
  readonly frozenSha256: string
  readonly schemeSha256: string
  readonly dataSha256: string
  readonly weightsSha256?: string
  readonly implementation: Readonly<Record<string, string>>
  readonly runDir: string
  readonly derived: P35Derived
  readonly expectedItems: number
  readonly expectedRows: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface NewP35Attempt {
  readonly id: string
  readonly batchId: string
  readonly action: 'test'
  readonly attemptNo: number
  readonly status: P35AttemptRow['status']
  readonly pid?: number
  readonly startedAt: string
  readonly evidencePaths?: readonly string[]
  readonly evidenceChecksums?: Readonly<Record<string, string>>
  readonly processIdentity?: ResearchProcessIdentity
  readonly authorizationId?: string
}

export interface NewP35Report {
  readonly id: string
  readonly batchId: string
  readonly kind: 'batch' | 'anomaly'
  readonly createdAt: string
  readonly path: string
  readonly sha256: string
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

function optionalJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    const value = JSON.parse(raw) as T | null
    return value === null ? undefined : value
  } catch { return undefined }
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function mapProject(row: Record<string, unknown>): P35ProjectRow {
  return {
    id: String(row['id']),
    profile: parseJson<ResearchProjectProfile>(row['profile_json'], {} as ResearchProjectProfile),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  }
}

function mapBatch(row: Record<string, unknown>): P35BatchRow {
  const seed = numberOrUndefined(row['seed'])
  const schemePath = stringOrUndefined(row['scheme_path'])
  const reportPath = stringOrUndefined(row['report_path'])
  const weightsSha256 = stringOrUndefined(row['weights_sha256'])
  const blockedReason = stringOrUndefined(row['blocked_reason'])
  const lastArtifactAt = stringOrUndefined(row['last_artifact_at'])
  const lastReminderAt = stringOrUndefined(row['last_reminder_at'])
  const lastScanAt = stringOrUndefined(row['last_scan_at'])
  const criteria = optionalJson<ResearchCriteriaSummary>(row['criteria_json'])
  const externalRun = optionalJson<ResearchExternalRun>(row['external_run_json'])
  return {
    id: String(row['id']),
    projectId: String(row['project_id']),
    idempotencyKey: String(row['idempotency_key']),
    title: String(row['title']),
    state: String(row['state']) as ResearchTaskState,
    origin: String(row['origin']) as ResearchOrigin,
    integrity: String(row['integrity']) as ResearchIntegrity,
    scientific: String(row['scientific']) as ResearchScientific,
    manualReview: String(row['manual_review']) as ResearchManualReview,
    model: String(row['model']),
    revision: String(row['revision']),
    dtype: String(row['dtype']),
    attention: String(row['attention']),
    tag: String(row['tag']),
    split: String(row['split']),
    ...(seed === undefined ? {} : { seed }),
    planPath: String(row['plan_path']),
    frozenPath: String(row['frozen_path']),
    manifestPath: String(row['manifest_path']),
    ...(schemePath === undefined ? {} : { schemePath }),
    ...(reportPath === undefined ? {} : { reportPath }),
    planSha256: String(row['plan_sha256']),
    frozenSha256: String(row['frozen_sha256']),
    schemeSha256: String(row['scheme_sha256']),
    dataSha256: String(row['data_sha256']),
    ...(weightsSha256 === undefined ? {} : { weightsSha256 }),
    implementation: parseJson<Record<string, string>>(row['implementation_json'], {}),
    runDir: String(row['run_dir']),
    derived: parseJson<P35Derived>(row['derived_json'], {} as P35Derived),
    expectedItems: Number(row['expected_items']),
    expectedRows: Number(row['expected_rows']),
    verifiedItems: Number(row['verified_items']),
    verifiedRows: Number(row['verified_rows']),
    anomalies: Number(row['anomalies']),
    anomalyList: parseJson<ResearchPart35Anomaly[]>(row['anomalies_json'], []),
    ...(blockedReason === undefined ? {} : { blockedReason }),
    programCompletion: String(row['program_completion']) as 'pending' | 'pass' | 'fail',
    ...(criteria === undefined ? {} : { criteria }),
    ...(externalRun === undefined ? {} : { externalRun }),
    ...(lastArtifactAt === undefined ? {} : { lastArtifactAt }),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    ...(lastReminderAt === undefined ? {} : { lastReminderAt }),
    ...(lastScanAt === undefined ? {} : { lastScanAt }),
  }
}

function mapSubtask(row: Record<string, unknown>): P35SubtaskRow {
  const lastProgressAt = stringOrUndefined(row['last_progress_at'])
  const blockedReason = stringOrUndefined(row['blocked_reason'])
  return {
    batchId: String(row['batch_id']),
    name: String(row['name']) as ResearchPart35SubtaskName,
    verification: String(row['verification']) as ResearchVerificationState,
    expectedItems: Number(row['expected_items']),
    expectedRows: Number(row['expected_rows']),
    verifiedItems: Number(row['verified_items']),
    verifiedRows: Number(row['verified_rows']),
    missingItems: parseJson<string[]>(row['missing_items_json'], []),
    anomalies: parseJson<ResearchPart35Anomaly[]>(row['anomalies_json'], []),
    evidencePaths: parseJson<string[]>(row['evidence_json'], []),
    ...(lastProgressAt === undefined ? {} : { lastProgressAt }),
    ...(blockedReason === undefined ? {} : { blockedReason }),
  }
}

function mapAttempt(row: Record<string, unknown>): P35AttemptRow {
  const pid = numberOrUndefined(row['pid'])
  const endedAt = stringOrUndefined(row['ended_at'])
  const exitCode = numberOrUndefined(row['exit_code'])
  const message = stringOrUndefined(row['message'])
  const authorizationId = stringOrUndefined(row['authorization_id'])
  const processIdentity = optionalJson<ResearchProcessIdentity>(row['process_identity_json'])
  return {
    id: String(row['id']),
    batchId: String(row['batch_id']),
    action: String(row['action']) as 'test',
    attemptNo: Number(row['attempt_no']),
    status: String(row['status']) as P35AttemptRow['status'],
    ...(pid === undefined ? {} : { pid }),
    startedAt: String(row['started_at']),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(message === undefined ? {} : { message }),
    evidencePaths: parseJson<string[]>(row['evidence_json'], []),
    evidenceChecksums: parseJson<Record<string, string>>(row['evidence_checksums_json'], {}),
    ...(processIdentity === undefined ? {} : { processIdentity }),
    ...(authorizationId === undefined ? {} : { authorizationId }),
  }
}

function mapAuthorization(row: Record<string, unknown>): P35AuthorizationRow {
  const consumedAt = stringOrUndefined(row['consumed_at'])
  const consumedByAttemptId = stringOrUndefined(row['consumed_by_attempt_id'])
  const planSha256 = stringOrUndefined(row['plan_sha256'])
  const scriptSha256 = stringOrUndefined(row['script_sha256'])
  const outputDir = stringOrUndefined(row['output_dir'])
  return {
    id: String(row['id']),
    batchId: String(row['batch_id']),
    action: String(row['action']) as 'test',
    resources: parseJson<string[]>(row['resources_json'], []),
    grantedAt: String(row['granted_at']),
    ...(consumedAt === undefined ? {} : { consumedAt }),
    ...(consumedByAttemptId === undefined ? {} : { consumedByAttemptId }),
    ...(planSha256 === undefined ? {} : { planSha256 }),
    ...(scriptSha256 === undefined ? {} : { scriptSha256 }),
    ...(outputDir === undefined ? {} : { outputDir }),
  }
}

function mapReport(row: Record<string, unknown>): P35ReportRow {
  return {
    id: String(row['id']),
    batchId: String(row['batch_id']),
    kind: String(row['kind']) as 'batch' | 'anomaly',
    createdAt: String(row['created_at']),
    path: String(row['path']),
    sha256: String(row['sha256']),
  }
}

function mapModel(row: Record<string, unknown>): ResearchModelAsset {
  const licensePath = stringOrUndefined(row['license_path'])
  const note = stringOrUndefined(row['note'])
  return {
    modelId: String(row['model_id']),
    revision: String(row['revision']),
    weightsSha256: String(row['weights_sha256']),
    sizeBytes: Number(row['size_bytes']),
    path: String(row['path']),
    ...(licensePath === undefined ? {} : { licensePath }),
    readOnly: Number(row['read_only']) === 1,
    ...(note === undefined ? {} : { note }),
  }
}

/** SQLite ledger owning only tables whose names start with p35_ (plus the shared research_config row). */
export class ResearchPart35Ledger {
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
      CREATE TABLE IF NOT EXISTS p35_project (
        id TEXT PRIMARY KEY,
        profile_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS p35_batch (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        origin TEXT NOT NULL,
        integrity TEXT NOT NULL,
        scientific TEXT NOT NULL,
        manual_review TEXT NOT NULL,
        model TEXT NOT NULL,
        revision TEXT NOT NULL,
        dtype TEXT NOT NULL,
        attention TEXT NOT NULL,
        tag TEXT NOT NULL,
        split TEXT NOT NULL,
        seed INTEGER,
        plan_path TEXT NOT NULL,
        frozen_path TEXT NOT NULL,
        manifest_path TEXT NOT NULL,
        scheme_path TEXT,
        report_path TEXT,
        plan_sha256 TEXT NOT NULL,
        frozen_sha256 TEXT NOT NULL,
        scheme_sha256 TEXT NOT NULL,
        data_sha256 TEXT NOT NULL,
        weights_sha256 TEXT,
        implementation_json TEXT NOT NULL,
        run_dir TEXT NOT NULL,
        derived_json TEXT NOT NULL,
        expected_items INTEGER NOT NULL,
        expected_rows INTEGER NOT NULL,
        verified_items INTEGER NOT NULL DEFAULT 0,
        verified_rows INTEGER NOT NULL DEFAULT 0,
        anomalies INTEGER NOT NULL DEFAULT 0,
        anomalies_json TEXT NOT NULL DEFAULT '[]',
        blocked_reason TEXT,
        program_completion TEXT NOT NULL DEFAULT 'pending',
        criteria_json TEXT,
        external_run_json TEXT,
        last_artifact_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_reminder_at TEXT,
        last_scan_at TEXT
      );
      CREATE INDEX IF NOT EXISTS p35_batch_project ON p35_batch(project_id, updated_at);
      CREATE INDEX IF NOT EXISTS p35_batch_run_dir ON p35_batch(run_dir);
      CREATE INDEX IF NOT EXISTS p35_batch_state ON p35_batch(state, updated_at);
      CREATE TABLE IF NOT EXISTS p35_subtask (
        batch_id TEXT NOT NULL,
        name TEXT NOT NULL,
        verification TEXT NOT NULL,
        expected_items INTEGER NOT NULL,
        expected_rows INTEGER NOT NULL,
        verified_items INTEGER NOT NULL DEFAULT 0,
        verified_rows INTEGER NOT NULL DEFAULT 0,
        missing_items_json TEXT NOT NULL DEFAULT '[]',
        anomalies_json TEXT NOT NULL DEFAULT '[]',
        evidence_json TEXT NOT NULL DEFAULT '[]',
        last_progress_at TEXT,
        blocked_reason TEXT,
        PRIMARY KEY (batch_id, name)
      );
      CREATE TABLE IF NOT EXISTS p35_attempt (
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
      CREATE INDEX IF NOT EXISTS p35_attempt_batch ON p35_attempt(batch_id, attempt_no);
      CREATE INDEX IF NOT EXISTS p35_attempt_status ON p35_attempt(status);
      CREATE TABLE IF NOT EXISTS p35_authorization (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resources_json TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        consumed_at TEXT,
        consumed_by_attempt_id TEXT,
        plan_sha256 TEXT,
        script_sha256 TEXT,
        output_dir TEXT
      );
      CREATE INDEX IF NOT EXISTS p35_auth_batch ON p35_authorization(batch_id, action);
      CREATE TABLE IF NOT EXISTS p35_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS p35_event_batch ON p35_event(batch_id, id);
      CREATE TABLE IF NOT EXISTS p35_check (
        batch_id TEXT NOT NULL,
        id TEXT NOT NULL,
        label TEXT NOT NULL,
        scope TEXT NOT NULL,
        ok INTEGER NOT NULL,
        evidence_json TEXT NOT NULL,
        note TEXT,
        PRIMARY KEY (batch_id, id)
      );
      CREATE TABLE IF NOT EXISTS p35_report (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS p35_report_batch ON p35_report(batch_id, id);
      CREATE TABLE IF NOT EXISTS p35_archive (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT NOT NULL,
        at TEXT NOT NULL,
        archive_dir TEXT NOT NULL,
        manifest_path TEXT NOT NULL,
        file_count INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS p35_archive_batch ON p35_archive(batch_id, id);
      CREATE TABLE IF NOT EXISTS p35_model (
        model_id TEXT NOT NULL,
        revision TEXT NOT NULL,
        weights_sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        path TEXT NOT NULL,
        license_path TEXT,
        read_only INTEGER NOT NULL,
        note TEXT,
        PRIMARY KEY (model_id, revision)
      );
    `)
  }

  /** Shared switch: read the same research_config row the ResearchService uses. */
  config(): ResearchConfig {
    const row = this.db.prepare('SELECT value_json FROM research_config WHERE key = ?').get('config') as { value_json?: string } | undefined
    const value = parseJson<Partial<ResearchConfig>>(row?.value_json, {})
    return { enabled: value.enabled === true, summaryEnabled: value.summaryEnabled === true }
  }

  /** Read-modify-write the shared config JSON; only the provided fields change. */
  saveConfig(patch: { enabled?: boolean; summaryEnabled?: boolean }): ResearchConfig {
    const row = this.db.prepare('SELECT value_json FROM research_config WHERE key = ?').get('config') as { value_json?: string } | undefined
    const current = parseJson<Record<string, unknown>>(row?.value_json, {})
    const next: Record<string, unknown> = { ...current }
    if (patch.enabled !== undefined) next['enabled'] = patch.enabled
    if (patch.summaryEnabled !== undefined) next['summaryEnabled'] = patch.summaryEnabled
    this.db.prepare('INSERT INTO research_config(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run('config', JSON.stringify(next))
    return this.config()
  }

  upsertProject(profile: ResearchProjectProfile, at: string): void {
    this.db.prepare(`
      INSERT INTO p35_project(id, profile_json, created_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET profile_json = excluded.profile_json, updated_at = excluded.updated_at
    `).run(profile.id, JSON.stringify(profile), profile.createdAt, at)
  }

  getProject(id: string): P35ProjectRow | undefined {
    const row = this.db.prepare('SELECT * FROM p35_project WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapProject(row)
  }

  listProjects(): readonly P35ProjectRow[] {
    return (this.db.prepare('SELECT * FROM p35_project ORDER BY rowid').all() as Record<string, unknown>[]).map(mapProject)
  }

  insertBatch(row: NewP35Batch): void {
    this.db.prepare(`
      INSERT INTO p35_batch(id, project_id, idempotency_key, title, state, origin, integrity, scientific, manual_review,
        model, revision, dtype, attention, tag, split, seed, plan_path, frozen_path, manifest_path, scheme_path, report_path,
        plan_sha256, frozen_sha256, scheme_sha256, data_sha256, weights_sha256, implementation_json, run_dir, derived_json,
        expected_items, expected_rows, verified_items, verified_rows, anomalies, anomalies_json, program_completion,
        created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, '[]', 'pending', ?, ?)
    `).run(row.id, row.projectId, row.idempotencyKey, row.title, row.state, row.origin, row.integrity, row.scientific,
      row.manualReview, row.model, row.revision, row.dtype, row.attention, row.tag, row.split, row.seed ?? null,
      row.planPath, row.frozenPath, row.manifestPath, row.schemePath ?? null, row.reportPath ?? null,
      row.planSha256, row.frozenSha256, row.schemeSha256, row.dataSha256, row.weightsSha256 ?? null,
      JSON.stringify(row.implementation), row.runDir, JSON.stringify(row.derived), row.expectedItems, row.expectedRows,
      row.createdAt, row.updatedAt)
  }

  getBatch(id: string): P35BatchRow | undefined {
    const row = this.db.prepare('SELECT * FROM p35_batch WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapBatch(row)
  }

  getBatchByKey(idempotencyKey: string): P35BatchRow | undefined {
    const row = this.db.prepare('SELECT * FROM p35_batch WHERE idempotency_key = ?').get(idempotencyKey) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapBatch(row)
  }

  listBatches(): readonly P35BatchRow[] {
    return (this.db.prepare('SELECT * FROM p35_batch ORDER BY updated_at DESC, rowid DESC').all() as Record<string, unknown>[]).map(mapBatch)
  }

  updateBatch(id: string, patch: P35BatchPatch): void {
    const sets: string[] = []
    const values: (string | number | null)[] = []
    const add = (column: string, value: string | number | null): void => { sets.push(column + ' = ?'); values.push(value) }
    if (patch.state !== undefined) add('state', patch.state)
    if (patch.integrity !== undefined) add('integrity', patch.integrity)
    if (patch.scientific !== undefined) add('scientific', patch.scientific)
    if (patch.manualReview !== undefined) add('manual_review', patch.manualReview)
    if (patch.verifiedItems !== undefined) add('verified_items', patch.verifiedItems)
    if (patch.verifiedRows !== undefined) add('verified_rows', patch.verifiedRows)
    if (patch.anomalies !== undefined) add('anomalies', patch.anomalies)
    if (patch.anomalyList !== undefined) add('anomalies_json', JSON.stringify(patch.anomalyList))
    if (patch.blockedReason !== undefined) add('blocked_reason', patch.blockedReason)
    if (patch.programCompletion !== undefined) add('program_completion', patch.programCompletion)
    if (patch.criteria !== undefined) add('criteria_json', patch.criteria === null ? null : JSON.stringify(patch.criteria))
    if (patch.externalRun !== undefined) add('external_run_json', patch.externalRun === null ? null : JSON.stringify(patch.externalRun))
    if (patch.lastArtifactAt !== undefined) add('last_artifact_at', patch.lastArtifactAt)
    if (patch.lastReminderAt !== undefined) add('last_reminder_at', patch.lastReminderAt)
    if (patch.lastScanAt !== undefined) add('last_scan_at', patch.lastScanAt)
    if (patch.updatedAt !== undefined) add('updated_at', patch.updatedAt)
    if (patch.title !== undefined) add('title', patch.title)
    if (sets.length === 0) return
    values.push(id)
    this.db.prepare('UPDATE p35_batch SET ' + sets.join(', ') + ' WHERE id = ?').run(...values)
  }

  upsertSubtask(row: P35SubtaskRow): void {
    this.db.prepare(`
      INSERT INTO p35_subtask(batch_id, name, verification, expected_items, expected_rows, verified_items, verified_rows,
        missing_items_json, anomalies_json, evidence_json, last_progress_at, blocked_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(batch_id, name) DO UPDATE SET
        verification = excluded.verification, expected_items = excluded.expected_items, expected_rows = excluded.expected_rows,
        verified_items = excluded.verified_items, verified_rows = excluded.verified_rows,
        missing_items_json = excluded.missing_items_json, anomalies_json = excluded.anomalies_json,
        evidence_json = excluded.evidence_json, last_progress_at = excluded.last_progress_at,
        blocked_reason = excluded.blocked_reason
    `).run(row.batchId, row.name, row.verification, row.expectedItems, row.expectedRows, row.verifiedItems, row.verifiedRows,
      JSON.stringify(row.missingItems), JSON.stringify(row.anomalies), JSON.stringify(row.evidencePaths),
      row.lastProgressAt ?? null, row.blockedReason ?? null)
  }

  getSubtasks(batchId: string): readonly P35SubtaskRow[] {
    return (this.db.prepare('SELECT * FROM p35_subtask WHERE batch_id = ?').all(batchId) as Record<string, unknown>[]).map(mapSubtask)
  }

  insertAttempt(row: NewP35Attempt): void {
    this.db.prepare(`
      INSERT INTO p35_attempt(id, batch_id, action, attempt_no, status, pid, started_at, evidence_json,
        evidence_checksums_json, process_identity_json, authorization_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.batchId, row.action, row.attemptNo, row.status, row.pid ?? null, row.startedAt,
      JSON.stringify(row.evidencePaths ?? []), JSON.stringify(row.evidenceChecksums ?? {}),
      row.processIdentity === undefined ? null : JSON.stringify(row.processIdentity), row.authorizationId ?? null)
  }

  getAttempt(id: string): P35AttemptRow | undefined {
    const row = this.db.prepare('SELECT * FROM p35_attempt WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row === undefined ? undefined : mapAttempt(row)
  }

  listAttempts(batchId: string): readonly P35AttemptRow[] {
    return (this.db.prepare('SELECT * FROM p35_attempt WHERE batch_id = ? ORDER BY attempt_no').all(batchId) as Record<string, unknown>[]).map(mapAttempt)
  }

  listActiveAttempts(): readonly P35AttemptRow[] {
    return (this.db.prepare("SELECT * FROM p35_attempt WHERE status = 'running' ORDER BY started_at, attempt_no").all() as Record<string, unknown>[]).map(mapAttempt)
  }

  maxAttemptNo(batchId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(attempt_no), 0) AS n FROM p35_attempt WHERE batch_id = ?').get(batchId) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }

  updateAttempt(id: string, patch: P35AttemptPatch): void {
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
    this.db.prepare('UPDATE p35_attempt SET ' + sets.join(', ') + ' WHERE id = ?').run(...values)
  }

  insertAuthorization(row: {
    id: string; batchId: string; action: 'test'; resources: readonly string[]; grantedAt: string;
    planSha256?: string; scriptSha256?: string; outputDir?: string;
  }): void {
    this.db.prepare(`
      INSERT INTO p35_authorization(id, batch_id, action, resources_json, granted_at, plan_sha256, script_sha256, output_dir)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.batchId, row.action, JSON.stringify(row.resources), row.grantedAt,
      row.planSha256 ?? null, row.scriptSha256 ?? null, row.outputDir ?? null)
  }

  listAuthorizations(batchId: string): readonly P35AuthorizationRow[] {
    return (this.db.prepare('SELECT * FROM p35_authorization WHERE batch_id = ? ORDER BY rowid').all(batchId) as Record<string, unknown>[]).map(mapAuthorization)
  }

  unusedAuthorizations(batchId: string): readonly P35AuthorizationRow[] {
    return (this.db.prepare('SELECT * FROM p35_authorization WHERE batch_id = ? AND consumed_at IS NULL ORDER BY rowid').all(batchId) as Record<string, unknown>[]).map(mapAuthorization)
  }

  consumeAuthorization(id: string, attemptId: string, at: string): void {
    this.db.prepare('UPDATE p35_authorization SET consumed_at = ?, consumed_by_attempt_id = ? WHERE id = ? AND consumed_at IS NULL')
      .run(at, attemptId, id)
  }

  appendEvent(batchId: string | null, at: string, kind: string, detail: string): void {
    this.db.prepare('INSERT INTO p35_event(batch_id, at, kind, detail) VALUES (?, ?, ?, ?)').run(batchId, at, kind, detail)
  }

  listEvents(batchId: string): readonly P35EventRow[] {
    return (this.db.prepare('SELECT at, kind, detail FROM p35_event WHERE batch_id = ? ORDER BY id').all(batchId) as Record<string, unknown>[])
      .map(row => ({ at: String(row['at']), kind: String(row['kind']), detail: String(row['detail']) }))
  }

  listChecks(batchId: string): readonly ResearchCheck[] {
    const rows = this.db.prepare('SELECT * FROM p35_check WHERE batch_id = ? ORDER BY id').all(batchId) as Record<string, unknown>[]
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
    })
  }

  replaceChecks(batchId: string, checks: readonly ResearchCheck[]): void {
    this.db.prepare('DELETE FROM p35_check WHERE batch_id = ?').run(batchId)
    const insert = this.db.prepare('INSERT INTO p35_check(batch_id, id, label, scope, ok, evidence_json, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const check of checks) {
      insert.run(batchId, check.id, check.label, check.scope, check.ok ? 1 : 0, JSON.stringify(check.evidence), check.note ?? null)
    }
  }

  insertReport(row: NewP35Report): void {
    this.db.prepare('INSERT INTO p35_report(id, batch_id, kind, created_at, path, sha256) VALUES (?, ?, ?, ?, ?, ?)')
      .run(row.id, row.batchId, row.kind, row.createdAt, row.path, row.sha256)
  }

  listReports(batchId: string): readonly P35ReportRow[] {
    return (this.db.prepare('SELECT * FROM p35_report WHERE batch_id = ? ORDER BY rowid').all(batchId) as Record<string, unknown>[]).map(mapReport)
  }

  insertArchive(batchId: string, at: string, archiveDir: string, manifestPath: string, fileCount: number): void {
    this.db.prepare('INSERT INTO p35_archive(batch_id, at, archive_dir, manifest_path, file_count) VALUES (?, ?, ?, ?, ?)')
      .run(batchId, at, archiveDir, manifestPath, fileCount)
  }

  upsertModel(asset: ResearchModelAsset): void {
    this.db.prepare(`
      INSERT INTO p35_model(model_id, revision, weights_sha256, size_bytes, path, license_path, read_only, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(model_id, revision) DO UPDATE SET
        weights_sha256 = excluded.weights_sha256, size_bytes = excluded.size_bytes, path = excluded.path,
        license_path = excluded.license_path, read_only = excluded.read_only, note = excluded.note
    `).run(asset.modelId, asset.revision, asset.weightsSha256, asset.sizeBytes, asset.path,
      asset.licensePath ?? null, asset.readOnly ? 1 : 0, asset.note ?? null)
  }

  listModels(): readonly ResearchModelAsset[] {
    return (this.db.prepare('SELECT * FROM p35_model ORDER BY rowid').all() as Record<string, unknown>[]).map(mapModel)
  }

  /** Tables owned by this module (used by read-only self checks). */
  part35Tables(): readonly string[] {
    return (this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'p35_%' ORDER BY name").all() as { name: string }[])
      .map(row => row.name)
  }
}
