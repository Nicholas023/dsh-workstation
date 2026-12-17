/**
 * Research mode service: projects, plan import, single-use authorization,
 * Host-only process launch, read-only verification, recovery, reports/archives.
 *
 * The service is deliberately independent from the task ledger and from any
 * agent session. It only spawns the registered interpreter with the fixed
 * script and an enumerated action flag; no request field can inject argv,
 * a working directory, or a shell.
 *
 * @module dsh-workstation/host/research-service
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  ResearchActionName, ResearchAnomaly, ResearchAttemptView, ResearchAuthorizationView, ResearchBatchView, ResearchBoardView,
  ResearchCheck, ResearchConfig, ResearchDetailView, ResearchReportView, ResearchSubtaskName,
  ResearchProcessIdentity, ResearchSubtaskView, ResearchTaskState, ResearchVerificationState,
} from '../shared/research.ts'
import {
  RESEARCH_ACTIONS, RESEARCH_ACTION_LABELS, RESEARCH_STATE_LABELS, RESEARCH_SUBTASKS,
  RESEARCH_SUBTASK_LABELS,
} from '../shared/research.ts'
import type { KvDerived, KvExpectedIdentity, KvMarker, KvScan } from './research-adapter.ts'
import { deriveKvPlan, scanKvResults } from './research-kv.ts'
import { ResearchLedger } from './research-ledger.ts'
import type {
  ResearchAttemptRow, ResearchBatchRow, ResearchProjectRow, ResearchSubtaskRow,
} from './research-ledger.ts'

export interface ResearchServiceOptions {
  readonly dataDir: string
  /** Clock injection for tests; every persisted timestamp comes from this. */
  readonly now?: () => Date
  /** Liveness probe for attempts recovered after a restart. */
  readonly isProcessAlive?: (pid: number) => boolean
  /** OS identity probe (creation time + command line) for the started PID; injectable for tests. */
  readonly readProcessIdentity?: (pid: number) => ResearchProcessIdentity | undefined
  /** Extra child environment for simulated project fixtures (for example KV_SIM_*). */
  readonly env?: Readonly<Record<string, string>>
  /** Optional user-enabled structured summary provider; never called by tick(). */
  readonly summaryProvider?: (facts: ResearchSummaryFacts) => Promise<string> | string
  readonly summaryTimeoutMs?: number
  readonly pollIntervalMs?: number
  readonly reminderAfterMs?: number
}

/** Deliberately path-free, log-free facts that may be sent to an optional summary provider. */
export interface ResearchSummaryFacts {
  readonly schemaVersion: 1
  readonly batchId: string
  readonly title: string
  readonly simulated: boolean
  readonly model: string
  readonly revision: string
  readonly dtype: string
  readonly tag: string
  readonly split: string
  readonly state: ResearchTaskState
  readonly programCompletion: 'pending' | 'pass' | 'fail'
  readonly expectedItems: number
  readonly expectedRows: number
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly subtasks: readonly {
    readonly name: ResearchSubtaskName
    readonly action: 'stage1' | 'stage2'
    readonly verification: ResearchVerificationState
    readonly expectedItems: number
    readonly expectedRows: number
    readonly verifiedItems: number
    readonly verifiedRows: number
    readonly anomalyCount: number
  }[]
  readonly checks: readonly { readonly id: string; readonly label: string; readonly ok: boolean; readonly note?: string }[]
  readonly anomalies: readonly {
    readonly code: string
    readonly subtask?: ResearchSubtaskName
    readonly itemId?: string
    readonly row?: number
  }[]
  readonly durationSeconds?: number
  readonly memoryPeakBytes?: number
}

export class ResearchError extends Error {
  readonly code: string
  readonly httpStatus: number

