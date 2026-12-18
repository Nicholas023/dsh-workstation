/**
 * Part 3.5 (KV Cache layer-sensitivity) research service.
 *
 * Owns the imported external run: project registration, frozen-plan import,
 * read-only verification, single-use authorization, fixed launcher,
 * recovery, CPU re-analysis, local reports and archives. Every path read
 * comes from the project's managedDir (the migrated local copy); sourceRoot
 * is provenance only and is never written to.
 *
 * Nothing here runs a model, probes a GPU, opens a network connection, or
 * accepts a command from a request. The only GPU launcher is the fixed
 * [interpreter, scripts/part35_run.py, 'test', '--cuda'] argv with shell:false.
 *
 * @module dsh-workstation/host/research-part35-service
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  ResearchCheck, ResearchConfig, ResearchProcessIdentity, ResearchReportView, ResearchTaskState,
  ResearchVerificationState,
} from '../shared/research.ts'
import {
  RESEARCH_INTEGRITY_LABELS, RESEARCH_MANUAL_REVIEW_LABELS, RESEARCH_ORIGIN_LABELS, RESEARCH_SCIENTIFIC_LABELS,
} from '../shared/research-part35.ts'
import type {
  ResearchComparison, ResearchCriteriaSummary, ResearchExternalRun, ResearchIntegrity, ResearchManualReview, ResearchModelAsset,
  ResearchOrigin, ResearchPart35Anomaly, ResearchPart35AttemptView, ResearchPart35AuthorizationView,
  ResearchPart35BatchView, ResearchPart35BoardView, ResearchPart35DetailView, ResearchPart35SubtaskName,
  ResearchPart35SubtaskView, ResearchProjectProfile, ResearchScientific,
} from '../shared/research-part35.ts'
import { derivePart35Plan, scanPart35Results } from './research-part35-adapter.ts'
import type { P35Derived, P35ExpectedSubtask, P35Identity, P35Scan, P35SubtaskScan } from './research-part35-adapter.ts'
import { ResearchPart35Ledger } from './research-part35-ledger.ts'
import type { P35AttemptRow, P35AuthorizationRow, P35BatchRow, P35ProjectRow, P35SubtaskRow } from './research-part35-ledger.ts'

export class ResearchPart35Error extends Error {
  readonly code: string
  readonly httpStatus: number

  constructor(code: string, message: string, httpStatus = 400) {
    super(message)
    this.name = 'ResearchPart35Error'
    this.code = code
    this.httpStatus = httpStatus
  }
}

/** Fixed, stable verification check ids for Part 3.5 program completion. */
export const RESEARCH_PART35_CHECK_IDS = ['PC-01', 'PC-02', 'PC-03', 'PC-04', 'PC-05', 'PC-06', 'PC-07', 'PC-08'] as const

export interface ResearchPart35ServiceOptions {
  readonly dataDir: string
  /** Clock injection for tests; every persisted timestamp comes from this. */
  readonly now?: () => Date
  /** Liveness probe for attempts recovered after a restart. */
  readonly isProcessAlive?: (pid: number) => boolean
  /** OS identity probe (creation time + command line) for the started PID; injectable for tests. */
  readonly readProcessIdentity?: (pid: number) => ResearchProcessIdentity | undefined
  readonly env?: Readonly<Record<string, string>>
  readonly pollIntervalMs?: number
  readonly reminderAfterMs?: number
  /** Hard limit for the fixed CPU analysis entry; the child is our own spawn. */
  readonly cpuTimeoutMs?: number
}

const CHECK_ID_SET: ReadonlySet<string> = new Set(RESEARCH_PART35_CHECK_IDS)
const ALLOWED_RESOURCES: readonly string[] = ['gpu']
const DEFAULT_POLL_MS = 500
const DEFAULT_REMINDER_AFTER_MS = 30 * 60 * 1000
const DEFAULT_CPU_TIMEOUT_MS = 10 * 60 * 1000
const HEX64_RE = /^[0-9a-f]{64}$/i
const SAFE_SCRIPT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SAFE_ENV_KEYS: ReadonlySet<string> = new Set([
  'systemroot', 'systemdrive', 'windir', 'temp', 'tmp', 'tmpdir', 'comspec', 'pathext', 'path',
  'userprofile', 'home', 'homedrive', 'homepath', 'appdata', 'localappdata', 'programfiles',
  'programfiles(x86)', 'commonprogramfiles', 'commonprogramfiles(x86)', 'programdata',
  'number_of_processors', 'processor_architecture', 'os', 'lang', 'lc_all', 'tz',
])

const PROJECT_REQUIRED_FIELDS = ['id', 'name', 'sourceRoot', 'managedDir', 'privacy', 'createdAt', 'stage', 'interpreterPath'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shortText(value: string, max = 500): string {
  return value.length <= max ? value : value.slice(0, max - 1) + '…'
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sha256File(path: string): string | undefined {
  try { return sha256Hex(readFileSync(path)) } catch { return undefined }
}

function shaMatches(path: string, expected: string | undefined): boolean {
  if (typeof expected !== 'string' || expected.length === 0) return false
  const actual = sha256File(path)
  return actual !== undefined && actual.toLowerCase() === expected.toLowerCase()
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
      const value = statSync(file).mtimeMs
      if (newest === undefined || value > newest) newest = value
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

function anomalyKey(anomaly: ResearchPart35Anomaly): string {
  return [anomaly.code, anomaly.subtask ?? '', anomaly.itemId ?? '', anomaly.path ?? '', anomaly.row === undefined ? '' : String(anomaly.row)].join('|')
}

function dedupeAnomalies(list: readonly ResearchPart35Anomaly[]): ResearchPart35Anomaly[] {
  const seen = new Set<string>()
  const out: ResearchPart35Anomaly[] = []
  for (const anomaly of list) {
    if (anomaly === undefined || anomaly === null) continue
    const key = anomalyKey(anomaly)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(anomaly)
  }
  return out
}

function evidenceList(paths: readonly string[] | undefined, fallback: string): string[] {
  const out = dedupeStrings((paths ?? []).filter(path => typeof path === 'string' && path.trim().length > 0))
  return out.length > 0 ? out : [fallback]
}

function completedEntryCount(entries: unknown): number {
  if (typeof entries === 'number' && Number.isFinite(entries)) return entries
  if (Array.isArray(entries)) return entries.length
  if (isRecord(entries)) return Object.keys(entries).length
  return 0
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeComparisons(raw: unknown): Record<string, ResearchComparison> {
  const out: Record<string, ResearchComparison> = {}
  if (!isRecord(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    const mean = numberField(value['mean'])
    const lo95 = numberField(value['lo95'])
    const hi95 = numberField(value['hi95'])
    if (mean === undefined || lo95 === undefined || hi95 === undefined) continue
    const median = numberField(value['median'])
    out[key] = { mean, ...(median === undefined ? {} : { median }), lo95, hi95 }
  }
  return out
}

function normalizeStringRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isRecord(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' && value.length > 0) out[key] = value
  }
  return out
}

function comparisonLabel(key: string): string {
  return key.replace(/_minus_/g, '−').replace(/_/g, ' ')
}

function formatSigned(value: number): string {
  return (value >= 0 ? '+' : '') + value.toFixed(5)
}

function deriveLimits(comparisons: Readonly<Record<string, ResearchComparison>>): string[] {
  const limits: string[] = ['可见性掩码模拟，非真实存储收益']
  for (const [key, value] of Object.entries(comparisons)) {
    const label = comparisonLabel(key)
    if (value.lo95 <= 0 && value.hi95 >= 0) {
      limits.push(label + ' 区间跨零')
      continue
    }
    if (key === 'D26_minus_S26' && value.mean > 0 && value.lo95 > 0) {
      limits.push(label + ' 退化，区间 [' + formatSigned(value.lo95) + ',' + formatSigned(value.hi95) + ']')
    }
  }
  return dedupeStrings(limits)
}

function closeNumber(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
}

function comparisonsMatch(expected: Readonly<Record<string, ResearchComparison>>, actual: Readonly<Record<string, ResearchComparison>>): boolean {
  const expectedKeys = Object.keys(expected)
  const actualKeys = Object.keys(actual)
  if (expectedKeys.length !== actualKeys.length) return false
  for (const key of expectedKeys) {
    const left = expected[key]
    const right = actual[key]
    if (left === undefined || right === undefined) return false
    if (!closeNumber(left.mean, right.mean) || !closeNumber(left.lo95, right.lo95) || !closeNumber(left.hi95, right.hi95)) return false
    if ((left.median === undefined) !== (right.median === undefined)) return false
    if (left.median !== undefined && right.median !== undefined && !closeNumber(left.median, right.median)) return false
  }
  return true
}

function subtaskComplete(sub: P35SubtaskScan, spec: P35ExpectedSubtask): boolean {
  const expected = spec.itemIds
  const verifiedIds = Array.isArray(sub.verifiedIds) ? sub.verifiedIds : []
  const idSet = new Set(verifiedIds)
  if (sub.verifiedItems !== expected.length) return false
  if (sub.verifiedRows !== spec.expectedRows) return false
  if (verifiedIds.length !== expected.length || idSet.size !== expected.length) return false
  if ((sub.missingIds ?? []).length !== 0) return false
  return expected.every(id => idSet.has(id))
}

function emptySubtaskScan(spec: P35ExpectedSubtask): P35SubtaskScan {
  return { verifiedItems: 0, verifiedRows: 0, verifiedIds: [], missingIds: [...spec.itemIds], anomalies: [], evidencePaths: [] }
}

function identityMatches(identity: unknown, batch: P35BatchRow): boolean {
  if (!isRecord(identity)) return false
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) if (identity[key] !== undefined && identity[key] !== null) return identity[key]
    return undefined
  }
  const same = (value: unknown, expected: string): boolean => value === undefined || value === expected
  if (!same(pick('model'), batch.model)) return false
  if (!same(pick('revision'), batch.revision)) return false
  if (!same(pick('dtype'), batch.dtype)) return false
  if (!same(pick('attention'), batch.attention)) return false
  const seed = pick('seed')
  if (seed !== undefined && batch.seed !== undefined && Number(seed) !== batch.seed) return false
  if (!same(pick('dataSha256', 'data', 'dataset', 'datasetSha256'), batch.dataSha256)) return false
  if (!same(pick('planSha256', 'plan_sha256'), batch.planSha256)) return false
  if (!same(pick('frozenSha256', 'frozen_sha256'), batch.frozenSha256)) return false
  const scheme = pick('schemeSha256', 'scheme_sha256')
  if (scheme !== undefined && batch.schemeSha256.length > 0 && scheme !== batch.schemeSha256) return false
  return true
}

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

function parseCimIdentity(output: string, pid: number): ResearchProcessIdentity | undefined {
  let value: unknown
  try { value = JSON.parse(output.trim().length === 0 ? 'null' : output.trim()) } catch { return undefined }
  const rec = Array.isArray(value) ? value[0] : value
  if (!isRecord(rec)) return undefined
  if (Number(rec['ProcessId']) !== pid) return undefined
  const rawCreation = rec['CreationDate']
  const creationDate = typeof rawCreation === 'string' ? rawCreation : rawCreation instanceof Date ? rawCreation.toISOString() : ''
  const commandLine = typeof rec['CommandLine'] === 'string' ? rec['CommandLine'] : ''
  if (creationDate.length === 0 || commandLine.length === 0) return undefined
  const executablePath = typeof rec['ExecutablePath'] === 'string' ? rec['ExecutablePath'] : ''
  return { pid, creationDate, commandLine, ...(executablePath.length === 0 ? {} : { executablePath }) }
}

function defaultReadProcessIdentity(pid: number): ResearchProcessIdentity | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  if (process.platform === 'win32') {
    try {
      const output = execFileSync('wmic.exe', ['process', 'where', 'ProcessId=' + String(pid), 'get', 'ProcessId,CreationDate,CommandLine,ExecutablePath', '/format:list'], {
        encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      })
      const parsed = parseWmicIdentity(output, pid)
      if (parsed !== undefined) return parsed
    } catch { /* wmic may be unavailable; fall through to CIM */ }
    try {
      const script = 'Get-CimInstance Win32_Process -Filter "ProcessId=' + String(pid) + '" | Select-Object ProcessId,CreationDate,CommandLine,ExecutablePath | ConvertTo-Json -Compress'
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
      })
      return parseCimIdentity(output, pid)
    } catch { return undefined }
  }
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split(/\r?\n/)[0] ?? ''
    const match = /^(.{24})\s+(.+)$/.exec(output)
    if (match === null || match[1] === undefined || match[2] === undefined) return undefined
    const creationDate = match[1].trim()
    const commandLine = match[2].trim()
    return creationDate.length === 0 || commandLine.length === 0 ? undefined : { pid, creationDate, commandLine }
  } catch { return undefined }
}

