/**
 * Part 3.5 crash-recovery acceptance tests (AC-10).
 *
 * A fixed mock runner (research-sim/part35-mock/part35_run.py) is installed in
 * a temp managed project by research-sim/part35-mock/make_fixture.py. It
 * writes by_item files one at a time (atomic rename), updates completed.json
 * per item and can be interrupted (KV_SIM_STOP_AFTER), delayed
 * (KV_SIM_DELAY_MS) or limited to the natural subtask (KV_SIM_NATURAL_ONLY).
 * Nothing here starts a GPU or runs the real part35_run.py --cuda path.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ResearchPart35Service } from '../src/host/research-part35-service.ts'
import type { ResearchPart35ServiceOptions } from '../src/host/research-part35-service.ts'
import type { ResearchPart35BatchView, ResearchProjectProfile } from '../src/shared/research-part35.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE_ROOT = 'D:/基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究'
const ASSETS_ROOT = 'D:/dsh-workstation/data/workstation/research/projects/kv-cache-layer-sensitivity/assets'
const VENV_PYTHON = SOURCE_ROOT + '/.venv/Scripts/python.exe'
const MAKE_FIXTURE = join(HERE, '..', 'research-sim', 'part35-mock', 'make_fixture.py')
const sourceReady = existsSync(join(ASSETS_ROOT, 'results', 'part35c-v1-cpu', 'plan.json'))
  && existsSync(VENV_PYTHON) && existsSync(MAKE_FIXTURE)

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const tempRoots: string[] = []
const services = new Set<ResearchPart35Service>()
const ownedPids = new Set<number>()

afterEach(async () => {
  for (const svc of [...services]) { try { svc.close() } catch { /* already closed */ } }
  services.clear()
  for (const pid of [...ownedPids]) { try { process.kill(pid) } catch { /* already gone */ } }
  ownedPids.clear()
  await sleep(20)
  for (const r of tempRoots.splice(0)) {
    try { rmSync(r, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch { /* best effort */ }
  }
})

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

interface MockSummary {
  managedDir: string; planPath: string; frozenPath: string; manifestPath: string; runDir: string
  reportPath: string; schemePath: string; schemeSha256: string; planSha256: string; frozenSha256: string
  dataSha256: string; model: string; revision: string; weightsSha256: string; dtype: string; attention: string
  seed: number; naturalIds: string[]; retrievalIds: string[]
}

function makeMockFixture(): MockSummary {
  const root = mkdtempSync(join(tmpdir(), 'p35-recovery-'))
  tempRoots.push(root)
  const dest = join(root, 'assets')
  const result = spawnSync(VENV_PYTHON, [MAKE_FIXTURE, '--assets', ASSETS_ROOT, '--dest', dest], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
  })
  if (result.status !== 0) throw new Error('make_fixture failed: ' + String(result.stderr).slice(0, 500))
  return JSON.parse(result.stdout) as MockSummary
}

function mockProfile(summary: MockSummary): ResearchProjectProfile {
  return {
    id: 'kv-cache-layer-sensitivity',
    name: '基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究',
    sourceRoot: SOURCE_ROOT,
    managedDir: summary.managedDir,
    owner: '科研负责人',
    privacy: 'local-only',
    createdAt: '2026-12-17T00:00:00.000Z',
    importedAt: '2026-12-17T00:00:00.000Z',
    stage: 'Part 3.5 冻结留出集完成（已验收）；Part 4 待设计和登记',
    interpreterPath: VENV_PYTHON,
    model: summary.model,
    revision: summary.revision,
    dtype: summary.dtype,
    attention: summary.attention,
    weightsSha256: summary.weightsSha256,
  }
}

function openService(dataDir: string, extra: Partial<ResearchPart35ServiceOptions> = {}): ResearchPart35Service {
  const svc = new ResearchPart35Service({ dataDir, pollIntervalMs: 20, ...extra })
  services.add(svc)
  return svc
}

function importArgs(summary: MockSummary) {
  return {
    projectId: 'kv-cache-layer-sensitivity',
    planPath: summary.planPath,
    frozenPath: summary.frozenPath,
    manifestPath: summary.manifestPath,
    runDir: summary.runDir,
    reportPath: summary.reportPath,
    schemeSha256: summary.schemeSha256,
  }
}

function naturalItemPath(summary: MockSummary, id: string): string {
  return join(summary.runDir, 'by_item', id + '.json')
}

async function waitFor<T>(label: string, fn: () => T | undefined, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = fn()
    if (value !== undefined) return value
    await sleep(20)
  }
  throw new Error('timed out waiting for ' + label)
}

function attemptFinished(svc: ResearchPart35Service, batchId: string, attemptId: string): ResearchPart35BatchView | undefined {
  const batch = svc.detail(batchId)?.batch
  if (batch === undefined) return undefined
  const attempt = batch.attempts.find(item => item.id === attemptId)
  if (attempt === undefined || attempt.status === 'running') return undefined
  return batch
}

