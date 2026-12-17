/**
 * Back-end integration tests for the research mode: the real ResearchService,
 * its SQLite ledger, and the real offline simulator bootstrap/executor.
 *
 * Only temporary copies are used. Real model weights, the network, CUDA and
 * research scripts outside this worktree are never touched.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ResearchError, ResearchService, type ResearchServiceOptions } from '../src/host/research-service.ts'
import type { ResearchActionName, ResearchAnomaly, ResearchBatchView, ResearchSubtaskName, ResearchSubtaskView } from '../src/shared/research.ts'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const BOOTSTRAP = resolve(TEST_DIR, '..', 'research-sim', 'bootstrap.py')
const PLAN_FILE = 'plan-Qwen3-0.6B-Base-explore.json'
const DTYPE = 'bf16'
/** The experiment label in the task book is v1; the split comes from the plan. */
const TAG = 'v1'
const PLAN_REL = ['results', 'Qwen3-0.6B-Base', 'bf16', 'v1', 'explore']

/** Expected plan-derived counts from the task book (five subtasks, two stages). */
const SUBTASK_ROWS: Readonly<Record<ResearchSubtaskName, number>> = {
  history: 160, recall: 128, layers: 960, select: 288, retrieval: 576,
}
const SUBTASK_ACTION: Readonly<Record<ResearchSubtaskName, 'stage1' | 'stage2'>> = {
  history: 'stage1', recall: 'stage1', layers: 'stage1', select: 'stage2', retrieval: 'stage2',
}

const tempRoots: string[] = []
const liveServices = new Set<ResearchService>()
/** PIDs of simulator children that this test file itself started. */
const ownedPids = new Set<number>()

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

let pythonCache: string | undefined
/** Resolve the host's real Python without relying on a pipe (sandbox-safe). */
function systemPython(): string {
  if (pythonCache !== undefined) return pythonCache
  const configured = process.env['DSH_TEST_PYTHON']
  if (configured !== undefined && configured.trim() !== '' && existsSync(configured)) {
    pythonCache = configured
    return configured
  }
  const probeDir = mkdtempSync(join(tmpdir(), 'ws-research-python-'))
  tempRoots.push(probeDir)
  const outFile = join(probeDir, 'stdout.txt')
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']
  for (const candidate of candidates) {
    const fd = openSync(outFile, 'w')
    try {
      const result = spawnSync(candidate, ['-c', 'import sys; print(sys.executable)'], {
        stdio: ['ignore', fd, fd], timeout: 15_000, windowsHide: true,
      })
      if (result.status === 0) {
        const printed = readFileSync(outFile, 'utf8').trim().split(/\r?\n/).at(-1) ?? ''
        if (printed !== '' && existsSync(printed)) pythonCache = printed
      }
    } catch {
      // try the next candidate
    } finally {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    if (pythonCache !== undefined) return pythonCache
  }
  throw new Error('no usable system Python interpreter found for the offline simulator')
}

function bootstrap(dest: string): void {
  if (!existsSync(BOOTSTRAP)) throw new Error(`research simulator bootstrap is missing: ${BOOTSTRAP}`)
  execFileSync(systemPython(), [BOOTSTRAP, dest], { stdio: 'ignore', timeout: 30_000, windowsHide: true })
}

interface Fixture {
  readonly root: string
  readonly dataDir: string
  readonly projectRoot: string
}

/** Fresh temp root, dataDir, and bootstrapped simulation project. */
function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'ws-research-service-'))
  tempRoots.push(root)
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const projectRoot = join(root, 'project')
  bootstrap(projectRoot)
  return { root, dataDir, projectRoot }
}

function openService(dataDir: string, more: Partial<ResearchServiceOptions> = {}): ResearchService {
  const service = new ResearchService({ dataDir, pollIntervalMs: 20, ...more })
  liveServices.add(service)
  return service
}

function closeService(service: ResearchService): void {
  if (!liveServices.delete(service)) return
  service.close()
}

function expectResearchError(run: () => unknown): ResearchError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ResearchError)
    return error as ResearchError
  }
  throw new Error('expected the research service to reject this call')
}

function hasCode(code: string): (error: ResearchError) => boolean {
  return error => error.code === code
}

function sha256Bytes(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function sha256File(path: string): string {
  return sha256Bytes(readFileSync(path))
}

function filesUnder(root: string): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...filesUnder(path))
    else if (entry.isFile()) out.push(path)
  }
  return out.sort()
}

function relPosix(root: string, path: string): string {
  return relative(root, path).split(sep).join('/')
}

interface Fingerprint { readonly sha256: string; readonly size: number; readonly mtimeMs: number }
function fingerprint(path: string): Fingerprint {
  const stat = statSync(path)
  return { sha256: sha256File(path), size: stat.size, mtimeMs: stat.mtimeMs }
}

function snapshot(root: string): Record<string, Fingerprint> {
  return Object.fromEntries(filesUnder(root).map(path => [relPosix(root, path), fingerprint(path)]))
}

/** Rewrite one JSON fixture file in place (test-owned temp copy only). */
function editJson<T>(file: string, edit: (value: T) => void): string {
  const value = JSON.parse(readFileSync(file, 'utf8')) as T
  edit(value)
  const text = JSON.stringify(value, null, 2) + '\n'
  writeFileSync(file, text)
  return text
}

function findAnomaly(anomalies: readonly ResearchAnomaly[], code: string, itemId?: string): ResearchAnomaly | undefined {
  return anomalies.find(anomaly => anomaly.code === code && (itemId === undefined || anomaly.itemId === itemId))
}

