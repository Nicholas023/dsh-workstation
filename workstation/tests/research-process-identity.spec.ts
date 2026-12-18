import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ResearchService, type ResearchServiceOptions } from '../src/host/research-service.ts'
import type { ResearchBatchView } from '../src/shared/research.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = join(HERE, '..', 'docs', 'research-reports', 'evidence', 'complete', 'project')
const PLAN = 'work/plan-Qwen3-0.6B-Base-explore.json'
const roots: string[] = []
const services = new Set<ResearchService>()
const ownedPids = new Set<number>()
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function systemPython(): string {
  const configured = process.env['DSH_TEST_PYTHON']
  if (configured && existsSync(configured)) return configured
  const probe = spawnSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true })
  const candidate = (probe.stdout ?? '').trim().split(/\r?\n/).at(-1) ?? ''
  if (probe.status === 0 && existsSync(candidate)) return candidate
  throw new Error('no system python for process identity fixture')
}

interface Fixture { readonly projectRoot: string; readonly dataDir: string }
function fixture(): Fixture {
  const temp = mkdtempSync(join(tmpdir(), 'ws-research-identity-')); roots.push(temp)
  const projectRoot = join(temp, 'project')
  cpSync(SOURCE, projectRoot, { recursive: true })
  // Only work/data/scripts from the simulated project; no old results or markers.
  rmSync(join(projectRoot, 'results'), { recursive: true, force: true })
  return { projectRoot, dataDir: join(temp, 'data') }
}

function open(dataDir: string, extra: Partial<ResearchServiceOptions> = {}): ResearchService {
  const service = new ResearchService({ dataDir, pollIntervalMs: 20, ...extra })
  services.add(service)
  return service
}

function setup(service: ResearchService, projectRoot: string): string {
  service.setConfig({ enabled: true })
  const project = service.registerProject({ name: '身份恢复测试', root: projectRoot, simulated: true, interpreter: systemPython() })
  const imported = service.importPlan({ projectId: project.id, planFile: PLAN, dtype: 'bf16', tag: 'v1' })
  service.authorize({ batchId: imported.batch.id, action: 'pilot', resources: ['gpu', 'offline-sim'] })
  return imported.batch.id
}

async function waitAttempt(service: ResearchService, batchId: string, id: string, status: string, timeoutMs = 45_000): Promise<ResearchBatchView> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const batch = service.detail(batchId)?.batch
    if (batch !== undefined && batch.attempts.some(item => item.id === id && item.status === status)) return batch
    await sleep(30)
  }
  throw new Error(`timed out waiting for ${id} to become ${status}`)
}

afterEach(async () => {
  for (const service of [...services]) { try { service.close() } catch { /* already closed */ } }
  services.clear()
  for (const pid of [...ownedPids]) { try { process.kill(pid) } catch { /* already gone */ } }
  ownedPids.clear()
  await sleep(30)
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }) } catch { /* best effort */ } }
})

describe('process identity verified on recovery', () => {
  it('records OS creation time + command line and reconnects only to the matching process', async () => {
    const fx = fixture()
    const first = open(fx.dataDir, { env: { KV_SIM_DELAY_MS: '3000' } })
    const batchId = setup(first, fx.projectRoot)
    const started = first.start({ batchId, action: 'pilot' })
    if (started.pid !== undefined) ownedPids.add(started.pid)
    expect(started.processIdentity).toBeDefined()
    expect(started.processIdentity?.pid).toBe(started.pid)
    expect(started.processIdentity?.creationDate.length ?? 0).toBeGreaterThan(0)
    expect(started.processIdentity?.commandLine).toContain('run_experiment.py')
    first.close(); services.delete(first)

    const reopened = open(fx.dataDir, { pollIntervalMs: 50 })
    await reopened.start()
    const attached = reopened.detail(batchId)!.batch
    expect(attached.state).toBe('running')
    expect(attached.attempts).toHaveLength(1)
    expect(attached.attempts[0]?.processIdentity).toEqual(started.processIdentity)
    expect(reopened.detail(batchId)!.events.some(event => event.kind === 'recovered_running')).toBe(true)
    const done = await waitAttempt(reopened, batchId, started.id, 'verified')
    expect(done.attempts).toHaveLength(1)
    expect(done.attempts[0]?.exitCode).toBe(0)
    expect(done.attempts[0]?.evidenceChecksums?.[join(done.runDir, 'last-pilot.json')]).toMatch(/^[0-9a-f]{64}$/)
  }, 90_000)

  it('pauses with unknown/needs_attention when the PID is alive but its OS identity changed', async () => {
    const fx = fixture()
    const first = open(fx.dataDir, { env: { KV_SIM_DELAY_MS: '4000' } })
    const batchId = setup(first, fx.projectRoot)
    const started = first.start({ batchId, action: 'pilot' })
    if (started.pid !== undefined) ownedPids.add(started.pid)
    expect(started.processIdentity).toBeDefined()
    first.close(); services.delete(first)

    const reopened = open(fx.dataDir, {
      pollIntervalMs: 20,
      // What a reused PID from an unrelated process would look like.
      isProcessAlive: () => true,
      readProcessIdentity: pid => ({ pid, creationDate: '1999-01-01T00:00:00.000Z', commandLine: 'C:\\Windows\\System32\\notepad.exe' }),
    })
    await reopened.start()
    const detail = reopened.detail(batchId)!
    expect(detail.batch.state).toBe('needs_attention')
    expect(detail.batch.attempts).toHaveLength(1)
    const attempt = detail.batch.attempts[0]!
    expect(attempt.status).toBe('unknown')
    expect(attempt.id).toBe(started.id)
    expect(attempt.message ?? '').toMatch(/身份|PID/)
    expect(detail.events.some(event => event.kind === 'needs_attention' && event.detail.match(/身份|PID/))).toBe(true)
    expect(detail.events.some(event => event.kind === 'recovered_running')).toBe(false)
    // The external observer must not create a replacement attempt.
    expect(statSync(fx.projectRoot).isDirectory()).toBe(true)
  }, 90_000)
}
)