function sameProcessIdentity(recorded: ResearchProcessIdentity, current: ResearchProcessIdentity): boolean {
  return recorded.pid === current.pid && recorded.creationDate === current.creationDate && recorded.commandLine === current.commandLine
}

/** Pure validator of the fixed Part 3.5 check list (8 ids, correct scope, non-empty evidence). */
export function validateResearchPart35Checks(checks: readonly ResearchCheck[]): { readonly ok: boolean; readonly problems: readonly string[] } {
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
    if (!Array.isArray(evidence) || evidence.length === 0) problems.push('missing_evidence:' + id)
    else if (evidence.some(item => typeof item !== 'string' || item.trim().length === 0)) problems.push('missing_evidence:' + id)
  }
  for (const id of RESEARCH_PART35_CHECK_IDS) if (!seen.has(id)) problems.push('missing_check:' + id)
  return problems.length === 0 ? { ok: true, problems: [] } : { ok: false, problems }
}
/** Part 3.5 research backend service. */
export class ResearchPart35Service {
  private readonly dataDir: string
  private readonly ledger: ResearchPart35Ledger
  private readonly nowFn: () => Date
  private readonly isAliveFn: (pid: number) => boolean
  private readonly processIdentityFn: (pid: number) => ResearchProcessIdentity | undefined
  private readonly envOverrides: Readonly<Record<string, string>>
  private readonly pollIntervalMs: number
  private readonly reminderAfterMs: number
  private readonly cpuTimeoutMs: number
  private readonly children = new Map<string, ChildProcess>()
  private readonly childCleanups = new Map<string, () => void>()
  private readonly identityVerifiedAt = new Map<string, number>()
  private readonly recoveredAnnounced = new Set<string>()
  private timer?: NodeJS.Timeout
  private started = false
  private closed = false

  constructor(options: ResearchPart35ServiceOptions) {
    if (!isRecord(options) || typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new ResearchPart35Error('invalid_data_dir', 'dataDir 必须是非空绝对目录字符串', 400)
    }
    this.dataDir = resolve(options.dataDir.trim())
    mkdirSync(this.dataDir, { recursive: true })
    this.nowFn = typeof options.now === 'function' ? options.now : () => new Date()
    this.isAliveFn = typeof options.isProcessAlive === 'function' ? options.isProcessAlive : defaultProcessAlive
    if (options.readProcessIdentity !== undefined && typeof options.readProcessIdentity !== 'function') {
      throw new ResearchPart35Error('invalid_input', 'readProcessIdentity 必须是函数', 400)
    }
    this.processIdentityFn = typeof options.readProcessIdentity === 'function' ? options.readProcessIdentity : defaultReadProcessIdentity
    const overrides: Record<string, string> = {}
    if (options.env !== undefined) {
      if (!isRecord(options.env)) throw new ResearchPart35Error('invalid_input', 'env 必须是字符串映射', 400)
      for (const [key, value] of Object.entries(options.env)) {
        if (typeof value !== 'string') throw new ResearchPart35Error('invalid_input', 'env 的值必须是字符串：' + key, 400)
        overrides[key] = value
      }
    }
    this.envOverrides = Object.freeze(overrides)
    this.pollIntervalMs = typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
      ? options.pollIntervalMs : DEFAULT_POLL_MS
    this.reminderAfterMs = typeof options.reminderAfterMs === 'number' && Number.isFinite(options.reminderAfterMs) && options.reminderAfterMs > 0
      ? options.reminderAfterMs : DEFAULT_REMINDER_AFTER_MS
    this.cpuTimeoutMs = typeof options.cpuTimeoutMs === 'number' && Number.isFinite(options.cpuTimeoutMs) && options.cpuTimeoutMs > 0
      ? options.cpuTimeoutMs : DEFAULT_CPU_TIMEOUT_MS
    this.ledger = new ResearchPart35Ledger(join(this.dataDir, 'workstation.sqlite'))
  }

  private assertOpen(): void {
    if (this.closed) throw new ResearchPart35Error('research_closed', 'Part 3.5 科研服务已关闭', 409)
  }

