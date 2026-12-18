import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { WorkstationRuntime } from '../src/host/runtime.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = join(HERE, '..', 'docs', 'research-reports', 'evidence', 'complete', 'project')
const PLAN = 'work/plan-Qwen3-0.6B-Base-explore.json'
const roots: string[] = []
const runtimes: WorkstationRuntime[] = []

function systemPython(): string {
  const configured = process.env['DSH_TEST_PYTHON']
  if (configured && existsSync(configured)) return configured
  const probe = spawnSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true })
  const candidate = (probe.stdout ?? '').trim().split(/\r?\n/).at(-1) ?? ''
  if (probe.status === 0 && existsSync(candidate)) return candidate
  throw new Error('no system python for summary runtime fixture')
}

afterEach(() => {
  for (const runtime of runtimes.splice(0)) { try { runtime.stop() } catch { /* already closed */ } }
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }) } catch { /* best effort */ } }
})

describe('Runtime research summaries via the existing Host LLM seam', () => {
  it('uses the configured main model, sends only structured facts, and isolates success/failure/timeout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-research-summary-runtime-')); roots.push(root)
    const dataDir = join(root, 'data', 'workstation')
    const sandbox = join(root, 'sandbox')
    const appDir = join(root, 'app')
    for (const dir of [dataDir, sandbox, appDir]) mkdirSync(dir, { recursive: true })
    const projectRoot = join(root, 'project')
    cpSync(SOURCE, projectRoot, { recursive: true }) // complete simulated evidence -> data_only, no simulator start needed
    let mode: 'ok' | 'fail' | 'hang' = 'ok'
    const calls: GenerateOptions[] = []
    const context = {
      agents: new Map(),
      llm: {
        stream(options: GenerateOptions) {
          calls.push(options)
          if (mode === 'fail') return (async function* () { throw new Error('simulated summary outage') })()
          if (mode === 'hang') return (async function* () { await new Promise(() => {}) })()
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: '结构化摘要' }
            yield { type: 'text-delta', index: 0, text: '：完整批次 2112 行。' }
          })()
        },
      },
    } as unknown as Context
    const runtime = new WorkstationRuntime(context, { dataDir, sandboxDir: sandbox, appDir }); runtimes.push(runtime)
    const baseSettings = runtime.settings()
    await runtime.saveSettings({ ...baseSettings, roles: { ...baseSettings.roles, main: { model: { provider: 'test-provider', model: 'test-main-model' } } } })
    const research = runtime['research'] as unknown as {
      setConfig(v: { enabled: boolean; summaryEnabled: boolean }): unknown
      registerProject(input: { name: string; root: string; simulated: boolean; interpreter: string }): { id: string }
      importPlan(input: { projectId: string; planFile: string; dtype: string; tag: string }): { batch: { id: string; verifiedRows: number; state: string; researchInterpretation: string } }
      report(id: string, kind: 'batch'): Promise<{ path: string; sha256: string; summaryStatus: string; summaryNote?: string }>
      detail(id: string): { batch: { verifiedRows: number; state: string; researchInterpretation: string } } | undefined
      summaryTimeoutMs: number
    }
    research.setConfig({ enabled: true, summaryEnabled: true })
    const project = research.registerProject({ name: '摘要验证', root: projectRoot, simulated: true, interpreter: systemPython() })
    const imported = research.importPlan({ projectId: project.id, planFile: PLAN, dtype: 'bf16', tag: 'v1' })
    const batchId = imported.batch.id
    expect(imported.batch.verifiedRows).toBe(2112)
    expect(imported.batch.state).not.toBe('completed')
    expect(calls).toHaveLength(0) // import/verify never call a model

    // 1) success through runtime's real provider closure
    const ok = await research.report(batchId, 'batch')
    expect(ok.summaryStatus, ok.summaryNote).toBe('ok')
    expect(ok.summaryNote).toContain('结构化摘要')
    expect(existsSync(ok.path)).toBe(true)
    expect(statSync(ok.path).size).toBeGreaterThan(200)
    expect(calls).toHaveLength(1)
    const mainModel = runtime.settings().roles.main.model
    expect(calls[0]?.provider).toBe(mainModel.provider)
    expect(calls[0]?.model).toBe(mainModel.model)
    expect(calls[0]?.system ?? '').toContain('结构化 JSON 事实')
    expect(calls[0]?.tools).toBeUndefined()
    expect(calls[0]?.sessionId).toBeUndefined()
    const sent = JSON.stringify(calls[0]?.messages ?? [])
    expect(sent).toContain(batchId)
    expect(sent).not.toContain(projectRoot)
    expect(sent).not.toContain('workstation.sqlite')
    expect(sent).not.toContain('last-pilot.json')
    expect(await research.detail(batchId)?.batch.verifiedRows).toBe(2112)
    const reportBeforeFailure = readFileSync(ok.path, 'utf8')
    expect(reportBeforeFailure).toContain('not_evaluated')

    // 2) provider throws: local report still exists, verification unchanged
    mode = 'fail'
    const failed = await research.report(batchId, 'batch')
    expect(failed.summaryStatus).toBe('failed')
    expect(failed.summaryNote ?? '').toContain('simulated summary outage')
    expect(existsSync(failed.path)).toBe(true)
    expect(research.detail(batchId)?.batch.verifiedRows).toBe(2112)
    expect(calls).toHaveLength(2)

    // 3) provider hangs: bounded timeout (shrink the service timeout only for this test)
    mode = 'hang'
    research.summaryTimeoutMs = 40
    const beforeTimeout = Date.now()
    const timedOut = await research.report(batchId, 'batch')
    expect(Date.now() - beforeTimeout).toBeLessThan(5000)
    expect(timedOut.summaryStatus).toBe('timeout')
    expect(timedOut.summaryNote ?? '').toMatch(/timeout|超时/i)
    expect(existsSync(timedOut.path)).toBe(true)
    expect(research.detail(batchId)?.batch.verifiedRows).toBe(2112)
    expect(research.detail(batchId)?.batch.researchInterpretation).toBe('not_evaluated')
    expect(calls).toHaveLength(3)
  }, 90_000)
})