  constructor(code: string, message: string, httpStatus = 400) {
    super(message)
    this.name = 'ResearchError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

/** Fixed, stable verification check ids for program completion. */
export const RESEARCH_CHECK_IDS = ['PC-01', 'PC-02', 'PC-03', 'PC-04', 'PC-05', 'PC-06', 'PC-07', 'PC-08', 'PC-09'] as const

const CHECK_ID_SET: ReadonlySet<string> = new Set(RESEARCH_CHECK_IDS)
const ALLOWED_RESOURCES: readonly string[] = ['gpu', 'offline-sim']
const DEFAULT_DTYPE = 'bf16'
const DEFAULT_TAG = 'v1'
const DEFAULT_POLL_MS = 500
const DEFAULT_SUMMARY_TIMEOUT_MS = 10_000
const DEFAULT_REMINDER_AFTER_MS = 30 * 60 * 1000
const SAFE_SEGMENT_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_PLAN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/i
const HEX64_RE = /^[0-9a-f]{64}$/i
const SUCCESS_STATUSES: ReadonlySet<string> = new Set([
  'success', 'successful', 'succeeded', 'ok', 'pass', 'passed', 'completed', 'complete', 'done', 'verified',
])
const REQUIRED_ARTIFACTS: Readonly<Record<ResearchSubtaskName, readonly string[]>> = {
  history: ['raw.csv', 'summary.csv'],
  recall: ['raw.csv', 'summary.csv', 'paired.csv'],
  layers: ['raw.csv', 'summary.csv', 'ranking.csv'],
  select: ['raw.csv', 'summary.csv', 'vs_C.csv'],
  retrieval: ['raw.csv', 'summary.csv', 'paired.csv'],
}
const ACTION_SUBTASKS: Readonly<Record<ResearchActionName, readonly ResearchSubtaskName[]>> = {
  pilot: ['layers'],
  stage1: ['history', 'recall', 'layers'],
  stage2: ['select', 'retrieval'],
}
const ACTION_TOTAL_KEY: Readonly<Record<ResearchActionName, 'pilot' | 'stage1' | 'stage2'>> = {
  pilot: 'pilot', stage1: 'stage1', stage2: 'stage2',
}
const SAFE_ENV_KEYS: ReadonlySet<string> = new Set([
  'systemroot', 'systemdrive', 'windir', 'temp', 'tmp', 'tmpdir', 'comspec', 'pathext', 'path',
  'userprofile', 'home', 'homedrive', 'homepath', 'appdata', 'localappdata', 'programfiles',
  'programfiles(x86)', 'commonprogramfiles', 'commonprogramfiles(x86)', 'programdata',
  'number_of_processors', 'processor_architecture', 'os', 'lang', 'lc_all', 'tz',
])

const MEMORY_MARKER_FILES = ['last-pilot.json', 'last-stage1.json', 'last-stage2.json'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shortText(value: string, max = 500): string {
  return value.length <= max ? value : value.slice(0, max - 1) + '…'
}

function isActionName(value: unknown): value is ResearchActionName {
  return value === 'pilot' || value === 'stage1' || value === 'stage2'
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sha256File(path: string): string | undefined {
  try { return sha256Hex(readFileSync(path)) } catch { return undefined }
}

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function isInsidePath(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

function walkFiles(root: string): string[] {
  const out: string[] = []
  let entries: import('node:fs').Dirent[]
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    const path = join(root, String(entry.name))
    if (entry.isDirectory()) out.push(...walkFiles(path))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

function newestMtimeMs(root: string): number | undefined {
  let newest: number | undefined
  for (const file of walkFiles(root)) {
    try {
      const m = statSync(file).mtimeMs
      if (newest === undefined || m > newest) newest = m
    } catch { /* a file removed mid-walk is ignored */ }
  }
  return newest
}

function localStamp(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return String(at.getFullYear()) + pad(at.getMonth() + 1) + pad(at.getDate()) + '-' +
    pad(at.getHours()) + pad(at.getMinutes()) + pad(at.getSeconds())
}

function fileStamp(iso: string): string {
  return iso.replace(/[^0-9A-Za-z]/g, '')
}

function dedupeStrings(values: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

function anomalyKey(anomaly: ResearchAnomaly): string {
  return JSON.stringify([
    anomaly.code, anomaly.subtask ?? '', anomaly.itemId ?? '', anomaly.path ?? '', anomaly.row ?? null,
    anomaly.message, anomaly.preserved,
  ])
}

function dedupeAnomalies(list: readonly ResearchAnomaly[]): ResearchAnomaly[] {
  const seen = new Set<string>()
  const out: ResearchAnomaly[] = []
  for (const anomaly of list) {
    const key = anomalyKey(anomaly)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(anomaly)
  }
  return out
}

function successStatuses(): ReadonlySet<string> { return SUCCESS_STATUSES }

function defaultProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM') return true
    if (code === 'ESRCH') return false
    try {
      const listing = execFileSync('tasklist', ['/FI', 'PID eq ' + String(pid), '/NH', '/FO', 'CSV'], {
        encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      })
      for (const line of listing.split(/\r?\n/)) {
        const row = /^"[^"]*","(\d+)"/.exec(line.trim())
        if (row !== null && Number(row[1]) === pid) return true
      }
      return false
    } catch { return false }
  }
}

/** Parse `wmic ... /format:list`; identity needs both an OS creation time and command line. */
function parseWmicIdentity(output: string, pid: number): ResearchProcessIdentity | undefined {
  const fields: Record<string, string> = {}
  for (const raw of output.split(/\r?\n/)) {
    const match = /^([A-Za-z]+)=(.*)$/.exec(raw.replace(/\r+$/g, ''))
    if (match !== null && match[1] !== undefined) fields[match[1]] = (match[2] ?? '').trim()
  }
  if (Number(fields['ProcessId']) !== pid) return undefined
  const creationDate = fields['CreationDate'] ?? ''
  const commandLine = fields['CommandLine'] ?? ''
  if (creationDate.length === 0 || commandLine.length === 0) return undefined
  const executablePath = fields['ExecutablePath'] ?? ''
  return { pid, creationDate, commandLine, ...(executablePath.length === 0 ? {} : { executablePath }) }
}

function defaultReadProcessIdentity(pid: number): ResearchProcessIdentity | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    if (process.platform === 'win32') {
      const output = execFileSync('wmic.exe', ['process', 'where', 'ProcessId=' + String(pid), 'get', 'ProcessId,CreationDate,CommandLine,ExecutablePath', '/format:list'], {
        encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      })
      return parseWmicIdentity(output, pid)
    }
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split(/\r?\n/)[0] ?? ''
    const match = /^(.{24})\s+(.+)$/.exec(output)
    if (match === null || match[1] === undefined || match[2] === undefined) return undefined
    const creationDate = match[1].trim()
    const commandLine = match[2].trim()
    return creationDate.length === 0 || commandLine.length === 0 ? undefined : { pid, creationDate, commandLine }
  } catch {
    return undefined
  }
}

function sameProcessIdentity(recorded: ResearchProcessIdentity, current: ResearchProcessIdentity): boolean {
  return recorded.pid === current.pid && recorded.creationDate === current.creationDate && recorded.commandLine === current.commandLine
}

/**
 * Pure validator of the fixed verification check list.
 * Reports missing ids, duplicate ids, wrong scope, and missing evidence.
 */
export function validateResearchChecks(checks: readonly ResearchCheck[]): { readonly ok: boolean; readonly problems: readonly string[] } {
  const problems: string[] = []
  if (!Array.isArray(checks)) return { ok: false, problems: ['checks_not_array'] }
  const seen = new Set<string>()
  for (const check of checks) {
    if (!isRecord(check)) { problems.push('check_not_object'); continue }
    const id = typeof check.id === 'string' ? check.id.trim() : ''
    if (id.length === 0) problems.push('empty_check_id')
    if (id.length > 0 && seen.has(id)) problems.push('duplicate_check:' + id)
    if (id.length > 0) seen.add(id)
    if (id.length > 0 && !CHECK_ID_SET.has(id)) problems.push('unknown_check:' + id)
    if (check.scope !== 'program_completion') problems.push('bad_scope:' + id)
    const evidence = check.evidence
    if (!Array.isArray(evidence) || evidence.length === 0) {
      problems.push('missing_evidence:' + id)
    } else if (evidence.some(item => typeof item !== 'string' || item.trim().length === 0)) {
      problems.push('missing_evidence:' + id)
    }
  }
  for (const id of RESEARCH_CHECK_IDS) if (!seen.has(id)) problems.push('missing_check:' + id)
  return problems.length === 0 ? { ok: true, problems: [] } : { ok: false, problems }
}

interface ComputedSubtask {
  readonly name: ResearchSubtaskName
  readonly verification: ResearchVerificationState
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly missingItems: readonly string[]
  readonly anomalies: readonly ResearchAnomaly[]
  readonly evidencePaths: readonly string[]
  readonly lastProgressAt?: string
  readonly blockedReason?: string
}

function subSnapshot(
  state: Pick<ComputedSubtask, 'name' | 'verification' | 'verifiedItems' | 'verifiedRows' | 'missingItems' | 'anomalies' | 'evidencePaths' | 'lastProgressAt' | 'blockedReason'>,
): string {
  return JSON.stringify([
    state.name, state.verification, state.verifiedItems, state.verifiedRows, state.missingItems,
    state.anomalies, state.evidencePaths, state.lastProgressAt ?? null, state.blockedReason ?? null,
  ])
}

function attemptSnapshot(attempt: ResearchAttemptRow): string {
  return JSON.stringify([
    attempt.id, attempt.action, attempt.attemptNo, attempt.status, attempt.pid ?? null, attempt.startedAt,
    attempt.endedAt ?? null, attempt.exitCode ?? null, attempt.message ?? null, attempt.evidencePaths,
    attempt.evidenceChecksums, attempt.processIdentity ?? null,
  ])
}

function checkSnapshot(check: ResearchCheck): string {
  return JSON.stringify([check.id, check.label, check.scope, check.ok, check.evidence, check.note ?? null])
}

function memoryPeaks(runDir: string): readonly { readonly file: string; readonly peakAllocated?: number; readonly peakReserved?: number; readonly totalBytes?: number }[] {
  const out: { file: string; peakAllocated?: number; peakReserved?: number; totalBytes?: number }[] = []
  for (const file of MEMORY_MARKER_FILES) {
    try {
      const value: unknown = JSON.parse(readFileSync(join(runDir, file), 'utf8'))
      if (!isRecord(value)) continue
      const entry: { file: string; peakAllocated?: number; peakReserved?: number; totalBytes?: number } = { file }
      if (typeof value.peak_allocated === 'number' && Number.isFinite(value.peak_allocated)) entry.peakAllocated = value.peak_allocated
      if (typeof value.peak_reserved === 'number' && Number.isFinite(value.peak_reserved)) entry.peakReserved = value.peak_reserved
      if (typeof value.total_bytes === 'number' && Number.isFinite(value.total_bytes)) entry.totalBytes = value.total_bytes
      if (entry.peakAllocated !== undefined || entry.peakReserved !== undefined || entry.totalBytes !== undefined) out.push(entry)
    } catch { /* no recorded peak in this marker */ }
  }
  return out
}



/** Research backend service. */
export class ResearchService {
  private readonly dataDir: string
  private readonly ledger: ResearchLedger
  private readonly nowFn: () => Date
  private readonly isAliveFn: (pid: number) => boolean
  private readonly processIdentityFn: (pid: number) => ResearchProcessIdentity | undefined
  private readonly identityVerifiedAt = new Map<string, number>()
  private readonly envOverrides: Readonly<Record<string, string>>
  private readonly summaryProvider?: (facts: ResearchSummaryFacts) => Promise<string> | string
  private readonly summaryTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly reminderAfterMs: number
  private readonly children = new Map<string, ChildProcess>()
  private readonly childCleanups = new Map<string, () => void>()
  private readonly recoveredAnnounced = new Set<string>()
  private timer?: NodeJS.Timeout
  private started = false
  private closed = false

  constructor(options: ResearchServiceOptions) {
    if (!isRecord(options) || typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new ResearchError('invalid_data_dir', 'dataDir 必须是非空绝对目录字符串', 400)
    }
    this.dataDir = resolve(options.dataDir.trim())
    mkdirSync(this.dataDir, { recursive: true })
    this.nowFn = typeof options.now === 'function' ? options.now : () => new Date()
    this.isAliveFn = typeof options.isProcessAlive === 'function' ? options.isProcessAlive : defaultProcessAlive
    if (options.readProcessIdentity !== undefined && typeof options.readProcessIdentity !== 'function') {
      throw new ResearchError('invalid_input', 'readProcessIdentity 必须是函数', 400)
    }
    this.processIdentityFn = typeof options.readProcessIdentity === 'function' ? options.readProcessIdentity : defaultReadProcessIdentity
    const overrides: Record<string, string> = {}
    if (options.env !== undefined) {
      if (!isRecord(options.env)) throw new ResearchError('invalid_input', 'env 必须是字符串映射', 400)
      for (const [key, value] of Object.entries(options.env)) {
        if (typeof value !== 'string') throw new ResearchError('invalid_input', 'env 的值必须是字符串：' + key, 400)
        overrides[key] = value
      }
    }
    this.envOverrides = Object.freeze(overrides)
    if (options.summaryProvider !== undefined && typeof options.summaryProvider !== 'function') {
      throw new ResearchError('invalid_input', 'summaryProvider 必须是函数', 400)
    }
    this.summaryProvider = options.summaryProvider
    this.summaryTimeoutMs = typeof options.summaryTimeoutMs === 'number' && Number.isFinite(options.summaryTimeoutMs) && options.summaryTimeoutMs > 0
      ? options.summaryTimeoutMs : DEFAULT_SUMMARY_TIMEOUT_MS
    this.pollIntervalMs = typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
      ? options.pollIntervalMs : DEFAULT_POLL_MS
    this.reminderAfterMs = typeof options.reminderAfterMs === 'number' && Number.isFinite(options.reminderAfterMs) && options.reminderAfterMs > 0
      ? options.reminderAfterMs : DEFAULT_REMINDER_AFTER_MS
    this.ledger = new ResearchLedger(join(this.dataDir, 'workstation.sqlite'))
  }

  private assertOpen(): void {
    if (this.closed) throw new ResearchError('research_closed', '科研服务已关闭', 409)
  }

  private nowIso(): string {
    const value = this.nowFn()
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new ResearchError('invalid_clock', 'now() 必须返回有效 Date', 500)
    }
    return value.toISOString()
  }

  private newId(prefix: string): string {
    return prefix + '_' + randomUUID()
  }

  private fail(code: string, message: string, httpStatus = 400): never {
    throw new ResearchError(code, message, httpStatus)
  }

  private plainObject(value: unknown, label: string): Record<string, unknown> {
    if (!isRecord(value)) this.fail('invalid_input', label + ' 必须是对象', 400)
    return value
  }

  private assertKeys(object: Record<string, unknown>, allowed: readonly string[], label: string): void {
    const extra = Object.keys(object).filter(key => !allowed.includes(key))
    if (extra.length > 0) this.fail('unknown_field', label + ' 不支持字段：' + extra.join(', '), 400)
  }

  private textField(object: Record<string, unknown>, key: string): string {
    const value = object[key]
    if (typeof value !== 'string' || value.trim().length === 0) {
      this.fail('invalid_input', key + ' 必须是非空字符串', 400)
    }
    return value.trim()
  }

  private requireBatch(batchId: string): ResearchBatchRow {
    const batch = this.ledger.getBatch(batchId)
    if (batch === undefined) this.fail('batch_not_found', '科研批次不存在：' + batchId, 404)
    return batch
  }

  private requireProject(projectId: string): ResearchProjectRow {
    const project = this.ledger.getProject(projectId)
    if (project === undefined) this.fail('project_not_found', '科研项目不存在：' + projectId, 404)
    return project
  }

  config(): ResearchConfig {
    this.assertOpen()
    return this.ledger.config()
  }

  setConfig(patch: Partial<ResearchConfig>): ResearchConfig {
    this.assertOpen()
    const object = this.plainObject(patch, 'setConfig')
    this.assertKeys(object, ['enabled', 'summaryEnabled'], 'setConfig')
    for (const key of ['enabled', 'summaryEnabled'] as const) {
      if (object[key] !== undefined && typeof object[key] !== 'boolean') {
        this.fail('invalid_input', key + ' 必须是布尔值', 400)
      }
    }
    const current = this.ledger.config()
    const next: ResearchConfig = {
      enabled: typeof object['enabled'] === 'boolean' ? object['enabled'] : current.enabled,
      summaryEnabled: typeof object['summaryEnabled'] === 'boolean' ? object['summaryEnabled'] : current.summaryEnabled,
    }
    this.ledger.saveConfig(next)
    return next
  }

  projects(): readonly { id: string; name: string; root: string; simulated: boolean; interpreterPath: string }[] {
    this.assertOpen()
    return this.ledger.listProjects().map(project => ({
      id: project.id, name: project.name, root: project.root,
      simulated: project.simulated, interpreterPath: project.interpreterPath,
    }))
  }

  registerProject(input: { name: string; root: string; simulated?: boolean; interpreter?: string }): {
    id: string; name: string; root: string; simulated: boolean; interpreterPath: string
  } {
    this.assertOpen()
    const object = this.plainObject(input, 'registerProject')
    this.assertKeys(object, ['name', 'root', 'simulated', 'interpreter'], 'registerProject')
    const name = this.textField(object, 'name')
    if (name.length > 200) this.fail('invalid_project_name', '项目名称过长', 400)
    const rootInput = this.textField(object, 'root')
    if (!isAbsolute(rootInput)) this.fail('invalid_root', '项目 root 必须是绝对路径', 400)
    if (rootInput.includes('\0')) this.fail('invalid_root', 'root 包含非法字符', 400)
    let root: string
    try {
      if (!isDirectory(rootInput)) this.fail('invalid_root', '项目 root 不存在或不是目录：' + rootInput, 400)
      root = realpathSync(rootInput)
    } catch (error) {
      if (error instanceof ResearchError) throw error
      this.fail('invalid_root', '无法解析项目 root：' + errorText(error), 400)
    }
    if (object['simulated'] !== undefined && typeof object['simulated'] !== 'boolean') {
      this.fail('invalid_input', 'simulated 必须是布尔值', 400)
    }
    const simulated = object['simulated'] === true
    let interpreterPath: string
    if (object['interpreter'] !== undefined) {
      if (typeof object['interpreter'] !== 'string' || object['interpreter'].trim().length === 0) {
        this.fail('invalid_interpreter', 'interpreter 必须是非空绝对路径', 400)
      }
      const rawInterpreter = object['interpreter'].trim()
      if (!isAbsolute(rawInterpreter) || rawInterpreter.includes('\0')) {
        this.fail('invalid_interpreter', 'interpreter 必须是非空绝对路径', 400)
      }
      interpreterPath = resolve(rawInterpreter)
    } else {
      interpreterPath = join(root, '.venv', 'Scripts', 'python.exe')
    }
    const rootKey = pathKey(root)
    const existing = this.ledger.projectByRoot(rootKey)
    if (existing !== undefined) this.fail('project_exists', '该 root 已登记：' + existing.id, 409)
    const id = this.newId('prj')
    const at = this.nowIso()
    this.ledger.transaction(() => {
      this.ledger.insertProject({ id, name, root, rootKey, simulated, interpreterPath, createdAt: at })
      this.ledger.appendEvent(null, at, 'project_registered', id + ': ' + name)
    })
    return { id, name, root, simulated, interpreterPath }
  }

  /** Search <root>/data for the manifest.json whose SHA-256 equals plan.data. Read-only. */
  private findManifest(root: string, expectedSha: string): { path?: string; candidates: number } {
    let candidates = 0
    let found: string | undefined
    const visit = (dir: string, depth: number): void => {
      if (depth > 6 || found !== undefined) return
      let entries: import('node:fs').Dirent[]
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (found !== undefined) break
        const path = join(dir, String(entry.name))
        if (entry.isDirectory()) visit(path, depth + 1)
        else if (entry.isFile() && String(entry.name).toLowerCase() === 'manifest.json') {
          candidates += 1
          const hash = sha256File(path)
          if (hash !== undefined && hash.toLowerCase() === expectedSha.toLowerCase()) {
            try {
              const real = realpathSync(path)
              if (isInsidePath(root, real)) found = path
            } catch { /* unreadable candidate */ }
          }
        }
      }
    }
    visit(join(root, 'data'), 0)
    return found === undefined ? { candidates } : { path: found, candidates }
  }

