/**
 * Adapter-layer acceptance tests for the KV Cache research adapter.
 *
 * AC-03 / AC-04 / AC-06 adapter responsibilities only: deriving the plan,
 * scanning read-only result files, and exposing verifiable evidence.
 * Every fixture is built from scratch under the OS temporary directory.
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { KvDerived, KvExpectedIdentity, KvScan } from '../src/host/research-adapter.ts'
import { deriveKvPlan, scanKvResults } from '../src/host/research-kv.ts'
import {
  RESEARCH_SUBTASKS,
  type ResearchActionName,
  type ResearchAnomaly,
  type ResearchSubtaskName,
} from '../src/shared/research.ts'

const MODEL = 'Qwen3-0.6B-Base'
const REVISION = '0123456789abcdef0123456789abcdef01234567'
const SEED = 20261216
const DTYPE = 'bf16'
const SPLIT = 'explore'
const DISTANCES = [64, 384, 1024, 2560] as const
const DOMAINS = ['zh', 'en', 'fiction', 'code'] as const
const N = 127

const LAYER_CONDITIONS = ['A', 'B', ...Array.from({ length: 28 }, (_, index) => 'L' + String(index + 1).padStart(2, '0'))]

const SUITE_CONDITIONS: Readonly<Record<ResearchSubtaskName, readonly string[]>> = {
  history: ['A', 'R128', 'R512', 'R1024', 'R2048'],
  recall: ['A', 'B'],
  layers: LAYER_CONDITIONS,
  select: ['A', 'B', 'C', 'D17', 'D41', 'D89', 'E', 'F', 'G'],
  retrieval: ['A', 'B', 'C', 'D17', 'D41', 'D89', 'E', 'F', 'G'],
}

const RETRIEVAL_SUITES: ReadonlySet<ResearchSubtaskName> = new Set<ResearchSubtaskName>(['recall', 'retrieval'])
const STAGE1_SUITES: readonly ResearchSubtaskName[] = ['history', 'recall', 'layers']
const STAGE2_SUITES: readonly ResearchSubtaskName[] = ['select', 'retrieval']

/** Artifacts the protocol writes for a completed (non-pilot) suite. */
const REQUIRED_ARTIFACTS: Readonly<Record<ResearchSubtaskName, readonly string[]>> = {
  history: ['raw.csv', 'summary.csv'],
  recall: ['raw.csv', 'summary.csv', 'paired.csv'],
  layers: ['raw.csv', 'summary.csv', 'ranking.csv'],
  select: ['raw.csv', 'summary.csv', 'vs_C.csv'],
  retrieval: ['raw.csv', 'summary.csv', 'paired.csv'],
}

const DOC_IDS: readonly string[] = DOMAINS.flatMap(domain =>
  Array.from({ length: 8 }, (_, index) => domain + '-' + String(index + 1).padStart(2, '0')))

const EN_DOC_IDS: readonly string[] = DOC_IDS.filter(id => id.startsWith('en-'))

const PAIR_IDS: readonly string[] = EN_DOC_IDS.flatMap(id =>
  DISTANCES.map(distance => id + '-d' + String(distance)))

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

function itemIdsOf(name: ResearchSubtaskName): readonly string[] {
  return RETRIEVAL_SUITES.has(name) ? PAIR_IDS : DOC_IDS
}

function isRetrieval(name: ResearchSubtaskName): boolean {
  return RETRIEVAL_SUITES.has(name)
}

function implementationFingerprint(): Record<string, string> {
  return {
    'protocol.py': sha256('fixture/protocol.py'),
    'kv_engine.py': sha256('fixture/kv_engine.py'),
    'run_experiment.py': sha256('fixture/run_experiment.py'),
    'analyze.py': sha256('fixture/analyze.py'),
  }
}

type JsonRecord = Record<string, any>

function makeManifest(): JsonRecord {
  return {
    protocol: {
      history: 3072,
      continuation: 128,
      keep: 512,
      layers: 28,
      prefix: 32,
      tail: 224,
      block: 64,
      top_k: 4,
      observation: 32,
      distances: [...DISTANCES],
      seed: SEED,
      suites: structuredClone(SUITE_CONDITIONS),
      domains: [...DOMAINS],
    },
    tokenizers: [MODEL, 'Qwen3-1.7B-Base'],
    tokenizer_sha256: sha256('fixture/tokenizer.json'),
    sha256: {
      'natural.jsonl': sha256('fixture/natural.jsonl'),
      'pairs.jsonl': sha256('fixture/pairs.jsonl'),
    },
    max_overlap_16gram: 12,
    documents: DOC_IDS.map(id => {
      const domain = id.split('-')[0]
      return {
        id,
        domain,
        split: SPLIT,
        source: 'fixture/' + id,
        source_sha256: sha256('source:' + id),
        window_sha256: sha256('window:' + id),
        source_tokens: 4096,
        start: 0,
        stop: 4096,
      }
    }),
  }
}

function makePlan(manifest: JsonRecord, manifestSha256: string): JsonRecord {
  const counts: Record<string, { items: number; rows: number }> = {}
  for (const name of RESEARCH_SUBTASKS) {
    const rowsPerItem = SUITE_CONDITIONS[name].length * (isRetrieval(name) ? 2 : 1)
    counts[name] = { items: 32, rows: 32 * rowsPerItem }
  }
  return {
    mode: 'offline-plan',
    model: MODEL,
    revision: REVISION,
    split: SPLIT,
    data: manifestSha256,
    implementation: implementationFingerprint(),
    protocol: structuredClone(manifest.protocol),
    weights_bytes: 1_240_000_000,
    kv_prefill_bytes: 1_000_000,
    kv_peak_two_caches_bytes: 2_000_000,
    counts,
  }
}

interface Bundle {
  readonly manifest: JsonRecord
  readonly plan: JsonRecord
  readonly manifestSha256: string
  readonly derived: KvDerived
  readonly expected: KvExpectedIdentity
  readonly manifestText: string
}

function makeBundle(): Bundle {
  const manifest = makeManifest()
  const manifestText = JSON.stringify(manifest, null, 2) + '\n'
  const manifestSha256 = sha256(manifestText)
  const plan = makePlan(manifest, manifestSha256)
  const derived = deriveKvPlan(plan, manifest, manifestSha256)
  const expected: KvExpectedIdentity = {
    model: MODEL,
    revision: REVISION,
    dtype: DTYPE,
    split: SPLIT,
    seed: SEED,
    datasetSha256: manifestSha256,
    implementation: implementationFingerprint(),
  }
  return { manifest, plan, manifestSha256, derived, expected, manifestText }
}

interface Fixture extends Bundle {
  readonly root: string
  readonly runDir: string
  p(relPath: string): string
  writeJson(relPath: string, value: unknown): string
  writeText(relPath: string, text: string): string
  readText(relPath: string): string
  readJson(relPath: string): JsonRecord | JsonRecord[]
}

const fixtureRoots: string[] = []

afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeRun(bundle: Bundle): JsonRecord {
  return {
    model: MODEL,
    revision: REVISION,
    dtype: DTYPE,
    split: SPLIT,
    dataset: bundle.manifestSha256,
    seed: SEED,
    implementation: implementationFingerprint(),
    weights_sha256: sha256('fixture/weights'),
    config_sha256: sha256('fixture/config'),
    attention: 'sdpa',
    software: { torch: '2.9-fixture', transformers: '4.57.6-fixture' },
    python: '3.12-fixture',
    gpu: 'simulated',
    cuda: 'simulated',
    prefill_chunk: 512,
    logit_chunk: 512,
    protocol: structuredClone(bundle.plan.protocol),
  }
}

function makeConsistency(): JsonRecord {
  const metrics = (overrides: JsonRecord = {}): JsonRecord => ({
    n: N,
    full_loss: 2.4,
    loss: 2.4,
    delta: 0,
    kl: 0,
    max_logp_diff: 0.000001,
    ...overrides,
  })
  return {
    identity: metrics({ full_loss: 0, loss: 0, delta: 0, kl: 0, max_logp_diff: 0 }),
    full_vs_cached: metrics({ delta: 0.001, kl: 0.0005 }),
    step_vs_cached: metrics({ delta: 0.002, kl: 0.0008 }),
    crop_vs_mask: metrics({ delta: 0.003, kl: 0.001 }),
  }
}

function createFixture(withMeta = true): Fixture {
  const bundle = makeBundle()
  const root = mkdtempSync(join(tmpdir(), 'dsh-kv-spec-'))
  fixtureRoots.push(root)
  const runDir = join(root, 'results', MODEL, DTYPE, 'v1', SPLIT)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(root, 'plan-' + MODEL + '-' + SPLIT + '.json'), JSON.stringify(bundle.plan, null, 2) + '\n', 'utf8')
  writeFileSync(join(root, 'manifest.json'), bundle.manifestText, 'utf8')

  const p = (relPath: string): string => join(runDir, relPath)
  const writeText = (relPath: string, text: string): string => {
    const abs = p(relPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, text, 'utf8')
    return abs
  }
  const fixture: Fixture = {
    ...bundle,
    root,
    runDir,
    p,
    writeText,
    writeJson(relPath, value) {
      return writeText(relPath, JSON.stringify(value, null, 2) + '\n')
    },
    readText(relPath) {
      return readFileSync(p(relPath), 'utf8')
    },
    readJson(relPath) {
      return JSON.parse(readFileSync(p(relPath), 'utf8')) as JsonRecord | JsonRecord[]
    },
  }
  if (withMeta) {
    fixture.writeJson('run.json', makeRun(fixture))
    fixture.writeJson('consistency.json', makeConsistency())
  }
  return fixture
}

function naturalRows(id: string, conditions: readonly string[]): JsonRecord[] {
  const base = 1.75 + (id.charCodeAt(0) % 7) / 100
  return conditions.map((condition, index) => {
    // The protocol keeps negative deltas as measurements; they are legal evidence.
    const delta = index % 4 === 0 ? -0.015 : 0.0025 * ((index % 3) + 1)
    return {
      doc: id,
      condition,
      n: N,
      full_loss: base,
      loss: base + delta,
      delta,
      kl: 0.0004 + index * 0.00002,
    }
  })
}

function retrievalRows(pairId: string, conditions: readonly string[]): JsonRecord[] {
  const match = /^(en-\d+)-d(\d+)$/.exec(pairId)
  if (match === null) throw new Error('fixture pair id is malformed: ' + pairId)
  const doc = match[1]!
  const distance = Number(match[2]!)
  const rows: JsonRecord[] = []
  for (let variant = 0; variant < 2; variant += 1) {
    for (let index = 0; index < conditions.length; index += 1) {
      const condition = conditions[index]!
      // The last condition is a genuine tie: correct=0.5 is allowed only there.
      const margin = index === conditions.length - 1
        ? 0
        : (index % 2 === 0 ? 1 : -1) * (variant === 0 ? 1.25 : 0.8) * (index + 1)
      rows.push({
        pair: pairId,
        doc,
        distance,
        variant,
        condition,
        margin,
        correct: margin > 0 ? 1 : margin < 0 ? 0 : 0.5,
        clue_visible: index % 2 === 0,
      })
    }
  }
  return rows
}

function writeNaturalSuite(f: Fixture, name: ResearchSubtaskName, ids: readonly string[] = itemIdsOf(name)): void {
  const conditions = SUITE_CONDITIONS[name]
  for (const id of ids) f.writeJson(name + '/by_item/' + id + '.json', naturalRows(id, conditions))
}

function writeRetrievalSuite(f: Fixture, name: ResearchSubtaskName, ids: readonly string[] = itemIdsOf(name)): void {
  const conditions = SUITE_CONDITIONS[name]
  for (const id of ids) f.writeJson(name + '/by_item/' + id + '.json', retrievalRows(id, conditions))
}

function writeSuiteRows(f: Fixture, name: ResearchSubtaskName, ids?: readonly string[]): void {
  if (isRetrieval(name)) writeRetrievalSuite(f, name, ids)
  else writeNaturalSuite(f, name, ids)
}

function writeArtifacts(f: Fixture, name: ResearchSubtaskName, names: readonly string[] = REQUIRED_ARTIFACTS[name]): void {
  for (const artifact of names) {
    f.writeText(name + '/' + artifact, 'suite,artifact\n' + name + ',' + artifact + '\nsimulated fixture\n')
  }
}

function writeAllArtifacts(f: Fixture): void {
  for (const name of RESEARCH_SUBTASKS) writeArtifacts(f, name)
}

function writeMarker(f: Fixture, action: ResearchActionName, overrides: JsonRecord = {}): void {
  f.writeJson('last-' + action + '.json', {
    action,
    time_utc: new Date().toISOString(),
    peak_allocated: 1024 * 1024,
    peak_reserved: 2 * 1024 * 1024,
    total_bytes: 8 * 1024 * 1024,
    free_at_start: 6 * 1024 * 1024,
    ...overrides,
  })
}

function populate(f: Fixture): void {
  for (const name of RESEARCH_SUBTASKS) writeSuiteRows(f, name)
  writeAllArtifacts(f)
  for (const action of ['pilot', 'stage1', 'stage2'] as const) writeMarker(f, action)
}

function completeFixture(): Fixture {
  const fixture = createFixture()
  populate(fixture)
  return fixture
}

function scanResult(
  f: Fixture,
  derived: KvDerived = f.derived,
  expected: KvExpectedIdentity = f.expected,
): KvScan {
  const before = snapshotTree(f.runDir)
  const result = scanKvResults(f.runDir, derived, expected)
  // The adapter is read-only: scanning returns the same file set, bytes and mtimes.
  expect(snapshotTree(f.runDir)).toEqual(before)
  // Every anomaly cites preserved evidence and a still-existing path when it has one.
  expectPreservedAnomalies(anomaliesOf(result), f.runDir)
  return result
}

function totalRows(result: KvScan, names: readonly ResearchSubtaskName[]): number {
  return names.reduce((sum, name) => sum + result.subtasks[name].verifiedRows, 0)
}

function readRows(f: Fixture, suite: ResearchSubtaskName, id: string): JsonRecord[] {
  const value = f.readJson(suite + '/by_item/' + id + '.json')
  if (!Array.isArray(value)) throw new Error('fixture row file is not an array: ' + suite + '/' + id)
  return value
}