describe.skipIf(!sourceReady)('Part 3.5 crash recovery (AC-10)', () => {
  it('interrupts at 17/32 natural items, reopens, resumes only the missing 15 → 32/32', async () => {
    const summary = makeMockFixture()
    const dataDir = join(summary.managedDir, '..', 'data')
    const svc1 = openService(dataDir, { env: { KV_SIM_NATURAL_ONLY: '1', KV_SIM_STOP_AFTER: '17' } })
    svc1.setEnabled(true)
    svc1.registerProject(mockProfile(summary))
    const imported = svc1.importBatch(importArgs(summary))
    expect(imported.state).toBe('awaiting_authorization')
    expect(imported.verifiedItems).toBe(0)

    svc1.authorize({ batchId: imported.id, action: 'test', resources: ['gpu'] })
    const attempt1 = svc1.start({ batchId: imported.id, action: 'test' })
    expect(attempt1.status).toBe('running')
    const interrupted = await waitFor('attempt 1 to stop', () => attemptFinished(svc1, imported.id, attempt1.id))
    expect(interrupted.attempts).toHaveLength(1)
    expect(interrupted.attempts[0]!.id).toBe(attempt1.id)
    expect(interrupted.attempts[0]!.status).toBe('interrupted')
    expect(interrupted.attempts[0]!.exitCode).toBe(3)
    const natural1 = interrupted.subtasks.find(subtask => subtask.name === 'natural')!
    expect(natural1.verifiedItems).toBe(17)
    expect(natural1.missingItems).toHaveLength(15)
    expect(interrupted.integrity).toBe('needs_review')
    expect(interrupted.state).toBe('needs_attention')
    expect(interrupted.verifiedItems).toBe(17)

    const writtenIds = summary.naturalIds.slice(0, 17)
    const before = new Map(writtenIds.map(id => {
      const file = naturalItemPath(summary, id)
      return [id, { hash: hashFile(file), mtimeMs: statSync(file).mtimeMs }]
    }))
    expect(readdirSync(join(summary.runDir, 'by_item')).filter(name => name.endsWith('.json'))).toHaveLength(17)

    svc1.close()
    const svc2 = openService(dataDir, { env: { KV_SIM_NATURAL_ONLY: '1' } })
    await svc2.start()
    const recovered = svc2.detail(imported.id)!.batch
    expect(recovered.attempts).toHaveLength(1)
    expect(recovered.attempts[0]!.id).toBe(attempt1.id)
    expect(recovered.subtasks.find(subtask => subtask.name === 'natural')!.verifiedItems).toBe(17)
    expect(recovered.integrity).toBe('needs_review')

    svc2.authorize({ batchId: imported.id, action: 'test', resources: ['gpu'] })
    const attempt2 = svc2.start({ batchId: imported.id, action: 'test' })
    expect(attempt2.attemptNo).toBe(2)
    const resumed = await waitFor('attempt 2 to stop', () => attemptFinished(svc2, imported.id, attempt2.id))
    expect(resumed.attempts).toHaveLength(2)
    expect(resumed.attempts[0]!.id).toBe(attempt1.id)
    expect(resumed.attempts[1]!.id).toBe(attempt2.id)
    expect(resumed.attempts[1]!.exitCode).toBe(0)
    const natural2 = resumed.subtasks.find(subtask => subtask.name === 'natural')!
    expect(natural2.verifiedItems).toBe(32)
    expect(natural2.missingItems).toEqual([])
    expect(resumed.verifiedItems).toBe(32)

    for (const id of writtenIds) {
      const file = naturalItemPath(summary, id)
      expect(hashFile(file)).toBe(before.get(id)!.hash)
      expect(statSync(file).mtimeMs).toBe(before.get(id)!.mtimeMs)
    }
    expect(readdirSync(join(summary.runDir, 'by_item')).filter(name => name.endsWith('.json'))).toHaveLength(32)
  }, 90_000)

  it('reconnects to a still-running attempt after restart (recovered_running, same attempt) and then verifies', async () => {
    const summary = makeMockFixture()
    const dataDir = join(summary.managedDir, '..', 'data')
    const identity = (pid: number) => ({
      pid,
      creationDate: '2026-12-17T00:00:00.000Z',
      commandLine: 'mock part35_run.py test --cuda',
      executablePath: 'mock-python',
    })
    const svc1 = openService(dataDir, { env: { KV_SIM_DELAY_MS: '3000' }, readProcessIdentity: identity })
    svc1.setEnabled(true)
    svc1.registerProject(mockProfile(summary))
    const imported = svc1.importBatch(importArgs(summary))
    svc1.authorize({ batchId: imported.id, action: 'test', resources: ['gpu'] })
    const started = svc1.start({ batchId: imported.id, action: 'test' })
    if (started.pid !== undefined) ownedPids.add(started.pid)
    expect(started.status).toBe('running')
    expect(started.processIdentity).toBeDefined()
    expect(started.processIdentity?.pid).toBe(started.pid)
    svc1.close()

    const svc2 = openService(dataDir, { readProcessIdentity: identity })
    await svc2.start()
    const attached = svc2.detail(imported.id)!
    expect(attached.batch.state).toBe('running')
    expect(attached.batch.attempts).toHaveLength(1)
    expect(attached.batch.attempts[0]!.id).toBe(started.id)
    expect(attached.batch.attempts[0]!.processIdentity).toEqual(started.processIdentity)
    expect(attached.events.some(event => event.kind === 'recovered_running')).toBe(true)

    const done = await waitFor('attempt to be verified', () => {
      const batch = svc2.detail(imported.id)?.batch
      if (batch === undefined) return undefined
      const attempt = batch.attempts.find(item => item.id === started.id)
      if (attempt === undefined || attempt.status === 'running') return undefined
      return batch
    }, 60_000)
    expect(done.attempts).toHaveLength(1)
    expect(done.attempts[0]!.status).toBe('verified')
    expect(done.state).toBe('completed')
    expect(done.verifiedItems).toBe(64)
    expect(done.verifiedRows).toBe(1024)
    expect(done.checks.every(check => check.ok)).toBe(true)
  }, 90_000)

  it('an alive PID with a mismatched OS identity → attempt unknown, no takeover, no kill', async () => {
    const summary = makeMockFixture()
    const dataDir = join(summary.managedDir, '..', 'data')
    const good = (pid: number) => ({ pid, creationDate: '2026-12-17T00:00:00.000Z', commandLine: 'mock part35_run.py test --cuda' })
    const svc1 = openService(dataDir, { env: { KV_SIM_DELAY_MS: '5000' }, readProcessIdentity: good })
    svc1.setEnabled(true)
    svc1.registerProject(mockProfile(summary))
    const imported = svc1.importBatch(importArgs(summary))
    svc1.authorize({ batchId: imported.id, action: 'test', resources: ['gpu'] })
    const started = svc1.start({ batchId: imported.id, action: 'test' })
    if (started.pid !== undefined) ownedPids.add(started.pid)
    expect(started.pid).toBeDefined()
    svc1.close()

    const svc2 = openService(dataDir, {
      isProcessAlive: () => true,
      readProcessIdentity: pid => ({ pid, creationDate: '1999-01-01T00:00:00.000Z', commandLine: 'C:/Windows/System32/notepad.exe' }),
    })
    await svc2.start()
    const detail = svc2.detail(imported.id)!
    expect(detail.batch.attempts).toHaveLength(1)
    expect(detail.batch.attempts[0]!.id).toBe(started.id)
    expect(detail.batch.attempts[0]!.status).toBe('unknown')
    expect(detail.batch.attempts[0]!.message ?? '').toContain('PID')
    expect(detail.events.some(event => event.kind === 'recovered_running')).toBe(false)
    expect(detail.events.some(event => event.kind === 'needs_attention')).toBe(true)
    expect(detail.batch.integrity).toBe('interrupted')
    // AC-10: an unconfirmed process identity pauses the batch for a human.
    expect(detail.batch.state).toBe('needs_attention')
    expect(detail.batch.blockedReason ?? '').toContain('PID')
    // not killed: the process is still alive and is not adopted
    expect(pidAlive(started.pid!)).toBe(true)
  }, 60_000)

  it('an alive PID whose identity cannot be read → attempt unknown, no takeover, no kill', async () => {
    const summary = makeMockFixture()
    const dataDir = join(summary.managedDir, '..', 'data')
    const good = (pid: number) => ({ pid, creationDate: '2026-12-17T00:00:00.000Z', commandLine: 'mock part35_run.py test --cuda' })
    const svc1 = openService(dataDir, { env: { KV_SIM_DELAY_MS: '5000' }, readProcessIdentity: good })
    svc1.setEnabled(true)
    svc1.registerProject(mockProfile(summary))
    const imported = svc1.importBatch(importArgs(summary))
    svc1.authorize({ batchId: imported.id, action: 'test', resources: ['gpu'] })
    const started = svc1.start({ batchId: imported.id, action: 'test' })
    if (started.pid !== undefined) ownedPids.add(started.pid)
    expect(started.pid).toBeDefined()
    svc1.close()

    const svc2 = openService(dataDir, {
      isProcessAlive: () => true,
      readProcessIdentity: () => undefined,
    })
    await svc2.start()
    const detail = svc2.detail(imported.id)!
    expect(detail.batch.attempts).toHaveLength(1)
    expect(detail.batch.attempts[0]!.id).toBe(started.id)
    expect(detail.batch.attempts[0]!.status).toBe('unknown')
    expect(detail.batch.attempts[0]!.message ?? '').toContain('PID')
    expect(detail.events.some(event => event.kind === 'recovered_running')).toBe(false)
    expect(detail.events.some(event => event.kind === 'needs_attention')).toBe(true)
    expect(detail.batch.integrity).toBe('interrupted')
    expect(detail.batch.state).toBe('needs_attention')
    expect(detail.batch.blockedReason ?? '').toContain('PID')
    expect(pidAlive(started.pid!)).toBe(true)
  }, 60_000)
})
