/**
 * Offline-only evidence generator for the research mode handoff.
 * It bootstraps throw-away simulated projects, runs pilot/stage1/stage2 only
 * through the real ResearchService with the simulator, and copies the local
 * reports plus a compact review record into docs/research-reports/.
 *
 * Usage from workstation/: pnpm exec tsx research-sim/generate-evidence.ts
 * No real weights, GPU, API key, model service, or research directory is used.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ResearchService } from '../src/host/research-service.ts'
import type { ResearchActionName, ResearchBatchView } from '../src/shared/research.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const WORKSTATION = resolve(HERE, '..')
const OUT = join(WORKSTATION, 'docs', 'research-reports')
const EVIDENCE = join(OUT, 'evidence')
const PLAN_FILE = 'work/plan-Qwen3-0.6B-Base-explore.json'
const DTYPE = 'bf16'
const TAG = 'v1'
const RESOURCES = ['gpu', 'offline-sim']
const sleep = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms))

function pythonPath(): string {
  const configured = process.env['DSH_TEST_PYTHON']
  if (configured && existsSync(configured)) return configured
  const found = spawnSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true })
  const candidate = (found.stdout ?? '').trim().split(/\r?\n/).at(-1) ?? ''
  if (found.status === 0 && candidate.length > 0 && existsSync(candidate)) return candidate
  throw new Error('No system Python available for the offline simulator')
}

const PYTHON = pythonPath()
const tempRoots: string[] = []
function bootstrapProject(label: string): { root: string; dataDir: string } {
  const base = join(EVIDENCE, label)
  // Generated evidence is kept in the repository docs so report paths stay reviewable.
  if (existsSync(base)) rmSync(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 })
  const root = join(base, 'project')
  const dataDir = join(base, 'data')
  mkdirSync(dataDir, { recursive: true })
  const boot = spawnSync(PYTHON, [join(WORKSTATION, 'research-sim', 'bootstrap.py'), root], { encoding: 'utf8', windowsHide: true })
  if (boot.status !== 0) throw new Error(`sim bootstrap failed: ${boot.stderr}`)
  return { root, dataDir }
}

async function waitVerified(service: ResearchService, batchId: string, attemptId: string): Promise<ResearchBatchView> {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    const batch = service.detail(batchId)?.batch
    const attempt = batch?.attempts.find(item => item.id === attemptId)
    if (attempt?.status === 'verified') return batch!
    if (attempt && ['failed', 'interrupted', 'unknown'].includes(attempt.status)) {
      throw new Error(`attempt ${attemptId} ended ${attempt.status}: ${JSON.stringify(batch)}`)
    }
    await sleep(50)
  }
  throw new Error(`timed out waiting for attempt ${attemptId}`)
}

async function runAction(service: ResearchService, batchId: string, action: ResearchActionName): Promise<ResearchBatchView> {
  service.authorize({ batchId, action, resources: RESOURCES })
  const attempt = service.start({ batchId, action })
  return await waitVerified(service, batchId, attempt.id)
}

async function importFresh(label: string, simulated: boolean): Promise<{ service: ResearchService; batchId: string; projectRoot: string; projectId: string }> {
  const fx = bootstrapProject(label)
  // A short simulated item delay gives the OS identity probe time to observe
  // each very short simulated attempt; the simulator stays offline-only.
  const service = new ResearchService({ dataDir: fx.dataDir, pollIntervalMs: 20, env: { KV_SIM_DELAY_MS: '300' } })
  service.setConfig({ enabled: true, summaryEnabled: false })
  const project = service.registerProject({ name: `KV Cache 模拟验收（${label}）`, root: fx.root, simulated, interpreter: PYTHON })
  const imported = service.importPlan({ projectId: project.id, planFile: PLAN_FILE, dtype: DTYPE, tag: TAG })
  return { service, batchId: imported.batch.id, projectRoot: fx.root, projectId: project.id }
}

function compactView(batch: ResearchBatchView): Record<string, unknown> {
  return {
    id: batch.id, simulated: batch.simulated, state: batch.state,
    model: batch.model, revision: batch.revision, dtype: batch.dtype, tag: batch.tag, split: batch.split,
    programCompletion: batch.programCompletion, researchInterpretation: batch.researchInterpretation,
    expectedItems: batch.expectedItems, verifiedItems: batch.verifiedItems,
    expectedRows: batch.expectedRows, verifiedRows: batch.verifiedRows,
    anomalies: [...new Map(batch.subtasks.flatMap(item => item.anomalies).map(anomaly => [JSON.stringify(anomaly), anomaly])).values()],
    planSha256: batch.planSha256, dataSha256: batch.dataSha256, implementation: batch.implementation,
    subtasks: batch.subtasks.map(item => ({
      name: item.name, action: item.action, expectedItems: item.expectedItems, verifiedItems: item.verifiedItems,
      expectedRows: item.expectedRows, verifiedRows: item.verifiedRows, missingItems: item.missingItems,
      verification: item.verification, anomalies: item.anomalies, evidencePaths: item.evidencePaths,
    })),
    checks: batch.checks, attempts: batch.attempts.map(a => ({ id: a.id, action: a.action, attemptNo: a.attemptNo, status: a.status, exitCode: a.exitCode, startedAt: a.startedAt, endedAt: a.endedAt, evidencePaths: a.evidencePaths, evidenceCount: a.evidencePaths.length, evidenceChecksums: a.evidenceChecksums ?? {}, processIdentity: a.processIdentity ?? null })),
    authorizations: batch.authorizations.map(a => ({ id: a.id, action: a.action, resources: a.resources, grantedAt: a.grantedAt, consumedAt: a.consumedAt, consumedByAttemptId: a.consumedByAttemptId })),
    reports: batch.reports.map(r => ({ id: r.id, kind: r.kind, path: r.path, sha256: r.sha256, summaryStatus: r.summaryStatus })),
  }
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true })
  let serviceA: ResearchService | undefined
  let serviceB: ResearchService | undefined
  try {
    // 1) Complete simulated batch: pilot -> stage1 -> stage2.
    const a = await importFresh('complete', true)
    serviceA = a.service
    await runAction(a.service, a.batchId, 'pilot')
    await runAction(a.service, a.batchId, 'stage1')
    const completeBatch = await runAction(a.service, a.batchId, 'stage2')
    if (completeBatch.programCompletion !== 'pass' || completeBatch.verifiedRows !== 2112) throw new Error('complete baseline did not pass at 2112 rows')
    const completeReport = await a.service.report(a.batchId, 'batch')
    copyFileSync(completeReport.path, join(OUT, 'complete-batch-report.md'))
    const completeAfter = a.service.detail(a.batchId)!.batch

    // 2) Anomaly simulated batch: full baseline, then one required artifact is removed.
    const b = await importFresh('anomaly', true)
    serviceB = b.service
    await runAction(b.service, b.batchId, 'pilot')
    await runAction(b.service, b.batchId, 'stage1')
    await runAction(b.service, b.batchId, 'stage2')
    const bView = b.service.detail(b.batchId)!.batch
    const victim = join(bView.runDir, 'retrieval', 'paired.csv')
    unlinkSync(victim)
    await b.service.recover()
    const anomalyBatch = b.service.detail(b.batchId)!.batch
    if (anomalyBatch.programCompletion !== 'fail' || anomalyBatch.state !== 'needs_attention') throw new Error('anomaly baseline did not fail verification')
    const anomalyReport = await b.service.report(b.batchId, 'anomaly')
    copyFileSync(anomalyReport.path, join(OUT, 'anomaly-batch-report.md'))
    const anomalyAfter = b.service.detail(b.batchId)!.batch

    const record = {
      simulated: true,
      label: '模拟数据 / offline-only',
      recordVersion: 2,
      generatedAt: new Date().toISOString(),
      evidenceRoot: EVIDENCE,
      environment: { node: process.version, modelService: 'not called', gpu: 'not queried', python: 'system python (offline simulator only)' },
      reproducer: 'cd workstation && pnpm exec tsx research-sim/generate-evidence.ts',
      complete: compactView(completeAfter),
      anomaly: {
        ...compactView(anomalyAfter),
        injected: 'deleted retrieval/paired.csv from the temporary simulated project; source rows otherwise untouched',
      },
      reports: {
        complete: { local: join(OUT, 'complete-batch-report.md'), servicePath: completeReport.path, sha256: completeReport.sha256, summaryStatus: completeReport.summaryStatus },
        anomaly: { local: join(OUT, 'anomaly-batch-report.md'), servicePath: anomalyReport.path, sha256: anomalyReport.sha256, summaryStatus: anomalyReport.summaryStatus },
      },
    }
    // Store report file hashes rather than volatile temp service paths.
    delete (record.reports.complete as Record<string, unknown>)['servicePath']
    delete (record.reports.anomaly as Record<string, unknown>)['servicePath']
    for (const kind of ['complete', 'anomaly'] as const) {
      const local = join(OUT, kind === 'complete' ? 'complete-batch-report.md' : 'anomaly-batch-report.md')
      record.reports[kind].sha256 = createHash('sha256').update(readFileSync(local)).digest('hex')
    }
    writeFileSync(join(OUT, 'verification-record.json'), JSON.stringify(record, null, 2) + '\n', 'utf8')
    process.stdout.write(`Generated ${OUT}\ncomplete: ${completeAfter.verifiedRows} rows, ${completeAfter.checks.filter(c => c.ok).length}/9 checks pass\nanomaly state: ${anomalyAfter.state}; report: ${anomalyReport.sha256.slice(0, 12)}\n`)
  } finally {
    serviceA?.close()
    serviceB?.close()
    for (const root of tempRoots) { try { rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }) } catch { /* best effort */ } }
  }
}

await main()