function writeRows(f: Fixture, suite: ResearchSubtaskName, id: string, rows: readonly JsonRecord[]): void {
  f.writeJson(suite + '/by_item/' + id + '.json', rows)
}

const RAW_NONFINITE = '__RAW_NONFINITE_TOKEN__'

/** Replace one numeric row field with a raw JSON token (Infinity is not writable through JSON.stringify). */
function writeNonFiniteRow(
  f: Fixture,
  suite: ResearchSubtaskName,
  id: string,
  rowIndex: number,
  field: string,
  token = '1e999',
): void {
  const rows = readRows(f, suite, id)
  const row = rows[rowIndex]
  if (row === undefined) throw new Error('missing fixture row ' + rowIndex)
  rows[rowIndex] = { ...row, [field]: RAW_NONFINITE }
  const text = JSON.stringify(rows, null, 2) + '\n'
  const raw = text.replace('"' + RAW_NONFINITE + '"', token)
  if (raw === text) throw new Error('failed to write raw non-finite token for ' + field)
  f.writeText(suite + '/by_item/' + id + '.json', raw)
}

function hasAnomaly(anomalies: readonly ResearchAnomaly[], pattern: RegExp): boolean {
  return anomalies.some(anomaly => pattern.test(anomaly.code + ' ' + anomaly.message))
}

function anomaliesOf(result: KvScan): readonly ResearchAnomaly[] {
  const all: ResearchAnomaly[] = [...result.crossAnomalies, ...result.run.anomalies, ...result.consistency.anomalies]
  for (const name of RESEARCH_SUBTASKS) all.push(...result.subtasks[name].anomalies)
  return all
}

function walkFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(abs))
    else if (entry.isFile()) out.push(abs)
  }
  return out.sort()
}

interface FileFingerprint { sha256: string; size: number; mtimeMs: number }

function snapshotTree(dir: string): Record<string, FileFingerprint> {
  const out: Record<string, FileFingerprint> = {}
  for (const abs of walkFiles(dir)) {
    const key = relative(dir, abs).split(sep).join('/')
    const stat = statSync(abs)
    out[key] = { sha256: sha256(readFileSync(abs)), size: stat.size, mtimeMs: stat.mtimeMs }
  }
  return out
}