  private nowIso(): string {
    const value = this.nowFn()
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new ResearchPart35Error('invalid_clock', 'now() 必须返回有效 Date', 500)
    }
    return value.toISOString()
  }

  private newId(prefix: string): string {
    return prefix + '_' + randomUUID()
  }

  private fail(code: string, message: string, httpStatus = 400): never {
    throw new ResearchPart35Error(code, message, httpStatus)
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
    if (typeof value !== 'string' || value.trim().length === 0) this.fail('invalid_input', key + ' 必须是非空字符串', 400)
    return value.trim()
  }

  private requireBatch(batchId: string): P35BatchRow {
    const batch = this.ledger.getBatch(batchId)
    if (batch === undefined) this.fail('batch_not_found', 'Part 3.5 批次不存在：' + batchId, 404)
    return batch
  }

  private requireProject(projectId: string): P35ProjectRow {
    const project = this.ledger.getProject(projectId)
    if (project === undefined) this.fail('project_not_found', '科研项目不存在：' + projectId, 404)
    return project
  }

  /** Shared research switch (research_config key=config) + read-modify-write setter. */
  config(): { enabled: boolean; summaryEnabled: boolean } {
    this.assertOpen()
    return this.ledger.config()
  }

  setConfig(patch: { enabled?: boolean; summaryEnabled?: boolean }): { enabled: boolean; summaryEnabled: boolean } {
    this.assertOpen()
    const object = this.plainObject(patch, 'setConfig')
    this.assertKeys(object, ['enabled', 'summaryEnabled'], 'setConfig')
    for (const key of ['enabled', 'summaryEnabled'] as const) {
      if (object[key] !== undefined && typeof object[key] !== 'boolean') this.fail('invalid_input', key + ' 必须是布尔值', 400)
    }
    return this.ledger.saveConfig({
      ...(typeof object['enabled'] === 'boolean' ? { enabled: object['enabled'] } : {}),
      ...(typeof object['summaryEnabled'] === 'boolean' ? { summaryEnabled: object['summaryEnabled'] } : {}),
    })
  }

  setEnabled(enabled: boolean): void {
    this.setConfig({ enabled })
  }

  registerProject(profile: ResearchProjectProfile): ResearchProjectProfile {
    this.assertOpen()
    if (!isRecord(profile)) this.fail('invalid_input', 'profile 必须是对象', 400)
    const raw = profile as unknown as Record<string, unknown>
    for (const field of PROJECT_REQUIRED_FIELDS) {
      const value = raw[field]
      if (typeof value !== 'string' || value.trim().length === 0) {
        this.fail('invalid_input', 'profile.' + field + ' 必须是非空字符串', 400)
      }
    }
    const id = String(raw['id']).trim()
    if (id.length > 200) this.fail('invalid_input', 'profile.id 过长', 400)
    const sourceRoot = String(raw['sourceRoot']).trim()
    const managedDir = String(raw['managedDir']).trim()
    const interpreterPath = String(raw['interpreterPath']).trim()
    for (const [label, value] of [['sourceRoot', sourceRoot], ['managedDir', managedDir], ['interpreterPath', interpreterPath]] as const) {
      if (!isAbsolute(value) || value.includes('\0')) this.fail('invalid_input', 'profile.' + label + ' 必须是绝对路径', 400)
    }
    const normalized = { ...profile, id, sourceRoot, managedDir, interpreterPath } as ResearchProjectProfile
    const at = this.nowIso()
    this.ledger.transaction(() => {
      const existing = this.ledger.getProject(id)
      this.ledger.upsertProject(normalized, at)
      this.ledger.appendEvent(null, at, 'project_registered', (existing === undefined ? '登记项目 ' : '更新项目 ') + id + ': ' + normalized.name)
    })
    return normalized
  }

  /** Additive helper: idempotent upsert by modelId+revision, returns all registered models. */
  registerModels(models: readonly ResearchModelAsset[]): readonly ResearchModelAsset[] {
    this.assertOpen()
    if (!Array.isArray(models)) this.fail('invalid_input', 'models 必须是数组', 400)
    for (const asset of models) this.validateModelAsset(asset)
    this.ledger.transaction(() => { for (const asset of models) this.ledger.upsertModel(asset) })
    return this.ledger.listModels()
  }

  registerModel(asset: ResearchModelAsset): ResearchModelAsset {
    this.assertOpen()
    this.validateModelAsset(asset)
    this.ledger.transaction(() => { this.ledger.upsertModel(asset) })
    return asset
  }

  models(): readonly ResearchModelAsset[] {
    this.assertOpen()
    return this.ledger.listModels()
  }

  private validateModelAsset(asset: unknown): void {
    if (!isRecord(asset)) this.fail('invalid_input', 'model 资产必须是对象', 400)
    for (const field of ['modelId', 'revision', 'weightsSha256', 'path'] as const) {
      const value = asset[field]
      if (typeof value !== 'string' || value.trim().length === 0) this.fail('invalid_input', 'model.' + field + ' 必须是非空字符串', 400)
    }
    if (typeof asset['sizeBytes'] !== 'number' || !Number.isFinite(asset['sizeBytes']) || asset['sizeBytes'] < 0) {
      this.fail('invalid_input', 'model.sizeBytes 必须是非负数字', 400)
    }
    if (typeof asset['readOnly'] !== 'boolean') this.fail('invalid_input', 'model.readOnly 必须是布尔值', 400)
    if (asset['licensePath'] !== undefined && typeof asset['licensePath'] !== 'string') this.fail('invalid_input', 'model.licensePath 必须是字符串', 400)
    if (asset['note'] !== undefined && typeof asset['note'] !== 'string') this.fail('invalid_input', 'model.note 必须是字符串', 400)
  }

  board(): ResearchPart35BoardView {
    this.assertOpen()
    const config = this.ledger.config()
    if (!config.enabled) return { enabled: false, models: [] }
    const projects = this.ledger.listProjects()
    const project = projects[0]
    const models = this.ledger.listModels()
    if (project === undefined) return { enabled: true, models }
    const batches = this.ledger.listBatches().filter(batch => batch.projectId === project.id)
    const batch = batches[0]
    return {
      enabled: true,
      project: project.profile,
      ...(batch === undefined ? {} : { batch: this.batchView(batch) }),
      models,
    }
  }

  detail(batchId: string): ResearchPart35DetailView | undefined {
    this.assertOpen()
    if (typeof batchId !== 'string' || batchId.length === 0) return undefined
    const batch = this.ledger.getBatch(batchId)
    if (batch === undefined) return undefined
    const project = this.ledger.getProject(batch.projectId)
    return {
      batch: this.batchView(batch),
      ...(project === undefined ? {} : { project: project.profile }),
      events: this.ledger.listEvents(batchId),
    }
  }

  authorize(input: { batchId: string; action: 'test'; resources: readonly string[] }): ResearchPart35AuthorizationView {
    this.assertOpen()
    const object = this.plainObject(input, 'authorize')
    this.assertKeys(object, ['batchId', 'action', 'resources'], 'authorize')
    const batchId = this.textField(object, 'batchId')
    if (object['action'] !== 'test') this.fail('invalid_action', 'action 仅允许 test', 400)
    const rawResources = object['resources']
    if (!Array.isArray(rawResources) || rawResources.length === 0) this.fail('invalid_resources', 'resources 必须是非空数组', 400)
    const resources: string[] = []
    for (const resource of rawResources) {
      if (typeof resource !== 'string' || !ALLOWED_RESOURCES.includes(resource)) {
        this.fail('invalid_resources', 'resources 仅允许 gpu', 400)
      }
      if (!resources.includes(resource)) resources.push(resource)
    }
    const batch = this.requireBatch(batchId)
    const project = this.requireProject(batch.projectId)
    const scriptPath = join(resolve(project.profile.managedDir), 'scripts', 'part35_run.py')
    const scriptSha256 = sha256File(scriptPath)
    if (scriptSha256 === undefined) this.fail('script_not_found', '固定脚本不存在：' + scriptPath, 409)
    const at = this.nowIso()
    const id = this.newId('p35auth')
    this.ledger.transaction(() => {
      this.ledger.insertAuthorization({
        id, batchId: batch.id, action: 'test', resources, grantedAt: at,
        planSha256: batch.planSha256, scriptSha256, outputDir: batch.runDir,
      })
      this.ledger.appendEvent(batch.id, at, 'authorization_granted', '授权 test；资源 ' + resources.join(',') + '；授权 ' + id)
      this.ledger.updateBatch(batch.id, { updatedAt: at })
    })
    return { id, action: 'test', resources, grantedAt: at }
  }

  private managedRoot(project: P35ProjectRow): string {
    const root = resolve(project.profile.managedDir)
    try { return realpathSync(root) } catch { this.fail('invalid_project_root', '项目 managedDir 不存在：' + root, 409) }
  }

  private resolveManagedFile(rootReal: string, inputPath: string, label: string): string {
    if (!isAbsolute(inputPath) || inputPath.includes('\0')) this.fail('invalid_input', label + ' 必须是绝对路径', 400)
    let real: string
    try { real = realpathSync(resolve(inputPath)) } catch { this.fail('path_not_found', label + ' 不存在：' + inputPath, 400) }
    if (!isInsidePath(rootReal, real)) this.fail('path_outside_managed_dir', label + ' 必须位于项目 managedDir 内：' + inputPath, 400)
    if (!isFile(real)) this.fail('invalid_input', label + ' 不是文件：' + inputPath, 400)
    return real
  }

  private resolveManagedDirectory(rootReal: string, inputPath: string, label: string): string {
    if (!isAbsolute(inputPath) || inputPath.includes('\0')) this.fail('invalid_input', label + ' 必须是绝对路径', 400)
    let real: string
    try { real = realpathSync(resolve(inputPath)) } catch { this.fail('path_not_found', label + ' 不存在：' + inputPath, 400) }
    if (!isInsidePath(rootReal, real)) this.fail('path_outside_managed_dir', label + ' 必须位于项目 managedDir 内：' + inputPath, 400)
    if (!isDirectory(real)) this.fail('invalid_input', label + ' 不是目录：' + inputPath, 400)
    return real
  }

  private parseJsonFile(path: string, label: string): unknown {
    let text: string
    try { text = readFileSync(path, 'utf8') } catch (error) { this.fail('invalid_input', '无法读取 ' + label + '：' + errorText(error), 400) }
    try { return JSON.parse(text) } catch (error) { this.fail('plan_validation_failed', label + ' 不是有效 JSON：' + errorText(error), 400) }
  }

  /** Read-only: locate a markdown file under managedDir whose SHA-256 equals plan.scheme. */
  private findSchemeFile(rootReal: string, sha: string): string | undefined {
    const lower = sha.toLowerCase()
    const files = walkFiles(rootReal).filter(path => path.toLowerCase().endsWith('.md'))
    for (const file of files) {
      const hash = sha256File(file)
      if (hash !== undefined && hash.toLowerCase() === lower) return file
    }
    return undefined
  }

  importBatch(input: {
    projectId: string; planPath: string; frozenPath: string; manifestPath: string; runDir: string;
    reportPath?: string; title?: string; schemeSha256?: string;
  }): ResearchPart35BatchView {
    this.assertOpen()
    const object = this.plainObject(input, 'importBatch')
    this.assertKeys(object, ['projectId', 'planPath', 'frozenPath', 'manifestPath', 'runDir', 'reportPath', 'title', 'schemeSha256'], 'importBatch')
    const projectId = this.textField(object, 'projectId')
    const project = this.requireProject(projectId)
    const rootReal = this.managedRoot(project)
    const planPath = this.resolveManagedFile(rootReal, this.textField(object, 'planPath'), 'planPath')
    const frozenPath = this.resolveManagedFile(rootReal, this.textField(object, 'frozenPath'), 'frozenPath')
    const manifestPath = this.resolveManagedFile(rootReal, this.textField(object, 'manifestPath'), 'manifestPath')
    const runDir = this.resolveManagedDirectory(rootReal, this.textField(object, 'runDir'), 'runDir')
    let reportPath: string | undefined
    if (object['reportPath'] !== undefined) {
      if (typeof object['reportPath'] !== 'string' || object['reportPath'].trim().length === 0) this.fail('invalid_input', 'reportPath 必须是非空字符串', 400)
      reportPath = this.resolveManagedFile(rootReal, object['reportPath'].trim(), 'reportPath')
    }
    let providedTitle: string | undefined
    if (object['title'] !== undefined) {
      if (typeof object['title'] !== 'string' || object['title'].trim().length === 0) this.fail('invalid_input', 'title 必须是非空字符串', 400)
      providedTitle = object['title'].trim().slice(0, 300)
    }
    let inputScheme: string | undefined
    if (object['schemeSha256'] !== undefined) {
      if (typeof object['schemeSha256'] !== 'string' || !HEX64_RE.test(object['schemeSha256'].trim())) {
        this.fail('plan_validation_failed', 'schemeSha256 必须是 64 位十六进制 SHA-256', 400)
      }
      inputScheme = object['schemeSha256'].trim().toLowerCase()
    }

    const planSha256 = sha256File(planPath) ?? this.fail('invalid_input', '无法读取 plan 文件', 400)
    const frozenSha256 = sha256File(frozenPath) ?? this.fail('invalid_input', '无法读取 frozen 文件', 400)
    const manifestSha256 = sha256File(manifestPath) ?? this.fail('invalid_input', '无法读取 manifest 文件', 400)

    const idempotencyKey = projectId + '|' + planSha256 + '|' + pathKey(runDir)
    const existing = this.ledger.getBatchByKey(idempotencyKey)
    if (existing !== undefined) return this.batchView(existing)

    const plan = this.parseJsonFile(planPath, 'plan')
    if (!isRecord(plan)) this.fail('plan_validation_failed', 'plan 必须是 JSON 对象', 400)
    const frozen = this.parseJsonFile(frozenPath, 'frozen')
    const manifest = this.parseJsonFile(manifestPath, 'manifest')

    const declaredData = typeof plan['data_manifest'] === 'string' ? plan['data_manifest'].trim().toLowerCase() : ''
    if (declaredData !== manifestSha256.toLowerCase()) {
      this.fail('plan_validation_failed', 'plan.data_manifest 与 manifest 文件 SHA-256 不一致', 400)
    }

    // scheme sha: compare plan.scheme against a Part 3.5 scheme markdown file in managedDir.
    let schemeSha256 = ''
    let schemePath: string | undefined
    const planScheme = typeof plan['scheme'] === 'string' ? plan['scheme'].trim().toLowerCase() : ''
    if (planScheme.length > 0) {
      if (!HEX64_RE.test(planScheme)) this.fail('plan_validation_failed', 'plan.scheme 不是 SHA-256', 400)
      if (inputScheme !== undefined && inputScheme !== planScheme) this.fail('plan_validation_failed', 'schemeSha256 与 plan.scheme 不一致', 400)
      let found: string | undefined
      if (reportPath !== undefined && shaMatches(reportPath, planScheme)) found = reportPath
      if (found === undefined) found = this.findSchemeFile(rootReal, planScheme)
      if (found === undefined) this.fail('plan_validation_failed', '未在项目 managedDir 找到与 plan.scheme 匹配的 Part 3.5 方案文件', 400)
      schemeSha256 = planScheme
      schemePath = found
    } else if (inputScheme !== undefined) {
      schemeSha256 = inputScheme
    }

    let derived: P35Derived
    try {
      derived = derivePart35Plan(plan, manifest, frozen, {
        planSha256, manifestSha256, frozenSha256,
        ...(schemeSha256.length === 0 ? {} : { schemeSha256 }),
      })
    } catch (error) {
      this.fail('plan_validation_failed', '计划校验失败：' + errorText(error), 400)
    }

    // Every script named by the frozen plan must exist in managedDir/scripts with the declared SHA-256.
    const rawScripts = plan['scripts']
    if (!isRecord(rawScripts) || Object.keys(rawScripts).length === 0) this.fail('plan_validation_failed', 'plan.scripts 缺失或为空', 400)
    const implementation: Record<string, string> = {}
    for (const [name, expected] of Object.entries(rawScripts)) {
      if (!SAFE_SCRIPT_RE.test(name)) this.fail('plan_validation_failed', 'plan.scripts 含非法脚本名：' + name, 400)
      if (typeof expected !== 'string' || !HEX64_RE.test(expected)) this.fail('plan_validation_failed', 'plan.scripts 摘要不是 SHA-256：' + name, 400)
      const actual = sha256File(join(rootReal, 'scripts', name))
      if (actual === undefined) this.fail('implementation_mismatch', '缺少 plan.scripts 声明的脚本：' + name, 400)
      if (actual.toLowerCase() !== expected.toLowerCase()) this.fail('implementation_mismatch', '脚本 SHA-256 与 plan.scripts 不符：' + name, 400)
      implementation[name] = actual.toLowerCase()
    }

    let runJson: Record<string, unknown> | undefined
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'))
      if (isRecord(parsed)) runJson = parsed
    } catch { /* run.json is optional at import; the scan reports its absence */ }

    const str = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined
    const model = str(runJson?.['model']) ?? str(plan['model']) ?? project.profile.model ?? ''
    const revision = str(runJson?.['revision']) ?? project.profile.revision ?? ''
    const dtype = str(runJson?.['dtype']) ?? project.profile.dtype ?? ''
    const attention = str(runJson?.['attention']) ?? project.profile.attention ?? ''
    const seed = numberField(runJson?.['seed']) ?? numberField(plan['seed'])
    const weightsSha256 = str(runJson?.['weights_sha256']) ?? project.profile.weightsSha256
    const tag = str(plan['version']) ?? 'part3.5'
    const split = basename(runDir) || 'test'
    const title = providedTitle ?? ('Part 3.5 冻结测试 · ' + model + ' · ' + dtype)

    const identity: P35Identity = {
      model, revision, dtype, attention,
      ...(seed === undefined ? {} : { seed }),
      dataSha256: manifestSha256, planSha256, frozenSha256,
      ...(schemeSha256.length === 0 ? {} : { schemeSha256 }),
      ...(weightsSha256 === undefined ? {} : { weightsSha256 }),
      implementation,
    }
    void identity

    const batchId = this.newId('p35b')
    const createdAt = this.nowIso()
    this.ledger.transaction(() => {
      this.ledger.insertBatch({
        id: batchId, projectId, idempotencyKey, title,
        state: 'awaiting_authorization', origin: 'imported_external_run',
        integrity: 'not_run', scientific: 'not_registered', manualReview: 'not_reviewed',
        model, revision, dtype, attention, tag, split,
        ...(seed === undefined ? {} : { seed }),
        planPath, frozenPath, manifestPath,
        ...(schemePath === undefined ? {} : { schemePath }),
        ...(reportPath === undefined ? {} : { reportPath }),
        planSha256, frozenSha256, schemeSha256, dataSha256: manifestSha256,
        ...(weightsSha256 === undefined ? {} : { weightsSha256 }),
        implementation, runDir, derived,
        expectedItems: derived.totalItems, expectedRows: derived.totalRows,
        createdAt, updatedAt: createdAt,
      })
      this.ledger.appendEvent(batchId, createdAt, 'plan_imported', '导入冻结方案 plan=' + planSha256.slice(0, 12) + '…；runDir=' + runDir)
    })
    this.evaluateBatch(batchId, 'import')
    return this.batchView(this.ledger.getBatch(batchId)!)
  }

  private identityFor(batch: P35BatchRow): P35Identity {
    return {
      model: batch.model, revision: batch.revision, dtype: batch.dtype, attention: batch.attention,
      ...(batch.seed === undefined ? {} : { seed: batch.seed }),
      dataSha256: batch.dataSha256, planSha256: batch.planSha256, frozenSha256: batch.frozenSha256,
      ...(batch.schemeSha256.length === 0 ? {} : { schemeSha256: batch.schemeSha256 }),
      ...(batch.weightsSha256 === undefined ? {} : { weightsSha256: batch.weightsSha256 }),
      implementation: batch.implementation,
    }
  }

  private sampleNote(batch: P35BatchRow, derived: P35Derived): string {
    const natural = derived.subtasks.natural.itemIds.length
    const retrieval = derived.subtasks.retrieval.itemIds.length
    const base = String(natural) + ' 篇自然文本 / ' + String(retrieval) + ' 对检索题'
    try {
      const manifest: unknown = JSON.parse(readFileSync(batch.manifestPath, 'utf8'))
      if (isRecord(manifest) && Array.isArray(manifest['documents'])) {
        const en = manifest['documents'].filter(doc => isRecord(doc) && doc['domain'] === 'en' && doc['split'] === 'test').length
        if (en > 0) return base + '；检索题共享 ' + String(en) + ' 篇英文非虚构背景'
      }
    } catch { /* fall back to the count-only note */ }
    return base
  }

  /** Re-read the run directory (read-only) and refresh subtasks, checks and layered state. */
  private evaluateBatch(batchId: string, mode: 'import' | 'tick' | 'recover' | 'report'): void {
    if (this.closed) return
    const ledger = this.ledger
    const batch = ledger.getBatch(batchId)
    if (batch === undefined) return
    const derived = batch.derived
    const at = this.nowIso()
    const runDir = batch.runDir
    const attempts = ledger.listAttempts(batch.id)
    const active = attempts.some(attempt => attempt.status === 'running')
    const project = ledger.getProject(batch.projectId)

    let scan: P35Scan | undefined
    let scanError: string | undefined
    try {
      scan = scanPart35Results(runDir, derived, this.identityFor(batch))
    } catch (error) {
      scanError = errorText(error)
    }

    const naturalSpec = derived.subtasks.natural
    const retrievalSpec = derived.subtasks.retrieval
    const naturalScan = scan?.subtasks?.natural ?? emptySubtaskScan(naturalSpec)
    const retrievalScan = scan?.subtasks?.retrieval ?? emptySubtaskScan(retrievalSpec)

    const naturalAnomalies = [...(naturalScan.anomalies ?? [])]
    const retrievalAnomalies = [...(retrievalScan.anomalies ?? [])]
    const completedAnomalies = [...(scan?.completed?.anomalies ?? [])]
    const analysisAnomalies = [...(scan?.analysis?.anomalies ?? [])]
    const consistencyAnomalies = [...(scan?.consistency?.anomalies ?? [])]
    const runAnomalies = [...(scan?.run?.anomalies ?? [])]
    const topAnomalies = [...(scan?.anomalies ?? [])]
    const collected: ResearchPart35Anomaly[] = [
      ...naturalAnomalies, ...retrievalAnomalies, ...completedAnomalies, ...analysisAnomalies,
      ...consistencyAnomalies, ...runAnomalies, ...topAnomalies,
    ]
    if (scanError !== undefined) {
      collected.push({ code: 'scan_failed', message: shortText('只读核验无法完成：' + scanError, 400), preserved: true })
    }
    const allAnomalies = dedupeAnomalies(collected)

    const naturalComplete = subtaskComplete(naturalScan, naturalSpec)
    const retrievalComplete = subtaskComplete(retrievalScan, retrievalSpec)
    const naturalOk = naturalComplete && naturalAnomalies.length === 0
    const retrievalOk = retrievalComplete && retrievalAnomalies.length === 0

    const naturalEvidence = evidenceList(naturalScan.evidencePaths, join(runDir, 'natural.csv'))
    const retrievalEvidence = evidenceList(retrievalScan.evidencePaths, join(runDir, 'retrieval.csv'))
    const completedPath = join(runDir, 'completed.json')
    const analysisPath = join(runDir, 'analysis.json')
    const consistencyPath = join(runDir, 'consistency.json')
    const runPath = join(runDir, 'run.json')

    const analysis = scan?.analysis
    const primary = analysis?.primary
    const tableSha = normalizeStringRecord(analysis?.tableSha256)
    let tableHashOk = false
    if (Object.keys(tableSha).length > 0) {
      tableHashOk = Object.entries(tableSha).every(([name, expected]) => basename(name) === name && shaMatches(join(runDir, name), expected))
    }

    const completedCount = completedEntryCount(scan?.completed?.entries)
    const fingerprintOk = shaMatches(batch.planPath, batch.planSha256) &&
      shaMatches(batch.frozenPath, batch.frozenSha256) &&
      (batch.schemePath === undefined ? batch.schemeSha256.length === 0 : shaMatches(batch.schemePath, batch.schemeSha256)) &&
      shaMatches(batch.manifestPath, batch.dataSha256)
    const runIdentityOk = scan !== undefined && scan.run.present && scan.run.identity !== undefined &&
      runAnomalies.length === 0 && identityMatches(scan.run.identity, batch)

    const checks: ResearchCheck[] = []
    const pc01 = fingerprintOk && runIdentityOk
    checks.push({
      id: 'PC-01',
      label: '指纹与身份：plan/frozen/scheme/data 摘要一致，run.json 的 model/revision/dtype/attention/seed 与批次一致',
      scope: 'program_completion',
      ok: pc01,
      evidence: dedupeStrings([batch.planPath, batch.frozenPath, batch.manifestPath, ...(batch.schemePath === undefined ? [] : [batch.schemePath]), runPath]),
      ...(pc01 ? {} : { note: fingerprintOk ? 'run.json 缺失或运行身份与计划不一致' : 'plan/frozen/scheme/data 文件缺失或摘要与导入时不一致' }),
    })

    const pc02 = scan !== undefined && scan.completed.present && completedCount === derived.expectedCompletedFiles && completedAnomalies.length === 0
    checks.push({
      id: 'PC-02',
      label: 'completed.json 的 ' + String(derived.expectedCompletedFiles) + ' 项逐项摘要一致',
      scope: 'program_completion',
      ok: pc02,
      evidence: [completedPath],
      ...(pc02 ? {} : { note: 'completed.json 缺失、条目数不符或存在摘要异常' }),
    })

    checks.push({
      id: 'PC-03',
      label: 'natural ' + String(naturalSpec.itemIds.length) + ' 项 / ' + String(naturalSpec.expectedRows) + ' 行全部 verified（无缺项、无异常）',
      scope: 'program_completion',
      ok: naturalOk,
      evidence: naturalEvidence,
      ...(naturalOk ? {} : { note: naturalAnomalies.length > 0 ? 'natural 存在异常' : 'natural 缺失条目或行数不足' }),
    })
    checks.push({
      id: 'PC-04',
      label: 'retrieval ' + String(retrievalSpec.itemIds.length) + ' 项 / ' + String(retrievalSpec.expectedRows) + ' 行全部 verified（无缺项、无异常）',
      scope: 'program_completion',
      ok: retrievalOk,
      evidence: retrievalEvidence,
      ...(retrievalOk ? {} : { note: retrievalAnomalies.length > 0 ? 'retrieval 存在异常' : 'retrieval 缺失条目或行数不足' }),
    })

    const pc05 = scan !== undefined && analysis !== undefined && analysis.present && analysis.ok !== false &&
      primary !== undefined && analysisAnomalies.length === 0 && tableHashOk
    const tableEvidence = Object.keys(tableSha).filter(name => basename(name) === name).map(name => join(runDir, name))
    checks.push({
      id: 'PC-05',
      label: 'analysis.json 主判据存在，且 natural.csv/random.csv/retrieval.csv 的表摘要与 analysis.table_sha256 一致',
      scope: 'program_completion',
      ok: pc05,
      evidence: dedupeStrings([analysisPath, ...tableEvidence]),
      ...(pc05 ? {} : { note: 'analysis.json 缺失、主判据缺失、表摘要不一致或存在异常' }),
    })

    const pc06 = scan !== undefined && scan.consistency.present && scan.consistency.ok === true && consistencyAnomalies.length === 0
    checks.push({
      id: 'PC-06',
      label: 'consistency.json 一致性检查通过（缺失或失败不能通过）',
      scope: 'program_completion',
      ok: pc06,
      evidence: [consistencyPath],
      ...(pc06 ? {} : { note: 'consistency.json 缺失、未通过或存在异常' }),
    })

    const pc07 = naturalAnomalies.length === 0 && retrievalAnomalies.length === 0
    checks.push({
      id: 'PC-07',
      label: '行数/条件/有限值/判重无异常（natural 与 retrieval 的子任务异常为零）',
      scope: 'program_completion',
      ok: pc07,
      evidence: dedupeStrings([...naturalEvidence, ...retrievalEvidence]),
      ...(pc07 ? {} : { note: 'natural 或 retrieval 存在行数/条件/有限值/判重异常' }),
    })

    const priorOk = checks.every(check => check.ok)
    const pc08 = naturalOk && retrievalOk && allAnomalies.length === 0 && priorOk && scanError === undefined
    const allEvidence = dedupeStrings(checks.flatMap(check => [...check.evidence]))
    checks.push({
      id: 'PC-08',
      label: '程序完成完整性：natural 与 retrieval 全部 verified、无未处理异常、全部检查通过',
      scope: 'program_completion',
      ok: pc08,
      evidence: allEvidence.length > 0 ? allEvidence : [batch.planPath],
      ...(pc08 ? {} : { note: '仍有未完成的检查项、异常或核验失败' }),
    })

    const allChecksOk = checks.every(check => check.ok)
    const programCompletion: 'pending' | 'pass' | 'fail' = allChecksOk && allAnomalies.length === 0
      ? 'pass' : (allAnomalies.length > 0 ? 'fail' : 'pending')

    // A process whose identity could not be confirmed is paused for a human, not
    // silently returned to 'awaiting_authorization' by the next re-evaluation.
    const unknownAttempt = attempts.find(attempt => attempt.status === 'unknown')
    let nextState: ResearchTaskState
    if (active) nextState = 'running'
    else if (programCompletion === 'pass') nextState = 'completed'
    else if (allAnomalies.length > 0) nextState = 'needs_attention'
    else if (unknownAttempt !== undefined) nextState = 'needs_attention'
    else nextState = 'awaiting_authorization'

    const verifiedItems = (naturalScan.verifiedItems ?? 0) + (retrievalScan.verifiedItems ?? 0)
    const verifiedRows = (naturalScan.verifiedRows ?? 0) + (retrievalScan.verifiedRows ?? 0)

    let integrity: ResearchIntegrity
    if (allAnomalies.length > 0) integrity = 'needs_review'
    else if (naturalOk && retrievalOk) integrity = 'complete'
    else if (active) integrity = 'running'
    else if (attempts.some(attempt => attempt.status === 'interrupted' || attempt.status === 'failed' || attempt.status === 'unknown')) integrity = 'interrupted'
    else if (verifiedItems > 0) integrity = 'needs_review'
    else integrity = 'not_run'

    const scientific: ResearchScientific = primary === undefined
      ? 'not_registered' : (primary.passed === true ? 'passed' : 'not_passed')

    let criteria: ResearchCriteriaSummary | undefined
    if (primary !== undefined) {
      const comparisons = normalizeComparisons(analysis?.comparisons)
      criteria = {
        claim: typeof primary.claim === 'string' ? primary.claim : '',
        passed: primary.passed === true,
        verdict: typeof primary.verdict === 'string' ? primary.verdict : '',
        comparisons,
        ...(Object.keys(tableSha).length === 0 ? {} : { tableSha256: tableSha }),
        sampleNote: this.sampleNote(batch, derived),
        limits: deriveLimits(comparisons),
      }
    }

    const externalRun: ResearchExternalRun = {
      ...(typeof scan?.device?.gpu === 'string' && scan.device.gpu.length > 0 ? { gpu: scan.device.gpu } : {}),
      ...(typeof scan?.device?.cuda === 'string' && scan.device.cuda.length > 0 ? { cuda: scan.device.cuda } : {}),
      ...(typeof scan?.marker?.timeUtc === 'string' && scan.marker.timeUtc.length > 0 ? { ranAt: scan.marker.timeUtc } : {}),
      runPath: runDir,
      completedPath,
      completedEntries: completedCount,
      sourceRoot: project === undefined ? '' : project.profile.sourceRoot,
      devicePath: join(runDir, 'device.json'),
    }

    const mtime = newestMtimeMs(runDir)
    const lastArtifactAt = mtime === undefined ? undefined : new Date(mtime).toISOString()

    let blockedReason: string | undefined
    if (allAnomalies.length > 0) {
      const first = allAnomalies[0]!
      blockedReason = shortText('核验未通过：' + first.code + ': ' + first.message, 500)
    } else if (unknownAttempt !== undefined) {
      blockedReason = shortText(unknownAttempt.message ?? '存在状态不明的尝试（unknown），需人工处理', 500)
    } else if (programCompletion === 'pending') {
      blockedReason = '尚缺预期数据或核验未完成（pending）'
    }

    const naturalRow: P35SubtaskRow = {
      batchId: batch.id,
      name: 'natural',
      verification: naturalOk ? 'verified' : (naturalAnomalies.length > 0 ? 'failed' : 'pending'),
      expectedItems: naturalSpec.itemIds.length,
      expectedRows: naturalSpec.expectedRows,
      verifiedItems: naturalScan.verifiedItems,
      verifiedRows: naturalScan.verifiedRows,
      missingItems: [...(naturalScan.missingIds ?? [])],
      anomalies: naturalAnomalies,
      evidencePaths: dedupeStrings(naturalScan.evidencePaths ?? []),
      ...(naturalScan.lastProgressAt === undefined ? {} : { lastProgressAt: naturalScan.lastProgressAt }),
      ...(naturalOk ? {} : { blockedReason: naturalAnomalies.length > 0 ? shortText(naturalAnomalies[0]!.message, 300) : '缺失条目或核验未完成' }),
    }
    const retrievalRow: P35SubtaskRow = {
      batchId: batch.id,
      name: 'retrieval',
      verification: retrievalOk ? 'verified' : (retrievalAnomalies.length > 0 ? 'failed' : 'pending'),
      expectedItems: retrievalSpec.itemIds.length,
      expectedRows: retrievalSpec.expectedRows,
      verifiedItems: retrievalScan.verifiedItems,
      verifiedRows: retrievalScan.verifiedRows,
      missingItems: [...(retrievalScan.missingIds ?? [])],
      anomalies: retrievalAnomalies,
      evidencePaths: dedupeStrings(retrievalScan.evidencePaths ?? []),
      ...(retrievalScan.lastProgressAt === undefined ? {} : { lastProgressAt: retrievalScan.lastProgressAt }),
      ...(retrievalOk ? {} : { blockedReason: retrievalAnomalies.length > 0 ? shortText(retrievalAnomalies[0]!.message, 300) : '缺失条目或核验未完成' }),
    }

    ledger.transaction(() => {
      ledger.upsertSubtask(naturalRow)
      ledger.upsertSubtask(retrievalRow)
      ledger.replaceChecks(batch.id, checks)
      ledger.updateBatch(batch.id, {
        state: nextState,
        integrity,
        scientific,
        manualReview: batch.manualReview,
        verifiedItems,
        verifiedRows,
        anomalies: allAnomalies.length,
        anomalyList: allAnomalies,
        blockedReason: blockedReason ?? null,
        programCompletion,
        criteria: criteria ?? null,
        externalRun,
        lastArtifactAt: lastArtifactAt ?? null,
        lastScanAt: at,
        updatedAt: at,
      })
      if (programCompletion === 'pass' && batch.programCompletion !== 'pass') {
        ledger.appendEvent(batch.id, at, 'verification_passed',
          '程序完成完整性检查通过：' + String(verifiedItems) + ' 条条目、' + String(verifiedRows) + ' 条测量行全部 verified；8/8 检查通过')
      }
      if (allAnomalies.length > 0 && batch.anomalies === 0) {
        ledger.appendEvent(batch.id, at, 'verification_failed',
          '只读核验发现 ' + String(allAnomalies.length) + ' 个异常；首个：' + allAnomalies[0]!.code)
      }
      if (nextState === 'needs_attention' && batch.state !== 'needs_attention') {
        ledger.appendEvent(batch.id, at, 'needs_attention', shortText(blockedReason ?? '需人工处理', 300))
      }
    })
    void mode
  }

  private recoveryAdvice(batch: P35BatchRow): string {
    if (batch.programCompletion === 'pass') return 'Part 3.5 已完成；Part 4 待科研负责人登记方案'
    if (batch.state === 'needs_attention' || batch.anomalies > 0) return '存在待核验异常；请查看异常与检查项，修复前不要重跑'
    if (batch.state === 'running') return '运行中：只读观察，不自动重试、不自动改参'
    return '等待授权：确认后可按冻结方案授权 test（需 GPU）'
  }

  private attemptView(attempt: P35AttemptRow): ResearchPart35AttemptView {
    return {
      id: attempt.id, action: attempt.action, attemptNo: attempt.attemptNo, status: attempt.status,
      ...(attempt.pid === undefined ? {} : { pid: attempt.pid }),
      startedAt: attempt.startedAt,
      ...(attempt.endedAt === undefined ? {} : { endedAt: attempt.endedAt }),
      ...(attempt.exitCode === undefined ? {} : { exitCode: attempt.exitCode }),
      ...(attempt.message === undefined ? {} : { message: attempt.message }),
      evidencePaths: attempt.evidencePaths,
      ...(Object.keys(attempt.evidenceChecksums).length === 0 ? {} : { evidenceChecksums: attempt.evidenceChecksums }),
      ...(attempt.processIdentity === undefined ? {} : { processIdentity: attempt.processIdentity }),
    }
  }

  private authorizationView(auth: P35AuthorizationRow): ResearchPart35AuthorizationView {
    return {
      id: auth.id, action: auth.action, resources: auth.resources, grantedAt: auth.grantedAt,
      ...(auth.consumedAt === undefined ? {} : { consumedAt: auth.consumedAt }),
      ...(auth.consumedByAttemptId === undefined ? {} : { consumedByAttemptId: auth.consumedByAttemptId }),
    }
  }

  private reportView(report: { id: string; kind: 'batch' | 'anomaly'; createdAt: string; path: string; sha256: string }): ResearchReportView {
    return {
      id: report.id, kind: report.kind, createdAt: report.createdAt, path: report.path, sha256: report.sha256,
      summaryStatus: 'disabled',
    }
  }

  private batchView(batch: P35BatchRow): ResearchPart35BatchView {
    const ledger = this.ledger
    const derived = batch.derived
    const rows = new Map(ledger.getSubtasks(batch.id).map(row => [row.name, row]))
    const subtasks: ResearchPart35SubtaskView[] = (['natural', 'retrieval'] as const).map(name => {
      const spec = derived.subtasks[name]
      const row = rows.get(name)
      if (row === undefined) {
        return {
          name, expectedItems: spec.itemIds.length, verifiedItems: 0,
          expectedRows: spec.expectedRows, verifiedRows: 0,
          missingItems: [...spec.itemIds], anomalies: [], evidencePaths: [], verification: 'pending' as const,
        }
      }
      return {
        name, expectedItems: spec.itemIds.length, verifiedItems: row.verifiedItems,
        expectedRows: spec.expectedRows, verifiedRows: row.verifiedRows,
        missingItems: row.missingItems, anomalies: row.anomalies, evidencePaths: row.evidencePaths,
        ...(row.lastProgressAt === undefined ? {} : { lastProgressAt: row.lastProgressAt }),
        ...(row.blockedReason === undefined ? {} : { blockedReason: row.blockedReason }),
        verification: row.verification,
      }
    })
    return {
      id: batch.id, projectId: batch.projectId, title: batch.title, adapter: 'part35',
      origin: batch.origin, integrity: batch.integrity, scientific: batch.scientific,
      manualReview: batch.manualReview, state: batch.state,
      model: batch.model, revision: batch.revision, dtype: batch.dtype, attention: batch.attention,
      tag: batch.tag, split: batch.split,
      ...(batch.seed === undefined ? {} : { seed: batch.seed }),
      planSha256: batch.planSha256, frozenSha256: batch.frozenSha256, schemeSha256: batch.schemeSha256,
      dataSha256: batch.dataSha256, implementation: batch.implementation, runDir: batch.runDir,
      createdAt: batch.createdAt, updatedAt: batch.updatedAt,
      expectedItems: batch.expectedItems, expectedRows: batch.expectedRows,
      verifiedItems: batch.verifiedItems, verifiedRows: batch.verifiedRows, anomalies: batch.anomalies,
      subtasks,
      attempts: ledger.listAttempts(batch.id).map(attempt => this.attemptView(attempt)),
      authorizations: ledger.listAuthorizations(batch.id).map(auth => this.authorizationView(auth)),
      checks: ledger.listChecks(batch.id),
      reports: ledger.listReports(batch.id).map(report => this.reportView(report)),
      ...(batch.criteria === undefined ? {} : { criteria: batch.criteria }),
      ...(batch.externalRun === undefined ? {} : { externalRun: batch.externalRun }),
      ...(batch.blockedReason === undefined ? {} : { blockedReason: batch.blockedReason }),
      programCompletion: batch.programCompletion,
      researchInterpretation: 'not_evaluated',
      ...(batch.lastArtifactAt === undefined ? {} : { lastArtifactAt: batch.lastArtifactAt }),
      recoveryAdvice: this.recoveryAdvice(batch),
    }
  }

  start(): Promise<void>
  start(input: { batchId: string; action: 'test' }): ResearchPart35AttemptView
  start(input?: { batchId: string; action: 'test' }): Promise<void> | ResearchPart35AttemptView {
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
          } catch { /* a background probe must never crash the workstation process */ }
        }, this.pollIntervalMs)
        this.timer.unref?.()
      }
    } catch (error) {
      this.started = false
      throw error
    }
  }

  private rejectStart(batch: P35BatchRow | undefined, code: string, message: string, httpStatus = 409): never {
    if (batch !== undefined) {
      const at = this.nowIso()
      const reason = shortText(code + ': ' + message, 500)
      try {
        this.ledger.transaction(() => {
          this.ledger.updateBatch(batch.id, { blockedReason: reason, updatedAt: at })
          this.ledger.appendEvent(batch.id, at, 'start_rejected', reason)
        })
      } catch { /* audit best effort */ }
    }
    throw new ResearchPart35Error(code, message, httpStatus)
  }

  private startAttempt(input: { batchId: string; action: 'test' }): ResearchPart35AttemptView {
    this.assertOpen()
    if (!isRecord(input)) this.fail('invalid_input', 'start 必须是对象', 400)
    const raw = input as unknown as Record<string, unknown>
    const extra = Object.keys(raw).filter(key => key !== 'batchId' && key !== 'action')
    const candidate = typeof raw['batchId'] === 'string' ? this.ledger.getBatch(raw['batchId'].trim()) : undefined
    if (extra.length > 0) {
      this.rejectStart(candidate, 'unknown_field', 'start 仅接受 batchId 与 action；拒绝字段：' + extra.join(', '), 400)
    }
    if (typeof raw['batchId'] !== 'string' || raw['batchId'].trim().length === 0) {
      this.fail('invalid_input', 'batchId 必须是非空字符串', 400)
    }
    const batchId = raw['batchId'].trim()
    if (candidate === undefined) this.fail('batch_not_found', 'Part 3.5 批次不存在：' + batchId, 404)
    const batch = candidate
    if (raw['action'] !== 'test') this.rejectStart(batch, 'invalid_action', 'action 仅允许 test', 400)
    const action = 'test' as const
    if (!this.ledger.config().enabled) {
      this.rejectStart(batch, 'research_disabled', '科研模式未启用，请先启用科研模式', 403)
    }
    if (batch.state === 'completed' || batch.programCompletion === 'pass') {
      this.rejectStart(batch, 'already_completed', '已完成的导入批次不能再次启动', 409)
    }
    const active = this.ledger.listActiveAttempts()
    if (active.some(attempt => attempt.batchId === batch.id)) {
      this.rejectStart(batch, 'attempt_active', '本批次已有运行中的尝试，拒绝重复启动', 409)
    }
    const sameRunDir = active.find(attempt => {
      const other = this.ledger.getBatch(attempt.batchId)
      return other !== undefined && pathKey(other.runDir) === pathKey(batch.runDir)
    })
    if (sameRunDir !== undefined) this.rejectStart(batch, 'run_dir_busy', '同一运行目录已有活跃写入者：' + batch.runDir, 409)
    if (active.length > 0) this.rejectStart(batch, 'gpu_busy', '全局已有活跃 Part 3.5 尝试（GPU 任务串行），不排队', 409)

    const project = this.requireProject(batch.projectId)
    const unused = this.ledger.unusedAuthorizations(batch.id)
    const sameAction = unused.filter(auth => auth.action === action)
    if (sameAction.length === 0) {
      if (unused.length > 0) this.rejectStart(batch, 'authorization_action_mismatch', '未找到动作 test 的可用授权（授权与动作绑定）', 403)
      this.rejectStart(batch, 'authorization_required', '未授权：没有可用于 test 的未消费授权', 403)
    }
    const usable = sameAction.filter(auth => auth.resources.includes('gpu'))
    if (usable.length === 0) this.rejectStart(batch, 'authorization_resource_mismatch', '授权资源不包含 gpu', 403)
    const authorization = usable[0]!

    const rootReal = this.managedRoot(project)
    const planNow = sha256File(batch.planPath)
    if (planNow === undefined || planNow.toLowerCase() !== batch.planSha256.toLowerCase()) {
      this.rejectStart(batch, 'plan_changed', '当前 plan 文件 SHA-256 与导入批次不一致', 409)
    }
    if (authorization.planSha256 !== undefined && authorization.planSha256.toLowerCase() !== batch.planSha256.toLowerCase()) {
      this.rejectStart(batch, 'plan_changed', '授权绑定的 plan SHA-256 与批次不一致', 409)
    }
    const scriptPath = join(rootReal, 'scripts', 'part35_run.py')
    let scriptReal: string
    try { scriptReal = realpathSync(scriptPath) } catch { this.rejectStart(batch, 'script_changed', '固定脚本不存在：' + scriptPath, 409) }
    if (!isInsidePath(rootReal, scriptReal)) this.rejectStart(batch, 'script_outside_root', '固定脚本解析到项目根之外', 400)
    const scriptNow = sha256File(scriptPath)
    if (scriptNow === undefined || authorization.scriptSha256 === undefined || scriptNow.toLowerCase() !== authorization.scriptSha256.toLowerCase()) {
      this.rejectStart(batch, 'script_changed', '当前 part35_run.py SHA-256 与授权时记录不一致', 409)
    }
    const boundOutput = authorization.outputDir ?? batch.runDir
    if (pathKey(resolve(boundOutput)) !== pathKey(resolve(batch.runDir))) {
      this.rejectStart(batch, 'output_mismatch', '授权绑定的输出目录与批次 runDir 不一致', 409)
    }
    if (!isDirectory(batch.runDir)) this.rejectStart(batch, 'output_mismatch', '批次 runDir 不存在或不是目录：' + batch.runDir, 409)
    if (!isFile(project.profile.interpreterPath)) {
      this.rejectStart(batch, 'interpreter_not_found', '登记的解释器不存在：' + project.profile.interpreterPath, 409)
    }

    const attemptId = this.newId('p35att')
    const attemptNo = this.ledger.maxAttemptNo(batch.id) + 1
    const startedAt = this.nowIso()
    this.ledger.transaction(() => {
      const stillUnused = this.ledger.unusedAuthorizations(batch.id).some(auth => auth.id === authorization.id)
      if (!stillUnused) throw new ResearchPart35Error('authorization_required', '授权已被消费或失效', 403)
      this.ledger.consumeAuthorization(authorization.id, attemptId, startedAt)
      this.ledger.insertAttempt({
        id: attemptId, batchId: batch.id, action, attemptNo, status: 'running', startedAt, authorizationId: authorization.id,
      })
      this.ledger.updateBatch(batch.id, { state: 'running', blockedReason: null, updatedAt: startedAt })
      this.ledger.appendEvent(batch.id, startedAt, 'attempt_started',
        '尝试 ' + attemptId + '：动作 test，尝试编号 ' + String(attemptNo) + '，授权 ' + authorization.id)
    })

    let child: ChildProcess
    try {
      child = spawn(project.profile.interpreterPath, [scriptPath, 'test', '--cuda'], {
        shell: false,
        cwd: rootReal,
        env: this.childEnvironment(attemptId),
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch (error) {
      this.markAttemptFailure(attemptId, error)
      throw new ResearchPart35Error('spawn_failed', '无法启动固定 Part 3.5 脚本：' + errorText(error), 500)
    }
    if (typeof child.pid === 'number') {
      this.ledger.updateAttempt(attemptId, { pid: child.pid })
      this.captureProcessIdentity(attemptId, child.pid)
    }
    this.children.set(attemptId, child)
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.closed) return
      this.finalizeAttempt(attemptId, code === null ? undefined : code, signal)
    }
    const onError = (error: Error): void => {
      if (this.closed) return
      this.markAttemptFailure(attemptId, error)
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

  private childEnvironment(attemptId: string | null, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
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
    for (const [key, value] of Object.entries(extra)) put(key, value)
    put('PYTHONDONTWRITEBYTECODE', '1')
    if (attemptId !== null) put('DSH_RESEARCH_ATTEMPT_ID', attemptId)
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

  private markAttemptFailure(attemptId: string, error: unknown): void {
    const attempt = this.ledger.getAttempt(attemptId)
    if (attempt === undefined || attempt.status !== 'running') return
    const at = this.nowIso()
    const message = shortText('child_error: ' + errorText(error), 500)
    try {
      this.ledger.transaction(() => {
        this.ledger.updateAttempt(attemptId, { status: 'failed', endedAt: at, message })
        this.ledger.updateBatch(attempt.batchId, { state: 'needs_attention', blockedReason: message, updatedAt: at })
        this.ledger.appendEvent(attempt.batchId, at, 'attempt_failed', '尝试 ' + attemptId + ' 启动或执行失败：' + message)
      })
    } catch { /* the process event handler must not throw */ }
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

  private markContradiction(attempt: P35AttemptRow, reason: string): void {
    const at = this.nowIso()
    const message = shortText('记录矛盾：' + reason, 500)
    try {
      this.ledger.transaction(() => {
        this.ledger.updateAttempt(attempt.id, { status: 'unknown', message })
        this.ledger.updateBatch(attempt.batchId, { state: 'needs_attention', blockedReason: message, updatedAt: at })
        this.ledger.appendEvent(attempt.batchId, at, 'needs_attention', message)
      })
    } catch { /* best effort during a background probe */ }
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
      if (batch !== undefined && batch.state === 'running') {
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
    const message = signal !== undefined && signal !== null ? '进程被信号中断：' + signal : undefined
    try {
      this.ledger.transaction(() => {
        this.ledger.updateAttempt(attemptId, {
          status: 'exited', endedAt: at,
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(message === undefined ? {} : { message }),
        })
        this.ledger.appendEvent(batch.id, at, 'attempt_exited',
          '尝试 ' + attemptId + ' 已退出；exitCode=' + (exitCode === undefined ? '未记录' : String(exitCode)) +
          (signal !== undefined && signal !== null ? '；signal=' + signal : '') + '；进入只读核验')
      })
    } catch { /* keep the exit handler non-fatal */ }
    try { this.evaluateBatch(batch.id, 'tick') } catch { /* the scan failure is recorded by evaluateBatch */ }
    const fresh = this.ledger.getBatch(batch.id)
    const passed = fresh !== undefined && fresh.programCompletion === 'pass' && (exitCode === undefined || exitCode === 0)
    try {
      this.ledger.updateAttempt(attemptId, passed
        ? { status: 'verified' }
        : { status: 'interrupted', message: message ?? '进程已退出，未取得可追溯的成功证据' })
      if (!passed && fresh !== undefined && fresh.state !== 'needs_attention' && fresh.state !== 'running') {
        this.ledger.updateBatch(batch.id, {
          state: 'interrupted',
          blockedReason: fresh.blockedReason ?? '执行已结束但未取得可追溯的成功证据（interrupted）',
          updatedAt: this.nowIso(),
        })
      }
    } catch { /* ignore */ }
    this.identityVerifiedAt.delete(attemptId)
    this.detachChild(attemptId)
  }

  async recover(): Promise<void> {
    this.assertOpen()
    this.pollActiveAttempts(true)
    const activeBatches = new Set(this.ledger.listActiveAttempts().map(attempt => attempt.batchId))
    for (const batch of this.ledger.listBatches()) {
      if (this.closed) return
      if (activeBatches.has(batch.id)) continue
      try { this.evaluateBatch(batch.id, 'recover') } catch { /* recover must not throw for ordinary scan errors */ }
    }
  }

  tick(): { reminders: number; modelCalls: 0 } {
    this.assertOpen()
    this.pollActiveAttempts()
    const activeBatches = new Set(this.ledger.listActiveAttempts().map(attempt => attempt.batchId))
    for (const batch of this.ledger.listBatches()) {
      if (this.closed) break
      if (activeBatches.has(batch.id)) continue
      try { this.evaluateBatch(batch.id, 'tick') } catch { /* a background scan must not break the ticker */ }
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

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.timer !== undefined) { clearInterval(this.timer); this.timer = undefined }
    for (const attemptId of [...this.childCleanups.keys()]) this.detachChild(attemptId)
    this.childCleanups.clear()
    this.children.clear()
    this.ledger.close()
  }

  /** Run the fixed CPU-only analysis entry inside managedDir and compare its output with the batch criteria. */
  async cpuCheck(batchId: string): Promise<readonly ResearchCheck[]> {
    this.assertOpen()
    if (typeof batchId !== 'string' || batchId.trim().length === 0) this.fail('invalid_input', 'batchId 必须是非空字符串', 400)
    const batch = this.requireBatch(batchId.trim())
    const project = this.requireProject(batch.projectId)
    const rootReal = this.managedRoot(project)
    const interpreter = project.profile.interpreterPath.length > 0
      ? project.profile.interpreterPath : join(rootReal, '.venv', 'Scripts', 'python.exe')
    if (!isFile(interpreter)) this.fail('interpreter_not_found', '登记的解释器不存在：' + interpreter, 409)
    const scriptPath = join(rootReal, 'scripts', 'run_part35_analysis.py')
    if (!isFile(scriptPath)) this.fail('script_not_found', '固定 CPU 分析入口不存在：' + scriptPath, 409)
    let scriptReal: string
    try { scriptReal = realpathSync(scriptPath) } catch { this.fail('script_not_found', '固定 CPU 分析入口不可读：' + scriptPath, 409) }
    if (!isInsidePath(rootReal, scriptReal)) this.fail('script_outside_root', '固定 CPU 入口解析到项目根之外', 400)

    const at = this.nowIso()
    const result = await this.runCpuAnalysis(interpreter, rootReal)

    const analysisPath = join(batch.runDir, 'analysis.json')
    let analysis: Record<string, unknown> | undefined
    try {
      const parsed: unknown = JSON.parse(readFileSync(analysisPath, 'utf8'))
      if (isRecord(parsed)) analysis = parsed
    } catch { /* missing analysis.json makes the checks fail below */ }

    const criteria = batch.criteria
    const primary = isRecord(analysis?.['primary']) ? analysis['primary'] : undefined
    const newComparisons = normalizeComparisons(analysis?.['comparisons'])
    const newTableSha = normalizeStringRecord(analysis?.['table_sha256'])
    const exitOk = result.exitCode === 0 && !result.timedOut && result.spawnError === undefined
    const primaryOk = exitOk && criteria !== undefined && primary !== undefined &&
      typeof primary['claim'] === 'string' && primary['claim'] === criteria.claim &&
      typeof primary['verdict'] === 'string' && primary['verdict'] === criteria.verdict &&
      (primary['passed'] === true) === criteria.passed
    let tableOk = false
    if (exitOk && criteria !== undefined && criteria.tableSha256 !== undefined) {
      const expected = criteria.tableSha256
      const names = Object.keys(expected)
      tableOk = names.length > 0 && names.every(name =>
        typeof newTableSha[name] === 'string' && newTableSha[name]!.toLowerCase() === expected[name]!.toLowerCase() &&
        shaMatches(join(batch.runDir, name), expected[name]))
    }
    const comparisonsOk = exitOk && criteria !== undefined && comparisonsMatch(criteria.comparisons, newComparisons)

    const tableEvidence = Object.keys(criteria?.tableSha256 ?? {}).filter(name => basename(name) === name).map(name => join(batch.runDir, name))
    const failureNote = result.timedOut ? 'CPU 分析超时（已终止自有子进程）'
      : result.spawnError !== undefined ? 'CPU 分析启动失败：' + result.spawnError
        : result.exitCode !== 0 ? 'CPU 分析退出码非 0：' + String(result.exitCode)
          : criteria === undefined ? '批次没有可比较的 criteria'
            : undefined
    const checks: ResearchCheck[] = [
      {
        id: 'CPU-01',
        label: 'CPU 复核：analysis.json 主判据（claim/passed/verdict）与批次 criteria 一致',
        scope: 'program_completion',
        ok: primaryOk,
        evidence: [analysisPath],
        ...(primaryOk ? {} : { note: failureNote ?? '主判据与批次 criteria 不一致' }),
      },
      {
        id: 'CPU-02',
        label: 'CPU 复核：表摘要一致（natural.csv / random.csv / retrieval.csv SHA-256）',
        scope: 'program_completion',
        ok: tableOk,
        evidence: dedupeStrings([analysisPath, ...tableEvidence]),
        ...(tableOk ? {} : { note: failureNote ?? '表摘要与批次 criteria.tableSha256 不一致' }),
      },
      {
        id: 'CPU-03',
        label: 'CPU 复核：comparisons 的 mean 与 95% 区间与批次 criteria 一致',
        scope: 'program_completion',
        ok: comparisonsOk,
        evidence: [analysisPath],
        ...(comparisonsOk ? {} : { note: failureNote ?? 'comparisons 与批次 criteria 不一致' }),
      },
      {
        id: 'CPU-04',
        label: 'CPU 复核：固定 CPU 分析入口退出码为 0（CUDA_VISIBLE_DEVICES=-1，未启用 GPU）',
        scope: 'program_completion',
        ok: exitOk,
        evidence: [analysisPath],
        ...(exitOk ? {} : { note: failureNote ?? 'CPU 分析入口未正常退出' }),
      },
    ]

    try {
      this.ledger.transaction(() => {
        this.ledger.appendEvent(batch.id, at, 'cpu_check',
          'CPU 复核：exitCode=' + String(result.exitCode) + '；CPU-01=' + String(primaryOk) + '；CPU-02=' + String(tableOk) +
          '；CPU-03=' + String(comparisonsOk) + '；CPU-04=' + String(exitOk))
        this.ledger.updateBatch(batch.id, { lastScanAt: at, updatedAt: at })
      })
    } catch { /* audit best effort */ }
    return checks
  }

  private runCpuAnalysis(interpreter: string, cwd: string): Promise<{ exitCode: number | null; signal: string | null; timedOut: boolean; spawnError?: string }> {
    return new Promise((resolvePromise) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const finish = (exitCode: number | null, signal: string | null, timedOut: boolean, spawnError?: string): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        resolvePromise({ exitCode, signal, timedOut, ...(spawnError === undefined ? {} : { spawnError }) })
      }
      let child: ChildProcess
      try {
        child = spawn(interpreter, ['-B', 'scripts/run_part35_analysis.py'], {
          cwd,
          shell: false,
          env: this.childEnvironment(null, { CUDA_VISIBLE_DEVICES: '-1' }),
          stdio: 'ignore',
          windowsHide: true,
        })
      } catch (error) { finish(null, null, false, errorText(error)); return }
      timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        finish(null, 'timeout', true)
      }, this.cpuTimeoutMs)
      timer.unref?.()
      child.once('error', (error) => finish(null, null, false, errorText(error)))
      child.once('exit', (code, signal) => finish(code, signal, false))
    })
  }

  async report(batchId: string, kind: 'batch' | 'anomaly' = 'batch'): Promise<ResearchReportView> {
    this.assertOpen()
    if (typeof batchId !== 'string' || batchId.trim().length === 0) this.fail('invalid_input', 'batchId 必须是非空字符串', 400)
    if (kind !== 'batch' && kind !== 'anomaly') this.fail('invalid_input', 'kind 仅允许 batch 或 anomaly', 400)
    const batch = this.requireBatch(batchId.trim())
    this.evaluateBatch(batch.id, 'report')
    const fresh = this.ledger.getBatch(batch.id)!
    const view = this.batchView(fresh)
    const reportId = this.newId('p35rep')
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
    this.ledger.transaction(() => {
      this.ledger.insertReport({ id: reportId, batchId: fresh.id, kind, createdAt: at, path: reportPath, sha256 })
      this.ledger.appendEvent(fresh.id, at, 'report_generated', '已生成本地中文' + (kind === 'anomaly' ? '异常' : '') + '报告：' + reportId)
    })
    return { id: reportId, kind, createdAt: at, path: reportPath, sha256, summaryStatus: 'disabled' }
  }

  private renderReport(batch: P35BatchRow, view: ResearchPart35BatchView, kind: 'batch' | 'anomaly', reportId: string, createdAt: string): string {
    const lines: string[] = []
    lines.push('# Part 3.5 科研批次报告' + (kind === 'anomaly' ? '（异常批次）' : ''))
    lines.push('')
    lines.push('- 报告编号：' + reportId)
    lines.push('- 批次：' + view.id)
    lines.push('- 标题：' + view.title)
    lines.push('- 生成时间：' + createdAt)
    lines.push('- 报告类型：' + (kind === 'anomaly' ? '异常批次报告' : '批次报告'))
    lines.push('- 状态：' + view.state)
    lines.push('- 运行来源：' + view.origin + '（' + RESEARCH_ORIGIN_LABELS[view.origin] + '）')
    lines.push('- 数据性质：外部已完成运行导入（imported_external_run），不是本工作台执行的测量；导入与报告均不触发 GPU、不加载权重、不调用模型。')
    lines.push('')
    lines.push('## 版本与指纹')
    lines.push('')
    lines.push('- 模型：' + view.model + '；revision：' + view.revision)
    lines.push('- dtype：' + view.dtype + '；attention：' + view.attention + '；tag：' + view.tag + '；split：' + view.split +
      (view.seed === undefined ? '' : '；seed：' + String(view.seed)))
    lines.push('- plan SHA-256：' + view.planSha256)
    lines.push('- frozen SHA-256：' + view.frozenSha256)
    lines.push('- scheme SHA-256：' + view.schemeSha256)
    lines.push('- data SHA-256：' + view.dataSha256)
    if (batch.weightsSha256 !== undefined) lines.push('- weights SHA-256：' + batch.weightsSha256)
    lines.push('- 实现指纹（SHA-256）：')
    for (const [name, hash] of Object.entries(view.implementation)) lines.push('  - scripts/' + name + '：' + hash)
    lines.push('')
    lines.push('## 完成度')
    lines.push('')
    lines.push('- 已验证条目：' + String(view.verifiedItems) + ' / ' + String(view.expectedItems))
    lines.push('- 已验证测量行：' + String(view.verifiedRows) + ' / ' + String(view.expectedRows))
    lines.push('- 异常计数：' + String(view.anomalies))
    lines.push('- 程序完成：' + view.programCompletion)
    lines.push('- 执行完整性：' + view.integrity + '（' + RESEARCH_INTEGRITY_LABELS[view.integrity] + '）')
    lines.push('- 科研判据：' + view.scientific + '（' + RESEARCH_SCIENTIFIC_LABELS[view.scientific] + '）')
    lines.push('- 人工复核：' + view.manualReview + '（' + RESEARCH_MANUAL_REVIEW_LABELS[view.manualReview] + '）')
    lines.push('- researchInterpretation：not_evaluated（未评估）')
    lines.push('')
    lines.push('## 子任务')
    lines.push('')
    lines.push('| 子任务 | 核验状态 | 已验证条目/预期 | 已验证行/预期 | 缺失条目数 | 异常数 | 阻塞原因 |')
    lines.push('|---|---|---:|---:|---:|---:|---|')
    for (const subtask of view.subtasks) {
      lines.push('| ' + subtask.name + ' | ' + subtask.verification + ' | ' +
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
    const allAnomalies = dedupeAnomalies([
      ...batch.anomalyList,
      ...view.subtasks.flatMap(subtask => [...subtask.anomalies]),
    ])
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
    lines.push('## 科研判据（criteria）')
    lines.push('')
    const criteria = view.criteria
    if (criteria === undefined) {
      lines.push('未登记科研判据（not_registered）。')
    } else {
      lines.push('- claim：' + criteria.claim)
      lines.push('- passed：' + String(criteria.passed))
      lines.push('- verdict：' + criteria.verdict)
      if (criteria.sampleNote !== undefined) lines.push('- 样本量：' + criteria.sampleNote)
      lines.push('')
      lines.push('| 配对比较 | mean | median | 95% 区间 |')
      lines.push('|---|---:|---:|---|')
      for (const [key, value] of Object.entries(criteria.comparisons)) {
        lines.push('| ' + comparisonLabel(key) + ' | ' + String(value.mean) + ' | ' +
          (value.median === undefined ? '—' : String(value.median)) + ' | [' + String(value.lo95) + ', ' + String(value.hi95) + '] |')
      }
      if (criteria.tableSha256 !== undefined) {
        lines.push('')
        lines.push('表摘要：')
        for (const [name, hash] of Object.entries(criteria.tableSha256)) lines.push('- ' + name + '：' + hash)
      }
      if (criteria.limits !== undefined && criteria.limits.length > 0) {
        lines.push('')
        lines.push('## 限制')
        lines.push('')
        for (const limit of criteria.limits) lines.push('- ' + limit)
      }
    }
    lines.push('')
    lines.push('## 外部运行来源')
    lines.push('')
    const external = view.externalRun
    if (external === undefined) {
      lines.push('未记录外部运行来源。')
    } else {
      lines.push('- 来源：imported_external_run（外部已完成运行（导入））')
      lines.push('- GPU：' + (external.gpu ?? '未记录') + '；CUDA：' + (external.cuda ?? '未记录'))
      lines.push('- 运行时间（原记录）：' + (external.ranAt ?? '未记录'))
      lines.push('- runPath：' + (external.runPath ?? '未记录'))
      lines.push('- completedPath：' + (external.completedPath ?? '未记录') + '；completedEntries：' + String(external.completedEntries ?? '未记录'))
      lines.push('- devicePath：' + (external.devicePath ?? '未记录'))
      lines.push('- sourceRoot（溯源，只读）：' + external.sourceRoot)
    }
    lines.push('')
    lines.push('## 执行尝试')
    lines.push('')
    if (view.attempts.length === 0) {
      lines.push('无执行尝试记录（导入的外部运行不经过本工作台启动器）。')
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
    lines.push('## 证据路径与 SHA-256')
    lines.push('')
    const evidence: string[] = [
      batch.planPath, batch.frozenPath, batch.manifestPath,
      ...(batch.schemePath === undefined ? [] : [batch.schemePath]),
      ...(batch.reportPath === undefined ? [] : [batch.reportPath]),
      join(batch.runDir, 'run.json'), join(batch.runDir, 'completed.json'),
      join(batch.runDir, 'analysis.json'), join(batch.runDir, 'consistency.json'),
      join(batch.runDir, 'device.json'), join(batch.runDir, 'last-test.json'),
      ...view.subtasks.flatMap(subtask => [...subtask.evidencePaths]),
      ...view.attempts.flatMap(attempt => [...attempt.evidencePaths]),
      ...Object.keys(criteria?.tableSha256 ?? {}).map(name => join(batch.runDir, name)),
    ]
    for (const path of dedupeStrings(evidence)) {
      const hash = sha256File(path)
      lines.push('- ' + path + ' — ' + (hash === undefined ? '文件缺失（未记录哈希）' : 'sha256=' + hash))
    }
    lines.push('')
    lines.push('## 程序完成 vs 科研判据')
    lines.push('')
    lines.push('- 程序完成：' + view.programCompletion + '（依据固定编号的检查项与证据完整性；不代表研究结论。）')
    lines.push('- 科研判据：' + view.scientific + '（由 analysis.json 的 primary.passed 结构化字段决定，与执行完整性分开记录。）')
    lines.push('- 人工复核：' + view.manualReview + '；researchInterpretation：not_evaluated（未评估）。')
    lines.push('- 程序完成不等于方法正确或系统收益已证实；指标变差或判据未通过仍是有效结果，不会触发自动改参、删样或重跑。')
    lines.push('')
    lines.push('## 可选模型摘要')
    lines.push('')
    lines.push('可选模型摘要默认关闭；本报告由已核验结构化字段本地生成，不发送原文、token、权重或完整日志。')
    return lines.join('\n') + '\n'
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
    if (isInsidePath(resolve(batch.runDir), resolve(archivesRoot))) {
      this.fail('archive_source_invalid', '归档目录位于运行目录内，拒绝递归复制', 400)
    }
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
      records.sort((left, right) => left.path.localeCompare(right.path))
      const manifest = {
        version: 1,
        kind: 'research-part35-archive',
        createdAt: at,
        batch: {
          id: batch.id, title: batch.title, projectId: batch.projectId, model: batch.model, revision: batch.revision,
          dtype: batch.dtype, attention: batch.attention, tag: batch.tag, split: batch.split, seed: batch.seed,
          state: batch.state, programCompletion: batch.programCompletion, origin: batch.origin, runDir: batch.runDir,
        },
        plan: {
          path: batch.planPath, sha256: batch.planSha256, frozenSha256: batch.frozenSha256,
          schemeSha256: batch.schemeSha256, dataSha256: batch.dataSha256, implementation: batch.implementation,
        },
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
      if (error instanceof ResearchPart35Error) throw error
      throw new ResearchPart35Error('archive_failed', '归档失败：' + errorText(error), 500)
    }
  }
}