  importPlan(input: { projectId: string; planFile: string; dtype?: string; tag?: string }): { batch: import('../shared/research.ts').ResearchBatchView; created: boolean } {
    this.assertOpen()
    const object = this.plainObject(input, 'importPlan')
    this.assertKeys(object, ['projectId', 'planFile', 'dtype', 'tag'], 'importPlan')
    const projectId = this.textField(object, 'projectId')
    const planFile = this.textField(object, 'planFile')
    const dtype = object['dtype'] === undefined ? DEFAULT_DTYPE : this.textField(object, 'dtype')
    const tag = object['tag'] === undefined ? DEFAULT_TAG : this.textField(object, 'tag')
    const validSegment = (value: string): boolean => !value.includes('..') && SAFE_SEGMENT_RE.test(value)
    if (!validSegment(dtype)) this.fail('invalid_input', 'dtype 含不安全字符', 400)
    if (!validSegment(tag)) this.fail('invalid_input', 'tag 含不安全字符', 400)
    if (!this.ledger.config().enabled) this.fail('research_disabled', '科研模式未启用，请先 setConfig({enabled:true})', 403)
    const project = this.requireProject(projectId)

    // planFile accepts either a safe basename directly under <root>/work or the
    // project-relative form work/<safe basename>.json (absolute paths and traversal are refused).
    const normalizedPlanRef = planFile.replaceAll('\\', '/')
    let planBase = normalizedPlanRef
    if (normalizedPlanRef.startsWith('work/')) planBase = normalizedPlanRef.slice('work/'.length)
    if (isAbsolute(planFile) || planFile.includes('\0') || planBase.length === 0 || planBase.includes('/') ||
      planBase === '.' || planBase === '..' || !SAFE_PLAN_RE.test(planBase)) {
      this.fail('invalid_plan_file', 'planFile 只能是 <root>/work/ 下的安全 *.json basename 或 work/<basename>.json（拒绝绝对路径与 ..）', 400)
    }
    const workDir = join(project.root, 'work')
    let workReal: string
    try { workReal = realpathSync(workDir) } catch { this.fail('plan_not_found', 'work 目录不存在', 404) }
    const planPath = join(workDir, planBase)
    let planReal: string
    try {
      if (!isFile(planPath)) this.fail('plan_not_found', '计划文件不存在：' + planFile, 404)
      planReal = realpathSync(planPath)
    } catch (error) {
      if (error instanceof ResearchError) throw error
      this.fail('plan_not_found', '计划文件不存在：' + planFile, 404)
    }
    if (!isInsidePath(workReal, planReal)) this.fail('invalid_plan_file', '计划文件解析到 <root>/work/ 之外', 400)
    const planBytes = readFileSync(planReal)
    if (planBytes.length > 8 * 1024 * 1024) this.fail('invalid_plan_file', '计划文件过大', 400)
    const planSha = sha256Hex(planBytes)
    let planValue: unknown
    try { planValue = JSON.parse(planBytes.toString('utf8')) } catch (error) { this.fail('invalid_plan_json', '计划 JSON 无法解析：' + errorText(error), 422) }
    if (!isRecord(planValue)) this.fail('invalid_plan_json', '计划必须是 JSON 对象', 422)
    const model = planValue['model']
    const revision = planValue['revision']
    const split = planValue['split']
    if (typeof model !== 'string' || !validSegment(model) || typeof revision !== 'string' || !validSegment(revision) ||
      typeof split !== 'string' || !validSegment(split)) {
      this.fail('plan_validation_failed', '计划 model/revision/split 缺失或含不安全路径字符', 422)
    }
    const dataSha = planValue['data']
    if (typeof dataSha !== 'string' || !HEX64_RE.test(dataSha)) {
      this.fail('plan_validation_failed', '计划 data 必须是 SHA-256 十六进制串', 422)
    }
    const found = this.findManifest(project.root, dataSha)
    if (found.path === undefined) {
      if (found.candidates === 0) this.fail('manifest_not_found', '<root>/data 下没有 manifest.json', 404)
      this.fail('manifest_hash_mismatch', 'manifest SHA-256 与 plan.data 不一致', 422)
    }
    const manifestPath = found.path
    const manifestBytes = readFileSync(manifestPath)
    const manifestSha = sha256Hex(manifestBytes)
    let manifestValue: unknown
    try { manifestValue = JSON.parse(manifestBytes.toString('utf8')) } catch (error) { this.fail('invalid_plan_json', 'manifest JSON 无法解析：' + errorText(error), 422) }
    if (!isRecord(manifestValue)) this.fail('invalid_plan_json', 'manifest 必须是 JSON 对象', 422)

    // Recompute every plan.implementation fingerprint from <root>/scripts (read-only).
    const implementationRaw = planValue['implementation']
    if (!isRecord(implementationRaw) || Object.keys(implementationRaw).length === 0) {
      this.fail('plan_validation_failed', 'plan.implementation 必须是非空映射', 422)
    }
    const implementation: Record<string, string> = {}
    let scriptsReal: string
    try { scriptsReal = realpathSync(join(project.root, 'scripts')) } catch { this.fail('implementation_hash_mismatch', '<root>/scripts 目录不存在', 422) }
    for (const [relativeName, expectedHash] of Object.entries(implementationRaw)) {
      if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedHash)) {
        this.fail('plan_validation_failed', 'implementation 哈希格式非法：' + relativeName, 422)
      }
      const segments = relativeName.split(/[\\/]/)
      if (relativeName.length === 0 || relativeName.includes('\0') || isAbsolute(relativeName) ||
        segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')) {
        this.fail('plan_validation_failed', 'implementation 文件名不安全：' + relativeName, 422)
      }
      const target = resolve(scriptsReal, relativeName)
      let targetReal: string
      try {
        if (!isFile(target)) this.fail('implementation_hash_mismatch', '实现文件不存在：scripts/' + relativeName, 422)
        targetReal = realpathSync(target)
      } catch (error) {
        if (error instanceof ResearchError) throw error
        this.fail('implementation_hash_mismatch', '实现文件不可读：scripts/' + relativeName, 422)
      }
      if (!isInsidePath(scriptsReal, targetReal)) {
        this.fail('implementation_hash_mismatch', '实现文件解析到 scripts 之外：' + relativeName, 422)
      }
      const actual = sha256File(targetReal)
      if (actual === undefined || actual.toLowerCase() !== expectedHash.toLowerCase()) {
        this.fail('implementation_hash_mismatch', '实现文件 SHA-256 不一致：scripts/' + relativeName, 422)
      }
      implementation[relativeName] = expectedHash.toLowerCase()
    }

    let derived: KvDerived
    try {
      derived = deriveKvPlan(planValue, manifestValue, manifestSha)
    } catch (error) {
      this.fail('plan_validation_failed', errorText(error), 422)
    }
    if (!isRecord(derived) || derived.schemaVersion !== 1 || !isRecord(derived.subtasks) || !isRecord(derived.totals)) {
      this.fail('plan_validation_failed', '派生计划形状非法', 422)
    }
    const counts = planValue['counts']
    if (!isRecord(counts)) this.fail('plan_validation_failed', 'plan.counts 缺失', 422)
    for (const name of RESEARCH_SUBTASKS) {
      const spec = derived.subtasks[name]
      if (spec === undefined || !Array.isArray(spec.itemIds) || typeof spec.expectedRows !== 'number') {
        this.fail('plan_validation_failed', '派生计划缺少子任务 ' + name, 422)
      }
      const count = counts[name]
      if (!isRecord(count) || count['items'] !== spec.itemIds.length || count['rows'] !== spec.expectedRows) {
        this.fail('plan_validation_failed', 'plan.counts 与派生子任务不一致：' + name, 422)
      }
    }
    const totals = derived.totals
    const sumOf = (names: readonly ResearchSubtaskName[]): { expectedItems: number; expectedRows: number } => {
      let expectedItems = 0
      let expectedRows = 0
      for (const name of names) {
        expectedItems += derived.subtasks[name]?.itemIds.length ?? 0
        expectedRows += derived.subtasks[name]?.expectedRows ?? 0
      }
      return { expectedItems, expectedRows }
    }
    const stage1 = sumOf(['history', 'recall', 'layers'])
    const stage2 = sumOf(['select', 'retrieval'])
    const all = sumOf(RESEARCH_SUBTASKS)
    if (totals['stage1']?.expectedItems !== stage1.expectedItems || totals['stage1']?.expectedRows !== stage1.expectedRows ||
      totals['stage2']?.expectedItems !== stage2.expectedItems || totals['stage2']?.expectedRows !== stage2.expectedRows ||
      totals['all']?.expectedItems !== all.expectedItems || totals['all']?.expectedRows !== all.expectedRows) {
      this.fail('plan_validation_failed', '派生 totals 与子任务之和不一致', 422)
    }
    if (!derived.subtasks['layers']!.itemIds.includes(derived.pilotItem)) {
      this.fail('plan_validation_failed', 'pilotItem 不在 layers 条目中', 422)
    }
    const seedRaw = isRecord(manifestValue['protocol']) ? manifestValue['protocol']['seed'] : undefined
    if (typeof seedRaw !== 'number' || !Number.isSafeInteger(seedRaw)) this.fail('plan_validation_failed', 'manifest.protocol.seed 非法', 422)
    const seed = seedRaw
    if (isRecord(planValue['protocol']) && planValue['protocol']['seed'] !== undefined && planValue['protocol']['seed'] !== seed) {
      this.fail('plan_validation_failed', 'plan.protocol.seed 与 manifest.protocol.seed 不一致', 422)
    }

    const idempotencyKey = JSON.stringify([projectId, model, revision, dtype, tag, split, planSha])
    const existing = this.ledger.getBatchByKey(idempotencyKey)
    if (existing !== undefined) {
      return { batch: this.batchView(existing), created: false }
    }
    const titleValue = planValue['title']
    const title = typeof titleValue === 'string' && titleValue.trim().length > 0
      ? titleValue.trim().slice(0, 200)
      : project.name + ' · ' + model + ' · ' + dtype + ' · ' + tag + ' · ' + split
    const id = this.newId('bat')
    const at = this.nowIso()
    const runDir = join(project.root, 'results', model, dtype, tag, split)
    const expectedItems = totals['all']!.expectedItems
    const expectedRows = totals['all']!.expectedRows
    this.ledger.transaction(() => {
      this.ledger.insertBatch({
        id, idempotencyKey, projectId, title, createdAt: at, updatedAt: at, state: 'awaiting_authorization',
        model, revision, dtype, tag, split, seed, planFile: planReal, planSha256: planSha, dataSha256: manifestSha,
        manifestPath, implementation, runDir, derived, expectedItems, expectedRows,
      })
      for (const name of RESEARCH_SUBTASKS) {
        const spec = derived.subtasks[name]!
        this.ledger.insertSubtask({
          batchId: id, name, action: spec.action, verification: 'pending', verifiedItems: 0, verifiedRows: 0,
          missingItems: spec.itemIds, anomalies: [], evidencePaths: [],
        })
      }
      this.ledger.appendEvent(id, at, 'plan_imported', '已导入计划 ' + basename(planReal) + '；项目 ' + project.name + '；模型 ' + model + '；计划 SHA-256 ' + planSha)
    })
    this.evaluateBatch(id, 'import')
    const created = this.ledger.getBatch(id)!
    return { batch: this.batchView(created), created: true }
  }

  authorize(input: { batchId: string; action: ResearchActionName; resources: readonly string[] }): ResearchAuthorizationView {
    this.assertOpen()
    const object = this.plainObject(input, 'authorize')
    this.assertKeys(object, ['batchId', 'action', 'resources'], 'authorize')
    const batchId = this.textField(object, 'batchId')
    const action = object['action']
    if (!isActionName(action)) this.fail('invalid_action', 'action 仅允许 pilot、stage1、stage2', 400)
    const rawResources = object['resources']
    if (!Array.isArray(rawResources) || rawResources.length === 0) this.fail('invalid_resources', 'resources 必须是非空数组', 400)
    const resources: string[] = []
    for (const resource of rawResources) {
      if (typeof resource !== 'string' || !ALLOWED_RESOURCES.includes(resource)) {
        this.fail('invalid_resources', 'resources 仅允许 gpu、offline-sim', 400)
      }
      if (resources.includes(resource)) this.fail('invalid_resources', 'resources 不得重复：' + resource, 400)
      resources.push(resource)
    }
    const batch = this.requireBatch(batchId)
    const at = this.nowIso()
    const id = this.newId('aut')
    this.ledger.transaction(() => {
      this.ledger.appendEvent(batch.id, at, 'authorization_granted', '授权 ' + action + '；资源 ' + resources.join(',') + '；授权 ' + id)
      this.ledger.insertAuthorization({ id, batchId: batch.id, action, resources, grantedAt: at })
      this.ledger.updateBatch(batch.id, { updatedAt: at })
    })
    return { id, action, resources, grantedAt: at }
  }


  private rejectStart(batch: ResearchBatchRow | undefined, code: string, message: string, httpStatus = 409): never {
    if (batch !== undefined) {
      const at = this.nowIso()
      const reason = shortText(code + ': ' + message, 500)
      this.ledger.transaction(() => {
        this.ledger.updateBatch(batch.id, { blockedReason: reason, updatedAt: at })
        this.ledger.appendEvent(batch.id, at, 'start_rejected', reason)
      })
    }
    throw new ResearchError(code, message, httpStatus)
  }

  start(): Promise<void>
  start(input: { batchId: string; action: ResearchActionName }): ResearchAttemptView
  start(input?: { batchId: string; action: ResearchActionName }): Promise<void> | ResearchAttemptView {
    if (input === undefined) return this.startLifecycle()
    return this.startAttempt(input)
  }

  private async startLifecycle(): Promise<void> {
    this.assertOpen()
    if (this.started) return
    this.started = true
    try {
      await this.recover()
      if (this.closed) return
      if (this.timer === undefined) {
        this.timer = setInterval(() => {
          if (this.closed) return
          try {
            this.pollActiveAttempts()
            this.applyReminders()
          } catch {
            // A background probe must never crash the workstation process.
          }
        }, this.pollIntervalMs)
        this.timer.unref?.()
      }
    } catch (error) {
      this.started = false
      throw error
    }
  }

  private startAttempt(input: { batchId: string; action: ResearchActionName }): ResearchAttemptView {
    this.assertOpen()
    if (!isRecord(input)) this.fail('invalid_input', 'start 必须是对象', 400)
    const raw = input as unknown as Record<string, unknown>
    const extra = Object.keys(raw).filter(key => key !== 'batchId' && key !== 'action')
    if (extra.length > 0) {
      const candidate = typeof raw['batchId'] === 'string' ? this.ledger.getBatch(raw['batchId'].trim()) : undefined
      this.rejectStart(candidate, 'unknown_field', 'start 仅接受 batchId 与 action；拒绝字段：' + extra.join(', '), 400)
    }
    if (typeof raw['batchId'] !== 'string' || raw['batchId'].trim().length === 0) {
      this.fail('invalid_input', 'batchId 必须是非空字符串', 400)
    }
    const batchId = raw['batchId'].trim()
    const candidate = this.ledger.getBatch(batchId)
    const actionRaw = raw['action']
    if (!isActionName(actionRaw)) {
      if (candidate !== undefined) this.rejectStart(candidate, 'invalid_action', 'action 仅允许 pilot、stage1、stage2', 400)
      this.fail('invalid_action', 'action 仅允许 pilot、stage1、stage2', 400)
    }
    const action = actionRaw
    if (candidate === undefined) this.fail('batch_not_found', '科研批次不存在：' + batchId, 404)
    if (!this.ledger.config().enabled) {
      this.rejectStart(candidate, 'research_disabled', '科研模式未启用，请先 setConfig({enabled:true})', 403)
    }
    const batch = candidate
    const attempts = this.ledger.listAttempts(batch.id)
    if (batch.programCompletion === 'pass' || attempts.some(attempt => attempt.action === action && attempt.status === 'verified')) {
      this.rejectStart(batch, 'already_completed', '动作 ' + action + ' 已有可追溯的成功证据，不能重复启动', 409)
    }
    const active = this.ledger.listActiveAttempts()
    if (active.some(attempt => attempt.batchId === batch.id)) {
      this.rejectStart(batch, 'attempt_active', '本批次已有运行中的尝试，拒绝重复启动', 409)
    }
    const sameRunDir = active.find(attempt => {
      const other = this.ledger.getBatch(attempt.batchId)
      return other !== undefined && pathKey(other.runDir) === pathKey(batch.runDir)
    })
    if (sameRunDir !== undefined) {
      this.rejectStart(batch, 'run_dir_busy', '同一运行目录已有活跃写入者：' + batch.runDir, 409)
    }
    if (active.length > 0) {
      this.rejectStart(batch, 'gpu_busy', '全局已有活跃科研尝试（保持显卡任务串行），不排队', 409)
    }
    if (batch.state === 'running' || batch.state === 'verifying') {
      this.rejectStart(batch, 'invalid_state', '批次状态为 ' + batch.state + ' 但没有可跟踪的运行中尝试', 409)
    }

    const project = this.requireProject(batch.projectId)
    const unused = this.ledger.unusedAuthorizations(batch.id)
    const sameAction = unused.filter(auth => auth.action === action)
    if (sameAction.length === 0) {
      if (unused.length > 0) {
        this.rejectStart(batch, 'authorization_action_mismatch', '未找到动作 ' + action + ' 的可用授权（授权与动作绑定）', 403)
      }
      this.rejectStart(batch, 'authorization_required', '未授权：没有可用于 ' + action + ' 的未消费授权', 403)
    }
    const simulated = project.simulated
    const usable = sameAction.filter(auth =>
      simulated
        ? (auth.resources.includes('gpu') || auth.resources.includes('offline-sim'))
        : auth.resources.includes('gpu'))
    if (usable.length === 0) {
      this.rejectStart(batch, 'authorization_resource_mismatch',
        simulated ? '授权资源不足以启动模拟动作' : '非模拟动作需要授权资源 gpu', 403)
    }
    const authorization = usable[0]!

    // The fixed script must exist inside the registered root; the interpreter is the
    // explicitly registered path (or <root>/.venv/Scripts/python.exe from registration).
    const scriptPath = join(project.root, 'scripts', 'run_experiment.py')
    if (!isFile(project.interpreterPath)) {
      this.rejectStart(batch, 'interpreter_not_found', '登记的解释器不存在：' + project.interpreterPath, 409)
    }
    let scriptReal: string
    let rootReal: string
    try {
      rootReal = realpathSync(project.root)
      if (!isFile(scriptPath)) this.rejectStart(batch, 'script_not_found', '固定脚本不存在：' + scriptPath, 409)
      scriptReal = realpathSync(scriptPath)
    } catch (error) {
      if (error instanceof ResearchError) throw error
      this.rejectStart(batch, 'script_not_found', '固定脚本不可用：' + errorText(error), 409)
    }
    if (!isInsidePath(rootReal, scriptReal)) {
      this.rejectStart(batch, 'script_outside_root', '固定脚本解析到已登记 root 之外', 400)
    }

    const attemptId = this.newId('att')
    const attemptNo = this.ledger.maxAttemptNo(batch.id) + 1
    const startedAt = this.nowIso()
    const args = simulated ? [scriptPath, action, '--offline-sim'] : [scriptPath, action, '--cuda']
    this.ledger.transaction(() => {
      const stillUnused = this.ledger.unusedAuthorizations(batch.id).some(auth => auth.id === authorization.id)
      if (!stillUnused) throw new ResearchError('authorization_required', '授权已被消费或失效', 403)
      this.ledger.consumeAuthorization(authorization.id, attemptId, startedAt)
      this.ledger.insertAttempt({
        id: attemptId, batchId: batch.id, action, attemptNo, status: 'running', startedAt, authorizationId: authorization.id,
      })
      this.ledger.updateBatch(batch.id, { state: 'running', blockedReason: null, updatedAt: startedAt })
      this.ledger.appendEvent(batch.id, startedAt, 'attempt_started',
        '尝试 ' + attemptId + '：动作 ' + action + '，尝试编号 ' + String(attemptNo) + '，授权 ' + authorization.id)
    })

    let child: ChildProcess
    try {
      child = spawn(project.interpreterPath, args, {
        shell: false,
        cwd: project.root,
        env: this.childEnvironment(attemptId, simulated),
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch (error) {
      this.markChildFailure(attemptId, error)
      throw new ResearchError('spawn_failed', '无法启动固定科研脚本：' + errorText(error), 500)
    }
    if (typeof child.pid === 'number') this.ledger.updateAttempt(attemptId, { pid: child.pid })
    if (typeof child.pid === 'number') this.captureProcessIdentity(attemptId, child.pid)
    this.children.set(attemptId, child)
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.closed) return
      this.finalizeAttempt(attemptId, code === null ? undefined : code, signal)
    }
    const onError = (error: Error): void => {
      if (this.closed) return
      this.markChildFailure(attemptId, error)
      this.detachChild(attemptId)
    }
    child.once('exit', onExit)
    child.once('error', onError)
    this.childCleanups.set(attemptId, () => {
      child.removeListener('exit', onExit)
      child.removeListener('error', onError)
      try { child.unref() } catch { /* ignore */ }
    })
    return this.attemptView(this.ledger.getAttempt(attemptId)!)
  }

  private childEnvironment(attemptId: string, simulated: boolean): Record<string, string> {
    const environment: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value !== 'string') continue
      if (SAFE_ENV_KEYS.has(key.toLowerCase())) environment[key] = value
    }
    const put = (key: string, value: string): void => {
      for (const existing of Object.keys(environment)) {
        if (existing.toLowerCase() === key.toLowerCase()) delete environment[existing]
      }
      environment[key] = value
    }
    for (const [key, value] of Object.entries(this.envOverrides)) put(key, value)
    put('PYTHONDONTWRITEBYTECODE', '1')
    put('DSH_RESEARCH_ATTEMPT_ID', attemptId)
    if (simulated) put('CUDA_VISIBLE_DEVICES', '-1')
    return environment
  }

  private detachChild(attemptId: string): void {
    const cleanup = this.childCleanups.get(attemptId)
    if (cleanup !== undefined) {
      try { cleanup() } catch { /* ignore */ }
    }
    this.childCleanups.delete(attemptId)
    this.children.delete(attemptId)
  }

  private markChildFailure(attemptId: string, error: unknown): void {
    const attempt = this.ledger.getAttempt(attemptId)
    if (attempt === undefined || attempt.status !== 'running') return
    const at = this.nowIso()
    const message = shortText('child_error: ' + errorText(error), 500)
    try {
      this.ledger.transaction(() => {
        this.ledger.updateAttempt(attemptId, { status: 'failed', endedAt: at, message })
        this.ledger.updateBatch(attempt.batchId, { state: 'interrupted', blockedReason: message, updatedAt: at })
        this.ledger.appendEvent(attempt.batchId, at, 'attempt_failed', '尝试 ' + attemptId + ' 启动或执行失败：' + message)
      })
    } catch { /* the process event handler must not throw */ }
  }

  private markContradiction(attempt: ResearchAttemptRow, reason: string): void {
    const at = this.nowIso()
    const message = '记录矛盾：' + reason
    try {
      this.ledger.transaction(() => {
        this.ledger.updateAttempt(attempt.id, { status: 'unknown', message: shortText(message, 500) })
        this.ledger.updateBatch(attempt.batchId, { state: 'needs_attention', blockedReason: shortText(message, 500), updatedAt: at })
        this.ledger.appendEvent(attempt.batchId, at, 'needs_attention', shortText(message, 500))
      })
    } catch { /* best effort during a background probe */ }
  }

  private recordEvaluationFailure(batchId: string, attemptId: string | undefined, error: unknown): void {
    const at = this.nowIso()
    const message = shortText('核验异常：' + errorText(error), 500)
    try {
      this.ledger.transaction(() => {
        if (attemptId !== undefined) {
          const attempt = this.ledger.getAttempt(attemptId)
          if (attempt !== undefined && attempt.status === 'running') {
            this.ledger.updateAttempt(attemptId, { status: 'unknown', message })
          }
        }
        this.ledger.updateBatch(batchId, { state: 'needs_attention', blockedReason: message, updatedAt: at })
        this.ledger.appendEvent(batchId, at, 'needs_attention', message)
      })
    } catch { /* keep the original failure path non-fatal */ }
  }

  /** Persist the OS identity of our freshly spawned child before it can be recovered later. */
  private captureProcessIdentity(attemptId: string, pid: number): void {
    let identity: ResearchProcessIdentity | undefined
    const wait = new Int32Array(new SharedArrayBuffer(4))
    for (let attempt = 0; attempt < 4 && identity === undefined; attempt += 1) {
      try { identity = this.processIdentityFn(pid) } catch { identity = undefined }
      if (identity === undefined && attempt < 3) Atomics.wait(wait, 0, 0, 50)
    }
    if (identity === undefined) {
      const row = this.ledger.getAttempt(attemptId)
      if (row !== undefined) {
        try {
          this.ledger.appendEvent(row.batchId, this.nowIso(), 'process_identity_unavailable',
            'PID ' + String(pid) + ' 的进程身份暂不可读；重启恢复时会暂停并要求人工确认')
        } catch { /* audit best effort */ }
      }
      return
    }
    this.ledger.updateAttempt(attemptId, { processIdentity: identity })
  }

  private pollActiveAttempts(forceIdentityCheck = false): void {
    if (this.closed) return
    for (const attempt of this.ledger.listActiveAttempts()) {
      if (this.closed) return
      const child = this.children.get(attempt.id)
      if (child !== undefined) {
        if (child.exitCode !== null && child.exitCode !== undefined) {
          this.finalizeAttempt(attempt.id, child.exitCode, undefined)
        } else if (child.signalCode !== null && child.signalCode !== undefined) {
          this.finalizeAttempt(attempt.id, undefined, child.signalCode)
        }
        continue
      }
      if (attempt.pid === undefined || !Number.isInteger(attempt.pid) || attempt.pid <= 0) {
        this.markContradiction(attempt, '运行中尝试缺少有效 PID')
        continue
      }
      let alive: boolean
      try { alive = this.isAliveFn(attempt.pid) } catch { alive = true }
      if (!alive) {
        this.identityVerifiedAt.delete(attempt.id)
        this.finalizeAttempt(attempt.id, attempt.exitCode, undefined)
        continue
      }
      // A alive PID is not yet proof that it is our process. Verify the recorded
      // OS creation time + command line; absent or mismatching identity pauses.
      const recorded = attempt.processIdentity
      if (recorded === undefined || recorded.creationDate.length === 0 || recorded.commandLine.length === 0) {
        this.markContradiction(attempt, '无法确认 PID ' + String(attempt.pid) + ' 仍是原尝试：未记录足够的进程身份（创建时间/命令行）')
        continue
      }
      const lastVerified = this.identityVerifiedAt.get(attempt.id)
      const refreshMs = Math.max(1000, this.pollIntervalMs)
      if (forceIdentityCheck || lastVerified === undefined || Date.now() - lastVerified >= refreshMs) {
        let current: ResearchProcessIdentity | undefined
        try { current = this.processIdentityFn(attempt.pid) } catch { current = undefined }
        if (current === undefined) {
          // A process can exit between liveness and the slower OS probe. Retry
          // once, then confirm liveness before calling this an unknown identity.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80)
          try { current = this.processIdentityFn(attempt.pid) } catch { current = undefined }
          if (current === undefined) {
            let stillAlive: boolean
            try { stillAlive = this.isAliveFn(attempt.pid) } catch { stillAlive = true }
            if (!stillAlive) {
              this.identityVerifiedAt.delete(attempt.id)
              this.finalizeAttempt(attempt.id, attempt.exitCode, undefined)
              continue
            }
            this.markContradiction(attempt, '无法读取 PID ' + String(attempt.pid) + ' 的进程身份，不能确认原尝试仍在运行')
            continue
          }
        }
        if (!sameProcessIdentity(recorded, current)) {
          let stillAlive: boolean
          try { stillAlive = this.isAliveFn(attempt.pid) } catch { stillAlive = true }
          if (!stillAlive) {
            this.identityVerifiedAt.delete(attempt.id)
            this.finalizeAttempt(attempt.id, attempt.exitCode, undefined)
            continue
          }
          this.markContradiction(attempt, 'PID ' + String(attempt.pid) + ' 的进程身份与启动记录不符（可能已被其他进程复用），暂停自动恢复')
          continue
        }
        this.identityVerifiedAt.set(attempt.id, Date.now())
      }
      const batch = this.ledger.getBatch(attempt.batchId)
      if (batch !== undefined && (batch.state === 'running' || batch.state === 'verifying')) {
        if (!this.recoveredAnnounced.has(attempt.id)) {
          this.recoveredAnnounced.add(attempt.id)
          try {
            this.ledger.appendEvent(batch.id, this.nowIso(), 'recovered_running',
              '重启后仍检测到运行中的尝试 ' + attempt.id + '（PID ' + String(attempt.pid) + '，进程身份已核对），继续跟踪，不改写尝试记录')
          } catch { /* ignore audit failure */ }
        }
      } else if (batch !== undefined) {
        this.markContradiction(attempt, '存活进程与批次状态 ' + batch.state + ' 不一致')
      }
    }
  }

  private finalizeAttempt(attemptId: string, exitCode: number | undefined, signal?: string | null): void {
    if (this.closed) return
    const attempt = this.ledger.getAttempt(attemptId)
    if (attempt === undefined || attempt.status !== 'running') return
    const batch = this.ledger.getBatch(attempt.batchId)
    if (batch === undefined) {
      try { this.ledger.updateAttempt(attemptId, { status: 'unknown', message: '批次记录缺失' }) } catch { /* ignore */ }
      return
    }
    const at = this.nowIso()
    try {
      this.ledger.transaction(() => {
        const patch: { endedAt: string; exitCode?: number; message?: string } = { endedAt: at }
        if (exitCode !== undefined) patch.exitCode = exitCode
        else if (attempt.exitCode !== undefined) patch.exitCode = attempt.exitCode
        if (signal !== undefined && signal !== null) patch.message = '进程被信号中断：' + signal
        this.ledger.updateAttempt(attemptId, patch)
        this.ledger.updateBatch(batch.id, { state: 'verifying', updatedAt: at })
        this.ledger.appendEvent(batch.id, at, 'attempt_exited',
          '尝试 ' + attemptId + ' 已退出；exitCode=' + (exitCode !== undefined ? String(exitCode) : attempt.exitCode !== undefined ? String(attempt.exitCode) : '未记录') +
          (signal !== undefined && signal !== null ? '；signal=' + signal : '') + '；进入只读核验')
        this.ledger.appendEvent(batch.id, at, 'verification_started', '开始只读核验尝试 ' + attemptId + ' 的磁盘产物')
      })
    } catch (error) {
      this.recordEvaluationFailure(batch.id, attemptId, error)
      this.identityVerifiedAt.delete(attemptId)
      this.detachChild(attemptId)
      return
    }
    try {
      this.evaluateBatch(batch.id, 'finalize', attemptId, exitCode)
    } catch (error) {
      this.recordEvaluationFailure(batch.id, attemptId, error)
    }
    this.detachChild(attemptId)
  }

  async recover(): Promise<void> {
    this.assertOpen()
    this.pollActiveAttempts(true)
    const activeBatches = new Set(this.ledger.listActiveAttempts().map(attempt => attempt.batchId))
    for (const batch of this.ledger.listBatches()) {
      if (this.closed) return
      if (activeBatches.has(batch.id)) continue
      this.evaluateBatch(batch.id, 'recover')
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    for (const attemptId of [...this.childCleanups.keys()]) this.detachChild(attemptId)
    this.childCleanups.clear()
    this.children.clear()
    this.ledger.close()
  }


  private emptyScan(derived: KvDerived): KvScan {
    const subtasks = {} as Record<ResearchSubtaskName, import('./research-adapter.ts').KvSubtaskScan>
    for (const name of RESEARCH_SUBTASKS) {
      const spec = derived.subtasks[name]
      subtasks[name] = {
        verifiedItems: 0, verifiedRows: 0, verifiedIds: [], missingIds: spec === undefined ? [] : [...spec.itemIds],
        anomalies: [], evidencePaths: [], artifacts: [],
      }
    }
    return {
      subtasks,
      crossAnomalies: [],
      run: { present: false, anomalies: [] },
      consistency: { present: false, anomalies: [] },
      markers: { pilot: { present: false }, stage1: { present: false }, stage2: { present: false } },
    }
  }

  private evaluateBatch(
    batchId: string,
    mode: 'import' | 'finalize' | 'recover' | 'tick' | 'report',
    finalizingAttemptId?: string,
    exitCodeOverride?: number,
  ): void {
    if (this.closed) return
    const ledger = this.ledger
    const batch = ledger.getBatch(batchId)
    if (batch === undefined) return
    const derived = batch.derived as KvDerived
    const at = this.nowIso()
    const runDir = batch.runDir
    const attempts = ledger.listAttempts(batch.id)
    const oldSubs = ledger.getSubtasks(batch.id)
    const oldSubByName = new Map<ResearchSubtaskName, ResearchSubtaskRow>(oldSubs.map(sub => [sub.name, sub]))
    const oldChecks = ledger.listChecks(batch.id)
    const rawAnomalies: ResearchAnomaly[] = []
    const addAnomaly = (anomaly: ResearchAnomaly, defaultSub?: ResearchSubtaskName): void => {
      rawAnomalies.push(defaultSub !== undefined && anomaly.subtask === undefined ? { ...anomaly, subtask: defaultSub } : { ...anomaly })
    }
    const identity: KvExpectedIdentity = {
      model: batch.model, revision: batch.revision, dtype: batch.dtype, split: batch.split,
      datasetSha256: batch.dataSha256, implementation: batch.implementation,
      ...(batch.seed === undefined ? {} : { seed: batch.seed }),
    }
    let scan: KvScan
    let scanFailed = false
    try {
      scan = scanKvResults(runDir, derived, identity)
    } catch (error) {
      scanFailed = true
      scan = this.emptyScan(derived)
      addAnomaly({ code: 'scan_failed', message: '只读核验无法完成：' + errorText(error), preserved: true })
    }

    for (const name of RESEARCH_SUBTASKS) {
      const subtaskScan = scan.subtasks[name]
      if (subtaskScan === undefined) {
        addAnomaly({ code: 'scan_failed', message: '扫描结果缺少子任务 ' + name, preserved: true }, name)
        continue
      }
      for (const anomaly of subtaskScan.anomalies ?? []) addAnomaly(anomaly, name)
    }
    for (const anomaly of scan.crossAnomalies ?? []) addAnomaly(anomaly)
    for (const anomaly of scan.run.anomalies ?? []) addAnomaly(anomaly)
    for (const anomaly of scan.consistency.anomalies ?? []) addAnomaly(anomaly)

    const dataComplete: Record<ResearchSubtaskName, boolean> = {
      history: false, recall: false, layers: false, select: false, retrieval: false,
    }
    const missingById = {} as Record<ResearchSubtaskName, readonly string[]>
    const evidenceById = {} as Record<ResearchSubtaskName, readonly string[]>
    const progressById = {} as Record<ResearchSubtaskName, string | undefined>
    const verifiedCounts = {} as Record<ResearchSubtaskName, { items: number; rows: number }>
    for (const name of RESEARCH_SUBTASKS) {
      const subtaskScan = scan.subtasks[name]
      const spec = derived.subtasks[name]
      if (subtaskScan === undefined || spec === undefined) {
        missingById[name] = []
        evidenceById[name] = []
        progressById[name] = undefined
        verifiedCounts[name] = { items: 0, rows: 0 }
        continue
      }
      const verifiedIds = Array.isArray(subtaskScan.verifiedIds) ? subtaskScan.verifiedIds : []
      const idSet = new Set(verifiedIds)
      const missing = Array.isArray(subtaskScan.missingIds) ? [...subtaskScan.missingIds] : [...spec.itemIds]
      const evidence = dedupeStrings(subtaskScan.evidencePaths ?? [])
      let complete = subtaskScan.verifiedItems === spec.itemIds.length &&
        subtaskScan.verifiedRows === spec.expectedRows &&
        verifiedIds.length === spec.itemIds.length &&
        idSet.size === spec.itemIds.length &&
        spec.itemIds.every(id => idSet.has(id)) &&
        missing.length === 0
      if (verifiedIds.length !== idSet.size) {
        addAnomaly({ code: 'duplicate_verified_item', message: '核验结果含重复条目编号：' + name, subtask: name, preserved: true })
        complete = false
      }
      if (complete && evidence.length === 0) {
        addAnomaly({ code: 'evidence_missing', message: '子任务 ' + name + ' 缺少可追溯证据路径', subtask: name, path: join(runDir, name), preserved: true })
        complete = false
      }
      if (complete) {
        const artifacts = subtaskScan.artifacts ?? []
        for (const filename of REQUIRED_ARTIFACTS[name]) {
          const artifact = artifacts.find(item => basename(item.path).toLowerCase() === filename.toLowerCase())
          if (artifact === undefined || !artifact.present) {
            addAnomaly({
              code: 'artifact_missing', message: '缺少必需产物 ' + filename, subtask: name,
              path: artifact === undefined ? join(runDir, name, filename) : artifact.path, preserved: true,
            })
            complete = false
          } else if (artifact.size === 0) {
            addAnomaly({
              code: 'artifact_empty', message: '必需产物为空：' + filename, subtask: name,
              path: artifact.path, preserved: true,
            })
            complete = false
          }
        }
      }
      dataComplete[name] = complete
      missingById[name] = missing
      evidenceById[name] = evidence
      progressById[name] = subtaskScan.lastProgressAt
      verifiedCounts[name] = { items: subtaskScan.verifiedItems, rows: subtaskScan.verifiedRows }
    }

    const runOk = scan.run.present && (scan.run.anomalies?.length ?? 0) === 0
    const consistencyOk = scan.consistency.present && scan.consistency.ok === true && (scan.consistency.anomalies?.length ?? 0) === 0
    const anyDataComplete = RESEARCH_SUBTASKS.some(name => dataComplete[name])
    if (!scanFailed && anyDataComplete) {
      if (!scan.run.present) {
        addAnomaly({ code: 'run_missing', message: '缺少运行身份记录 run.json', path: join(runDir, 'run.json'), preserved: true })
      }
      if (!scan.consistency.present) {
        addAnomaly({ code: 'consistency_missing', message: '缺少一致性检查记录 consistency.json', path: join(runDir, 'consistency.json'), preserved: true })
      } else if (scan.consistency.ok !== true && (scan.consistency.anomalies?.length ?? 0) === 0) {
        addAnomaly({ code: 'consistency_failed', message: '一致性检查未通过', path: join(runDir, 'consistency.json'), preserved: true })
      }
    }

    const markerValid: Record<ResearchActionName, boolean> = { pilot: false, stage1: false, stage2: false }
    const markerAttempt = {} as Partial<Record<ResearchActionName, string>>
    for (const action of RESEARCH_ACTIONS) {
      const marker = scan.markers[action] ?? { present: false }
      if (!marker.present) continue
      const markerPath = join(runDir, 'last-' + action + '.json')
      const totals = derived.totals[ACTION_TOTAL_KEY[action]]
      const status = typeof marker.status === 'string' ? marker.status.toLowerCase() : undefined
      let problem: string | undefined
      if (typeof marker.attemptId !== 'string' || marker.attemptId.length === 0) {
        problem = '缺少 attemptId，旧标记不能证明本次执行'
      } else if (marker.action !== action) {
        problem = 'action 字段缺失或与文件名动作不符'
      } else if (status === undefined || !SUCCESS_STATUSES.has(status)) {
        problem = 'status 缺失或不是成功状态'
      } else if (marker.exitCode !== 0) {
        problem = 'exitCode 缺失或非 0'
      } else if (totals === undefined || marker.itemCount !== totals.expectedItems || marker.rowCount !== totals.expectedRows) {
        problem = 'itemCount/rowCount 与动作范围不一致'
      } else if (!attempts.some(item => item.id === marker.attemptId && item.action === action && item.batchId === batch.id)) {
        problem = 'attemptId 不对应本批次该动作的登记尝试'
      }
      if (problem !== undefined) {
        // An imported directory may legitimately come from another Host or
        // an older run: such a marker is simply not proof of a *current*
        // attempt, and the data remains data-only. Only when this batch has
        // a registered attempt for the action does a contradicting or stale
        // marker become a blocking evidence anomaly (e.g. tampering after a
        // verified attempt).
        if (attempts.some(item => item.action === action && item.batchId === batch.id)) {
          for (const sub of ACTION_SUBTASKS[action]) {
            addAnomaly({
              code: 'marker_invalid', message: '动作标记不能作为本次成功证据：' + problem, subtask: sub,
              path: markerPath, preserved: true,
            })
          }
        }
      } else {
        markerValid[action] = true
        markerAttempt[action] = marker.attemptId!
      }
    }

    const totalsKey = (action: ResearchActionName): 'pilot' | 'stage1' | 'stage2' => ACTION_TOTAL_KEY[action]
    const layerScan = scan.subtasks.layers
    const pilotTotals = derived.totals[totalsKey('pilot')]
    const pilotDataComplete = layerScan !== undefined && pilotTotals !== undefined &&
      Array.isArray(layerScan.verifiedIds) && layerScan.verifiedIds.includes(derived.pilotItem) &&
      !(layerScan.missingIds ?? []).includes(derived.pilotItem) &&
      layerScan.verifiedItems >= pilotTotals.expectedItems &&
      layerScan.verifiedRows >= pilotTotals.expectedRows &&
      evidenceById.layers.length > 0
    const actionDataComplete: Record<ResearchActionName, boolean> = {
      pilot: pilotDataComplete,
      stage1: dataComplete.history && dataComplete.recall && dataComplete.layers,
      stage2: dataComplete.select && dataComplete.retrieval,
    }

    let uniqueAll = dedupeAnomalies(rawAnomalies)
    const actionGate = (action: ResearchActionName): boolean =>
      uniqueAll.every(anomaly => anomaly.subtask === undefined || ACTION_SUBTASKS[action].includes(anomaly.subtask)) &&
      runOk && consistencyOk

    const newAttempts: ResearchAttemptRow[] = attempts.map(attempt => ({ ...attempt }))
    let finalizingStatus: 'verified' | 'failed' | 'interrupted' | undefined
    if (finalizingAttemptId !== undefined) {
      const index = newAttempts.findIndex(attempt => attempt.id === finalizingAttemptId)
      if (index >= 0) {
        const current = newAttempts[index]!
        if (current.status === 'running') {
          const exitCode = exitCodeOverride !== undefined ? exitCodeOverride : current.exitCode
          const success = markerValid[current.action] &&
            markerAttempt[current.action] === current.id &&
            actionDataComplete[current.action] &&
            actionGate(current.action) &&
            (exitCode === undefined || exitCode === 0)
          if (success) {
            const markerExit = scan.markers[current.action]?.exitCode
            const inferredExit = exitCode !== undefined ? exitCode : (markerExit === 0 ? 0 : undefined)
            newAttempts[index] = {
              ...current, status: 'verified', endedAt: current.endedAt ?? at,
              ...(inferredExit === undefined ? {} : { exitCode: inferredExit }),
            }
            finalizingStatus = 'verified'
          } else {
            const message = current.message !== undefined ? current.message
              : exitCode !== undefined && exitCode !== 0
                ? '进程已退出，exitCode=' + String(exitCode) + '，未取得可追溯成功证据'
                : '进程已退出，未取得可追溯成功证据'
            newAttempts[index] = {
              ...current, status: 'interrupted', endedAt: current.endedAt ?? at,
              ...(exitCode === undefined ? {} : { exitCode }), message,
            }
            finalizingStatus = 'interrupted'
          }
        } else {
          finalizingStatus = current.status === 'verified' ? 'verified' : current.status === 'failed' ? 'failed' : 'interrupted'
        }
      }
    }

    const hasVerified: Record<ResearchActionName, boolean> = {
      pilot: newAttempts.some(attempt => attempt.action === 'pilot' && attempt.status === 'verified'),
      stage1: newAttempts.some(attempt => attempt.action === 'stage1' && attempt.status === 'verified'),
      stage2: newAttempts.some(attempt => attempt.action === 'stage2' && attempt.status === 'verified'),
    }
    for (const action of RESEARCH_ACTIONS) {
      if (!hasVerified[action]) continue
      if (!markerValid[action] && scan.markers[action]?.present !== true) {
        for (const sub of ACTION_SUBTASKS[action]) {
          addAnomaly({
            code: 'marker_missing', message: '已核验动作缺少成功证据 last-' + action + '.json', subtask: sub,
            path: join(runDir, 'last-' + action + '.json'), preserved: true,
          })
        }
      }
    }
    const regressionNames = new Set<ResearchSubtaskName>()
    for (const name of RESEARCH_SUBTASKS) {
      const action = derived.subtasks[name]?.action
      if (action !== undefined && hasVerified[action] && !dataComplete[name]) regressionNames.add(name)
    }
    if (hasVerified.pilot && !pilotDataComplete) regressionNames.add('layers')
    for (const name of regressionNames) {
      const missing = missingById[name] ?? []
      if (missing.length > 0) {
        for (const itemId of missing) {
          addAnomaly({
            code: 'missing_item', message: '先前已核验的预期条目缺失：' + itemId, subtask: name,
            itemId, path: join(runDir, name, 'by_item', itemId + '.json'), preserved: true,
          })
        }
      } else {
        addAnomaly({
          code: 'verification_regressed', message: '先前已核验的子任务数据不再完整或不再满足验收条件：' + name,
          subtask: name, preserved: true,
        })
      }
    }
    uniqueAll = dedupeAnomalies(rawAnomalies)

    const verifiedActions = new Set<ResearchActionName>()
    for (const action of RESEARCH_ACTIONS) if (hasVerified[action]) verifiedActions.add(action)

    const newStates: ComputedSubtask[] = []
    for (const name of RESEARCH_SUBTASKS) {
      const spec = derived.subtasks[name]!
      const perSub = uniqueAll.filter(anomaly => anomaly.subtask === undefined || anomaly.subtask === name)
      const complete = dataComplete[name]
      let verification: ResearchVerificationState
      if (perSub.length > 0) verification = 'failed'
      else if (complete && verifiedActions.has(spec.action)) verification = 'verified'
      else if (complete) verification = 'data_only'
      else verification = 'pending'
      const old = oldSubByName.get(name)
      let blockedReason: string | undefined
      if (perSub.length > 0) {
        blockedReason = '核验未通过：' + shortText(String(perSub[0]!.code) + ': ' + perSub[0]!.message, 400)
      } else if (verification === 'data_only') {
        blockedReason = '数据已核对，执行状态未证实'
      } else if (verification === 'pending' && finalizingStatus !== undefined && finalizingStatus !== 'verified' && (missingById[name]?.length ?? 0) > 0) {
        blockedReason = '缺少 ' + String(missingById[name]!.length) + ' 个预期条目'
      } else if (verification === 'pending' && old?.blockedReason !== undefined) {
        blockedReason = old.blockedReason
      }
      const progress = progressById[name]
      const state: ComputedSubtask = {
        name, verification, verifiedItems: verifiedCounts[name]?.items ?? 0, verifiedRows: verifiedCounts[name]?.rows ?? 0,
        missingItems: missingById[name] ?? [], anomalies: perSub, evidencePaths: evidenceById[name] ?? [],
        ...(progress === undefined ? {} : { lastProgressAt: progress }),
        ...(blockedReason === undefined ? {} : { blockedReason }),
      }
      newStates.push(state)
    }
    const newStateByName = new Map<ResearchSubtaskName, ComputedSubtask>(newStates.map(state => [state.name, state]))

    if (finalizingAttemptId !== undefined) {
      const index = newAttempts.findIndex(attempt => attempt.id === finalizingAttemptId)
      if (index >= 0) {
        const action = newAttempts[index]!.action
        const actionEvidence: string[] = []
        for (const subName of ACTION_SUBTASKS[action]) {
          for (const path of newStateByName.get(subName)?.evidencePaths ?? []) actionEvidence.push(path)
        }
        if (actionEvidence.length > 0) {
          identifyEvidence: {
            for (const extraFile of ['last-' + action + '.json', 'run.json', 'consistency.json']) {
              const path = join(runDir, extraFile)
              if (isFile(path)) actionEvidence.push(path)
            }
          }
        }
        if (actionEvidence.length > 0) {
          const checksums: Record<string, string> = {}
          for (const path of actionEvidence) {
            const hash = sha256File(path)
            if (hash !== undefined) checksums[path] = hash
          }
          newAttempts[index] = { ...newAttempts[index]!, evidencePaths: dedupeStrings(actionEvidence), evidenceChecksums: checksums }
        }
      }
    }

    const checks: ResearchCheck[] = []
    const layerEvidence = newStateByName.get('layers')?.evidencePaths ?? []
    const pilotMatches = layerEvidence.filter(path => basename(path).toLowerCase() === (derived.pilotItem + '.json').toLowerCase())
    const pilotEvidence = pilotMatches.length > 0 ? pilotMatches : (layerEvidence.length > 0 ? layerEvidence : [join(runDir, 'layers', 'by_item', derived.pilotItem + '.json')])
    const pilotOk = pilotDataComplete && (hasVerified.pilot || newStateByName.get('layers')?.verification === 'verified')
    checks.push({
      id: 'PC-01', label: 'pilot 首篇试跑 layers/' + derived.pilotItem + ' 的预期 ' + String(pilotTotals?.expectedRows ?? 0) + ' 行齐全、唯一且有成功执行证据',
      scope: 'program_completion', ok: pilotOk, evidence: pilotEvidence,
      ...(pilotOk ? {} : { note: pilotDataComplete ? '缺少本次 pilot 的成功执行证据' : '尚未取得 pilot 条目的完整数据或存在异常' }),
    })
    const subtaskCheckNames: readonly [ResearchSubtaskName, string][] = [
      ['history', 'PC-02'], ['recall', 'PC-03'], ['layers', 'PC-04'], ['select', 'PC-05'], ['retrieval', 'PC-06'],
    ]
    for (const [name, id] of subtaskCheckNames) {
      const state = newStateByName.get(name)!
      const evidence = state.evidencePaths.length > 0 ? [...state.evidencePaths] : [join(runDir, name)]
      let note: string | undefined
      if (state.verification === 'data_only') note = '数据已核对，执行状态未证实'
      else if (state.verification === 'failed') note = '核验未通过，存在异常'
      else if (state.verification === 'pending') note = '待完成或缺少数据'
      checks.push({
        id, label: RESEARCH_SUBTASK_LABELS[name] + '：完整且唯一的预期条目、必需产物与本次成功证据',
        scope: 'program_completion', ok: state.verification === 'verified', evidence,
        ...(note === undefined ? {} : { note }),
      })
    }
    const runEvidence = [join(runDir, 'run.json')]
    checks.push({
      id: 'PC-07', label: 'run.json 运行身份与计划（model/revision/dtype/split/seed/数据集/实现指纹）一致',
      scope: 'program_completion', ok: runOk, evidence: runEvidence,
      ...(runOk ? {} : { note: 'run.json 缺失、损坏或运行身份不一致' }),
    })
    const consistencyEvidence = [join(runDir, 'consistency.json')]
    checks.push({
      id: 'PC-08', label: 'consistency.json 一致性检查通过（缺失或失败不能通过）',
      scope: 'program_completion', ok: consistencyOk, evidence: consistencyEvidence,
      ...(consistencyOk ? {} : { note: 'consistency.json 缺失、损坏或检查未通过' }),
    })
    const provisionalComplete = uniqueAll.length === 0 && newStates.every(state => state.verification === 'verified') &&
      checks.every(check => check.ok)
    const unknownAttempt = newAttempts.find(attempt => attempt.status === 'unknown')
    let contradiction: string | undefined
    if (finalizingAttemptId === undefined && (batch.state === 'running' || batch.state === 'verifying') &&
      !newAttempts.some(attempt => attempt.status === 'running') && !provisionalComplete) {
      contradiction = '记录矛盾：批次状态为 ' + batch.state + '，但没有可跟踪的运行中尝试'
    }
    const allEvidence: string[] = []
    for (const state of newStates) for (const path of state.evidencePaths) allEvidence.push(path)
    checks.push({
      id: 'PC-09', label: '程序完成完整性：五子任务全部 verified、无未处理异常、全部检查通过',
      scope: 'program_completion', ok: provisionalComplete && unknownAttempt === undefined && contradiction === undefined,
      evidence: allEvidence.length > 0 ? dedupeStrings(allEvidence) : [batch.planFile],
      ...(provisionalComplete && unknownAttempt === undefined && contradiction === undefined ? {} : { note: '仍有未完成的检查项、异常或记录矛盾' }),
    })
    const validation = validateResearchChecks(checks)
    const allChecksPass = validation.ok && checks.every(check => check.ok)
    let programCompletion: 'pending' | 'pass' | 'fail'
    if (allChecksPass && unknownAttempt === undefined && contradiction === undefined) programCompletion = 'pass'
    else if (uniqueAll.length > 0 || newStates.some(state => state.verification === 'failed') ||
      batch.programCompletion === 'pass' || finalizingStatus === 'failed') programCompletion = 'fail'
    else programCompletion = 'pending'

    let nextState: ResearchTaskState
    if (newAttempts.some(attempt => attempt.status === 'running')) nextState = 'running'
    else if (unknownAttempt !== undefined || contradiction !== undefined || uniqueAll.length > 0) nextState = 'needs_attention'
    else if (programCompletion === 'pass') nextState = 'completed'
    else if (finalizingStatus === 'verified') nextState = 'awaiting_authorization'
    else if (finalizingStatus === 'interrupted') nextState = 'interrupted'
    else if (batch.state === 'interrupted') nextState = 'interrupted'
    else if (batch.state === 'needs_attention') nextState = 'needs_attention'
    else if (batch.state === 'completed') nextState = 'needs_attention'
    else nextState = 'awaiting_authorization'

    let nextBlock: string | undefined
    if (unknownAttempt !== undefined) nextBlock = '记录矛盾：' + (unknownAttempt.message ?? '存在状态不明的尝试')
    else if (contradiction !== undefined) nextBlock = contradiction
    else if (uniqueAll.length > 0) nextBlock = '核验未通过：' + shortText(String(uniqueAll[0]!.code) + ': ' + uniqueAll[0]!.message, 400)
    else if (programCompletion === 'pass') nextBlock = undefined
    else if (finalizingStatus === 'interrupted') nextBlock = '执行已结束但未取得可追溯的成功证据（interrupted）'
    else if (finalizingStatus === 'verified') nextBlock = undefined
    else if (newStates.some(state => state.verification === 'data_only')) nextBlock = '数据已核对，执行状态未证实'
    else if (batch.blockedReason !== undefined) nextBlock = batch.blockedReason
    else nextBlock = undefined

    let newItems = 0
    let newRows = 0
    for (const state of newStates) { newItems += state.verifiedItems; newRows += state.verifiedRows }

    const beforeSub = RESEARCH_SUBTASKS.map(name => {
      const old = oldSubByName.get(name)
      return old === undefined ? JSON.stringify(['absent', name]) : subSnapshot({
        name: old.name, verification: old.verification, verifiedItems: old.verifiedItems, verifiedRows: old.verifiedRows,
        missingItems: old.missingItems, anomalies: old.anomalies, evidencePaths: old.evidencePaths,
        ...(old.lastProgressAt === undefined ? {} : { lastProgressAt: old.lastProgressAt }),
        ...(old.blockedReason === undefined ? {} : { blockedReason: old.blockedReason }),
      })
    })
    let oldItems = 0
    let oldRows = 0
    for (const sub of oldSubs) { oldItems += sub.verifiedItems; oldRows += sub.verifiedRows }
    const beforeSignature = JSON.stringify({
      state: batch.state, programCompletion: batch.programCompletion, items: oldItems, rows: oldRows,
      anomalies: batch.anomalies, blockedReason: batch.blockedReason ?? null,
      subtasks: beforeSub, attempts: attempts.map(attemptSnapshot), checks: oldChecks.map(checkSnapshot),
    })
    const afterSignature = JSON.stringify({
      state: nextState, programCompletion, items: newItems, rows: newRows,
      anomalies: uniqueAll.length, blockedReason: nextBlock ?? null,
      subtasks: newStates.map(subSnapshot), attempts: newAttempts.map(attemptSnapshot), checks: checks.map(checkSnapshot),
    })
    if (beforeSignature === afterSignature) return

    const events: { kind: string; detail: string }[] = []
    const oldFinalizing = finalizingAttemptId === undefined ? undefined : attempts.find(attempt => attempt.id === finalizingAttemptId)
    const newFinalizing = finalizingAttemptId === undefined ? undefined : newAttempts.find(attempt => attempt.id === finalizingAttemptId)
    if (oldFinalizing !== undefined && newFinalizing !== undefined && oldFinalizing.status === 'running' && newFinalizing.status !== 'running') {
      if (newFinalizing.status === 'verified') {
        events.push({ kind: 'verification_passed', detail: '尝试 ' + newFinalizing.id + ' 通过核验并绑定本次成功证据（动作 ' + newFinalizing.action + '）' })
      } else if (newFinalizing.status === 'failed') {
        events.push({ kind: 'verification_failed', detail: '尝试 ' + newFinalizing.id + ' 未能通过核验：' + (newFinalizing.message ?? '') })
      } else {
        events.push({ kind: 'interruption', detail: '尝试 ' + newFinalizing.id + ' 未取得可追溯的成功证据，已记录中断：' + (newFinalizing.message ?? '') })
      }
    }
    if (newStates.some(state => state.verification === 'data_only') && !oldSubs.some(state => state.verification === 'data_only')) {
      events.push({ kind: 'verification_data_only', detail: '数据已核对，执行状态未证实' })
    }
    if (nextState === 'needs_attention' && batch.state !== 'needs_attention') {
      events.push({ kind: 'needs_attention', detail: nextBlock ?? '需人工处理' })
    }
    if (programCompletion === 'pass' && batch.programCompletion !== 'pass') {
      events.push({ kind: 'verification_passed', detail: '程序完成完整性检查通过：' + String(newItems) + ' 条预期条目、' + String(newRows) + ' 条测量行全部 verified' })
    }

    ledger.transaction(() => {
      for (let index = 0; index < newAttempts.length; index += 1) {
        const before = attempts[index]
        const after = newAttempts[index]!
        if (before === undefined || attemptSnapshot(before) === attemptSnapshot(after)) continue
        ledger.updateAttempt(after.id, {
          status: after.status,
          evidencePaths: after.evidencePaths,
          evidenceChecksums: after.evidenceChecksums,
          ...(after.endedAt === undefined ? {} : { endedAt: after.endedAt }),
          ...(after.exitCode === undefined ? {} : { exitCode: after.exitCode }),
          ...(after.message === undefined ? {} : { message: after.message }),
        })
      }
      for (const state of newStates) {
        ledger.updateSubtask(batch.id, state.name, {
          verification: state.verification, verifiedItems: state.verifiedItems, verifiedRows: state.verifiedRows,
          missingItems: state.missingItems, anomalies: state.anomalies, evidencePaths: state.evidencePaths,
          lastProgressAt: state.lastProgressAt ?? null, blockedReason: state.blockedReason ?? null,
        })
      }
      ledger.updateBatch(batch.id, {
        state: nextState, updatedAt: at, verifiedItems: newItems, verifiedRows: newRows, anomalies: uniqueAll.length,
        blockedReason: nextBlock ?? null, programCompletion, lastScanAt: at,
      })
      ledger.replaceChecks(batch.id, checks)
      for (const event of events) ledger.appendEvent(batch.id, at, event.kind, event.detail)
    })
  }


  tick(): { reminders: number; modelCalls: 0 } {
    this.assertOpen()
    this.pollActiveAttempts()
    const activeBatches = new Set(this.ledger.listActiveAttempts().map(attempt => attempt.batchId))
    for (const batch of this.ledger.listBatches()) {
      if (this.closed) break
      if (activeBatches.has(batch.id)) continue
      this.evaluateBatch(batch.id, 'tick')
    }
    return { reminders: this.applyReminders(), modelCalls: 0 }
  }

  private applyReminders(): number {
    if (this.closed) return 0
    let count = 0
    const now = Date.parse(this.nowIso())
    for (const batch of this.ledger.listBatches()) {
      if (batch.state !== 'running') continue
      const active = this.ledger.listActiveAttempts().filter(attempt => attempt.batchId === batch.id)
      if (active.length === 0) continue
      let newest = 0
      for (const attempt of active) {
        const started = Date.parse(attempt.startedAt)
        if (Number.isFinite(started) && started > newest) newest = started
      }
      const mtime = newestMtimeMs(batch.runDir)
      if (mtime !== undefined && mtime > newest) newest = mtime
      const lastReminder = batch.lastReminderAt === undefined ? undefined : Date.parse(batch.lastReminderAt)
      if (now - newest < this.reminderAfterMs) continue
      if (lastReminder !== undefined && Number.isFinite(lastReminder) && now - lastReminder < this.reminderAfterMs) continue
      const at = this.nowIso()
      try {
        this.ledger.transaction(() => {
          this.ledger.appendEvent(batch.id, at, 'reminder',
            '长时间没有新文件：运行中尝试已超过 ' + String(this.reminderAfterMs) + ' ms 没有新进度（仅提醒，不自动重试、不自动调参）')
          this.ledger.updateBatch(batch.id, { lastReminderAt: at })
        })
        count += 1
      } catch { /* a reminder failure must not break the ticker */ }
    }
    return count
  }

  board(): ResearchBoardView {
    this.assertOpen()
    const config = this.ledger.config()
    return {
      enabled: config.enabled,
      summaryEnabled: config.summaryEnabled,
      batches: config.enabled ? this.ledger.listBatches().map(batch => this.batchView(batch)) : [],
    }
  }

  detail(id: string): ResearchDetailView | undefined {
    this.assertOpen()
    if (typeof id !== 'string') return undefined
    const batch = this.ledger.getBatch(id)
    if (batch === undefined) return undefined
    return { batch: this.batchView(batch), events: this.ledger.listEvents(id) }
  }

  private attemptView(attempt: ResearchAttemptRow): ResearchAttemptView {
    return {
      id: attempt.id, action: attempt.action, attemptNo: attempt.attemptNo, status: attempt.status,
      ...(attempt.pid === undefined ? {} : { pid: attempt.pid }),
      startedAt: attempt.startedAt,
      ...(attempt.endedAt === undefined ? {} : { endedAt: attempt.endedAt }),
      ...(attempt.exitCode === undefined ? {} : { exitCode: attempt.exitCode }),
      ...(attempt.message === undefined ? {} : { message: attempt.message }),
      evidencePaths: attempt.evidencePaths,
      ...(Object.keys(attempt.evidenceChecksums ?? {}).length === 0 ? {} : { evidenceChecksums: attempt.evidenceChecksums }),
      ...(attempt.processIdentity === undefined ? {} : { processIdentity: attempt.processIdentity }),
    }
  }

  private authorizationView(auth: ReturnType<ResearchLedger['listAuthorizations']>[number]): ResearchAuthorizationView {
    return {
      id: auth.id, action: auth.action, resources: auth.resources, grantedAt: auth.grantedAt,
      ...(auth.consumedAt === undefined ? {} : { consumedAt: auth.consumedAt }),
      ...(auth.consumedByAttemptId === undefined ? {} : { consumedByAttemptId: auth.consumedByAttemptId }),
    }
  }

  private reportView(report: ReturnType<ResearchLedger['listReports']>[number]): ResearchReportView {
    return {
      id: report.id, kind: report.kind, createdAt: report.createdAt, path: report.path, sha256: report.sha256,
      summaryStatus: report.summaryStatus,
      ...(report.summaryNote === undefined ? {} : { summaryNote: report.summaryNote }),
    }
  }

  private batchView(batch: ResearchBatchRow): ResearchBatchView {
    const project = this.ledger.getProject(batch.projectId)
    const derived = batch.derived as KvDerived
    const existing = new Map<ResearchSubtaskName, ResearchSubtaskRow>()
    for (const subtask of this.ledger.getSubtasks(batch.id)) existing.set(subtask.name, subtask)
    const subtasks: ResearchSubtaskView[] = RESEARCH_SUBTASKS.map(name => {
      const spec = derived.subtasks[name]
      const row = existing.get(name)
      const expectedItems = spec === undefined ? 0 : spec.itemIds.length
      const expectedRows = spec === undefined ? 0 : spec.expectedRows
      const action: 'stage1' | 'stage2' = spec?.action ?? (name === 'history' || name === 'recall' || name === 'layers' ? 'stage1' : 'stage2')
      if (row === undefined) {
        return {
          name, action, expectedItems, verifiedItems: 0, expectedRows, verifiedRows: 0,
          missingItems: spec === undefined ? [] : [...spec.itemIds], anomalies: [], evidencePaths: [],
          verification: 'pending',
        }
      }
      return {
        name, action, expectedItems, verifiedItems: row.verifiedItems, expectedRows, verifiedRows: row.verifiedRows,
        missingItems: row.missingItems, anomalies: row.anomalies, evidencePaths: row.evidencePaths,
        ...(row.lastProgressAt === undefined ? {} : { lastProgressAt: row.lastProgressAt }),
        ...(row.blockedReason === undefined ? {} : { blockedReason: row.blockedReason }),
        verification: row.verification,
      }
    })
    return {
      id: batch.id, title: batch.title, projectId: batch.projectId, projectName: project?.name ?? '未知项目',
      simulated: project?.simulated ?? false, createdAt: batch.createdAt, updatedAt: batch.updatedAt, state: batch.state,
      model: batch.model, revision: batch.revision, dtype: batch.dtype, tag: batch.tag, split: batch.split,
      ...(batch.seed === undefined ? {} : { seed: batch.seed }),
      planSha256: batch.planSha256, dataSha256: batch.dataSha256, implementation: batch.implementation,
      runDir: batch.runDir, expectedItems: batch.expectedItems, expectedRows: batch.expectedRows,
      verifiedItems: batch.verifiedItems, verifiedRows: batch.verifiedRows, anomalies: batch.anomalies,
      subtasks,
      attempts: this.ledger.listAttempts(batch.id).map(attempt => this.attemptView(attempt)),
      authorizations: this.ledger.listAuthorizations(batch.id).map(auth => this.authorizationView(auth)),
      checks: this.ledger.listChecks(batch.id),
      reports: this.ledger.listReports(batch.id).map(report => this.reportView(report)),
      ...(batch.blockedReason === undefined ? {} : { blockedReason: batch.blockedReason }),
      programCompletion: batch.programCompletion,
      researchInterpretation: 'not_evaluated',
    }
  }

  private durationMeasurement(batch: ResearchBatchRow): { seconds?: number; text: string } {
    const attempts = this.ledger.listAttempts(batch.id)
    let totalMs = 0
    let ended = 0
    for (const attempt of attempts) {
      if (attempt.endedAt === undefined) continue
      const start = Date.parse(attempt.startedAt)
      const end = Date.parse(attempt.endedAt)
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
        totalMs += end - start
        ended += 1
      }
    }
    if (ended === 0) return { text: '耗时：未记录' }
    return { seconds: Number((totalMs / 1000).toFixed(3)), text: '耗时：' + (totalMs / 1000).toFixed(3) + ' 秒（按 ' + String(ended) + ' 次已结束尝试的起止时间求和）' }
  }

  private renderReport(batch: ResearchBatchRow, view: ResearchBatchView, kind: 'batch' | 'anomaly', reportId: string, createdAt: string): string {
    const lines: string[] = []
    const simulated = view.simulated
    lines.push('# 科研批次报告' + (kind === 'anomaly' ? '（异常批次）' : ''))
    lines.push('')
    lines.push('- 报告编号：' + reportId)
    lines.push('- 批次：' + view.id)
    lines.push('- 标题：' + view.title)
    lines.push('- 生成时间：' + createdAt)
    lines.push('- 报告类型：' + (kind === 'anomaly' ? '异常批次报告' : '批次报告'))
    lines.push('- 状态：' + RESEARCH_STATE_LABELS[view.state] + '（' + view.state + '）')
    lines.push('- 数据性质：' + (simulated ? '模拟数据（batch.simulated=true，离线模拟执行，未使用真实模型或 GPU）' : '非模拟数据（batch.simulated=false）'))
    lines.push('')
    lines.push('## 版本')
    lines.push('')
    lines.push('- 模型：' + view.model + '；revision：' + view.revision)
    lines.push('- dtype：' + view.dtype + '；tag：' + view.tag + '；split：' + view.split + (view.seed === undefined ? '' : '；seed：' + String(view.seed)))
    lines.push('- 计划 SHA-256：' + view.planSha256)
    lines.push('- 数据清单 SHA-256：' + view.dataSha256)
    lines.push('- 实现指纹（SHA-256）：')
    for (const [name, hash] of Object.entries(view.implementation)) lines.push('  - scripts/' + name + '：' + hash)
    lines.push('')
    lines.push('## 完成度')
    lines.push('')
    lines.push('- 已完成预期条目：' + String(view.verifiedItems) + ' / ' + String(view.expectedItems))
    lines.push('- 已完成测量行：' + String(view.verifiedRows) + ' / ' + String(view.expectedRows))
    lines.push('- 异常计数：' + String(view.anomalies))
    lines.push('- 程序完成：' + view.programCompletion)
    lines.push('- 科研假设：not_evaluated（未评估）')
    lines.push('')
    lines.push('## 子任务')
    lines.push('')
    lines.push('| 子任务 | 动作 | 核验状态 | 已验证条目/预计 | 已验证行/预计 | 缺失条目数 | 异常数 | 阻塞原因 |')
    lines.push('|---|---|---|---:|---:|---:|---:|---|')
    for (const subtask of view.subtasks) {
      lines.push('| ' + subtask.name + ' | ' + subtask.action + ' | ' + subtask.verification + ' | ' +
        String(subtask.verifiedItems) + '/' + String(subtask.expectedItems) + ' | ' +
        String(subtask.verifiedRows) + '/' + String(subtask.expectedRows) + ' | ' +
        String(subtask.missingItems.length) + ' | ' + String(subtask.anomalies.length) + ' | ' +
        (subtask.blockedReason ?? '').replaceAll('|', '/') + ' |')
    }
    lines.push('')
    lines.push('## 检查项（程序完成，scope=program_completion）')
    lines.push('')
    lines.push('| 编号 | 结果 | 说明 | 证据数 |')
    lines.push('|---|---|---|---:|')
    for (const check of view.checks) {
      lines.push('| ' + check.id + ' | ' + (check.ok ? '通过' : '未通过') + ' | ' +
        check.label.replaceAll('|', '/') + (check.note === undefined ? '' : '（' + check.note.replaceAll('|', '/') + '）') + ' | ' +
        String(check.evidence.length) + ' |')
    }
    lines.push('')
    lines.push('## 异常')
    lines.push('')
    const allAnomalies: ResearchAnomaly[] = []
    const seenAnomaly = new Set<string>()
    for (const subtask of view.subtasks) {
      for (const anomaly of subtask.anomalies) {
        const key = anomalyKey(anomaly)
        if (seenAnomaly.has(key)) continue
        seenAnomaly.add(key)
        allAnomalies.push(anomaly)
      }
    }
    if (allAnomalies.length === 0) {
      lines.push('未发现数据异常。')
    } else {
      for (const anomaly of allAnomalies) {
        lines.push('- [' + anomaly.code + '] ' + anomaly.message +
          (anomaly.subtask === undefined ? '' : '（子任务：' + anomaly.subtask + '）') +
          (anomaly.itemId === undefined ? '' : '（条目：' + anomaly.itemId + '）') +
          (anomaly.row === undefined ? '' : '（行：' + String(anomaly.row) + '）') +
          (anomaly.path === undefined ? '' : '（路径：' + anomaly.path + '）') +
          '；preserved=' + String(anomaly.preserved))
      }
    }
    lines.push('')
    lines.push('## 执行尝试')
    lines.push('')
    if (view.attempts.length === 0) {
      lines.push('无执行尝试记录。')
    } else {
      lines.push('| 尝试 | 动作 | attemptNo | 状态 | pid | 开始 | 结束 | exitCode | 说明 |')
      lines.push('|---|---|---:|---|---:|---|---|---:|---|')
      for (const attempt of view.attempts) {
        lines.push('| ' + attempt.id + ' | ' + attempt.action + ' | ' + String(attempt.attemptNo) + ' | ' + attempt.status + ' | ' +
          (attempt.pid === undefined ? '' : String(attempt.pid)) + ' | ' + attempt.startedAt + ' | ' +
          (attempt.endedAt ?? '') + ' | ' + (attempt.exitCode === undefined ? '' : String(attempt.exitCode)) + ' | ' +
          (attempt.message ?? '').replaceAll('|', '/').replaceAll('\n', ' ') + ' |')
      }
    }
    lines.push('')
    const duration = this.durationMeasurement(batch)
    lines.push('## 耗时')
    lines.push('')
    lines.push(duration.text)
    lines.push('')
    lines.push('## 内存峰值')
    lines.push('')
    const peaks = memoryPeaks(batch.runDir)
    if (peaks.length === 0) {
      lines.push('内存峰值：未记录（未发现可用的内存峰值字段，不作猜测）。')
    } else {
      for (const peak of peaks) {
        lines.push('- ' + peak.file + '：peak_allocated=' + (peak.peakAllocated === undefined ? '未记录' : String(peak.peakAllocated) + ' bytes') +
          '；peak_reserved=' + (peak.peakReserved === undefined ? '未记录' : String(peak.peakReserved) + ' bytes') +
          '；total_bytes=' + (peak.totalBytes === undefined ? '未记录' : String(peak.totalBytes) + ' bytes'))
      }
    }
    lines.push('')
    lines.push('## 证据路径与 SHA-256')
    lines.push('')
    const evidencePaths: string[] = [batch.planFile, batch.manifestPath, join(batch.runDir, 'run.json'), join(batch.runDir, 'consistency.json')]
    for (const subtask of view.subtasks) for (const path of subtask.evidencePaths) evidencePaths.push(path)
    for (const attempt of view.attempts) for (const path of attempt.evidencePaths) evidencePaths.push(path)
    for (const action of RESEARCH_ACTIONS) evidencePaths.push(join(batch.runDir, 'last-' + action + '.json'))
    const uniqueEvidence = dedupeStrings(evidencePaths)
    for (const path of uniqueEvidence) {
      const hash = sha256File(path)
      lines.push('- ' + path + ' — ' + (hash === undefined ? '文件缺失（未记录哈希）' : 'sha256=' + hash))
    }
    lines.push('')
    lines.push('## 程序完成 vs 科研假设')
    lines.push('')
    lines.push('- 程序完成：' + view.programCompletion + '（依据固定编号的检查项与证据完整性；不代表研究结论。）')
    lines.push('- 科研假设：not_evaluated（未评估）。Host 不依据指标方向、显著性、正负 delta 或假设是否被否定来判定研究结论。')
    lines.push('- 指标变差、未发现显著差异或假设被否定仍可是有效结果；不会触发自动返工、调参或删样本。')
    lines.push('- 数据异常与负面科研结果分开记录：异常只说明证据/完整性存在问题，不说明研究假设不成立。')
    lines.push('')
    lines.push('## 可选模型摘要')
    lines.push('')
    lines.push('可选模型摘要默认关闭；只有用户显式启用并显式调用报告接口时才可能整理上述事实的结构化摘要，超时或失败不影响本地报告与核验结论。')
    return lines.join('\n') + '\n'
  }

  private summaryFacts(view: ResearchBatchView, batch: ResearchBatchRow): ResearchSummaryFacts {
    const anomalies: ResearchSummaryFacts['anomalies'][number][] = []
    const seen = new Set<string>()
    for (const subtask of view.subtasks) {
      for (const anomaly of subtask.anomalies) {
        const key = [anomaly.code, anomaly.subtask ?? '', anomaly.itemId ?? '', anomaly.row ?? ''].join('|')
        if (seen.has(key)) continue
        seen.add(key)
        anomalies.push({
          code: anomaly.code,
          ...(anomaly.subtask === undefined ? {} : { subtask: anomaly.subtask }),
          ...(anomaly.itemId === undefined ? {} : { itemId: anomaly.itemId }),
          ...(anomaly.row === undefined ? {} : { row: anomaly.row }),
        })
      }
    }
    const duration = this.durationMeasurement(batch)
    const peaks = memoryPeaks(batch.runDir)
    let memoryPeakBytes: number | undefined
    for (const peak of peaks) {
      const candidate = peak.peakAllocated ?? peak.peakReserved
      if (candidate !== undefined && (memoryPeakBytes === undefined || candidate > memoryPeakBytes)) memoryPeakBytes = candidate
    }
    return {
      schemaVersion: 1, batchId: view.id, title: view.title, simulated: view.simulated,
      model: view.model, revision: view.revision, dtype: view.dtype, tag: view.tag, split: view.split,
      state: view.state, programCompletion: view.programCompletion,
      expectedItems: view.expectedItems, expectedRows: view.expectedRows, verifiedItems: view.verifiedItems, verifiedRows: view.verifiedRows,
      subtasks: view.subtasks.map(subtask => ({
        name: subtask.name, action: subtask.action, verification: subtask.verification,
        expectedItems: subtask.expectedItems, expectedRows: subtask.expectedRows,
        verifiedItems: subtask.verifiedItems, verifiedRows: subtask.verifiedRows, anomalyCount: subtask.anomalies.length,
      })),
      checks: view.checks.map(check => ({
        id: check.id, label: check.label, ok: check.ok,
        ...(check.note === undefined ? {} : { note: check.note }),
      })),
      anomalies,
      ...(duration.seconds === undefined ? {} : { durationSeconds: duration.seconds }),
      ...(memoryPeakBytes === undefined ? {} : { memoryPeakBytes }),
    }
  }

  async report(batchId: string, kind: 'batch' | 'anomaly' = 'batch'): Promise<ResearchReportView> {
    this.assertOpen()
    if (typeof batchId !== 'string' || batchId.trim().length === 0) this.fail('invalid_input', 'batchId 必须是非空字符串', 400)
    if (kind !== 'batch' && kind !== 'anomaly') this.fail('invalid_input', 'kind 仅允许 batch 或 anomaly', 400)
    const batch = this.requireBatch(batchId.trim())
    this.evaluateBatch(batch.id, 'report')
    const fresh = this.ledger.getBatch(batch.id)!
    const view = this.batchView(fresh)
    const reportId = this.newId('rep')
    const at = this.nowIso()
    const reportsDir = join(this.dataDir, 'research', 'reports')
    mkdirSync(reportsDir, { recursive: true })
    let fileName = batch.id + '-' + kind + '-' + fileStamp(at) + '.md'
    let reportPath = join(reportsDir, fileName)
    for (let suffix = 2; existsSync(reportPath); suffix += 1) {
      fileName = batch.id + '-' + kind + '-' + fileStamp(at) + '-' + String(suffix) + '.md'
      reportPath = join(reportsDir, fileName)
    }
    const markdown = this.renderReport(fresh, view, kind, reportId, at)
    writeFileSync(reportPath, markdown, 'utf8')
    const sha256 = sha256Hex(markdown)

    let summaryStatus: 'disabled' | 'ok' | 'failed' | 'timeout' = 'disabled'
    let summaryNote: string | undefined
    const config = this.ledger.config()
    if (config.enabled && config.summaryEnabled && this.summaryProvider !== undefined) {
      const provider = this.summaryProvider
      let timer: NodeJS.Timeout | undefined
      try {
        const facts = this.summaryFacts(view, fresh)
        const operation = Promise.resolve().then(() => provider(facts))
        const timeout = new Promise<string>((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error('research summary timeout')
            error.name = 'ResearchSummaryTimeoutError'
            reject(error)
          }, this.summaryTimeoutMs)
          timer.unref?.()
        })
        const summary = await Promise.race([operation, timeout])
        summaryStatus = 'ok'
        const text = typeof summary === 'string' ? summary.trim() : String(summary).trim()
        summaryNote = text.length === 0 ? '摘要提供方返回空文本' : text.slice(0, 4000)
      } catch (error) {
        if (error instanceof Error && error.name === 'ResearchSummaryTimeoutError') {
          summaryStatus = 'timeout'
          summaryNote = '摘要超时（timeout，超过 ' + String(this.summaryTimeoutMs) + ' ms）；本地报告已保存，不受影响'
        } else {
          summaryStatus = 'failed'
          summaryNote = '摘要失败（failed）：' + shortText(errorText(error), 400)
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    } else if (config.enabled && config.summaryEnabled && this.summaryProvider === undefined) {
      summaryStatus = 'failed'
      summaryNote = '摘要已启用但未配置摘要提供方（failed）'
    }
    this.assertOpen()
    this.ledger.transaction(() => {
      this.ledger.insertReport({
        id: reportId, batchId: batch.id, kind, createdAt: at, path: reportPath, sha256, summaryStatus,
        ...(summaryNote === undefined ? {} : { summaryNote }),
      })
      this.ledger.appendEvent(batch.id, at, 'report_generated', '已生成本地' + (kind === 'anomaly' ? '异常' : '') + '中文报告：' + reportId)
    })
    return {
      id: reportId, kind, createdAt: at, path: reportPath, sha256, summaryStatus,
      ...(summaryNote === undefined ? {} : { summaryNote }),
    }
  }

  async archive(batchId: string): Promise<{ archiveDir: string; manifestPath: string; files: number }> {
    this.assertOpen()
    if (typeof batchId !== 'string' || batchId.trim().length === 0) this.fail('invalid_input', 'batchId 必须是非空字符串', 400)
    const batch = this.requireBatch(batchId.trim())
    if (!existsSync(batch.runDir) || !isDirectory(batch.runDir)) {
      this.fail('archive_source_missing', '批次运行目录不存在：' + batch.runDir, 404)
    }
    const at = this.nowIso()
    const archivesRoot = join(this.dataDir, 'research', 'archives')
    mkdirSync(archivesRoot, { recursive: true })
    const stamp = localStamp(new Date(at))
    let archiveDir = join(archivesRoot, batch.id + '-' + stamp)
    for (let suffix = 2; existsSync(archiveDir); suffix += 1) archiveDir = join(archivesRoot, batch.id + '-' + stamp + '-' + String(suffix))
    const staging = join(archivesRoot, '.partial-' + randomUUID())
    const manifestPath = join(archiveDir, 'archive-manifest.json')
    try {
      mkdirSync(staging, { recursive: true })
      cpSync(batch.runDir, staging, { recursive: true })
      const sourceFiles = walkFiles(batch.runDir).sort()
      const records: { path: string; size: number; sha256: string }[] = []
      for (const source of sourceFiles) {
        const rel = relative(batch.runDir, source).split('\\').join('/')
        const copied = join(staging, ...rel.split('/'))
        const sourceHash = sha256File(source)
        const copiedHash = sha256File(copied)
        if (sourceHash === undefined || copiedHash === undefined || sourceHash !== copiedHash) {
          throw new Error('归档副本哈希不一致：' + rel)
        }
        records.push({ path: rel, size: statSync(copied).size, sha256: copiedHash })
      }
      records.sort((a, b) => a.path.localeCompare(b.path))
      const manifest = {
        version: 1,
        kind: 'research-archive',
        createdAt: at,
        batch: {
          id: batch.id, title: batch.title, projectId: batch.projectId, model: batch.model, revision: batch.revision,
          dtype: batch.dtype, tag: batch.tag, split: batch.split, seed: batch.seed, state: batch.state,
          programCompletion: batch.programCompletion, runDir: batch.runDir,
        },
        plan: {
          path: batch.planFile, sha256: batch.planSha256, dataSha256: batch.dataSha256,
          manifestPath: batch.manifestPath, implementation: batch.implementation,
        },
        attempts: this.ledger.listAttempts(batch.id).map(attempt => ({
          id: attempt.id, action: attempt.action, attemptNo: attempt.attemptNo, status: attempt.status, pid: attempt.pid,
          startedAt: attempt.startedAt, endedAt: attempt.endedAt, exitCode: attempt.exitCode, message: attempt.message,
          authorizationId: attempt.authorizationId, evidencePaths: attempt.evidencePaths,
        })),
        files: records,
      }
      writeFileSync(join(staging, 'archive-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
      renameSync(staging, archiveDir)
      this.ledger.transaction(() => {
        this.ledger.insertArchive(batch.id, at, archiveDir, manifestPath, records.length)
        this.ledger.appendEvent(batch.id, at, 'archive_created', '已归档 ' + String(records.length) + ' 个文件到 ' + archiveDir + '；未删除源文件')
      })
      return { archiveDir, manifestPath, files: records.length }
    } catch (error) {
      try { rmSync(staging, { recursive: true, force: true }) } catch { /* ignore cleanup failure */ }
      if (error instanceof ResearchError) throw error
      throw new ResearchError('archive_failed', '归档失败：' + errorText(error), 500)
    }
  }
}