function resolveEvidence(runDir: string, path: string): string {
  return isAbsolute(path) ? path : resolve(runDir, path)
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').toLowerCase()
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** True when an evidence path (absolute or run-dir relative) ends with the given suffix. */
function hasEvidencePath(paths: readonly string[], suffix: string): boolean {
  const wanted = suffix.toLowerCase()
  return paths.some(path => normalizePath(path).endsWith(wanted))
}

function artifactMatches(path: string, suite: ResearchSubtaskName, file: string): boolean {
  const normalized = normalizePath(path)
  const rel = normalizePath(suite + '/' + file)
  return normalized === rel || normalized.endsWith('/' + rel) || normalized === file.toLowerCase()
}

function expectPreservedAnomalies(anomalies: readonly ResearchAnomaly[], runDir: string): void {
  for (const anomaly of anomalies) {
    expect(anomaly.preserved, 'anomaly ' + anomaly.code + ' must preserve evidence').toBe(true)
    if (anomaly.path !== undefined) {
      expect(existsSync(resolveEvidence(runDir, anomaly.path)), 'preserved path missing: ' + anomaly.path).toBe(true)
    }
  }
}


describe('deriveKvPlan — plan-derived KV counts (AC-03 / AC-04)', () => {
  it('derives exactly five subtasks with the task-book counts and 1248 / 2112 totals', () => {
    const { derived } = makeBundle()
    expect(derived.schemaVersion).toBe(1)
    expect(derived.pilotItem).toBe('zh-01')
    expect(Object.keys(derived.subtasks).sort()).toEqual([...RESEARCH_SUBTASKS].sort())

    const table: readonly (readonly [ResearchSubtaskName, 'stage1' | 'stage2', 'natural' | 'retrieval', number, number, number])[] = [
      ['history', 'stage1', 'natural', 1, 5, 160],
      ['recall', 'stage1', 'retrieval', 2, 4, 128],
      ['layers', 'stage1', 'natural', 1, 30, 960],
      ['select', 'stage2', 'natural', 1, 9, 288],
      ['retrieval', 'stage2', 'retrieval', 2, 18, 576],
    ]
    for (const [name, action, kind, variants, rowsPerItem, expectedRows] of table) {
      const subtask = derived.subtasks[name]
      expect(subtask.name).toBe(name)
      expect(subtask.action).toBe(action)
      expect(subtask.kind).toBe(kind)
      expect(subtask.conditions).toEqual(SUITE_CONDITIONS[name])
      expect(subtask.variants).toBe(variants)
      expect(subtask.rowsPerItem).toBe(rowsPerItem)
      expect(subtask.expectedRows).toBe(expectedRows)
      expect(subtask.expectedRows).toBe(subtask.itemIds.length * subtask.rowsPerItem)
      expect(subtask.itemIds).toEqual(itemIdsOf(name))
      expect(subtask.itemIds).toHaveLength(32)
    }
    expect(derived.subtasks.layers.itemIds).toContain(derived.pilotItem)
    expect(derived.totals.pilot).toEqual({ expectedItems: 1, expectedRows: 30 })
    expect(derived.totals.stage1).toEqual({ expectedItems: 96, expectedRows: 1248 })
    expect(derived.totals.stage2).toEqual({ expectedItems: 64, expectedRows: 864 })
    expect(derived.totals.all).toEqual({ expectedItems: 160, expectedRows: 2112 })
    expect(totalExpectedRows(derived, STAGE1_SUITES)).toBe(1248)
    expect(totalExpectedRows(derived, STAGE2_SUITES)).toBe(864)
    expect(totalExpectedRows(derived, STAGE1_SUITES) + totalExpectedRows(derived, STAGE2_SUITES)).toBe(2112)
    // The pilot's 30 layers rows are part of stage1, not an additional total.
    expect(derived.totals.stage1.expectedRows - derived.totals.pilot.expectedRows).toBe(1218)
  })

  it('is deterministic across repeated derives and survives a JSON serialization round trip', () => {
    const first = makeBundle()
    const second = makeBundle()
    expect(second.derived).toEqual(first.derived)
    const roundtripped = JSON.parse(JSON.stringify(first.derived)) as KvDerived
    expect(roundtripped).toEqual(first.derived)
    expect(JSON.stringify(roundtripped)).toBe(JSON.stringify(first.derived))
    expect(roundtripped.schemaVersion).toBe(1)
    expect(roundtripped.subtasks.layers.itemIds).toEqual(first.derived.subtasks.layers.itemIds)
  })

  it('rejects a plan whose data digest disagrees with the manifest SHA-256', () => {
    const { manifest, plan, manifestSha256 } = makeBundle()
    const other = sha256('a different manifest')
    expect(() => deriveKvPlan({ ...plan, data: other }, manifest, manifestSha256)).toThrow()
    expect(() => deriveKvPlan(plan, manifest, other)).toThrow()
  })

  it('rejects malformed plans and malformed manifests with a stable Error', () => {
    const { manifest, plan, manifestSha256 } = makeBundle()
    const errorMessage = (): string | undefined => {
      try { deriveKvPlan(null, manifest, manifestSha256); return undefined }
      catch (error) { return error instanceof Error ? error.message : String(error) }
    }
    expect(errorMessage()).toBeTruthy()
    expect(errorMessage()).toBe(errorMessage())
    for (const badPlan of [undefined, [], {}, { ...plan, protocol: undefined }]) {
      expect(() => deriveKvPlan(badPlan, manifest, manifestSha256)).toThrow()
    }
    const noDocuments = { ...manifest, documents: [] }
    expect(() => deriveKvPlan(plan, noDocuments, manifestSha256)).toThrow()
    const duplicate = structuredClone(manifest)
    duplicate.documents[1] = { ...duplicate.documents[1], id: duplicate.documents[0].id }
    expect(() => deriveKvPlan(plan, duplicate, manifestSha256)).toThrow()
  })

  it('rejects plan counts that disagree with the suites or the split documents', () => {
    const { manifest, plan, manifestSha256 } = makeBundle()
    const wrongRows = structuredClone(plan)
    wrongRows.counts.history.rows = 159
    expect(() => deriveKvPlan(wrongRows, manifest, manifestSha256)).toThrow()
    const wrongItems = structuredClone(plan)
    wrongItems.counts.recall.items = 31
    expect(() => deriveKvPlan(wrongItems, manifest, manifestSha256)).toThrow()
    const missingCount = structuredClone(plan)
    delete missingCount.counts.retrieval
    expect(() => deriveKvPlan(missingCount, manifest, manifestSha256)).toThrow()
    const shortSuite = structuredClone(plan)
    shortSuite.protocol.suites.layers = shortSuite.protocol.suites.layers.slice(0, -1)
    expect(() => deriveKvPlan(shortSuite, manifest, manifestSha256)).toThrow()
  })

  it('rejects missing identity fields and malformed implementation fingerprints', () => {
    const { manifest, plan, manifestSha256 } = makeBundle()
    for (const field of ['model', 'revision', 'split', 'implementation', 'protocol']) {
      const bad = structuredClone(plan)
      delete bad[field]
      expect(() => deriveKvPlan(bad, manifest, manifestSha256)).toThrow()
    }
    const badImpl = structuredClone(plan)
    badImpl.implementation = []
    expect(() => deriveKvPlan(badImpl, manifest, manifestSha256)).toThrow()
    const wrongSeed = structuredClone(manifest)
    wrongSeed.protocol.seed = SEED + 0.5
    expect(() => deriveKvPlan(plan, wrongSeed, manifestSha256)).toThrow()
  })
})

function totalExpectedRows(derived: KvDerived, names: readonly ResearchSubtaskName[]): number {
  return names.reduce((sum, name) => sum + derived.subtasks[name].expectedRows, 0)
}

describe('scanKvResults — AC-03 pilot and stage1 reuse', () => {
  it('accepts a pilot that only wrote the first layers item: 1 item and 30 rows', () => {
    const f = createFixture()
    const layers = f.derived.subtasks.layers
    const pilotId = f.derived.pilotItem
    writeNaturalSuite(f, 'layers', [pilotId])
    writeMarker(f, 'pilot')

    const scan = scanResult(f)
    const layersScan = scan.subtasks.layers
    expect(layersScan.verifiedIds).toEqual([pilotId])
    expect(layersScan.verifiedItems).toBe(1)
    expect(layersScan.verifiedRows).toBe(30)
    expect(layersScan.missingIds).toEqual(layers.itemIds.filter(id => id !== pilotId))
    expect(layersScan.missingIds).toHaveLength(31)
    // A pilot has not yet produced a full-run summary: absent suites are not failures.
    expect(layersScan.anomalies).toEqual([])
    for (const name of STAGE1_SUITES.filter(name => name !== 'layers')) {
      expect(scan.subtasks[name].verifiedItems).toBe(0)
      expect(scan.subtasks[name].verifiedRows).toBe(0)
      expect(scan.subtasks[name].missingIds).toHaveLength(32)
      expect(scan.subtasks[name].anomalies).toEqual([])
    }
    for (const name of STAGE2_SUITES) {
      expect(scan.subtasks[name].verifiedItems).toBe(0)
      expect(scan.subtasks[name].verifiedRows).toBe(0)
    }
    expect(scan.crossAnomalies).toEqual([])
    expect(scan.run.anomalies).toEqual([])
    expect(scan.consistency.anomalies).toEqual([])
    expect(scan.markers.pilot.present).toBe(true)
    // Old/absent completion markers are never evidence for a stage that has no rows.
    expect(totalRows(scan, [...STAGE1_SUITES, ...STAGE2_SUITES])).toBe(30)
  })

  it('reuses the pilot layers rows: stage1 is exactly 960 layers rows and 1248 rows total', () => {
    const f = createFixture()
    const layers = f.derived.subtasks.layers
    const pilotId = f.derived.pilotItem
    const pilotPath = f.p('layers/by_item/' + pilotId + '.json')
    writeNaturalSuite(f, 'layers', [pilotId])
    const pilotBytes = readFileSync(pilotPath)
    writeMarker(f, 'pilot')
    const afterPilot = scanResult(f)
    expect(afterPilot.subtasks.layers.verifiedRows).toBe(30)

    // Stage 1 adds only the missing 31 layers items, the two other suites, and summaries.
    writeNaturalSuite(f, 'layers', layers.itemIds.filter(id => id !== pilotId))
    writeNaturalSuite(f, 'history')
    writeRetrievalSuite(f, 'recall')
    for (const name of STAGE1_SUITES) writeArtifacts(f, name)
    writeMarker(f, 'stage1')

    // Scanning a JSON-round-tripped derived object mirrors reopening a persisted batch.
    const roundtripped = JSON.parse(JSON.stringify(f.derived)) as KvDerived
    const scan = scanResult(f, roundtripped)
    expect(scan.subtasks.layers.verifiedIds).toEqual(layers.itemIds)
    expect(scan.subtasks.layers.verifiedItems).toBe(32)
    expect(scan.subtasks.layers.verifiedRows).toBe(960)
    expect(scan.subtasks.history.verifiedItems).toBe(32)
    expect(scan.subtasks.history.verifiedRows).toBe(160)
    expect(scan.subtasks.recall.verifiedItems).toBe(32)
    expect(scan.subtasks.recall.verifiedRows).toBe(128)
    expect(totalRows(scan, STAGE1_SUITES)).toBe(1248)
    // Pilot's 30 rows are reused once, not added on top of the 960.
    expect(scan.subtasks.layers.verifiedRows).not.toBe(990)
    expect(readFileSync(pilotPath).equals(pilotBytes)).toBe(true)
    for (const name of STAGE1_SUITES) expect(scan.subtasks[name].anomalies).toEqual([])
    expect(scan.crossAnomalies).toEqual([])
    expect(scan.run.anomalies).toEqual([])
    expect(scan.consistency.anomalies).toEqual([])
    expect(scan.markers.stage1.present).toBe(true)
  })
})

describe('scanKvResults — AC-04 completed batch, idempotence and evidence', () => {
  it('counts 2112 rows after both stages and does not double count on repeated scans or reopening', () => {
    const f = completeFixture()
    const before = snapshotTree(f.runDir)
    const first = scanResult(f)

    expect(first.subtasks.history.verifiedItems).toBe(32)
    expect(first.subtasks.history.verifiedRows).toBe(160)
    expect(first.subtasks.recall.verifiedItems).toBe(32)
    expect(first.subtasks.recall.verifiedRows).toBe(128)
    expect(first.subtasks.layers.verifiedItems).toBe(32)
    expect(first.subtasks.layers.verifiedRows).toBe(960)
    expect(first.subtasks.select.verifiedItems).toBe(32)
    expect(first.subtasks.select.verifiedRows).toBe(288)
    expect(first.subtasks.retrieval.verifiedItems).toBe(32)
    expect(first.subtasks.retrieval.verifiedRows).toBe(576)
    expect(totalRows(first, STAGE1_SUITES)).toBe(1248)
    expect(totalRows(first, STAGE2_SUITES)).toBe(864)
    expect(totalRows(first, RESEARCH_SUBTASKS)).toBe(2112)
    expect(anomaliesOf(first)).toEqual([])

    // Re-scanning is idempotent: same verified ids, same rows, no duplicate anomalies.
    const second = scanResult(f)
    expect(second.subtasks).toEqual(first.subtasks)
    expect(second.crossAnomalies).toEqual(first.crossAnomalies)
    expect(second.run).toEqual(first.run)
    expect(second.consistency).toEqual(first.consistency)
    expect(second.markers).toEqual(first.markers)

    // Re-importing/reopening after serialization is equally idempotent.
    const reopenedDerived = deriveKvPlan(
      JSON.parse(JSON.stringify(f.plan)),
      JSON.parse(JSON.stringify(f.manifest)),
      f.manifestSha256,
    )
    expect(reopenedDerived).toEqual(f.derived)
    const third = scanResult(f, reopenedDerived)
    expect(third.subtasks).toEqual(first.subtasks)
    expect(totalRows(third, RESEARCH_SUBTASKS)).toBe(2112)
    expect(snapshotTree(f.runDir)).toEqual(before)
  })

  it('returns absolute-or-relative evidence paths and hash-bound artifacts without touching source bytes', () => {
    const f = completeFixture()
    const before = snapshotTree(f.runDir)
    const result = scanResult(f)
    expect(snapshotTree(f.runDir)).toEqual(before)

    expect(result.run.present).toBe(true)
    expect(result.run.sha256).toBe(sha256(readFileSync(f.p('run.json'))))
    expect(result.consistency.present).toBe(true)
    expect(result.consistency.sha256).toBe(sha256(readFileSync(f.p('consistency.json'))))
    expect(result.consistency.ok).toBe(true)
    expect(result.run.anomalies).toEqual([])
    expect(result.consistency.anomalies).toEqual([])
    expect(result.crossAnomalies).toEqual([])

    for (const name of RESEARCH_SUBTASKS) {
      const subtask = result.subtasks[name]
      expect(subtask.evidencePaths.length).toBeGreaterThan(0)
      for (const evidence of subtask.evidencePaths) {
        const abs = resolveEvidence(f.runDir, evidence)
        expect(existsSync(abs), 'evidence path does not exist: ' + evidence).toBe(true)
        expect(isInside(f.runDir, abs), 'evidence path escapes run directory: ' + evidence).toBe(true)
      }
      for (const id of subtask.verifiedIds) {
        expect(hasEvidencePath(subtask.evidencePaths, name + '/by_item/' + id + '.json')).toBe(true)
      }
      for (const artifact of subtask.artifacts) {
        if (!artifact.present) continue
        const abs = resolveEvidence(f.runDir, artifact.path)
        expect(existsSync(abs), 'artifact path does not exist: ' + artifact.path).toBe(true)
        expect(artifact.sha256).toBe(sha256(readFileSync(abs)))
        expect(artifact.size).toBe(statSync(abs).size)
      }
      for (const required of REQUIRED_ARTIFACTS[name]) {
        const found = subtask.artifacts.find(artifact => artifactMatches(artifact.path, name, required))
        expect(found, 'missing artifact record ' + name + '/' + required).toBeDefined()
        expect(found!.present).toBe(true)
        expect(found!.sha256).toBe(sha256(readFileSync(f.p(name + '/' + required))))
        expect(found!.size).toBe(statSync(f.p(name + '/' + required)).size)
      }
      expectPreservedAnomalies(subtask.anomalies, f.runDir)
    }
  })

  it('lists every required completed-suite artifact, including recall paired.csv', () => {
    const f = completeFixture()
    const result = scanResult(f)
    for (const name of RESEARCH_SUBTASKS) {
      const paths = result.subtasks[name].artifacts.map(artifact => normalizePath(artifact.path))
      for (const required of REQUIRED_ARTIFACTS[name]) {
        expect(paths.some(path => path === normalizePath(name + '/' + required) || path.endsWith('/' + normalizePath(name + '/' + required)))).toBe(true)
      }
    }
    expect(result.subtasks.recall.artifacts.some(a => a.present && artifactMatches(a.path, 'recall', 'paired.csv'))).toBe(true)
  })

  it('marks a deleted required artifact as absent (recall paired.csv is required)', () => {
    const f = completeFixture()
    unlinkSync(f.p('recall/paired.csv'))
    const result = scanResult(f)
    const artifact = result.subtasks.recall.artifacts.find(a => artifactMatches(a.path, 'recall', 'paired.csv'))
    expect(artifact).toBeDefined()
    expect(artifact!.present).toBe(false)
  })
})


describe('scanKvResults — AC-06 missing / duplicate evidence', () => {
  it('locates a missing item by id without counting it', () => {
    const f = completeFixture()
    const missingId = f.derived.subtasks.history.itemIds[5]!
    unlinkSync(f.p('history/by_item/' + missingId + '.json'))
    const result = scanResult(f)
    const history = result.subtasks.history
    expect(history.verifiedItems).toBe(31)
    expect(history.verifiedRows).toBe(155)
    expect(history.verifiedIds).not.toContain(missingId)
    expect(history.missingIds).toEqual([missingId])
    expect(history.verifiedIds).toHaveLength(31)
    // Other subtasks and totals are unaffected by one missing history item.
    expect(result.subtasks.layers.verifiedRows).toBe(960)
    expect(result.subtasks.recall.verifiedRows).toBe(128)
    expect(result.subtasks.select.verifiedRows).toBe(288)
    expect(result.subtasks.retrieval.verifiedRows).toBe(576)
  })

  it('does not let a duplicate file content cancel a missing item (count stays below 32)', () => {
    const f = completeFixture()
    const suite = 'history'
    const ids = f.derived.subtasks[suite].itemIds
    const missingId = ids[ids.length - 1]!
    const donorId = ids[0]!
    unlinkSync(f.p(suite + '/by_item/' + missingId + '.json'))
    // Copy the donor's exact bytes into the missing file's path: 32 files still exist.
    writeFileSync(f.p(suite + '/by_item/' + missingId + '.json'), readFileSync(f.p(suite + '/by_item/' + donorId + '.json')))
    const result = scanResult(f)
    const history = result.subtasks.history
    const anomalies = [...history.anomalies, ...result.crossAnomalies]
    // Copying the donor's bytes does not fill the missing item: its own rows are
    // absent, so missingIds must still report it, and the cross-file duplicate
    // keys invalidate BOTH participants (verifiedItems stays 30, not 32).
    expect(history.verifiedItems).toBe(30)
    expect(history.verifiedRows).toBe(150)
    expect(history.missingIds).toEqual([missingId])
    expect(history.missingIds).not.toContain(donorId)
    expect(history.verifiedIds).not.toContain(missingId)
    expect(history.verifiedIds).not.toContain(donorId)
    expect(result.crossAnomalies.some(anomaly => anomaly.code === 'duplicate_key')).toBe(true)
    expect(history.anomalies.some(anomaly => anomaly.code === 'invalid_field' && anomaly.itemId === missingId)).toBe(true)
    expect(anomalies.length).toBeGreaterThan(0)
    expect(hasAnomaly(anomalies, /duplicate|重复|invalid|item|key/i)).toBe(true)
    expectPreservedAnomalies(anomalies, f.runDir)
  })

  it('reports duplicate keys across two expected item files without double counting', () => {
    const f = completeFixture()
    const suite = 'history'
    const ids = f.derived.subtasks[suite].itemIds
    const donorId = ids[0]!
    const victimId = ids[1]!
    // Both expected files stay valid JSON and on disk; the second repeats the donor row keys.
    writeRows(f, 'history', victimId, [...readRows(f, 'history', victimId), ...readRows(f, 'history', donorId)])
    const result = scanResult(f)
    const history = result.subtasks.history
    expect(result.crossAnomalies.some(anomaly => anomaly.code === 'duplicate_key')).toBe(true)
    expect(hasAnomaly(history.anomalies, /duplicate/i)).toBe(true)
    expect(history.verifiedIds).not.toContain(donorId)
    expect(history.verifiedIds).not.toContain(victimId)
    expect(history.verifiedItems).toBe(30)
    expect(history.verifiedRows).toBe(150)
    expect(history.verifiedIds).toHaveLength(30)
    expect(history.missingIds).toEqual([])
  })

  it('scopes duplicate detection to one subtask (shared doc ids across subtasks are normal)', () => {
    const f = completeFixture()
    const result = scanResult(f)
    expect(result.crossAnomalies).toEqual([])
    expect(result.subtasks.history.verifiedIds).toEqual(f.derived.subtasks.history.itemIds)
    expect(result.subtasks.layers.verifiedIds).toEqual(f.derived.subtasks.layers.itemIds)
    expect(result.subtasks.select.verifiedIds).toEqual(f.derived.subtasks.select.itemIds)
    expect(result.subtasks.layers.verifiedRows).toBe(960)
  })
})

describe('scanKvResults — AC-06 identity mismatches', () => {
  const mismatches: readonly (readonly [string, JsonRecord])[] = [
    ['model', { model: 'Qwen3-0.6B-Wrong' }],
    ['revision', { revision: 'fedcba9876543210fedcba9876543210fedcba98' }],
    ['dtype', { dtype: 'fp16' }],
    ['split', { split: 'confirm' }],
    ['seed', { seed: SEED + 1 }],
    ['dataset', { dataset: sha256('a different dataset manifest') }],
    ['implementation', {
      implementation: { ...implementationFingerprint(), 'protocol.py': sha256('tampered protocol') },
    }],
  ]

  it.each(mismatches)('flags a wrong run.%s identity against the expected batch identity', (field, patch) => {
    const f = completeFixture()
    const run = f.readJson('run.json') as JsonRecord
    Object.assign(run, patch)
    f.writeJson('run.json', run)
    const result = scanResult(f)
    expect(result.run.present).toBe(true)
    expect(result.run.anomalies.length).toBeGreaterThan(0)
    expect(hasAnomaly(result.run.anomalies, new RegExp(field, 'i'))).toBe(true)
  })

  it('compares the expected identity rather than trusting run.json alone', () => {
    const f = completeFixture()
    const result = scanResult(f, f.derived, { ...f.expected, revision: '0'.repeat(40) })
    expect(result.run.anomalies.length).toBeGreaterThan(0)
    expect(hasAnomaly(result.run.anomalies, /revision/i)).toBe(true)
  })

  it('reports a missing run.json as present:false without inventing an identity', () => {
    const f = completeFixture()
    unlinkSync(f.p('run.json'))
    const result = scanResult(f)
    expect(result.run.present).toBe(false)
    expect(result.run.anomalies).toEqual([])
    expect(result.run.identity).toBeUndefined()
    expect(result.run.sha256).toBeUndefined()
  })
})

describe('scanKvResults — AC-06 non-finite metrics', () => {
  it.each(['full_loss', 'loss', 'delta', 'kl'].map(field => [field] as const))(
    'rejects a non-finite natural metric: %s',
    field => {
      const f = completeFixture()
      const id = f.derived.subtasks.layers.itemIds[3]!
      writeNonFiniteRow(f, 'layers', id, 0, field, field === 'delta' ? '-1e999' : '1e999')
      const path = f.p('layers/by_item/' + id + '.json')
      const bytes = readFileSync(path)
      // Prove the fixture really contains a parsed non-finite number, not a string.
      const parsed = JSON.parse(bytes.toString('utf8')) as JsonRecord[]
      expect(Number.isFinite(parsed[0]![field])).toBe(false)

      const result = scanResult(f)
      const layers = result.subtasks.layers
      const anomalies = [...layers.anomalies, ...result.crossAnomalies]
      expect(layers.verifiedIds).not.toContain(id)
      expect(layers.verifiedItems).toBe(31)
      expect(layers.verifiedRows).toBe(930)
      expect(anomalies.some(anomaly => anomaly.code === 'non_finite_metric' && anomaly.itemId === id && anomaly.row === 0)).toBe(true)
      expect(hasAnomaly(anomalies, /non.?finite|finite|infinit|nan|有限/i)).toBe(true)
      expect(readFileSync(path).equals(bytes)).toBe(true)
      expectPreservedAnomalies(anomalies, f.runDir)
    },
  )

  it.each([['1e999'], ['-1e999']])('rejects %s in a delta as non-finite', token => {
    const f = completeFixture()
    const id = f.derived.subtasks.history.itemIds[4]!
    writeNonFiniteRow(f, 'history', id, 0, 'delta', token)
    const result = scanResult(f)
    expect(result.subtasks.history.verifiedIds).not.toContain(id)
    expect(result.subtasks.history.verifiedItems).toBe(31)
    expect(result.subtasks.history.verifiedRows).toBe(155)
    expect(result.subtasks.history.anomalies.some(anomaly => anomaly.code === 'non_finite_metric' && anomaly.itemId === id && anomaly.row === 0)).toBe(true)
  })

  it('rejects a non-finite retrieval margin', () => {
    const f = completeFixture()
    const id = f.derived.subtasks.recall.itemIds[0]!
    writeNonFiniteRow(f, 'recall', id, 0, 'margin', '1e999')
    const result = scanResult(f)
    const recall = result.subtasks.recall
    expect(recall.verifiedIds).not.toContain(id)
    expect(recall.verifiedItems).toBe(31)
    expect(recall.verifiedRows).toBe(124)
    expect(hasAnomaly([...recall.anomalies, ...result.crossAnomalies], /margin|non.?finite|finite|infinit/i)).toBe(true)
  })

  it.each(['NaN', 'Infinity', '-Infinity'])('locates a bare Python-style %s token as a non-finite metric', token => {
    const f = completeFixture()
    const id = f.derived.subtasks.layers.itemIds[5]!
    const rows = naturalRows(id, f.derived.subtasks.layers.conditions)
    rows[0] = { ...rows[0]!, loss: RAW_NONFINITE }
    const raw = (JSON.stringify(rows, null, 2) + '\n').replace('"' + RAW_NONFINITE + '"', token)
    f.writeText('layers/by_item/' + id + '.json', raw)
    expect(() => JSON.parse(raw)).toThrow()
    const result = scanResult(f)
    const layers = result.subtasks.layers
    expect(layers.verifiedIds).not.toContain(id)
    expect(layers.verifiedItems).toBe(31)
    expect(layers.verifiedRows).toBe(930)
    const hit = layers.anomalies.find(anomaly => anomaly.code === 'non_finite_metric')
    expect(hit).toBeDefined()
    expect(hit!.row).toBe(0)
    expect(hit!.itemId).toBe(id)
  })
})

describe('scanKvResults — AC-06 wrong n / corrupt files', () => {
  it.each([126, 128])('rejects a natural row with n=%i (the protocol requires 127)', n => {
    const f = completeFixture()
    const id = f.derived.subtasks.history.itemIds[6]!
    const rows = readRows(f, 'history', id)
    rows[0] = { ...rows[0]!, n }
    writeRows(f, 'history', id, rows)
    const result = scanResult(f)
    const history = result.subtasks.history
    expect(history.verifiedIds).not.toContain(id)
    expect(history.verifiedItems).toBe(31)
    expect(history.verifiedRows).toBe(155)
    expect(hasAnomaly([...history.anomalies, ...result.crossAnomalies], /\bn\b|wrong.?n|n.{0,8}127|127.{0,8}n/i)).toBe(true)
  })

  it.each([
    ['malformed JSON text', '{ "doc": "zh-01", "condition": '],
    ['a JSON object instead of a row array', '{"rows": []}'],
  ])('flags a corrupt by_item file: %s', (_label, raw) => {
    const f = completeFixture()
    const id = f.derived.subtasks.layers.itemIds[4]!
    const path = f.writeText('layers/by_item/' + id + '.json', raw)
    const bytes = readFileSync(path)
    const result = scanResult(f)
    const layers = result.subtasks.layers
    const anomalies = [...layers.anomalies, ...result.crossAnomalies]
    expect(layers.verifiedIds).not.toContain(id)
    expect(layers.verifiedItems).toBe(31)
    expect(layers.verifiedRows).toBe(930)
    expect(anomalies.length).toBeGreaterThan(0)
    expect(hasAnomaly(anomalies, /corrupt|json|parse|array|invalid|malformed/i)).toBe(true)
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path).equals(bytes)).toBe(true)
    expectPreservedAnomalies(anomalies, f.runDir)
  })
})