/** Wait for an observed board/batch condition (pure polling; no writes). */
async function waitForBatch(
  service: ResearchService, batchId: string,
  predicate: (batch: ResearchBatchView) => boolean,
  label: string, timeoutMs = 45_000,
): Promise<ResearchBatchView> {
  const deadline = Date.now() + timeoutMs
  let last: ResearchBatchView | undefined
  while (Date.now() < deadline) {
    last = service.detail(batchId)?.batch
    if (last !== undefined && predicate(last)) return last
    await sleep(25)
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last && { state: last.state, verifiedRows: last.verifiedRows, programCompletion: last.programCompletion, subtasks: last.subtasks.map(subtask => [subtask.name, subtask.verifiedItems, subtask.verifiedRows, subtask.verification]), attempts: last.attempts.map(attempt => [attempt.status, attempt.exitCode, attempt.message]) })}`)
}

function subtask(batch: ResearchBatchView, name: ResearchSubtaskName): ResearchSubtaskView {
  const found = batch.subtasks.find(item => item.name === name)
  if (found === undefined) throw new Error(`missing subtask ${name}`)
  return found
}

function subtaskSignature(batch: ResearchBatchView): Record<ResearchSubtaskName, [number, number, string]> {
  return Object.fromEntries(batch.subtasks.map(item => [item.name, [item.verifiedItems, item.verifiedRows, item.verification]])) as Record<ResearchSubtaskName, [number, number, string]>
}

function trackAttempt(attempt: { readonly pid?: number }): void {
  if (attempt.pid !== undefined) ownedPids.add(attempt.pid)
}

/** Liveness probe for a PID this test file itself started (signal 0 only). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Authorize one action with the full simulated resource set, start, and wait for verification. */
async function runAction(service: ResearchService, batchId: string, action: ResearchActionName, timeoutMs = 60_000): Promise<ResearchBatchView> {
  service.authorize({ batchId, action, resources: ['gpu', 'offline-sim'] })
  const attempt = service.start({ batchId, action })
  trackAttempt(attempt)
  return await waitForBatch(service, batchId, batch =>
    batch.attempts.some(item => item.id === attempt.id && item.status === 'verified'),
    `${action} verification`, timeoutMs)
}

/** All anomaly objects exposed on subtask views, de-duplicated for cross anomalies. */
function collectAnomalies(batch: ResearchBatchView): ResearchAnomaly[] {
  const seen = new Set<string>()
  const out: ResearchAnomaly[] = []
  for (const item of batch.subtasks) {
    for (const anomaly of item.anomalies) {
      const key = JSON.stringify(anomaly)
      if (!seen.has(key)) { seen.add(key); out.push(anomaly) }
    }
  }
  return out
}

/** Re-run read-only verification after an injected disk change. */
async function rescan(service: ResearchService, batchId: string): Promise<ResearchBatchView> {
  await service.recover()
  return service.detail(batchId)!.batch
}

/** A fresh fixture brought to a verified stage1 baseline. */
async function stage1Baseline(): Promise<{ fx: Fixture; service: ResearchService; batchId: string; batch: ResearchBatchView; runDir: string }> {
  const fx = fixture()
  const { service, batchId } = enableAndImport(fx)
  const batch = await runAction(service, batchId, 'stage1')
  return { fx, service, batchId, batch, runDir: batch.runDir }
}

/** A fresh fixture with all three actions verified (2112 rows, all nine checks). */
async function fullBaseline(extra: Partial<ResearchServiceOptions> = {}): Promise<{ fx: Fixture; service: ResearchService; batchId: string; batch: ResearchBatchView; runDir: string }> {
  const fx = fixture()
  const { service, batchId } = enableAndImport(fx, extra)
  await runAction(service, batchId, 'pilot')
  await runAction(service, batchId, 'stage1')
  const batch = await runAction(service, batchId, 'stage2')
  return { fx, service, batchId, batch, runDir: batch.runDir }
}

function enableAndImport(fx: Fixture, more: Partial<ResearchServiceOptions> = {}): {
  service: ResearchService; projectId: string; batchId: string; batch: ResearchBatchView
} {
  const service = openService(fx.dataDir, more)
  expect(service.config()).toEqual({ enabled: false, summaryEnabled: false })
  expect(service.setConfig({ enabled: true })).toEqual({ enabled: true, summaryEnabled: false })
  const project = service.registerProject({
    name: 'KV Cache 离线模拟', root: fx.projectRoot, simulated: true, interpreter: systemPython(),
  })
  expect(project.simulated).toBe(true)
  expect(project.interpreterPath).toBe(systemPython())
  const imported = service.importPlan({ projectId: project.id, planFile: PLAN_FILE, dtype: DTYPE, tag: TAG })
  expect(imported.created).toBe(true)
  return { service, projectId: project.id, batchId: imported.batch.id, batch: imported.batch }
}

afterEach(async () => {
  for (const service of [...liveServices]) {
    try { service.close() } catch { /* already closed */ }
  }
  liveServices.clear()
  for (const pid of [...ownedPids]) {
    try { process.kill(pid); await sleep(30) } catch { /* already gone */ }
  }
  ownedPids.clear()
  for (const root of tempRoots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }) } catch { /* Windows may hold a handle briefly */ }
  }
})

describe('AC-01 bootstrap, enable, register and import', () => {
  it('bootstraps a temp sim project, enables research mode, registers system Python, and imports one batch with five correct subtasks', async () => {
    const fx = fixture()
    expect(existsSync(join(fx.projectRoot, 'work', PLAN_FILE))).toBe(true)
    expect(existsSync(join(fx.projectRoot, 'data', 'v1', 'manifest.json'))).toBe(true)
    const { service, batchId, batch } = enableAndImport(fx)

    const board = service.board()
    expect(board.enabled).toBe(true)
    expect(board.summaryEnabled).toBe(false)
    expect(board.batches.map(item => item.id)).toEqual([batchId])
    expect(board.batches).toHaveLength(1)
    expect(batch.state).toBe('awaiting_authorization')
    expect(batch.simulated).toBe(true)
    expect(batch.model).toBe('Qwen3-0.6B-Base')
    expect(batch.dtype).toBe('bf16')
    expect(batch.tag).toBe('v1')
    expect(batch.split).toBe('explore')
    expect(batch.verifiedItems).toBe(0)
    expect(batch.verifiedRows).toBe(0)
    expect(batch.programCompletion).toBe('pending')
    expect(batch.researchInterpretation).toBe('not_evaluated')
    expect(batch.expectedRows).toBe(2112)
    expect(batch.expectedItems).toBe(160)
    expect(batch.subtasks.map(item => item.name)).toEqual(['history', 'recall', 'layers', 'select', 'retrieval'])
    for (const item of batch.subtasks) {
      expect(item.expectedItems, item.name).toBe(32)
      expect(item.expectedRows, item.name).toBe(SUBTASK_ROWS[item.name])
      expect(item.action, item.name).toBe(SUBTASK_ACTION[item.name])
      expect(item.verifiedItems, item.name).toBe(0)
      expect(item.verifiedRows, item.name).toBe(0)
    }
    expect(resolve(batch.runDir)).toBe(resolve(fx.projectRoot, ...PLAN_REL))
    // Import must not execute the experiment or create result evidence.
    expect(filesUnder(batch.runDir)).toEqual([])

    // Importing the same plan again is idempotent: same batch, no double count.
    const again = service.importPlan({ projectId: service.projects()[0]!.id, planFile: PLAN_FILE, dtype: DTYPE, tag: TAG })
    expect(again.created).toBe(false)
    expect(again.batch.id).toBe(batchId)
    expect(service.board().batches).toHaveLength(1)
    expect(subtaskSignature(service.board().batches[0]!)).toEqual(subtaskSignature(batch))
    expect(service.detail(batchId)?.events.filter(event => event.kind === 'plan_imported')).toHaveLength(1)
    expect(service.board().batches[0]!.verifiedRows).toBe(0)
  })

  it('keeps research mode off by default and persists the independent enable switch', () => {
    const fx = fixture()
    const first = openService(fx.dataDir)
    expect(first.config()).toEqual({ enabled: false, summaryEnabled: false })
    expect(first.board()).toEqual({ enabled: false, summaryEnabled: false, batches: [] })
    expect(first.setConfig({ enabled: true, summaryEnabled: false })).toEqual({ enabled: true, summaryEnabled: false })
    closeService(first)

    const reopened = openService(fx.dataDir)
    expect(reopened.config()).toEqual({ enabled: true, summaryEnabled: false })
    expect(reopened.board().enabled).toBe(true)
    expect(reopened.projects()).toEqual([])
    expect(reopened.board().batches).toEqual([])
  })
})

describe('AC-02 authorization, duplicate start and command-injection refusals', () => {
  const SIM_RESOURCES = ['gpu', 'offline-sim'] as const

  it('rejects an unauthorized start with a structured error and an audit event, without touching the project', () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx)
    const before = snapshot(fx.projectRoot)
    const error = expectResearchError(() => service.start({ batchId, action: 'pilot' }))
    expect(error.code).toBe('authorization_required')
    expect(error.httpStatus).toBe(403)
    const detail = service.detail(batchId)!
    expect(detail.batch.attempts).toEqual([])
    expect(detail.batch.state).toBe('awaiting_authorization')
    expect(detail.events.some(event => event.kind === 'start_rejected' && event.detail.includes('authorization_required'))).toBe(true)
    expect(snapshot(fx.projectRoot)).toEqual(before)
  })

  it('rejects a start for a different action than the authorization, without consuming it', () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx)
    const auth = service.authorize({ batchId, action: 'pilot', resources: [...SIM_RESOURCES] })
    expect(auth.action).toBe('pilot')
    expect(auth.consumedAt).toBeUndefined()
    expect(auth.resources).toEqual([...SIM_RESOURCES])

    const error = expectResearchError(() => service.start({ batchId, action: 'stage1' }))
    expect(error.code).toBe('authorization_action_mismatch')
    const detail = service.detail(batchId)!
    expect(detail.batch.attempts).toEqual([])
    expect(detail.events.some(event => event.kind === 'start_rejected' && event.detail.includes('authorization_action_mismatch'))).toBe(true)
    const stored = detail.batch.authorizations.find(item => item.id === auth.id)
    expect(stored?.consumedAt).toBeUndefined()
    expect(stored?.consumedByAttemptId).toBeUndefined()
    expect(detail.events.some(event => event.kind === 'authorization_granted')).toBe(true)
  })

  it('rejects authorization with non-enumerated or duplicate resources', () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx)
    for (const resources of [['cuda'], ['gpu', 'gpu'], [] as string[]]) {
      const error = expectResearchError(() => service.authorize({ batchId, action: 'pilot', resources }))
      expect(error.code).toBe('invalid_resources')
    }
    expect(service.detail(batchId)!.batch.authorizations).toEqual([])
  })

  it('accepts either enumerated resource for a simulated batch (offline-sim alone is sufficient)', async () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx)
    const auth = service.authorize({ batchId, action: 'pilot', resources: ['offline-sim'] })
    expect(auth.resources).toEqual(['offline-sim'])
    const attempt = service.start({ batchId, action: 'pilot' })
    trackAttempt(attempt)
    expect(attempt.status).toBe('running')
    const done = await waitForBatch(service, batchId, batch =>
      batch.attempts.some(item => item.id === attempt.id && item.status === 'verified'),
      'pilot allowed by an offline-sim-only authorization')
    expect(done.attempts).toHaveLength(1)
    expect(done.authorizations.find(item => item.id === auth.id)?.consumedByAttemptId).toBe(attempt.id)
    expect(subtask(done, 'layers').verifiedRows).toBe(30)
  })

  it('rejects unknown command/args fields on start and records the refusal reason', () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx)
    const auth = service.authorize({ batchId, action: 'pilot', resources: [...SIM_RESOURCES] })
    const before = snapshot(fx.projectRoot)
    for (const extra of [{ command: 'calc.exe' }, { args: ['--cuda', '--output', 'C:/tmp'] }]) {
      const error = expectResearchError(() => service.start({ batchId, action: 'pilot', ...extra } as never))
      expect(error.code).toBe('unknown_field')
    }
    const detail = service.detail(batchId)!
    expect(detail.batch.attempts).toEqual([])
    expect(detail.batch.authorizations.find(item => item.id === auth.id)?.consumedAt).toBeUndefined()
    expect(detail.events.filter(event => event.kind === 'start_rejected' && event.detail.includes('unknown_field')).length).toBeGreaterThanOrEqual(2)
    expect(detail.batch.blockedReason ?? '').toContain('unknown_field')
    expect(snapshot(fx.projectRoot)).toEqual(before)
  })

  it('rejects a duplicate start while the first simulator process is active and never spawns a second attempt', async () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx, { env: { KV_SIM_DELAY_MS: '1000' } })
    service.authorize({ batchId, action: 'pilot', resources: [...SIM_RESOURCES] })
    const first = service.start({ batchId, action: 'pilot' })
    trackAttempt(first)
    expect(first.status).toBe('running')
    expect(first.pid).toBeTypeOf('number')

    const error = expectResearchError(() => service.start({ batchId, action: 'pilot' }))
    expect(error.code).toBe('attempt_active')
    expect(error.httpStatus).toBe(409)
    const active = service.detail(batchId)!.batch
    expect(active.attempts).toHaveLength(1)
    expect(active.attempts[0]?.id).toBe(first.id)
    expect(active.state).toBe('running')
    expect(active.authorizations.filter(item => item.consumedAt !== undefined)).toHaveLength(1)
    expect(active.authorizations.find(item => item.consumedByAttemptId === first.id)?.consumedAt).toBeDefined()

    const completed = await waitForBatch(service, batchId, batch =>
      batch.attempts[0]?.status === 'verified' && subtask(batch, 'layers').verifiedItems === 1, 'pilot verification after duplicate-start refusal')
    expect(completed.attempts).toHaveLength(1)
    expect(completed.attempts[0]?.exitCode).toBe(0)
    expect(subtask(completed, 'layers').verifiedRows).toBe(30)
    expect(completed.verifiedRows).toBe(30)
    expect(service.detail(batchId)!.events.some(event => event.kind === 'start_rejected' && event.detail.includes('attempt_active'))).toBe(true)
  })
})

describe('AC-03 pilot acceptance and stage1 reuse of zh-01 (1248 rows)', () => {
  const SIM_RESOURCES = ['gpu', 'offline-sim'] as const

  it('verifies a 30-row pilot then reuses zh-01 to complete stage1 at exactly 1248 rows', async () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx)
    const projectBeforePilot = snapshot(fx.projectRoot)
    const pilotAuth = service.authorize({ batchId, action: 'pilot', resources: [...SIM_RESOURCES] })
    const pilotAttempt = service.start({ batchId, action: 'pilot' })
    trackAttempt(pilotAttempt)
    expect(pilotAttempt.action).toBe('pilot')
    expect(pilotAttempt.attemptNo).toBe(1)
    expect(pilotAttempt.status).toBe('running')
    expect(pilotAttempt.pid).toBeTypeOf('number')

    const afterPilot = await waitForBatch(service, batchId, batch =>
      batch.attempts.some(attempt => attempt.id === pilotAttempt.id && attempt.status === 'verified'),
      'pilot verification (30 rows, 1 item)')
    const pilotView = subtask(afterPilot, 'layers')
    expect(pilotView.verifiedItems).toBe(1)
    expect(pilotView.verifiedRows).toBe(30)
    expect(pilotView.missingItems).toHaveLength(31)
    expect(pilotView.missingItems).not.toContain('zh-01')
    expect(subtask(afterPilot, 'history').verifiedItems).toBe(0)
    expect(subtask(afterPilot, 'recall').verifiedItems).toBe(0)
    expect(subtask(afterPilot, 'select').verifiedItems).toBe(0)
    expect(subtask(afterPilot, 'retrieval').verifiedItems).toBe(0)
    expect(afterPilot.verifiedItems).toBe(1)
    expect(afterPilot.verifiedRows).toBe(30)
    expect(afterPilot.anomalies).toBe(0)
    expect(afterPilot.programCompletion).toBe('pending')
    expect(afterPilot.researchInterpretation).toBe('not_evaluated')

    const pilotDone = afterPilot.attempts.find(attempt => attempt.id === pilotAttempt.id)!
    expect(pilotDone.exitCode).toBe(0)
    expect(pilotDone.endedAt).toBeDefined()
    expect(pilotDone.evidencePaths.length).toBeGreaterThan(0)
    const authUsed = afterPilot.authorizations.find(item => item.id === pilotAuth.id)!
    expect(authUsed.consumedAt).toBeDefined()
    expect(authUsed.consumedByAttemptId).toBe(pilotAttempt.id)
    expect(service.detail(batchId)!.events.some(event => event.kind === 'verification_passed' || event.kind === 'verification_data_only')).toBe(true)

    // Original scientific files (plan, manifest, scripts, RUN.md) were not touched.
    for (const [key, value] of Object.entries(projectBeforePilot)) {
      expect(fingerprint(join(fx.projectRoot, ...key.split('/'))), key).toEqual(value)
    }

    const runDir = afterPilot.runDir
    const simulatedRun = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')) as Record<string, unknown>
    // Successful results prove the fixed executor was called with --offline-sim, never --cuda.
    expect(simulatedRun['mode']).toBe('offline-sim')
    expect(simulatedRun['simulated']).toBe(true)
    expect(JSON.stringify(simulatedRun)).not.toContain('--cuda')
    expect(afterPilot.attempts.every(attempt => attempt.action !== 'stage2')).toBe(true)
    const pilotItem = join(runDir, 'layers', 'by_item', 'zh-01.json')
    expect(existsSync(pilotItem)).toBe(true)
    expect(JSON.parse(readFileSync(pilotItem, 'utf8'))).toHaveLength(30)
    expect(existsSync(join(runDir, 'last-pilot.json'))).toBe(true)
    const pilotMarker = JSON.parse(readFileSync(join(runDir, 'last-pilot.json'), 'utf8')) as Record<string, unknown>
    expect(pilotMarker['action']).toBe('pilot')
    expect(pilotMarker['attemptId']).toBe(pilotAttempt.id)
    // Pilot writes no full-subtask aggregates, and must not be accused of missing them.
    for (const name of ['history', 'recall', 'layers', 'select', 'retrieval']) {
      for (const artifact of ['raw.csv', 'summary.csv', 'ranking.csv', 'paired.csv', 'vs_C.csv']) {
        expect(existsSync(join(runDir, name, artifact)), `${name}/${artifact}`).toBe(false)
      }
    }
    expect(existsSync(join(runDir, 'last-stage1.json'))).toBe(false)
    expect(subtask(afterPilot, 'layers').anomalies).toEqual([])

    const pilotResultSnapshot = snapshot(runDir)
    const zh01 = fingerprint(pilotItem)
    const pilotAuthRecords = afterPilot.authorizations.length

    const stage1Auth = service.authorize({ batchId, action: 'stage1', resources: [...SIM_RESOURCES] })
    expect(service.detail(batchId)!.batch.authorizations).toHaveLength(pilotAuthRecords + 1)
    const stage1Attempt = service.start({ batchId, action: 'stage1' })
    trackAttempt(stage1Attempt)
    expect(stage1Attempt.action).toBe('stage1')
    expect(stage1Attempt.attemptNo).toBe(2)

    const afterStage1 = await waitForBatch(service, batchId, batch =>
      batch.attempts.some(attempt => attempt.id === stage1Attempt.id && attempt.status === 'verified'),
      'stage1 verification (history+recall+layers = 1248 rows)', 90_000)
    const history = subtask(afterStage1, 'history')
    const recall = subtask(afterStage1, 'recall')
    const layers = subtask(afterStage1, 'layers')
    expect([history.verifiedItems, recall.verifiedItems, layers.verifiedItems]).toEqual([32, 32, 32])
    expect([history.verifiedRows, recall.verifiedRows, layers.verifiedRows]).toEqual([160, 128, 960])
    expect([history.verification, recall.verification, layers.verification]).toEqual(['verified', 'verified', 'verified'])
    expect([history.missingItems.length, recall.missingItems.length, layers.missingItems.length]).toEqual([0, 0, 0])
    expect([history.anomalies.length, recall.anomalies.length, layers.anomalies.length]).toEqual([0, 0, 0])
    expect(subtask(afterStage1, 'select').verifiedItems).toBe(0)
    expect(subtask(afterStage1, 'retrieval').verifiedItems).toBe(0)
    expect(afterStage1.verifiedItems).toBe(96)
    expect(afterStage1.verifiedRows).toBe(1248)
    expect(afterStage1.anomalies).toBe(0)
    expect(afterStage1.expectedRows).toBe(2112)
    expect(afterStage1.programCompletion).toBe('pending')

    const stage1Done = afterStage1.attempts.find(attempt => attempt.id === stage1Attempt.id)!
    expect(stage1Done.exitCode).toBe(0)
    expect(afterStage1.attempts.map(attempt => attempt.action)).toEqual(['pilot', 'stage1'])
    const stage1Used = afterStage1.authorizations.find(item => item.id === stage1Auth.id)!
    expect(stage1Used.consumedByAttemptId).toBe(stage1Attempt.id)

    // zh-01 (and every pilot file) was reused, not rewritten: same bytes AND mtime.
    expect(fingerprint(pilotItem)).toEqual(zh01)
    for (const [key, value] of Object.entries(pilotResultSnapshot)) {
      expect(fingerprint(join(runDir, ...key.split('/'))), key).toEqual(value)
    }
    expect(JSON.parse(readFileSync(pilotItem, 'utf8'))).toHaveLength(30)

    // All required full-subtask artifacts exist, including the corrected paired.csv rules.
    const required: Readonly<Record<string, readonly string[]>> = {
      history: ['raw.csv', 'summary.csv'],
      recall: ['raw.csv', 'summary.csv', 'paired.csv'],
      layers: ['raw.csv', 'summary.csv', 'ranking.csv'],
    }
    for (const [name, files] of Object.entries(required)) {
      for (const file of files) expect(existsSync(join(runDir, name, file)), `${name}/${file}`).toBe(true)
    }
    expect(existsSync(join(runDir, 'select', 'vs_C.csv'))).toBe(false)
    expect(existsSync(join(runDir, 'retrieval', 'paired.csv'))).toBe(false)
    const stage1Marker = JSON.parse(readFileSync(join(runDir, 'last-stage1.json'), 'utf8')) as Record<string, unknown>
    expect(stage1Marker['attemptId']).toBe(stage1Attempt.id)
    expect(stage1Marker['itemCount']).toBe(96)
    expect(stage1Marker['rowCount']).toBe(1248)

    // Check ids are the fixed nine and remain evidence-bound.
    expect(afterStage1.checks.map(check => check.id)).toEqual(['PC-01', 'PC-02', 'PC-03', 'PC-04', 'PC-05', 'PC-06', 'PC-07', 'PC-08', 'PC-09'])
    const okById = Object.fromEntries(afterStage1.checks.map(check => [check.id, check.ok]))
    expect(okById['PC-01']).toBe(true)
    expect(okById['PC-02']).toBe(true)
    expect(okById['PC-03']).toBe(true)
    expect(okById['PC-04']).toBe(true)
    expect(okById['PC-05']).toBe(false)
    expect(okById['PC-06']).toBe(false)
    expect(okById['PC-07']).toBe(true)
    expect(okById['PC-08']).toBe(true)
    expect(okById['PC-09']).toBe(false)
  }, 120_000)
})

describe('AC-04 stage2, 2112 rows, idempotent re-import and reopen', () => {
  const SIM_RESOURCES = ['gpu', 'offline-sim'] as const

  it('completes stage2 to 2112 rows without double counting and keeps every prior result byte/mtime intact', async () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx)
    const original = snapshot(fx.projectRoot)

    // Pilot is a real attempt in this batch; pass requires its PC-01 evidence too.
    service.authorize({ batchId, action: 'pilot', resources: [...SIM_RESOURCES] })
    const pilotAttempt = service.start({ batchId, action: 'pilot' })
    trackAttempt(pilotAttempt)
    const afterPilot = await waitForBatch(service, batchId, batch =>
      batch.attempts.some(attempt => attempt.id === pilotAttempt.id && attempt.status === 'verified'),
      'pilot verification before stage1', 60_000)
    expect(afterPilot.verifiedRows).toBe(30)
    expect(afterPilot.programCompletion).toBe('pending')

    service.authorize({ batchId, action: 'stage1', resources: [...SIM_RESOURCES] })
    const stage1Attempt = service.start({ batchId, action: 'stage1' })
    trackAttempt(stage1Attempt)
    expect(stage1Attempt.attemptNo).toBe(2)
    const afterStage1 = await waitForBatch(service, batchId, batch =>
      batch.attempts.some(attempt => attempt.id === stage1Attempt.id && attempt.status === 'verified'),
      'stage1 verification before stage2', 90_000)
    expect(afterStage1.verifiedRows).toBe(1248)
    expect(afterStage1.verifiedItems).toBe(96)
    const runDir = afterStage1.runDir
    const snapshotAfterStage1 = snapshot(runDir)

    // Re-importing the same plan in the middle of a batch never creates a second batch or rewrites results.
    const again = service.importPlan({ projectId: service.projects()[0]!.id, planFile: PLAN_FILE, dtype: DTYPE, tag: TAG })
    expect(again.created).toBe(false)
    expect(again.batch.id).toBe(batchId)
    expect(service.board().batches).toHaveLength(1)
    expect(service.board().batches[0]!.verifiedRows).toBe(1248)
    expect(snapshot(runDir)).toEqual(snapshotAfterStage1)

    const stage2Auth = service.authorize({ batchId, action: 'stage2', resources: [...SIM_RESOURCES] })
    const stage2Attempt = service.start({ batchId, action: 'stage2' })
    trackAttempt(stage2Attempt)
    expect(stage2Attempt.attemptNo).toBe(3)
    const done = await waitForBatch(service, batchId, batch =>
      batch.attempts.some(attempt => attempt.id === stage2Attempt.id && attempt.status === 'verified'),
      'stage2 verification (all five subtasks, 2112 rows)', 90_000)

    expect(done.state).toBe('completed')
    expect(done.programCompletion).toBe('pass')
    expect(done.researchInterpretation).toBe('not_evaluated')
    expect(done.verifiedItems).toBe(160)
    expect(done.verifiedRows).toBe(2112)
    expect(done.expectedItems).toBe(160)
    expect(done.expectedRows).toBe(2112)
    expect(done.anomalies).toBe(0)
    for (const name of ['history', 'recall', 'layers', 'select', 'retrieval'] as const) {
      const view = subtask(done, name)
      expect(view.verifiedItems, name).toBe(32)
      expect(view.verifiedRows, name).toBe(SUBTASK_ROWS[name])
      expect(view.verification, name).toBe('verified')
      expect(view.missingItems, name).toEqual([])
      expect(view.anomalies, name).toEqual([])
      // Direct disk evidence: every expected by_item JSON exists and has the planned row count.
      const itemFiles = filesUnder(join(runDir, name, 'by_item')).filter(path => path.endsWith('.json') && !path.split(/[\\/]/).at(-1)!.startsWith('.'))
      expect(itemFiles, `${name} item files`).toHaveLength(32)
      const rows = itemFiles.reduce((total, path) => total + (JSON.parse(readFileSync(path, 'utf8')) as unknown[]).length, 0)
      expect(rows, `${name} rows on disk`).toBe(SUBTASK_ROWS[name])
    }
    expect(done.attempts.map(attempt => attempt.status)).toEqual(['verified', 'verified', 'verified'])
    expect(done.attempts.map(attempt => attempt.action)).toEqual(['pilot', 'stage1', 'stage2'])
    expect(done.attempts.map(attempt => attempt.exitCode)).toEqual([0, 0, 0])
    expect(done.authorizations.find(item => item.id === stage2Auth.id)?.consumedByAttemptId).toBe(stage2Attempt.id)
    expect(done.checks).toHaveLength(9)
    expect(done.checks.map(check => check.id)).toEqual(['PC-01', 'PC-02', 'PC-03', 'PC-04', 'PC-05', 'PC-06', 'PC-07', 'PC-08', 'PC-09'])
    for (const check of done.checks) {
      expect(check.ok, check.id).toBe(true)
      expect(check.scope, check.id).toBe('program_completion')
      expect(check.evidence.length, check.id).toBeGreaterThan(0)
    }

    // The corrected artifact set: select/vs_C.csv and retrieval/paired.csv are required evidence.
    for (const path of [
      join(runDir, 'select', 'vs_C.csv'), join(runDir, 'retrieval', 'paired.csv'),
      join(runDir, 'recall', 'paired.csv'), join(runDir, 'layers', 'ranking.csv'),
    ]) expect(existsSync(path), path).toBe(true)
    expect(JSON.parse(readFileSync(join(runDir, 'last-stage2.json'), 'utf8')).attemptId).toBe(stage2Attempt.id)
    expect(JSON.parse(readFileSync(join(runDir, 'last-stage2.json'), 'utf8')).rowCount).toBe(864)

    // Nothing that existed after stage1 was rewritten (same hashes and mtimes): stage2 only adds files.
    for (const [key, value] of Object.entries(snapshotAfterStage1)) {
      expect(fingerprint(join(runDir, ...key.split('/'))), key).toEqual(value)
    }
    for (const [key, value] of Object.entries(original)) {
      expect(fingerprint(join(fx.projectRoot, ...key.split('/'))), key).toEqual(value)
    }
    for (const name of ['history', 'recall', 'layers'] as const) {
      expect(subtask(done, name).verifiedRows, name).toBe(SUBTASK_ROWS[name])
      expect(subtask(done, name).verifiedItems, name).toBe(32)
    }
    const snapshotAfterStage2 = snapshot(runDir)

    // A repeated import after completion still reports the same single batch and the same 2112 count.
    const repeat = service.importPlan({ projectId: service.projects()[0]!.id, planFile: PLAN_FILE, dtype: DTYPE, tag: TAG })
    expect(repeat.created).toBe(false)
    expect(repeat.batch.id).toBe(batchId)
    expect(repeat.batch.verifiedRows).toBe(2112)
    expect(service.board().batches).toHaveLength(1)
    expect(snapshot(runDir)).toEqual(snapshotAfterStage2)

    // Closing and reopening the service re-verifies from disk but creates no attempt and no double count.
    const beforeReopen = service.detail(batchId)!
    closeService(service)
    const reopened = openService(fx.dataDir)
    await reopened.start()
    const reopenedBoard = reopened.board()
    expect(reopenedBoard.enabled).toBe(true)
    expect(reopenedBoard.batches).toHaveLength(1)
    expect(reopenedBoard.batches[0]!.id).toBe(batchId)
    expect(reopenedBoard.batches[0]!.verifiedRows).toBe(2112)
    expect(reopenedBoard.batches[0]!.verifiedItems).toBe(160)
    expect(reopenedBoard.batches[0]!.attempts).toHaveLength(beforeReopen.batch.attempts.length)
    expect(reopenedBoard.batches[0]!.attempts.every(attempt => attempt.status === 'verified')).toBe(true)
    await reopened.recover()
    const twice = reopened.board().batches[0]!
    expect(twice.verifiedRows).toBe(2112)
    expect(twice.attempts).toHaveLength(3)
    expect(twice.subtasks.map(item => item.verifiedItems)).toEqual([32, 32, 32, 32, 32])
    expect(snapshot(runDir)).toEqual(snapshotAfterStage2)
    const eventKinds = reopened.detail(batchId)!.events.map(event => event.kind)
    expect(eventKinds.filter(kind => kind === 'attempt_started')).toHaveLength(3)
  }, 150_000)
})

describe('AC-05 interruption at 17/32, resume of only 15, and live reconnect', () => {
  const SIM_RESOURCES = ['gpu', 'offline-sim'] as const

  it('shows 17/32 after restart, requires fresh authorization, and then writes only the missing 15 layers items', async () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx, { env: { KV_SIM_STOP_AFTER: '17' } })
    const firstAuth = service.authorize({ batchId, action: 'stage1', resources: [...SIM_RESOURCES] })
    const stopped = service.start({ batchId, action: 'stage1' })
    trackAttempt(stopped)
    expect(stopped.attemptNo).toBe(1)

    const halted = await waitForBatch(service, batchId, batch => {
      const attempt = batch.attempts.find(item => item.id === stopped.id)
      return attempt?.exitCode !== undefined || attempt?.status === 'interrupted'
    }, 'simulator stop after the 17th layers item', 60_000)
    const stoppedAttempt = halted.attempts.find(item => item.id === stopped.id)!
    expect(stoppedAttempt.exitCode).toBe(3)
    expect(stoppedAttempt.status).toBe('interrupted')
    expect(halted.state).toBe('interrupted')
    const haltedLayers = subtask(halted, 'layers')
    expect(haltedLayers.verifiedItems).toBe(17)
    expect(haltedLayers.expectedItems).toBe(32)
    expect(haltedLayers.verifiedRows).toBe(510)
    expect(haltedLayers.missingItems).toHaveLength(15)
    expect(haltedLayers.missingItems).not.toContain('zh-01')
    expect(subtask(halted, 'history').verifiedItems).toBe(0)
    expect(subtask(halted, 'recall').verifiedItems).toBe(0)
    expect(halted.verifiedItems).toBe(17)
    expect(halted.verifiedRows).toBe(510)
    expect(halted.authorizations.find(item => item.id === firstAuth.id)?.consumedByAttemptId).toBe(stopped.id)
    expect(service.detail(batchId)!.events.some(event => event.kind === 'interruption')).toBe(true)

    const runDir = halted.runDir
    expect(existsSync(join(runDir, 'last-stage1.json'))).toBe(false)
    expect(existsSync(join(runDir, 'layers', 'raw.csv'))).toBe(false)
    const layerFilesWithPilot = filesUnder(join(runDir, 'layers', 'by_item')).filter(path => path.endsWith('.json'))
    expect(layerFilesWithPilot).toHaveLength(17)
    const afterHalt = snapshot(runDir)
    const stopAuthCount = halted.authorizations.length

    // Restart: the new service reconciles the persisted attempt and disk state read-only.
    closeService(service)
    const reopened = openService(fx.dataDir)
    await reopened.start()
    const restartBoard = reopened.board()
    expect(restartBoard.batches).toHaveLength(1)
    const restarted = restartBoard.batches[0]!
    expect(restarted.id).toBe(batchId)
    expect(restarted.state).toBe('interrupted')
    expect(restarted.attempts).toHaveLength(1)
    expect(restarted.attempts[0]?.id).toBe(stopped.id)
    expect(restarted.attempts[0]?.exitCode).toBe(3)
    const restartLayers = subtask(restarted, 'layers')
    expect(restartLayers.verifiedItems).toBe(17)
    expect(restartLayers.expectedItems).toBe(32)
    expect(restartLayers.verifiedRows).toBe(510)
    expect(restartLayers.missingItems).toHaveLength(15)
    expect(restarted.verifiedRows).toBe(510)
    expect(snapshot(runDir)).toEqual(afterHalt)

    // The consumed authorization does not carry over: retry must be authorized again.
    const refused = expectResearchError(() => reopened.start({ batchId, action: 'stage1' }))
    expect(refused.code).toBe('authorization_required')
    const afterRefusal = reopened.detail(batchId)!.batch
    expect(afterRefusal.attempts).toHaveLength(1)
    expect(afterRefusal.authorizations).toHaveLength(stopAuthCount)
    expect(snapshot(runDir)).toEqual(afterHalt)

    const resumeAuth = reopened.authorize({ batchId, action: 'stage1', resources: [...SIM_RESOURCES] })
    expect(resumeAuth.id).not.toBe(firstAuth.id)
    const resumed = reopened.start({ batchId, action: 'stage1' })
    trackAttempt(resumed)
    expect(resumed.attemptNo).toBe(2)
    const finished = await waitForBatch(reopened, batchId, batch =>
      batch.attempts.some(item => item.id === resumed.id && item.status === 'verified'),
      'resumed stage1 verification (1248 rows)', 60_000)

    expect(finished.verifiedItems).toBe(96)
    expect(finished.verifiedRows).toBe(1248)
    expect(subtask(finished, 'layers').verifiedItems).toBe(32)
    expect(subtask(finished, 'layers').verifiedRows).toBe(960)
    expect(subtask(finished, 'layers').missingItems).toEqual([])
    expect(subtask(finished, 'layers').verification).toBe('verified')
    expect(subtask(finished, 'history').verifiedItems).toBe(32)
    expect(subtask(finished, 'history').verifiedRows).toBe(160)
    expect(subtask(finished, 'recall').verifiedItems).toBe(32)
    expect(subtask(finished, 'recall').verifiedRows).toBe(128)
    expect(finished.attempts.map(item => item.id)).toEqual([stopped.id, resumed.id])
    expect(finished.attempts.map(item => item.status)).toEqual(['interrupted', 'verified'])
    expect(finished.attempts.map(item => item.exitCode)).toEqual([3, 0])
    expect(finished.authorizations.find(item => item.id === resumeAuth.id)?.consumedByAttemptId).toBe(resumed.id)
    expect(finished.programCompletion).toBe('pending')

    // Every one of the 17 already-durable layer items stayed byte- and mtime-identical.
    for (const [key, value] of Object.entries(afterHalt)) {
      expect(fingerprint(join(runDir, ...key.split('/'))), key).toEqual(value)
    }
    const resumedLayerFiles = filesUnder(join(runDir, 'layers', 'by_item')).filter(path => path.endsWith('.json'))
    expect(resumedLayerFiles).toHaveLength(32)
    const beforeNames = new Set(layerFilesWithPilot.map(path => relPosix(runDir, path)))
    const added = resumedLayerFiles.map(path => relPosix(runDir, path)).filter(key => !beforeNames.has(key))
    expect(added).toHaveLength(15)
    expect(resumedLayerFiles.length - added.length).toBe(17)
    const marker = JSON.parse(readFileSync(join(runDir, 'last-stage1.json'), 'utf8')) as Record<string, unknown>
    expect(marker['attemptId']).toBe(resumed.id)
    expect(marker['itemCount']).toBe(96)
    expect(marker['rowCount']).toBe(1248)
    expect(existsSync(join(runDir, 'recall', 'paired.csv'))).toBe(true)
    expect(existsSync(join(runDir, 'layers', 'ranking.csv'))).toBe(true)
  }, 150_000)

  it('re-attaches to a still-running simulator after closing and reopening the service, without a second start', async () => {
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx, { env: { KV_SIM_DELAY_MS: '2500' }, pollIntervalMs: 50 })
    service.authorize({ batchId, action: 'pilot', resources: [...SIM_RESOURCES] })
    const live = service.start({ batchId, action: 'pilot' })
    trackAttempt(live)
    expect(live.status).toBe('running')
    expect(live.pid).toBeTypeOf('number')
    const pid = live.pid!
    expect(isPidAlive(pid)).toBe(true)

    // close() only detaches listeners and the timer; it must not terminate the simulator.
    closeService(service)
    expect(isPidAlive(pid)).toBe(true)
    const reopened = openService(fx.dataDir, { env: { KV_SIM_DELAY_MS: '2500' }, pollIntervalMs: 50 })
    await reopened.start()
    expect(isPidAlive(pid)).toBe(true)

    const attached = reopened.board().batches[0]!
    expect(attached.state).toBe('running')
    expect(attached.attempts).toHaveLength(1)
    expect(attached.attempts[0]?.id).toBe(live.id)
    expect(attached.attempts[0]?.pid).toBe(pid)
    expect(attached.attempts[0]?.status).toBe('running')
    expect(reopened.detail(batchId)!.events.some(event => event.kind === 'recovered_running')).toBe(true)

    // No new attempt is created; the new service waits for the original PID to exit.
    const done = await waitForBatch(reopened, batchId, batch =>
      batch.attempts[0]?.status === 'verified', 'verification after live reconnect', 45_000)
    expect(done.attempts).toHaveLength(1)
    expect(done.attempts[0]?.id).toBe(live.id)
    expect(done.attempts[0]?.pid).toBe(pid)
    expect(done.attempts[0]?.exitCode).toBe(0)
    expect(subtask(done, 'layers').verifiedItems).toBe(1)
    expect(subtask(done, 'layers').verifiedRows).toBe(30)
    expect(done.verifiedRows).toBe(30)
    expect(done.authorizations.filter(item => item.consumedAt !== undefined)).toHaveLength(1)
    const startedEvents = reopened.detail(batchId)!.events.filter(event => event.kind === 'attempt_started')
    expect(startedEvents).toHaveLength(1)
    expect(reopened.board().batches[0]!.attempts).toHaveLength(1)
  }, 120_000)
})

describe('AC-06 injected evidence anomalies are located, fail verification, and preserve original files', () => {
  it('flags a missing item by id and never recreates it', async () => {
    const { service, batchId, batch, runDir } = await stage1Baseline()
    expect(batch.verifiedRows).toBe(1248)
    const victim = join(runDir, 'layers', 'by_item', 'zh-02.json')
    unlinkSync(victim)
    const injected = snapshot(runDir)
    const after = await rescan(service, batchId)
    const layers = subtask(after, 'layers')
    expect(layers.verifiedItems).toBe(31)
    expect(layers.verifiedRows).toBe(930)
    expect(layers.missingItems).toEqual(['zh-02'])
    expect(layers.verification).toBe('failed')
    expect(after.verifiedRows).toBe(1218)
    expect(after.programCompletion).toBe('fail')
    expect(after.state).toBe('needs_attention')
    expect(after.researchInterpretation).toBe('not_evaluated')
    expect(existsSync(victim)).toBe(false)
    expect(snapshot(runDir)).toEqual(injected)
    // Other subtask counts were not inflated to hide the gap.
    expect(subtask(after, 'history').verifiedItems).toBe(32)
    expect(subtask(after, 'recall').verifiedItems).toBe(32)
  }, 90_000)

  it('does not let a duplicate file cancel a missing item: both participants are invalid, count falls to 30', async () => {
    const { service, batchId, runDir } = await stage1Baseline()
    const victim = join(runDir, 'history', 'by_item', 'zh-02.json')
    const donor = join(runDir, 'history', 'by_item', 'zh-01.json')
    unlinkSync(victim)
    cpSync(donor, victim) // 32 files / 160 rows still on disk, but the victim repeats the donor keys.
    const injected = snapshot(runDir)
    const after = await rescan(service, batchId)
    const history = subtask(after, 'history')
    expect(history.verifiedItems).toBe(30)
    expect(history.verifiedRows).toBe(150)
    // The gap is still reported as missing even though a duplicate file occupies its path.
    expect(history.missingItems).toEqual(['zh-02'])
    expect(history.verification).toBe('failed')
    expect(after.verifiedRows).toBe(1238)
    expect(after.programCompletion).toBe('fail')
    expect(after.state).toBe('needs_attention')
    const anomalies = collectAnomalies(after)
    expect(findAnomaly(anomalies, 'duplicate_key'), JSON.stringify(anomalies)).toBeDefined()
    expect(anomalies.some(anomaly => anomaly.code === 'invalid_field' && anomaly.itemId === 'zh-02')).toBe(true)
    expect(anomalies.some(anomaly => anomaly.preserved === true)).toBe(true)
    expect(snapshot(runDir)).toEqual(injected)
  }, 90_000)

  it('flags a wrong retrieval variant (version 2) at its row without counting that item', async () => {
    const { service, batchId, runDir } = await stage1Baseline()
    const itemId = 'en-01-d64'
    const path = join(runDir, 'recall', 'by_item', itemId + '.json')
    const text = editJson<Record<string, unknown>[]>(path, rows => { rows[0]!['variant'] = 2 })
    const injected = snapshot(runDir)
    const after = await rescan(service, batchId)
    const recall = subtask(after, 'recall')
    expect(recall.verifiedItems).toBe(31)
    expect(recall.verifiedRows).toBe(124)
    expect(recall.verification).toBe('failed')
    const hit = findAnomaly(collectAnomalies(after), 'invalid_field', itemId)
    expect(hit, JSON.stringify(collectAnomalies(after))).toBeDefined()
    expect(hit!.subtask).toBe('recall')
    expect(hit!.row).toBe(0)
    expect(hit!.preserved).toBe(true)
    expect(hit!.path).toBe(path)
    expect(after.programCompletion).toBe('fail')
    expect(after.state).toBe('needs_attention')
    expect(readFileSync(path, 'utf8')).toBe(text)
    expect(snapshot(runDir)).toEqual(injected)
  }, 90_000)

  it('flags a non-finite metric (finite JSON syntax 1e999) and preserves the exact bytes', async () => {
    const { service, batchId, runDir } = await stage1Baseline()
    const itemId = 'zh-03'
    const path = join(runDir, 'layers', 'by_item', itemId + '.json')
    const rows = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>[]
    rows[0]!['delta'] = Infinity
    const text = (JSON.stringify(rows, null, 2) + '\n').replace('"delta": null', '"delta": 1e999')
    expect(Number.isFinite((JSON.parse(text) as Record<string, unknown>[])[0]!['delta'])).toBe(false)
    writeFileSync(path, text)
    const injected = snapshot(runDir)
    const after = await rescan(service, batchId)
    const layers = subtask(after, 'layers')
    expect(layers.verifiedItems).toBe(31)
    expect(layers.verifiedRows).toBe(930)
    expect(layers.verification).toBe('failed')
    const hit = findAnomaly(collectAnomalies(after), 'non_finite_metric', itemId)
    expect(hit, JSON.stringify(collectAnomalies(after))).toBeDefined()
    expect(hit!.row).toBe(0)
    expect(hit!.subtask).toBe('layers')
    expect(hit!.preserved).toBe(true)
    expect(after.programCompletion).toBe('fail')
    expect(readFileSync(path, 'utf8')).toBe(text)
    expect(snapshot(runDir)).toEqual(injected)
  }, 90_000)

  it('flags wrong n=126 and leaves the row file untouched', async () => {
    const { service, batchId, runDir } = await stage1Baseline()
    const itemId = 'zh-05'
    const path = join(runDir, 'layers', 'by_item', itemId + '.json')
    const text = editJson<Record<string, unknown>[]>(path, rows => { rows[0]!['n'] = 126 })
    const injected = snapshot(runDir)
    const after = await rescan(service, batchId)
    const layers = subtask(after, 'layers')
    expect(layers.verifiedItems).toBe(31)
    expect(layers.verifiedRows).toBe(930)
    expect(layers.verification).toBe('failed')
    const hit = findAnomaly(collectAnomalies(after), 'wrong_n', itemId)
    expect(hit, JSON.stringify(collectAnomalies(after))).toBeDefined()
    expect(hit!.row).toBe(0)
    expect(hit!.preserved).toBe(true)
    expect(after.programCompletion).toBe('fail')
    expect(readFileSync(path, 'utf8')).toBe(text)
    expect(snapshot(runDir)).toEqual(injected)
  }, 90_000)

  it('flags a corrupt JSON file (corrupt_file), keeps it byte-for-byte, and does not crash', async () => {
    const { service, batchId, runDir } = await stage1Baseline()
    const itemId = 'zh-04'
    const path = join(runDir, 'layers', 'by_item', itemId + '.json')
    const text = '{ "doc": "zh-04", "condition": '

    writeFileSync(path, text)
    const injected = snapshot(runDir)
    const after = await rescan(service, batchId)
    const layers = subtask(after, 'layers')
    expect(layers.verifiedItems).toBe(31)
    expect(layers.verifiedRows).toBe(930)
    expect(layers.verification).toBe('failed')
    const hit = findAnomaly(collectAnomalies(after), 'corrupt_file', itemId)
    expect(hit, JSON.stringify(collectAnomalies(after))).toBeDefined()
    expect(hit!.preserved).toBe(true)
    expect(after.programCompletion).toBe('fail')
    expect(readFileSync(path, 'utf8')).toBe(text)
    expect(snapshot(runDir)).toEqual(injected)
  }, 90_000)

  it('flags a wrong run identity (revision) against the imported plan without trusting run.json', async () => {
    const { service, batchId, runDir, batch } = await stage1Baseline()
    const path = join(runDir, 'run.json')
    const wrongRevision = batch.revision === '0'.repeat(40) ? '1'.repeat(40) : '0'.repeat(40)
    expect(wrongRevision).not.toBe(batch.revision)
    const text = editJson<Record<string, unknown>>(path, run => { run['revision'] = wrongRevision })
    const injected = snapshot(runDir)
    const after = await rescan(service, batchId)
    expect(after.programCompletion).toBe('fail')
    expect(after.state).toBe('needs_attention')
    const anomalies = collectAnomalies(after)
    expect(findAnomaly(anomalies, 'identity_mismatch'), JSON.stringify(anomalies)).toBeDefined()
    expect(anomalies.some(anomaly => /revision/i.test(anomaly.message))).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(text)
    expect(snapshot(runDir)).toEqual(injected)
  }, 90_000)

  it('flags an old last-stage1 marker whose attemptId is not this batch attempt', async () => {
    const { service, batchId, runDir } = await stage1Baseline()
    const path = join(runDir, 'last-stage1.json')
    const text = editJson<Record<string, unknown>>(path, marker => { marker['attemptId'] = 'old-attempt-from-another-run' })
    const injected = snapshot(runDir)
    const after = await rescan(service, batchId)
    expect(after.programCompletion).not.toBe('pass')
    expect(after.state).not.toBe('completed')
    expect(subtask(after, 'layers').verification).not.toBe('verified')
    const anomalies = collectAnomalies(after)
    const hit = anomalies.find(anomaly => /marker|attempt|stale|evidence/i.test(anomaly.code + ' ' + anomaly.message))
    expect(hit, JSON.stringify(anomalies)).toBeDefined()
    expect(after.checks.some(check => !check.ok)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe(text)
    expect(snapshot(runDir)).toEqual(injected)
  }, 90_000)

  it('ignores temporary files as evidence: they neither count nor get deleted', async () => {
    const { service, batchId, batch, runDir } = await stage1Baseline()
    const baseline = subtaskSignature(batch)
    const scratch = [
      join(runDir, 'layers', 'by_item', 'zh-01.json.99999.tmp'),
      join(runDir, 'layers', 'by_item', '.ghost.json.99999.tmp'),
      join(runDir, 'layers', 'raw.csv.99999.tmp'),
      join(runDir, 'run.json.99999.tmp'),
    ]
    for (const path of scratch) writeFileSync(path, '{ not valid evidence ')
    const withScratch = snapshot(runDir)
    const after = await rescan(service, batchId)
    expect(subtaskSignature(after)).toEqual(baseline)
    expect(after.verifiedRows).toBe(1248)
    expect(after.verifiedItems).toBe(96)
    expect(after.programCompletion).toBe('pending')
    expect(after.checks.find(check => check.id === 'PC-04')?.ok).toBe(true)
    expect(collectAnomalies(after)).toEqual([])
    expect(after.state).toBe('awaiting_authorization')
    for (const path of scratch) expect(existsSync(path)).toBe(true)
    expect(snapshot(runDir)).toEqual(withScratch)
  }, 90_000)
})

describe('AC-07 negative research metrics pass; deleting acceptance evidence fails; interpretation stays separate', () => {
  it('passes a complete batch whose layer metrics got worse (positive delta, larger kl) without auto-rework', async () => {
    const { service, batchId, batch, runDir } = await fullBaseline()
    expect(batch.programCompletion).toBe('pass')
    expect(batch.state).toBe('completed')
    expect(batch.verifiedRows).toBe(2112)
    expect(batch.researchInterpretation).toBe('not_evaluated')

    const layerFiles = filesUnder(join(runDir, 'layers', 'by_item')).filter(path => path.endsWith('.json'))
    expect(layerFiles).toHaveLength(32)
    let changedRows = 0
    for (const path of layerFiles) {
      const rows = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>[]
      for (const row of rows) {
        const full = row['full_loss']
        expect(typeof full).toBe('number')
        const worseDelta = 2.25
        row['delta'] = worseDelta
        row['loss'] = (full as number) + worseDelta
        row['kl'] = 1.5
        changedRows++
      }
      writeFileSync(path, JSON.stringify(rows, null, 2) + '\n')
    }
    expect(changedRows).toBe(960)
    const afterMutation = snapshot(runDir)

    const after = await rescan(service, batchId)
    expect(collectAnomalies(after)).toEqual([])
    expect(after.anomalies).toBe(0)
    expect(after.verifiedItems).toBe(160)
    expect(after.verifiedRows).toBe(2112)
    expect(after.programCompletion).toBe('pass')
    expect(after.state).toBe('completed')
    expect(after.checks.every(check => check.ok)).toBe(true)
    expect(after.researchInterpretation).toBe('not_evaluated')
    // A worse result is not a retry trigger and does not rewrite any evidence file.
    expect(snapshot(runDir)).toEqual(afterMutation)
    const attempts = service.detail(batchId)!.batch.attempts
    expect(attempts).toHaveLength(3)
    expect(attempts.every(attempt => attempt.status === 'verified')).toBe(true)

    const report = await service.report(batchId, 'batch')
    expect(report.kind).toBe('batch')
    expect(existsSync(report.path)).toBe(true)
    expect(report.sha256).toBe(sha256File(report.path))
    expect(report.summaryStatus).toBe('disabled')
    const text = readFileSync(report.path, 'utf8')
    expect(text.length).toBeGreaterThan(100)
    expect(text).toContain(batchId)
    expect(text).toContain('2112')
    expect(text).toContain('not_evaluated')
  }, 90_000)

  it('fails program completion after one required artifact (retrieval/paired.csv) is deleted and reports an anomaly', async () => {
    const { service, batchId, batch, runDir } = await fullBaseline()
    expect(batch.programCompletion).toBe('pass')
    const path = join(runDir, 'retrieval', 'paired.csv')
    expect(existsSync(path)).toBe(true)
    unlinkSync(path)
    const afterDeletion = snapshot(runDir)

    const after = await rescan(service, batchId)
    expect(after.programCompletion).toBe('fail')
    expect(after.state).toBe('needs_attention')
    expect(after.researchInterpretation).toBe('not_evaluated')
    expect(subtask(after, 'retrieval').verification).toBe('failed')
    expect(after.checks.find(check => check.id === 'PC-06')?.ok).toBe(false)
    expect(after.checks.find(check => check.id === 'PC-09')?.ok).toBe(false)
    expect(after.checks.some(check => check.ok === false)).toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(snapshot(runDir)).toEqual(afterDeletion)

    const anomalyReport = await service.report(batchId, 'anomaly')
    expect(anomalyReport.kind).toBe('anomaly')
    expect(existsSync(anomalyReport.path)).toBe(true)
    expect(anomalyReport.sha256).toBe(sha256File(anomalyReport.path))
    const text = readFileSync(anomalyReport.path, 'utf8')
    expect(text.length).toBeGreaterThan(100)
    expect(text).toContain(batchId)
    expect(text).toContain('not_evaluated')
    expect(text).toMatch(/paired\.csv|未通过|缺失|异常|fail/i)
    const batchReport = await service.report(batchId, 'batch')
    expect(batchReport.kind).toBe('batch')
    expect(existsSync(batchReport.path)).toBe(true)
    expect(batchReport.sha256).toBe(sha256File(batchReport.path))
    expect(readFileSync(batchReport.path, 'utf8')).toMatch(/paired\.csv|未通过|缺失|异常|fail/i)
  }, 90_000)
})

describe('AC-08 local reports, summary failure isolation, tick modelCalls=0, and archive hashes', () => {
  it('writes a local report with summary disabled, makes zero provider calls, and tick reports modelCalls 0', async () => {
    let calls = 0
    const provider = (_facts: unknown): string => { calls++; return 'MODEL SUMMARY SHOULD NOT BE USED' }
    const { service, batchId, fx } = await fullBaseline({ summaryProvider: provider })
    expect(calls).toBe(0)

    // Periodic progress checks never call the summary provider, even before/after an explicit report.
    for (let index = 0; index < 3; index++) {
      const result = service.tick()
      expect(result.modelCalls).toBe(0)
      expect(typeof result.reminders).toBe('number')
      expect(calls).toBe(0)
    }

    const report = await service.report(batchId, 'batch')
    expect(report.kind).toBe('batch')
    expect(report.summaryStatus).toBe('disabled')
    expect(existsSync(report.path)).toBe(true)
    expect(resolve(report.path).toLowerCase().startsWith(resolve(fx.dataDir).toLowerCase() + sep.toLowerCase())).toBe(true)
    expect(report.sha256).toBe(sha256File(report.path))
    const text = readFileSync(report.path, 'utf8')
    expect(text.length).toBeGreaterThan(200)
    expect(text).toContain(batchId)
    expect(text).toContain('2112')
    expect(text).toMatch(/not_evaluated|未判定|未评估|not evaluated/)
    expect(calls).toBe(0)

    // Enabling summaries alone must still leave progress checks modelless until an explicit report.
    expect(service.setConfig({ summaryEnabled: true }).summaryEnabled).toBe(true)
    for (let index = 0; index < 3; index++) {
      const result = service.tick()
      expect(result.modelCalls).toBe(0)
      expect(calls).toBe(0)
    }
  }, 90_000)

  it('times out the optional summary without blocking the local report or changing the evidence state', async () => {
    let calls = 0
    const provider = (_facts: unknown): Promise<string> => { calls++; return new Promise<string>(() => {}) }
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx, { summaryProvider: provider, summaryTimeoutMs: 80 })
    service.setConfig({ summaryEnabled: true })
    await runAction(service, batchId, 'stage1')
    expect(calls).toBe(0)
    expect(service.tick().modelCalls).toBe(0)
    expect(calls).toBe(0)

    const started = Date.now()
    const report = await service.report(batchId, 'batch')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(calls).toBe(1)
    expect(report.summaryStatus).toBe('timeout')
    expect(existsSync(report.path)).toBe(true)
    expect(report.sha256).toBe(sha256File(report.path))
    const text = readFileSync(report.path, 'utf8')
    expect(text).toContain(batchId)
    expect(text).toContain('1248')
    expect(report.summaryNote ?? '').toMatch(/timeout|timed out|超时/i)
    // The failed optional summary never affects collection/verification, and tick still calls nothing.
    expect(subtask(service.detail(batchId)!.batch, 'layers').verification).toBe('verified')
    expect(service.detail(batchId)!.batch.verifiedRows).toBe(1248)
    expect(service.tick().modelCalls).toBe(0)
    expect(calls).toBe(1)
  }, 90_000)

  it('records summary provider failure without blocking the local report', async () => {
    let calls = 0
    const provider = (_facts: unknown): string => { calls++; throw new Error('simulated summary outage') }
    const fx = fixture()
    const { service, batchId } = enableAndImport(fx, { summaryProvider: provider, summaryTimeoutMs: 500 })
    service.setConfig({ summaryEnabled: true })
    await runAction(service, batchId, 'stage1')
    expect(calls).toBe(0)

    const report = await service.report(batchId, 'batch')
    expect(calls).toBe(1)
    expect(report.summaryStatus).toBe('failed')
    expect(existsSync(report.path)).toBe(true)
    expect(report.sha256).toBe(sha256File(report.path))
    expect(report.summaryNote ?? '').toMatch(/outage|failed|失败/i)
    const text = readFileSync(report.path, 'utf8')
    expect(text).toContain(batchId)
    expect(text).toContain('1248')
    expect(service.detail(batchId)!.batch.verifiedRows).toBe(1248)
    expect(service.tick().modelCalls).toBe(0)
    expect(calls).toBe(1)
  }, 90_000)

  it('archives a completed batch with a hash manifest while original results stay verifiable and unchanged', async () => {
    const { service, batchId, batch, runDir, fx } = await fullBaseline()
    expect(batch.programCompletion).toBe('pass')
    const beforeArchive = snapshot(runDir)

    const archive = await service.archive(batchId)
    expect(archive.files).toBeGreaterThan(0)
    expect(existsSync(archive.archiveDir)).toBe(true)
    expect(existsSync(archive.manifestPath)).toBe(true)
    expect(resolve(archive.archiveDir).toLowerCase().startsWith(resolve(fx.dataDir).toLowerCase())).toBe(true)
    const manifestText = readFileSync(archive.manifestPath, 'utf8')
    expect(manifestText.length).toBeGreaterThan(100)
    expect(() => JSON.parse(manifestText)).not.toThrow()
    // Every original result file's full SHA-256 is recorded, so it can be re-checked later.
    for (const [key, value] of Object.entries(beforeArchive)) {
      expect(manifestText.includes(value.sha256), `manifest contains sha256 of ${key}`).toBe(true)
    }
    expect(snapshot(runDir)).toEqual(beforeArchive)
    for (const [key, value] of Object.entries(beforeArchive)) {
      expect(sha256File(join(runDir, ...key.split('/'))), key).toBe(value.sha256)
    }

    // Archiving withdrew no authorization/attempt state: a reopened service still passes.
    closeService(service)
    const reopened = openService(fx.dataDir)
    await reopened.start()
    const afterReopen = reopened.board().batches[0]!
    expect(afterReopen.programCompletion).toBe('pass')
    expect(afterReopen.verifiedRows).toBe(2112)
    expect(afterReopen.attempts).toHaveLength(3)
    expect(snapshot(runDir)).toEqual(beforeArchive)
  }, 120_000)
})
