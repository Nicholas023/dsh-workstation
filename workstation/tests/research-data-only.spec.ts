import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ResearchService } from '../src/host/research-service.ts'

/** These fixtures were produced by the earlier simulated batch; they deliberately
 * contain last-*.json markers whose attempt ids belong to that old service. */
const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = join(HERE, '..', 'docs', 'research-reports', 'evidence', 'complete', 'project')
const roots: string[] = []

function systemPython(): string {
  const configured = process.env['DSH_TEST_PYTHON']
  if (configured && existsSync(configured)) return configured
  const probe = spawnSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true })
  const candidate = (probe.stdout ?? '').trim().split(/\r?\n/).at(-1) ?? ''
  if (probe.status === 0 && existsSync(candidate)) return candidate
  throw new Error('no system python for data-only fixture')
}

function snapshot(root: string): Record<string, { sha256: string; size: number; mtimeMs: number }> {
  const out: Record<string, { sha256: string; size: number; mtimeMs: number }> = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) {
        const stat = statSync(path)
        out[relative(root, path).split('\\').join('/')] = {
          sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), size: stat.size, mtimeMs: stat.mtimeMs,
        }
      }
    }
  }
  walk(root)
  return out
}

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }) })

describe('importing already-existing results without a registered execution attempt', () => {
  it('keeps the data checked but never claims execution is proven', async () => {
    expect(existsSync(SOURCE)).toBe(true)
    const temp = mkdtempSync(join(tmpdir(), 'ws-research-data-only-')); roots.push(temp)
    const projectRoot = join(temp, 'project')
    cpSync(SOURCE, projectRoot, { recursive: true })
    const before = snapshot(projectRoot)
    const dataDir = join(temp, 'data')
    const service = new ResearchService({ dataDir })
    try {
      service.setConfig({ enabled: true })
      const project = service.registerProject({ name: '导入旧结果模拟', root: projectRoot, simulated: true, interpreter: systemPython() })
      const imported = service.importPlan({ projectId: project.id, planFile: 'work/plan-Qwen3-0.6B-Base-explore.json', dtype: 'bf16', tag: 'v1' })
      const batch = imported.batch
      expect(batch.verifiedItems).toBe(160)
      expect(batch.verifiedRows).toBe(2112)
      expect(batch.anomalies).toBe(0)
      expect(batch.attempts).toEqual([])
      expect(batch.programCompletion).not.toBe('pass')
      expect(batch.state).not.toBe('completed')
      expect(batch.researchInterpretation).toBe('not_evaluated')
      expect(batch.blockedReason).toContain('数据已核对，执行状态未证实')
      for (const subtask of batch.subtasks) {
        expect(subtask.verification, subtask.name).toBe('data_only')
        expect(subtask.anomalies, subtask.name).toEqual([])
        expect(subtask.blockedReason, subtask.name).toContain('数据已核对，执行状态未证实')
      }
      expect(batch.checks.find(check => check.id === 'PC-09')?.ok).toBe(false)
      expect(batch.checks.some(check => !check.ok)).toBe(true)
      expect(service.detail(batch.id)!.events.some(event => event.kind === 'verification_data_only')).toBe(true)
      // The import is read-only. The old markers stay intact and are not promoted
      // into a completion claim for this brand-new service/attempt registry.
      expect(snapshot(projectRoot)).toEqual(before)
    } finally { service.close() }
  }, 90_000)
})

describe('per-attempt evidence checksums', () => {
  it('persists SHA-256 for every recorded evidence path of a verified attempt', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'ws-research-evidence-checksum-')); roots.push(temp)
    const projectRoot = join(temp, 'project')
    const boot = spawnSync(systemPython(), [join(HERE, '..', 'research-sim', 'bootstrap.py'), projectRoot], { encoding: 'utf8', windowsHide: true })
    expect(boot.status).toBe(0)
    const service = new ResearchService({ dataDir: join(temp, 'data'), pollIntervalMs: 20 })
    try {
      service.setConfig({ enabled: true })
      const project = service.registerProject({ name: '校验值模拟', root: projectRoot, simulated: true, interpreter: systemPython() })
      const imported = service.importPlan({ projectId: project.id, planFile: 'work/plan-Qwen3-0.6B-Base-explore.json', dtype: 'bf16', tag: 'v1' })
      service.authorize({ batchId: imported.batch.id, action: 'pilot', resources: ['gpu', 'offline-sim'] })
      const started = service.start({ batchId: imported.batch.id, action: 'pilot' })
      const deadline = Date.now() + 45_000
      let done = service.detail(imported.batch.id)?.batch.attempts.find(item => item.id === started.id)
      while (done?.status === 'running' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 30))
        done = service.detail(imported.batch.id)?.batch.attempts.find(item => item.id === started.id)
      }
      expect(done?.status).toBe('verified')
      expect(done?.evidencePaths.length ?? 0).toBeGreaterThan(0)
      expect(done?.evidenceChecksums).toBeDefined()
      const checksums = done?.evidenceChecksums ?? {}
      expect(Object.keys(checksums).sort()).toEqual([...done!.evidencePaths].sort())
      for (const path of done!.evidencePaths) {
        expect(checksums[path]).toMatch(/^[0-9a-f]{64}$/)
        expect(checksums[path]).toBe(createHash('sha256').update(readFileSync(path)).digest('hex'))
      }
    } finally { service.close() }
  }, 90_000)
})