describe('scanKvResults — AC-06 stale markers and temporary files', () => {
  it('does not let an old last-stage1 marker (plus old summaries) prove this run', () => {
    const f = createFixture()
    writeAllArtifacts(f)
    writeMarker(f, 'stage1', {
      time_utc: '2020-01-01T00:00:00.000Z',
      attemptId: 'old-attempt',
      status: 'complete',
      finishedAt: '2020-01-01T00:00:00.000Z',
      exitCode: 0,
      itemCount: 96,
      rowCount: 1248,
    })
    const result = scanResult(f)
    expect(result.markers.stage1.present).toBe(true)
    expect(totalRows(result, STAGE1_SUITES)).toBe(0)
    for (const name of STAGE1_SUITES) {
      expect(result.subtasks[name].verifiedItems).toBe(0)
      expect(result.subtasks[name].verifiedRows).toBe(0)
      expect(result.subtasks[name].verifiedIds).toEqual([])
      expect(result.subtasks[name].missingIds).toEqual(itemIdsOf(name))
    }
  })

  it('ignores protocol temporary files (.json.<pid>.tmp and artifact .tmp siblings)', () => {
    const f = completeFixture()
    const baseline = scanResult(f)
    const id = f.derived.subtasks.layers.itemIds[4]!
    const conditions = f.derived.subtasks.layers.conditions
    f.writeText('layers/by_item/' + id + '.json.4242.tmp', JSON.stringify(naturalRows(id, conditions)))
    f.writeText('layers/by_item/ghost.json.4242.tmp', JSON.stringify(naturalRows('ghost', conditions)))
    f.writeText('layers/by_item/zh-99.json.tmp', 'not json at all')
    f.writeText('layers/raw.csv.4242.tmp', 'junk,csv\n')
    f.writeText('run.json.4242.tmp', '{broken json')
    f.writeText('consistency.json.4242.tmp', '{broken json')
    const after = scanResult(f)
    expect(after).toEqual(baseline)
    for (const name of RESEARCH_SUBTASKS) {
      for (const evidence of after.subtasks[name].evidencePaths) {
        expect(normalizePath(evidence).endsWith('.tmp')).toBe(false)
      }
    }
  })

  it('does not let a temporary file fill a missing expected item', () => {
    const f = completeFixture()
    const id = f.derived.subtasks.layers.itemIds[5]!
    unlinkSync(f.p('layers/by_item/' + id + '.json'))
    f.writeText(
      'layers/by_item/' + id + '.json.4242.tmp',
      JSON.stringify(naturalRows(id, f.derived.subtasks.layers.conditions)),
    )
    const result = scanResult(f)
    const layers = result.subtasks.layers
    expect(layers.verifiedIds).not.toContain(id)
    expect(layers.missingIds).toContain(id)
    expect(layers.verifiedItems).toBe(31)
    expect(layers.verifiedRows).toBe(930)
    expect(anomaliesOf(result)).toEqual([])
  })
})

