/**
 * Part 3.5 (KV Cache layer sensitivity) service acceptance tests.
 *
 * Covers the imported external run happy path (AC-03/AC-04 fields), AC-11
 * anomaly localization on a temp copy, AC-12 result layering, AC-08
 * permission isolation (no spawn on every rejection) and the CPU re-check
 * entry. Every mutation happens on a temp copy under os.tmpdir(); the
 * migrated assets directory and the research source are only read.
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { ResearchPart35Error, ResearchPart35Service } from '../src/host/research-part35-service.ts'
import type { ResearchPart35ServiceOptions } from '../src/host/research-part35-service.ts'
import { buildModelRegistry } from '../src/host/research-migration.ts'
import type { ResearchPart35Anomaly, ResearchProjectProfile } from '../src/shared/research-part35.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE_ROOT = 'D:/基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究'
const ASSETS_ROOT = 'D:/dsh-workstation/data/workstation/research/projects/kv-cache-layer-sensitivity/assets'
const VENV_PYTHON = SOURCE_ROOT + '/.venv/Scripts/python.exe'
const MOCK_DIR = join(HERE, '..', 'research-sim', 'part35-mock')
const MAKE_FIXTURE = join(MOCK_DIR, 'make_fixture.py')
const TEST_REL = 'results/Qwen3-0.6B-Base/bf16/part3.5-v1/test'
const REVISION = 'da87bfb608c14b7cf20ba1ce41287e8de496c0cd'
const WEIGHTS = 'cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba'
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

function hashBytes(value: Buffer | string): string { return createHash('sha256').update(value).digest('hex') }
function hashFile(path: string): string { return hashBytes(readFileSync(path)) }
function readJson<T = any>(path: string): T { return JSON.parse(readFileSync(path, 'utf8')) as T }
function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}
function joinRel(base: string, rel: string): string { return join(base, ...rel.split('/')) }

interface ManagedPaths {
  root: string
  managedDir: string
  dataDir: string
  planPath: string
  frozenPath: string
  manifestPath: string
  runDir: string
  reportPath: string
  schemePath: string
  schemeSha256: string
}

const COPY_FILES = [
  'scripts',
  'data/part35b-v1/manifest.json',
  'results/part35c-v1-cpu/plan.json',
  'results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json',
  'Part3.5实验方案-20261217.md',
  'Part3.5实验报告-20261217.md',
  'models/model_manifest.json',
  'models/Qwen3-0.6B-Base/LICENSE',
  'models/Qwen3-1.7B-Base/LICENSE',
]

function pathsFor(root: string, managedDir: string): ManagedPaths {
  const schemePath = joinRel(managedDir, 'Part3.5实验方案-20261217.md')
  return {
    root,
    managedDir,
    dataDir: join(root, 'data'),
    planPath: joinRel(managedDir, 'results/part35c-v1-cpu/plan.json'),
    frozenPath: joinRel(managedDir, 'results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json'),
    manifestPath: joinRel(managedDir, 'data/part35b-v1/manifest.json'),
    runDir: joinRel(managedDir, TEST_REL),
    reportPath: joinRel(managedDir, 'Part3.5实验报告-20261217.md'),
    schemePath,
    schemeSha256: hashFile(schemePath),
  }
}

function buildManaged(opts: { runDir?: 'real' | 'empty' } = {}): ManagedPaths {
  const root = mkdtempSync(join(tmpdir(), 'p35-svc-'))
  tempRoots.push(root)
  const managedDir = join(root, 'assets')
  mkdirSync(managedDir, { recursive: true })
  for (const rel of COPY_FILES) {
    const src = joinRel(ASSETS_ROOT, rel)
    const dst = joinRel(managedDir, rel)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst, { recursive: true })
  }
  const paths = pathsFor(root, managedDir)
  if (opts.runDir === 'empty') mkdirSync(paths.runDir, { recursive: true })
  else cpSync(joinRel(ASSETS_ROOT, TEST_REL), paths.runDir, { recursive: true })
  return paths
}

function makeProfile(managedDir: string, extra: Partial<ResearchProjectProfile> = {}): ResearchProjectProfile {
  return {
    id: 'kv-cache-layer-sensitivity',
    name: '基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究',
    sourceRoot: SOURCE_ROOT,
    managedDir,
    owner: '科研负责人',
    privacy: 'local-only',
    createdAt: '2026-12-17T00:00:00.000Z',
    importedAt: '2026-12-17T00:00:00.000Z',
    stage: 'Part 3.5 冻结留出集完成（已验收）；Part 4 待设计和登记',
    restorePoint: 'Part 3.5 已验收，Part 4 待科研负责人登记方案',
    interpreterPath: VENV_PYTHON,
    model: 'Qwen3-0.6B-Base',
    revision: REVISION,
    dtype: 'bf16',
    attention: 'sdpa',
    weightsSha256: WEIGHTS,
    ...extra,
  }
}

function openService(dataDir: string, extra: Partial<ResearchPart35ServiceOptions> = {}): ResearchPart35Service {
  const svc = new ResearchPart35Service({ dataDir, pollIntervalMs: 20, ...extra })
  services.add(svc)
  return svc
}

function importArgs(fx: ManagedPaths) {
  return {
    projectId: 'kv-cache-layer-sensitivity',
    planPath: fx.planPath,
    frozenPath: fx.frozenPath,
    manifestPath: fx.manifestPath,
    runDir: fx.runDir,
    reportPath: fx.reportPath,
    schemeSha256: fx.schemeSha256,
  }
}

function openImported(fx: ManagedPaths): { svc: ResearchPart35Service; batchId: string } {
  const svc = openService(fx.dataDir)
  svc.setEnabled(true)
  svc.registerProject(makeProfile(fx.managedDir))
  const batch = svc.importBatch(importArgs(fx))
  return { svc, batchId: batch.id }
}

function openAwaiting(spy?: { calls: number }): { fx: ManagedPaths; svc: ResearchPart35Service; batchId: string } {
  const fx = buildManaged({ runDir: 'empty' })
  const svc = openService(fx.dataDir, spy === undefined ? {} : {
    readProcessIdentity: () => { spy.calls += 1; return undefined },
  })
  svc.setEnabled(true)
  svc.registerProject(makeProfile(fx.managedDir))
  const batch = svc.importBatch(importArgs(fx))
  return { fx, svc, batchId: batch.id }
}

function batchAnomalies(dataDir: string, batchId: string): ResearchPart35Anomaly[] {
  const db = new DatabaseSync(join(dataDir, 'workstation.sqlite'))
  try {
    const row = db.prepare('SELECT anomalies_json FROM p35_batch WHERE id = ?').get(batchId) as { anomalies_json?: string } | undefined
    return JSON.parse(row?.anomalies_json ?? '[]') as ResearchPart35Anomaly[]
  } finally {
    db.close()
  }
}

function expectAnomaly(dataDir: string, batchId: string, code: string): ResearchPart35Anomaly {
  const list = batchAnomalies(dataDir, batchId)
  const hit = list.find(item => item.code === code)
  expect(hit, 'missing anomaly code ' + code + ' in ' + JSON.stringify(list.map(item => item.code))).toBeDefined()
  expect(list.every(item => item.preserved === true)).toBe(true)
  return hit!
}

function expectP35Error(fn: () => unknown, code: string, httpStatus: number): ResearchPart35Error {
  let caught: unknown
  try { fn() } catch (error) { caught = error }
  expect(caught).toBeInstanceOf(ResearchPart35Error)
  const err = caught as ResearchPart35Error
  expect(err.code).toBe(code)
  expect(err.httpStatus).toBe(httpStatus)
  return err
}

function naturalIds(fx: ManagedPaths): string[] {
  const manifest = readJson(fx.manifestPath)
  return manifest.documents.filter((d: any) => d.split === 'test').map((d: any) => d.id)
}

function retrievalIds(fx: ManagedPaths): string[] {
  const manifest = readJson(fx.manifestPath)
  const english = manifest.documents
    .filter((d: any) => d.split === 'test' && d.domain === 'en')
    .map((d: any) => d.id)
  return english.flatMap((id: string) => manifest.distances.map((distance: number) => id + '-d' + String(distance)))
}

function itemPath(fx: ManagedPaths, name: 'natural' | 'retrieval', id: string): string {
  return name === 'natural'
    ? join(fx.runDir, 'by_item', id + '.json')
    : join(fx.runDir, 'retrieval', 'by_item', id + '.json')
}

function walkHashes(dir: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    const rel = prefix + entry.name
    if (entry.isDirectory()) Object.assign(out, walkHashes(abs, rel + '/'))
    else out[rel] = hashFile(abs)
  }
  return out
}

const SOURCE_SNAPSHOT = sourceReady
  ? {
      test: walkHashes(joinRel(ASSETS_ROOT, TEST_REL)),
      plan: hashFile(joinRel(ASSETS_ROOT, 'results/part35c-v1-cpu/plan.json')),
      frozen: hashFile(joinRel(ASSETS_ROOT, 'results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json')),
      manifest: hashFile(joinRel(ASSETS_ROOT, 'data/part35b-v1/manifest.json')),
      scheme: hashFile(joinRel(ASSETS_ROOT, 'Part3.5实验方案-20261217.md')),
      report: hashFile(joinRel(ASSETS_ROOT, 'Part3.5实验报告-20261217.md')),
    }
  : undefined

afterAll(() => {
  if (!sourceReady) return
  expect({
    test: walkHashes(joinRel(ASSETS_ROOT, TEST_REL)),
    plan: hashFile(joinRel(ASSETS_ROOT, 'results/part35c-v1-cpu/plan.json')),
    frozen: hashFile(joinRel(ASSETS_ROOT, 'results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json')),
    manifest: hashFile(joinRel(ASSETS_ROOT, 'data/part35b-v1/manifest.json')),
    scheme: hashFile(joinRel(ASSETS_ROOT, 'Part3.5实验方案-20261217.md')),
    report: hashFile(joinRel(ASSETS_ROOT, 'Part3.5实验报告-20261217.md')),
  }).toEqual(SOURCE_SNAPSHOT)
})

interface MockSummary {
  managedDir: string; planPath: string; frozenPath: string; manifestPath: string; runDir: string
  reportPath: string; schemePath: string; schemeSha256: string; planSha256: string; frozenSha256: string
  dataSha256: string; model: string; revision: string; weightsSha256: string; dtype: string; attention: string
  seed: number; naturalIds: string[]; retrievalIds: string[]
}

function makeMockFixture(): MockSummary {
  const root = mkdtempSync(join(tmpdir(), 'p35-mockfx-'))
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

function mockProfile(summary: MockSummary, extra: Partial<ResearchProjectProfile> = {}): ResearchProjectProfile {
  return makeProfile(summary.managedDir, {
    revision: summary.revision,
    weightsSha256: summary.weightsSha256,
    dtype: summary.dtype,
    attention: summary.attention,
    model: summary.model,
    ...extra,
  })
}

describe.skipIf(!sourceReady)('Part 3.5 service — imported external run (happy path)', () => {
  it('imports the frozen run: 64/1024 verified, 8/8 checks, completed, external provenance and criteria', () => {
    const fx = buildManaged()
    const svc = openService(fx.dataDir)
    svc.setEnabled(true)
    svc.registerProject(makeProfile(fx.managedDir))
    const models = svc.registerModels(buildModelRegistry(fx.managedDir))
    expect(models.length).toBeGreaterThanOrEqual(2)

    const batch = svc.importBatch(importArgs(fx))

    expect(batch.verifiedItems).toBe(64)
    expect(batch.expectedItems).toBe(64)
    expect(batch.verifiedRows).toBe(1024)
    expect(batch.expectedRows).toBe(1024)
    expect(batch.checks).toHaveLength(8)
    expect(batch.checks.map(check => check.id)).toEqual([
      'PC-01', 'PC-02', 'PC-03', 'PC-04', 'PC-05', 'PC-06', 'PC-07', 'PC-08',
    ])
    expect(batch.checks.every(check => check.ok)).toBe(true)
    expect(batch.state).toBe('completed')
    expect(batch.programCompletion).toBe('pass')
    expect(batch.origin).toBe('imported_external_run')
    expect(batch.integrity).toBe('complete')
    expect(batch.scientific).toBe('passed')
    expect(batch.manualReview).toBe('not_reviewed')
    expect(batch.researchInterpretation).toBe('not_evaluated')
    expect(batch.anomalies).toBe(0)
    expect(batch.attempts).toEqual([])

    const natural = batch.subtasks.find(subtask => subtask.name === 'natural')!
    const retrieval = batch.subtasks.find(subtask => subtask.name === 'retrieval')!
    expect(natural.verifiedItems).toBe(32)
    expect(natural.verifiedRows).toBe(512)
    expect(natural.missingItems).toEqual([])
    expect(natural.verification).toBe('verified')
    expect(retrieval.verifiedItems).toBe(32)
    expect(retrieval.verifiedRows).toBe(512)
    expect(retrieval.missingItems).toEqual([])
    expect(retrieval.verification).toBe('verified')

    const criteria = batch.criteria!
    expect(criteria).toBeDefined()
    expect(criteria.claim).toBe('S35 beats Rmean and S26 beats S35')
    expect(criteria.passed).toBe(true)
    expect(criteria.verdict).toBe('joint directional support')
    expect(Object.keys(criteria.comparisons).sort()).toEqual([
      'D26_minus_S26', 'S08_minus_S17', 'S17_minus_S26', 'S26_minus_S35', 'S35_minus_Rmean', 'S35_minus_U',
    ])
    for (const value of Object.values(criteria.comparisons)) {
      expect(Number.isFinite(value.mean)).toBe(true)
      expect(Number.isFinite(value.lo95)).toBe(true)
      expect(Number.isFinite(value.hi95)).toBe(true)
    }
    expect(Object.keys(criteria.tableSha256 ?? {}).sort()).toEqual(['natural.csv', 'random.csv', 'retrieval.csv'])
    expect(criteria.sampleNote ?? '').toContain('32')
    expect(criteria.limits?.length ?? 0).toBeGreaterThan(0)

    const ext = batch.externalRun!
    expect(ext).toBeDefined()
    expect(ext.gpu).toBe('NVIDIA GeForce RTX 3050 Ti Laptop GPU')
    expect(ext.cuda).toBe('13.0')
    expect(ext.ranAt).toBe('2026-12-17T14:58:55.348749+00:00')
    expect(ext.completedEntries).toBe(64)
    expect(ext.runPath).toBe(fx.runDir)
    expect(ext.sourceRoot).toBe(SOURCE_ROOT)

    expect(batch.model).toBe('Qwen3-0.6B-Base')
    expect(batch.revision).toBe(REVISION)
    expect(batch.dtype).toBe('bf16')
    expect(batch.attention).toBe('sdpa')
    expect(batch.seed).toBe(20261216)
    expect(Object.keys(batch.implementation)).toContain('part35_run.py')

    const board = svc.board()
    expect(board.enabled).toBe(true)
    expect(board.project?.id).toBe('kv-cache-layer-sensitivity')
    expect(board.batch?.id).toBe(batch.id)
    expect(board.models.length).toBeGreaterThanOrEqual(2)
  })

  it('re-importing the same frozen plan and runDir is idempotent (same id, no new events, same counts)', () => {
    const fx = buildManaged()
    const svc = openService(fx.dataDir)
    svc.setEnabled(true)
    svc.registerProject(makeProfile(fx.managedDir))
    const batch = svc.importBatch(importArgs(fx))
    const before = svc.detail(batch.id)!
    const again = svc.importBatch(importArgs(fx))
    expect(again.id).toBe(batch.id)
    const after = svc.detail(batch.id)!
    expect(after.events.length).toBe(before.events.length)
    expect(again.verifiedItems).toBe(64)
    expect(again.verifiedRows).toBe(1024)
    expect(again.checks.filter(check => check.ok)).toHaveLength(8)
    expect(again.state).toBe('completed')
  })
})

describe.skipIf(!sourceReady)('Part 3.5 service — AC-11 anomaly localization', () => {
  it('missing by_item file → subtask verified 31, missingIds, needs_review/fail; file not repaired', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const id = naturalIds(fx)[0]!
    const file = itemPath(fx, 'natural', id)
    rmSync(file)
    svc.tick()
    const batch = svc.detail(batchId)!.batch
    const natural = batch.subtasks.find(subtask => subtask.name === 'natural')!
    expect(natural.verifiedItems).toBe(31)
    expect(natural.missingItems).toEqual([id])
    expect(batch.integrity).toBe('needs_review')
    expect(batch.programCompletion).toBe('fail')
    expect(batch.state).toBe('needs_attention')
    const anomaly = expectAnomaly(fx.dataDir, batchId, 'completed_missing')
    expect(anomaly.path).toBe(file)
    expect(existsSync(file)).toBe(false)
  })

  it('copying one by_item over another → duplicate_key; both sides not counted; omission not masked', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const ids = naturalIds(fx)
    const a = ids[0]!
    const b = ids[1]!
    writeFileSync(itemPath(fx, 'natural', b), readFileSync(itemPath(fx, 'natural', a)))
    svc.tick()
    const batch = svc.detail(batchId)!.batch
    const natural = batch.subtasks.find(subtask => subtask.name === 'natural')!
    expect(natural.verifiedItems).toBe(30)
    expect(natural.anomalies.some(item => item.code === 'missing_condition')).toBe(true)
    const duplicates = batchAnomalies(fx.dataDir, batchId).filter(item => item.code === 'duplicate_key')
    expect(duplicates.length).toBeGreaterThanOrEqual(2)
    const involved = new Set(duplicates.map(item => item.itemId))
    expect(involved.has(a)).toBe(true)
    expect(involved.has(b)).toBe(true)
    expect(batch.integrity).toBe('needs_review')
    expect(batch.programCompletion).toBe('fail')
  })

  it('run.json revision change → identity_mismatch (source run.json untouched)', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const runPath = join(fx.runDir, 'run.json')
    const run = readJson(runPath)
    run.revision = 'f'.repeat(40)
    writeJson(runPath, run)
    svc.tick()
    const anomaly = expectAnomaly(fx.dataDir, batchId, 'identity_mismatch')
    expect(anomaly.path).toBe(runPath)
    expect(svc.detail(batchId)!.batch.integrity).toBe('needs_review')
  })

  it('wrong data hash: manifest byte change rejects import; run.json data change → data_mismatch', () => {
    const rejected = buildManaged()
    writeFileSync(rejected.manifestPath, readFileSync(rejected.manifestPath, 'utf8') + ' ')
    const svcReject = openService(rejected.dataDir)
    svcReject.setEnabled(true)
    svcReject.registerProject(makeProfile(rejected.managedDir))
    expectP35Error(() => svcReject.importBatch(importArgs(rejected)), 'plan_validation_failed', 400)

    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const runPath = join(fx.runDir, 'run.json')
    const run = readJson(runPath)
    run.data = 'a'.repeat(64)
    writeJson(runPath, run)
    svc.tick()
    const anomaly = expectAnomaly(fx.dataDir, batchId, 'data_mismatch')
    expect(anomaly.path).toBe(runPath)
  })

  it('a 1e999 loss becomes non_finite_metric and the mutated file is not rewritten', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const id = naturalIds(fx)[0]!
    const file = itemPath(fx, 'natural', id)
    const rows = readJson<any[]>(file)
    rows[0] = { ...rows[0], delta: '__RAW_TOKEN__' }
    let text = JSON.stringify(rows, null, 2) + '\n'
    text = text.replace('"__RAW_TOKEN__"', '1e999')
    writeFileSync(file, text, 'utf8')
    svc.tick()
    const anomaly = expectAnomaly(fx.dataDir, batchId, 'non_finite_metric')
    expect(anomaly.subtask).toBe('natural')
    expect(anomaly.itemId).toBe(id)
    expect(readFileSync(file, 'utf8')).toBe(text)
  })

  it('a row with n=126 → wrong_n', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const id = naturalIds(fx)[0]!
    const file = itemPath(fx, 'natural', id)
    const rows = readJson<any[]>(file)
    rows[0] = { ...rows[0], n: 126 }
    writeJson(file, rows)
    svc.tick()
    const anomaly = expectAnomaly(fx.dataDir, batchId, 'wrong_n')
    expect(anomaly.subtask).toBe('natural')
    expect(anomaly.itemId).toBe(id)
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(rows, null, 2) + '\n')
  })

  it('a truncated retrieval by_item JSON → corrupt_file', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const id = retrievalIds(fx)[0]!
    const file = itemPath(fx, 'retrieval', id)
    writeFileSync(file, '{"rows": [{"doc": "p35-en-01"', 'utf8')
    svc.tick()
    const anomaly = expectAnomaly(fx.dataDir, batchId, 'corrupt_file')
    expect(anomaly.subtask).toBe('retrieval')
    expect(anomaly.itemId).toBe(id)
    expect(svc.detail(batchId)!.batch.subtasks.find(subtask => subtask.name === 'retrieval')!.verifiedItems).toBe(31)
  })

  it('a stale completed.json sha → completed_mismatch and the item is not verified', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const id = naturalIds(fx)[0]!
    const completedPath = join(fx.runDir, 'completed.json')
    const completed = readJson<Record<string, string>>(completedPath)
    completed['by_item/' + id + '.json'] = '0'.repeat(64)
    writeJson(completedPath, completed)
    svc.tick()
    const anomaly = expectAnomaly(fx.dataDir, batchId, 'completed_mismatch')
    expect(anomaly.path).toBe(itemPath(fx, 'natural', id))
    const natural = svc.detail(batchId)!.batch.subtasks.find(subtask => subtask.name === 'natural')!
    expect(natural.verifiedItems).toBe(31)
  })

  it('analysis.json tampering: table sha, primary.passed type and plan sha are each localized', () => {
    const cases: Array<{ mutate: (analysis: any) => void; code: string; where: 'analysis' | 'natural.csv' }> = [
      { mutate: analysis => { analysis.table_sha256['natural.csv'] = '0'.repeat(64) }, code: 'analysis_table_sha_mismatch', where: 'natural.csv' },
      { mutate: analysis => { analysis.primary.passed = 'yes' }, code: 'analysis_primary_invalid', where: 'analysis' },
      { mutate: analysis => { analysis.plan_sha256 = '0'.repeat(64) }, code: 'analysis_sha_mismatch', where: 'analysis' },
    ]
    for (const item of cases) {
      const fx = buildManaged()
      const { svc, batchId } = openImported(fx)
      const analysisPath = join(fx.runDir, 'analysis.json')
      const analysis = readJson(analysisPath)
      item.mutate(analysis)
      writeJson(analysisPath, analysis)
      svc.tick()
      const anomaly = expectAnomaly(fx.dataDir, batchId, item.code)
      expect(anomaly.path).toBe(item.where === 'analysis' ? analysisPath : join(fx.runDir, item.where))
      expect(svc.detail(batchId)!.batch.integrity).toBe('needs_review')
    }
  })
})

describe.skipIf(!sourceReady)('Part 3.5 service — AC-12 result layering', () => {
  it('a worse but valid metric stays complete and passes programCompletion; scientific follows analysis.primary', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const id = naturalIds(fx)[0]!
    const file = itemPath(fx, 'natural', id)
    const rows = readJson<any[]>(file)
    const row = rows[0]!
    const worseDelta = row.delta + 0.5
    rows[0] = { ...row, delta: worseDelta, loss: row.full_loss + worseDelta }
    writeJson(file, rows)
    const completedPath = join(fx.runDir, 'completed.json')
    const completed = readJson<Record<string, string>>(completedPath)
    completed['by_item/' + id + '.json'] = hashFile(file)
    writeJson(completedPath, completed)
    const analysisPath = join(fx.runDir, 'analysis.json')
    const analysis = readJson(analysisPath)
    analysis.complete_sha256 = hashFile(completedPath)
    writeJson(analysisPath, analysis)
    svc.tick()
    const batch = svc.detail(batchId)!.batch
    expect(batch.integrity).toBe('complete')
    expect(batch.programCompletion).toBe('pass')
    expect(batch.scientific).toBe('passed')
    expect(batch.criteria?.passed).toBe(true)
    expect(batch.checks.every(check => check.ok)).toBe(true)
    expect(batch.researchInterpretation).toBe('not_evaluated')
  })

  it('scientific verdict is a separate field: flipping analysis.primary.passed keeps integrity complete', () => {
    const fx = buildManaged()
    const { svc, batchId } = openImported(fx)
    const analysisPath = join(fx.runDir, 'analysis.json')
    const analysis = readJson(analysisPath)
    analysis.primary.passed = false
    writeJson(analysisPath, analysis)
    svc.tick()
    const batch = svc.detail(batchId)!.batch
    expect(batch.integrity).toBe('complete')
    expect(batch.programCompletion).toBe('pass')
    expect(batch.scientific).toBe('not_passed')
    expect(batch.criteria?.passed).toBe(false)
    expect(batch.checks.every(check => check.ok)).toBe(true)
    expect(batch.researchInterpretation).toBe('not_evaluated')
  })
})

describe.skipIf(!sourceReady)('Part 3.5 service — AC-08 permission isolation', () => {
  it('start without authorization → 403 authorization_required and nothing is spawned', () => {
    const spy = { calls: 0 }
    const { svc, batchId } = openAwaiting(spy)
    expect(svc.detail(batchId)!.batch.state).toBe('awaiting_authorization')
    expectP35Error(() => svc.start({ batchId, action: 'test' }), 'authorization_required', 403)
    const detail = svc.detail(batchId)!
    expect(detail.batch.attempts).toHaveLength(0)
    expect(detail.events.some(event => event.kind === 'attempt_started')).toBe(false)
    expect(detail.events.some(event => event.kind === 'start_rejected')).toBe(true)
    expect(spy.calls).toBe(0)
  })

  it('authorize rejects a non-test action (400) and non-gpu resources (invalid_resources)', () => {
    const { svc, batchId } = openAwaiting()
    expectP35Error(() => svc.authorize({ batchId, action: 'pilot' as any, resources: ['gpu'] }), 'invalid_action', 400)
    expectP35Error(() => svc.authorize({ batchId, action: 'test', resources: ['cpu'] }), 'invalid_resources', 400)
    expectP35Error(() => svc.authorize({ batchId, action: 'test', resources: [] }), 'invalid_resources', 400)
    expect(svc.detail(batchId)!.batch.authorizations).toHaveLength(0)
  })

  it('authorize then change plan → 409 plan_changed; no attempt spawned', () => {
    const spy = { calls: 0 }
    const { fx, svc, batchId } = openAwaiting(spy)
    svc.authorize({ batchId, action: 'test', resources: ['gpu'] })
    writeFileSync(fx.planPath, readFileSync(fx.planPath, 'utf8') + '\n')
    expectP35Error(() => svc.start({ batchId, action: 'test' }), 'plan_changed', 409)
    const detail = svc.detail(batchId)!
    expect(detail.batch.attempts).toHaveLength(0)
    expect(detail.events.some(event => event.kind === 'attempt_started')).toBe(false)
    expect(spy.calls).toBe(0)
  })

  it('authorize then change part35_run.py → 409 script_changed; no attempt spawned', () => {
    const spy = { calls: 0 }
    const { fx, svc, batchId } = openAwaiting(spy)
    svc.authorize({ batchId, action: 'test', resources: ['gpu'] })
    const scriptPath = join(fx.managedDir, 'scripts', 'part35_run.py')
    writeFileSync(scriptPath, readFileSync(scriptPath, 'utf8') + '\n# tampered\n')
    expectP35Error(() => svc.start({ batchId, action: 'test' }), 'script_changed', 409)
    expect(svc.detail(batchId)!.batch.attempts).toHaveLength(0)
    expect(spy.calls).toBe(0)
  })

  it('start with command/args/shell fields → 400 unknown_field; no attempt spawned', () => {
    const spy = { calls: 0 }
    const { svc, batchId } = openAwaiting(spy)
    const input = { batchId, action: 'test', command: 'whoami', args: ['/c'], shell: true } as any
    expectP35Error(() => svc.start(input), 'unknown_field', 400)
    const detail = svc.detail(batchId)!
    expect(detail.batch.attempts).toHaveLength(0)
    expect(detail.events.some(event => event.kind === 'attempt_started')).toBe(false)
    expect(spy.calls).toBe(0)
  })

  it('an active attempt blocks another batch on the same runDir → 409 run_dir_busy', () => {
    const summary = makeMockFixture()
    const svc = openService(join(summary.managedDir, '..', 'data'), { env: { KV_SIM_DELAY_MS: '8000' } })
    svc.setEnabled(true)
    svc.registerProject(mockProfile(summary))
    const args = {
      projectId: 'kv-cache-layer-sensitivity',
      planPath: summary.planPath,
      frozenPath: summary.frozenPath,
      manifestPath: summary.manifestPath,
      runDir: summary.runDir,
      reportPath: summary.reportPath,
      schemeSha256: summary.schemeSha256,
    }
    const first = svc.importBatch(args)
    expect(first.state).toBe('awaiting_authorization')
    svc.authorize({ batchId: first.id, action: 'test', resources: ['gpu'] })
    const started = svc.start({ batchId: first.id, action: 'test' })
    if (started.pid !== undefined) ownedPids.add(started.pid)
    expect(started.status).toBe('running')

    svc.registerProject(mockProfile(summary, { id: 'second-project' }))
    const second = svc.importBatch({ ...args, projectId: 'second-project' })
    expect(second.id).not.toBe(first.id)
    expectP35Error(() => svc.start({ batchId: second.id, action: 'test' }), 'run_dir_busy', 409)
  }, 60_000)

  it('an active attempt blocks any other batch globally → 409 gpu_busy', () => {
    const summary = makeMockFixture()
    const svc = openService(join(summary.managedDir, '..', 'data'), { env: { KV_SIM_DELAY_MS: '8000' } })
    svc.setEnabled(true)
    svc.registerProject(mockProfile(summary))
    const base = {
      projectId: 'kv-cache-layer-sensitivity',
      planPath: summary.planPath,
      frozenPath: summary.frozenPath,
      manifestPath: summary.manifestPath,
      reportPath: summary.reportPath,
      schemeSha256: summary.schemeSha256,
    }
    const first = svc.importBatch({ ...base, runDir: summary.runDir })
    svc.authorize({ batchId: first.id, action: 'test', resources: ['gpu'] })
    const started = svc.start({ batchId: first.id, action: 'test' })
    if (started.pid !== undefined) ownedPids.add(started.pid)
    expect(started.status).toBe('running')

    const otherRunDir = join(summary.managedDir, 'results', 'Qwen3-0.6B-Base', 'bf16', 'part3.5-v1', 'test2')
    mkdirSync(otherRunDir, { recursive: true })
    const second = svc.importBatch({ ...base, runDir: otherRunDir })
    expect(second.id).not.toBe(first.id)
    expectP35Error(() => svc.start({ batchId: second.id, action: 'test' }), 'gpu_busy', 409)
  }, 60_000)
})

describe.skipIf(!sourceReady)('Part 3.5 service — CPU re-check (AC-07)', () => {
  const CPU_COPY = [
    'scripts',
    'data',
    'models/model_manifest.json',
    'models/Qwen3-0.6B-Base/tokenizer.json',
    'models/Qwen3-1.7B-Base/tokenizer.json',
    'results/part35c-v1-cpu/plan.json',
    'results/part3-v1-cpu/plan.json',
    'results/Qwen3-0.6B-Base/bf16/part3.5-v1',
    'results/Qwen3-0.6B-Base/bf16/part3-v1',
    'results/Qwen3-0.6B-Base/bf16/stage2-v1',
    'Part3.5实验方案-20261217.md',
    'Part3.5实验报告-20261217.md',
  ]

  function buildCpuManaged(): ManagedPaths {
    const root = mkdtempSync(join(tmpdir(), 'p35-cpu-'))
    tempRoots.push(root)
    const managedDir = join(root, 'assets')
    mkdirSync(managedDir, { recursive: true })
    for (const rel of CPU_COPY) {
      const src = joinRel(ASSETS_ROOT, rel)
      const dst = joinRel(managedDir, rel)
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(src, dst, { recursive: true })
    }
    return pathsFor(root, managedDir)
  }

  it('real CPU analysis passes CPU-01..04; tampered analysis is localized per check', async () => {
    const fx = buildCpuManaged()
    const svc = openService(fx.dataDir)
    svc.setEnabled(true)
    svc.registerProject(makeProfile(fx.managedDir))
    const batch = svc.importBatch(importArgs(fx))
    expect(batch.state).toBe('completed')

    const first = await svc.cpuCheck(batch.id)
    expect(first.map(check => check.id)).toEqual(['CPU-01', 'CPU-02', 'CPU-03', 'CPU-04'])
    expect(first.every(check => check.ok)).toBe(true)

    const analysisPath = join(fx.runDir, 'analysis.json')
    const pristine = readFileSync(analysisPath, 'utf8')
    const entryPath = join(fx.managedDir, 'scripts', 'run_part35_analysis.py')
    const okStub = ['import sys', 'sys.exit(0)', ''].join('\n')
    writeFileSync(entryPath, okStub, 'utf8')

    const run = async (mutate: (analysis: any) => void) => {
      const value = JSON.parse(pristine)
      mutate(value)
      writeFileSync(analysisPath, JSON.stringify(value, null, 2) + '\n', 'utf8')
      const checks = await svc.cpuCheck(batch.id)
      const byId: Record<string, boolean> = {}
      for (const check of checks) byId[check.id] = check.ok
      return { checks, byId }
    }

    const claim = await run(analysis => { analysis.primary.claim = 'tampered claim' })
    expect(claim.byId['CPU-01']).toBe(false)
    expect(claim.byId['CPU-02']).toBe(true)
    expect(claim.byId['CPU-03']).toBe(true)
    expect(claim.byId['CPU-04']).toBe(true)

    const table = await run(analysis => { analysis.table_sha256['natural.csv'] = '0'.repeat(64) })
    expect(table.byId['CPU-02']).toBe(false)
    expect(table.byId['CPU-01']).toBe(true)

    const comparison = await run(analysis => { analysis.comparisons.S26_minus_S35.mean += 1 })
    expect(comparison.byId['CPU-03']).toBe(false)
    expect(comparison.byId['CPU-01']).toBe(true)

    writeFileSync(entryPath, ['import sys', 'sys.exit(1)', ''].join('\n'), 'utf8')
    writeFileSync(analysisPath, pristine, 'utf8')
    const failed = await svc.cpuCheck(batch.id)
    const failedById: Record<string, boolean> = {}
    for (const check of failed) failedById[check.id] = check.ok
    expect(failedById['CPU-04']).toBe(false)
    expect(failedById['CPU-01']).toBe(false)
  }, 180_000)
})


describe.skipIf(!sourceReady)('AC-13 disabling research mode hides the board, refuses start and deletes nothing', () => {
  it('returns an empty disabled board, refuses start with research_disabled, and leaves project files untouched', () => {
    const fx = buildManaged()
    const before = walkHashes(fx.managedDir)
    const svc = openService(fx.dataDir)
    svc.setEnabled(true)
    svc.registerProject(makeProfile(fx.managedDir))
    const batch = svc.importBatch(importArgs(fx))
    expect(batch.state).toBe('completed')

    svc.setEnabled(false)
    expect(svc.config().enabled).toBe(false)
    expect(svc.board()).toEqual({ enabled: false, models: [] })

    expectP35Error(() => svc.start({ batchId: batch.id, action: 'test' }), 'research_disabled', 403)
    const detail = svc.detail(batch.id)!
    expect(detail.batch.attempts).toEqual([])
    expect(detail.batch.authorizations).toEqual([])
    expect(walkHashes(fx.managedDir)).toEqual(before)

    svc.setEnabled(true)
    expect(svc.board().enabled).toBe(true)
    expect(svc.board().project?.id).toBe('kv-cache-layer-sensitivity')
    expect(svc.board().batch?.id).toBe(batch.id)
  }, 60_000)
})