describe('scanKvResults — AC-06 negative delta and retrieval boundaries', () => {
  it('keeps a negative delta legal instead of treating it as an anomaly', () => {
    const f = completeFixture()
    const id = f.derived.subtasks.layers.itemIds[0]!
    const rows = readRows(f, 'layers', id)
    expect(rows.some(row => typeof row.delta === 'number' && row.delta < 0)).toBe(true)
    const baseline = scanResult(f)
    expect(baseline.subtasks.layers.anomalies).toEqual([])
    expect(baseline.subtasks.layers.verifiedRows).toBe(960)

    const negative = rows.find(row => row.delta < 0)!
    negative.delta = -0.25
    negative.loss = negative.full_loss + negative.delta
    writeRows(f, 'layers', id, rows)
    const after = scanResult(f)
    expect(after.subtasks.layers.anomalies).toEqual([])
    expect(after.subtasks.layers.verifiedItems).toBe(32)
    expect(after.subtasks.layers.verifiedRows).toBe(960)
  })

  it('accepts correct=0.5 on a zero-margin tie, boolean clue_visible and both variants 0 and 1', () => {
    const f = completeFixture()
    const sub = f.derived.subtasks.retrieval
    const rows = readRows(f, 'retrieval', sub.itemIds[0]!)
    expect(rows.some(row => row.margin === 0 && row.correct === 0.5)).toBe(true)
    expect(rows.some(row => row.clue_visible === false)).toBe(true)
    expect(rows.some(row => row.clue_visible === true)).toBe(true)
    expect(new Set(rows.map(row => row.variant))).toEqual(new Set([0, 1]))
    const result = scanResult(f)
    expect(result.subtasks.retrieval.verifiedItems).toBe(32)
    expect(result.subtasks.retrieval.verifiedRows).toBe(576)
    expect(result.subtasks.retrieval.anomalies).toEqual([])
    expect(result.subtasks.recall.verifiedRows).toBe(128)
    expect(result.subtasks.recall.anomalies).toEqual([])
  })

  const invalidCorrect: readonly (readonly [string, number | string | null])[] = [
    ['negative', -0.5],
    ['not a half step', 0.25],
    ['above one', 2],
    ['a numeric string', '1'],
    ['null', null],
  ]

  it.each(invalidCorrect)('rejects correct outside the {0, 0.5, 1} domain: %s', (_label, value) => {
    const f = completeFixture()
    const id = f.derived.subtasks.recall.itemIds[0]!
    const rows = readRows(f, 'recall', id)
    rows[0] = { ...rows[0]!, correct: value }
    writeRows(f, 'recall', id, rows)
    const result = scanResult(f)
    const recall = result.subtasks.recall
    expect(recall.verifiedIds).not.toContain(id)
    expect(recall.verifiedItems).toBe(31)
    expect(recall.verifiedRows).toBe(124)
    expect(recall.anomalies.some(anomaly => anomaly.code === 'invalid_correct')).toBe(true)
    expect(hasAnomaly([...recall.anomalies, ...result.crossAnomalies], /correct/i)).toBe(true)
  })

  it.each([['0', 0], ['1', 1], ['0.25', 0.25], ['0.999', 0.999]])(
    'accepts a finite numeric clue_visible in [0, 1] (%s)',
    (_label, value) => {
      const f = completeFixture()
      const id = f.derived.subtasks.recall.itemIds[1]!
      const rows = readRows(f, 'recall', id)
      rows[0] = { ...rows[0]!, clue_visible: value }
      writeRows(f, 'recall', id, rows)
      const result = scanResult(f)
      expect(result.subtasks.recall.verifiedIds).toContain(id)
      expect(result.subtasks.recall.verifiedItems).toBe(32)
      expect(result.subtasks.recall.verifiedRows).toBe(128)
      expect(result.subtasks.recall.anomalies).toEqual([])
    },
  )

  const invalidClue: readonly (readonly [string, unknown])[] = [
    ['negative', -0.01],
    ['above one', 1.01],
    ['string true', 'true'],
    ['numeric string', '0.5'],
    ['null', null],
  ]

  it.each(invalidClue)('rejects clue_visible outside boolean or finite [0, 1] (%s)', (_label, value) => {
    const f = completeFixture()
    const id = f.derived.subtasks.recall.itemIds[1]!
    const rows = readRows(f, 'recall', id)
    rows[0] = { ...rows[0]!, clue_visible: value }
    writeRows(f, 'recall', id, rows)
    const result = scanResult(f)
    const recall = result.subtasks.recall
    expect(recall.verifiedIds).not.toContain(id)
    expect(recall.verifiedItems).toBe(31)
    expect(recall.verifiedRows).toBe(124)
    expect(hasAnomaly([...recall.anomalies, ...result.crossAnomalies], /clue/i)).toBe(true)
  })

  it.each([['2', 2], ['-1', -1], ['0.5', 0.5], ['string', '0']])(
    'rejects a retrieval variant outside the two-value boundary (%s)',
    (_label, variant) => {
      const f = completeFixture()
      const id = f.derived.subtasks.retrieval.itemIds[0]!
      const rows = readRows(f, 'retrieval', id)
      rows[0] = { ...rows[0]!, variant: variant as any }
      writeRows(f, 'retrieval', id, rows)
      const result = scanResult(f)
      const retrieval = result.subtasks.retrieval
      expect(retrieval.verifiedIds).not.toContain(id)
      expect(hasAnomaly([...retrieval.anomalies, ...result.crossAnomalies], /variant/i)).toBe(true)
    },
  )

  it('rejects a duplicated variant that leaves the counterpart variant missing', () => {
    const f = completeFixture()
    const id = f.derived.subtasks.retrieval.itemIds[2]!
    const rows = readRows(f, 'retrieval', id)
    rows[0] = { ...rows[0]!, variant: 0 }
    // Force a second variant-0 row for this condition instead of a variant-1 row.
    const second = rows.findIndex(row => row.condition === rows[0]!.condition && row.variant === 1)
    rows[second] = { ...rows[second]!, variant: 0 }
    writeRows(f, 'retrieval', id, rows)
    const result = scanResult(f)
    const retrieval = result.subtasks.retrieval
    const anomalies = [...retrieval.anomalies, ...result.crossAnomalies]
    expect(retrieval.verifiedIds).not.toContain(id)
    expect(anomalies.length).toBeGreaterThan(0)
    expect(hasAnomaly(anomalies, /variant|duplicate|missing/i)).toBe(true)
  })

  it('rejects a retrieval row whose pair key and condition are not in the derived plan', () => {
    for (const patch of [{ pair: fPairPlaceholder() }, { condition: 'NOT_A_CONDITION' }]) {
      const f = completeFixture()
      const id = f.derived.subtasks.recall.itemIds[0]!
      const rows = readRows(f, 'recall', id)
      rows[0] = { ...rows[0]!, ...patch }
      writeRows(f, 'recall', id, rows)
      const result = scanResult(f)
      const recall = result.subtasks.recall
      expect(recall.verifiedIds).not.toContain(id)
      expect(hasAnomaly([...recall.anomalies, ...result.crossAnomalies], /pair|condition/i)).toBe(true)
    }
  })
})

function fPairPlaceholder(): string {
  return 'en-99-d64'
}

describe('scanKvResults — unknown extra fields are tolerated', () => {
  it('accepts existing real-world extra row fields beside the required minimal fields', () => {
    const f = completeFixture()
    const id = f.derived.subtasks.layers.itemIds[0]!
    const rows = readRows(f, 'layers', id)
    rows[0] = {
      ...rows[0]!,
      domain: 'zh',
      keep: 512,
      layer: 1,
      max_logp_diff: 0,
      future_metric: { nested: [1, 2, 3] },
    }
    writeRows(f, 'layers', id, rows)
    const rid = f.derived.subtasks.retrieval.itemIds[0]!
    const rrows = readRows(f, 'retrieval', rid)
    rrows[0] = { ...rrows[0]!, domain: 'en', distance_name: 'probe', keep: 512 }
    writeRows(f, 'retrieval', rid, rrows)
    const result = scanResult(f)
    expect(result.subtasks.layers.anomalies).toEqual([])
    expect(result.subtasks.layers.verifiedRows).toBe(960)
    expect(result.subtasks.retrieval.anomalies).toEqual([])
    expect(result.subtasks.retrieval.verifiedRows).toBe(576)
    expect(result.crossAnomalies).toEqual([])
  })
})
