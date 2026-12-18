/**
 * Adapter-layer acceptance tests for the Part 3.5 (KV Cache layer sensitivity)
 * adapter. Every mutation happens on a copy under the OS temporary directory;
 * the real research source directory is only read, never written.
 */
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { derivePart35Plan, scanPart35Results } from '../src/host/research-part35-adapter.ts'
import type { P35Derived, P35Identity, P35Scan } from '../src/host/research-part35-adapter.ts'

const SOURCE_ROOT = 'D:\\基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究'
const PLAN_PATH = join(SOURCE_ROOT, 'results', 'part35c-v1-cpu', 'plan.json')
const MANIFEST_PATH = join(SOURCE_ROOT, 'data', 'part35b-v1', 'manifest.json')
const FROZEN_PATH = join(SOURCE_ROOT, 'results', 'Qwen3-0.6B-Base', 'bf16', 'part3.5-v1', 'calibration', 'frozen.json')
const TEST_PATH = join(SOURCE_ROOT, 'results', 'Qwen3-0.6B-Base', 'bf16', 'part3.5-v1', 'test')
const sourceReady = existsSync(PLAN_PATH) && existsSync(MANIFEST_PATH) && existsSync(FROZEN_PATH) && existsSync(TEST_PATH)

const NATURAL_CONDITIONS = ['A', 'C', 'U', 'S35', 'S26', 'S17', 'S08', 'R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08', 'D26']
const RETRIEVAL_CONDITIONS = ['A', 'C', 'U', 'S35', 'S26', 'S17', 'S08', 'D26']

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

type Json = Record<string, any>

function readJson(path: string): Json {
  return JSON.parse(readFileSync(path, 'utf8')) as Json
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

interface Fixture {
  root: string
  planPath: string
  manifestPath: string
  frozenPath: string
  runDir: string
  planSha256: string
  manifestSha256: string
  frozenSha256: string
  derived: P35Derived
  identity: P35Identity
}

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'dsh-p35-adapter-'))
  tempRoots.push(root)
  const planPath = join(root, 'plan.json')
  const manifestPath = join(root, 'manifest.json')
  const frozenPath = join(root, 'frozen.json')
  const runDir = join(root, 'test')
  cpSync(PLAN_PATH, planPath)
  cpSync(MANIFEST_PATH, manifestPath)
  cpSync(FROZEN_PATH, frozenPath)
  cpSync(TEST_PATH, runDir, { recursive: true })

  const plan = readJson(planPath)
  const manifest = readJson(manifestPath)
  const frozen = readJson(frozenPath)
  const run = readJson(join(runDir, 'run.json'))
  const planSha256 = sha256(readFileSync(planPath))
  const manifestSha256 = sha256(readFileSync(manifestPath))
  const frozenSha256 = sha256(readFileSync(frozenPath))
  const derived = derivePart35Plan(plan, manifest, frozen, {
    planSha256, manifestSha256, frozenSha256, schemeSha256: plan.scheme as string,
  })
  const identity: P35Identity = {
    model: plan.model as string,
    revision: run.revision as string,
    dtype: run.dtype as string,
    attention: run.attention as string,
    seed: run.seed as number,
    dataSha256: manifestSha256,
    planSha256,
    frozenSha256,
    schemeSha256: plan.scheme as string,
    weightsSha256: run.weights_sha256 as string,
    implementation: plan.scripts as Record<string, string>,
  }
  return { root, planPath, manifestPath, frozenPath, runDir, planSha256, manifestSha256, frozenSha256, derived, identity }
}

function scan(f: Fixture): P35Scan {
  return scanPart35Results(f.runDir, f.derived, f.identity)
}

function itemPath(f: Fixture, name: 'natural' | 'retrieval', id: string): string {
  return name === 'natural' ? join(f.runDir, 'by_item', id + '.json') : join(f.runDir, 'retrieval', 'by_item', id + '.json')
}

function readItem(f: Fixture, name: 'natural' | 'retrieval', id: string): Json[] {
  return JSON.parse(readFileSync(itemPath(f, name, id), 'utf8')) as Json[]
}

function writeItem(f: Fixture, name: 'natural' | 'retrieval', id: string, rows: unknown): void {
  writeJson(itemPath(f, name, id), rows)
}

function readRun(f: Fixture): Json {
  return readJson(join(f.runDir, 'run.json'))
}

function writeRun(f: Fixture, run: Json): void {
  writeJson(join(f.runDir, 'run.json'), run)
}

function readCompleted(f: Fixture): Record<string, string> {
  return readJson(join(f.runDir, 'completed.json')) as Record<string, string>
}

function writeCompleted(f: Fixture, completed: Record<string, string>): void {
  writeJson(join(f.runDir, 'completed.json'), completed)
}

/** Recompute every completed.json digest after a deliberate item mutation. */
function refreshCompleted(f: Fixture): void {
  const completed = readCompleted(f)
  for (const key of Object.keys(completed)) {
    completed[key] = sha256(readFileSync(join(f.runDir, key)))
  }
  writeCompleted(f, completed)
}

function codes(anomalies: readonly { code: string }[]): string[] {
  return anomalies.map(anomaly => anomaly.code)
}

function hasCode(anomalies: readonly { code: string }[], code: string): boolean {
  return anomalies.some(anomaly => anomaly.code === code)
}

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (current: string, rel: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : rel + '/' + entry.name
      const abs = join(current, entry.name)
      if (entry.isDirectory()) walk(abs, childRel)
      else out[childRel] = sha256(readFileSync(abs))
    }
  }
  walk(dir, '')
  return out
}

function withRowField(f: Fixture, name: 'natural' | 'retrieval', id: string, rowIndex: number, patch: Json): void {
  const rows = readItem(f, name, id)
  const row = rows[rowIndex]
  if (row === undefined) throw new Error('missing fixture row ' + String(rowIndex))
  rows[rowIndex] = { ...row, ...patch }
  writeItem(f, name, id, rows)
}

function withRawToken(f: Fixture, name: 'natural' | 'retrieval', id: string, rowIndex: number, field: string, token: string): void {
  const rows = readItem(f, name, id)
  const row = rows[rowIndex]
  if (row === undefined) throw new Error('missing fixture row ' + String(rowIndex))
  rows[rowIndex] = { ...row, [field]: '__RAW_TOKEN__' }
  const text = JSON.stringify(rows, null, 2) + '\n'
  const raw = text.replace('"__RAW_TOKEN__"', token)
  if (raw === text) throw new Error('raw token replacement failed')
  writeFileSync(itemPath(f, name, id), raw, 'utf8')
}

describe.skipIf(!sourceReady)('derivePart35Plan — frozen Part 3.5 plan derivation', () => {
  it('derives 32+32 items, 16 conditions each, 512+512 rows and 64 completed files', () => {
    const f = makeFixture()
    const derived = f.derived

    expect(derived.schemaVersion).toBe(1)
    expect(derived.conditionsNatural).toEqual(NATURAL_CONDITIONS)
    expect(derived.conditionsRetrieval).toEqual(RETRIEVAL_CONDITIONS)

    const natural = derived.subtasks.natural
    const retrieval = derived.subtasks.retrieval
    expect(natural.name).toBe('natural')
    expect(retrieval.name).toBe('retrieval')
    expect(natural.itemIds).toHaveLength(32)
    expect(retrieval.itemIds).toHaveLength(32)
    expect(natural.conditions).toEqual(NATURAL_CONDITIONS)
    expect(retrieval.conditions).toEqual(RETRIEVAL_CONDITIONS)
    expect(natural.variants).toBe(1)
    expect(retrieval.variants).toBe(2)
    expect(natural.rowsPerItem).toBe(16)
    expect(retrieval.rowsPerItem).toBe(16)
    expect(natural.expectedRows).toBe(512)
    expect(retrieval.expectedRows).toBe(512)
    expect(derived.totalItems).toBe(64)
    expect(derived.totalRows).toBe(1024)
    expect(derived.expectedCompletedFiles).toBe(64)

    expect(natural.itemIds).toContain('p35-zh-01')
    expect(natural.itemIds).toContain('p35-code-08')
    expect(retrieval.itemIds).toContain('p35-en-01-d64')
    expect(retrieval.itemIds).toContain('p35-en-08-d2560')
    expect(new Set(natural.itemIds).size).toBe(32)
    expect(new Set(retrieval.itemIds).size).toBe(32)
  })

  it('rejects a wrong version, wrong data/frozen/scheme hash with the invalid_part35_plan prefix', () => {
    const f = makeFixture()
    const plan = readJson(f.planPath)
    const manifest = readJson(f.manifestPath)
    const frozen = readJson(f.frozenPath)
    const opts = {
      planSha256: f.planSha256, manifestSha256: f.manifestSha256, frozenSha256: f.frozenSha256, schemeSha256: plan.scheme as string,
    }

    expect(() => derivePart35Plan({ ...plan, version: 'part3.4-v1' }, manifest, frozen, opts)).toThrow(/^invalid_part35_plan:/)
    expect(() => derivePart35Plan(plan, manifest, frozen, { ...opts, manifestSha256: '0'.repeat(64) })).toThrow(/^invalid_part35_plan:/)
    expect(() => derivePart35Plan(plan, manifest, { ...frozen, plan_sha256: '0'.repeat(64) }, opts)).toThrow(/^invalid_part35_plan:/)
    expect(() => derivePart35Plan(plan, manifest, frozen, { ...opts, schemeSha256: '0'.repeat(64) })).toThrow(/^invalid_part35_plan:/)
    expect(() => derivePart35Plan(null, manifest, frozen, opts)).toThrow(/^invalid_part35_plan:/)
  })
})

describe.skipIf(!sourceReady)('scanPart35Results — real copied run', () => {
  it('verifies all 64 items and 512+512 rows and reports analysis ok', () => {
    const f = makeFixture()
    const before = snapshotTree(f.runDir)
    const result = scan(f)
    expect(snapshotTree(f.runDir)).toEqual(before)

    expect(result.subtasks.natural.verifiedItems).toBe(32)
    expect(result.subtasks.natural.verifiedRows).toBe(512)
    expect(result.subtasks.retrieval.verifiedItems).toBe(32)
    expect(result.subtasks.retrieval.verifiedRows).toBe(512)
    expect(result.subtasks.natural.verifiedIds).toHaveLength(32)
    expect(result.subtasks.retrieval.verifiedIds).toHaveLength(32)
    expect(result.subtasks.natural.missingIds).toEqual([])
    expect(result.subtasks.retrieval.missingIds).toEqual([])
    expect(result.subtasks.natural.anomalies).toEqual([])
    expect(result.subtasks.retrieval.anomalies).toEqual([])
    expect(result.subtasks.natural.evidencePaths).toHaveLength(32)
    expect(result.subtasks.retrieval.evidencePaths).toHaveLength(32)
    expect(result.subtasks.natural.lastProgressAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    for (const path of [...result.subtasks.natural.evidencePaths, ...result.subtasks.retrieval.evidencePaths]) {
      expect(existsSync(path)).toBe(true)
    }

    expect(result.completed.present).toBe(true)
    expect(result.completed.entries).toBe(64)
    expect(result.completed.anomalies).toEqual([])

    expect(result.analysis.present).toBe(true)
    expect(result.analysis.ok).toBe(true)
    expect(result.analysis.primary).toEqual({
      claim: 'S35 beats Rmean and S26 beats S35',
      passed: true,
      verdict: 'joint directional support',
    })
    expect(result.analysis.comparisons?.S35_minus_Rmean?.mean).toBeCloseTo(-0.004424645206120955, 12)
    expect(result.analysis.comparisons?.S26_minus_S35).toBeDefined()
    expect(result.analysis.comparisons?.D26_minus_S26).toBeDefined()
    expect(result.analysis.comparisons?.S35_minus_U).toBeDefined()
    expect(Object.keys(result.analysis.tableSha256 ?? {}).sort()).toEqual(['natural.csv', 'random.csv', 'retrieval.csv'])
    expect(result.analysis.anomalies).toEqual([])

    expect(result.consistency.present).toBe(true)
    expect(result.consistency.ok).toBe(true)
    expect(result.consistency.anomalies).toEqual([])

    expect(result.run.present).toBe(true)
    expect(result.run.anomalies).toEqual([])
    expect(result.run.identity?.model).toBe('Qwen3-0.6B-Base')
    expect(result.run.identity?.attention).toBe('sdpa')
    expect(result.run.identity?.seed).toBe(20261216)

    expect(result.device.present).toBe(true)
    expect(result.device.gpu).toBe('NVIDIA GeForce RTX 3050 Ti Laptop GPU')
    expect(result.device.cuda).toBe('13.0')
    expect(result.marker.present).toBe(true)
    expect(result.marker.action).toBe('test')
    expect(result.marker.timeUtc).toBe('2026-12-17T14:58:55.348749+00:00')
    expect(result.marker.peakAllocated).toBe(2045017600)
    expect(result.marker.peakReserved).toBe(2172649472)
    expect(result.anomalies).toEqual([])
  })

  it('reports a missing item through missingIds without a subtask anomaly', () => {
    const f = makeFixture()
    const id = f.derived.subtasks.natural.itemIds[0]!
    rmSync(itemPath(f, 'natural', id))
    const result = scan(f)
    expect(result.subtasks.natural.missingIds).toEqual([id])
    expect(result.subtasks.natural.verifiedItems).toBe(31)
    expect(result.subtasks.natural.verifiedRows).toBe(31 * 16)
    expect(result.subtasks.natural.anomalies).toEqual([])
    expect(hasCode(result.completed.anomalies, 'completed_missing')).toBe(true)
  })

  it('reports duplicate_key and the missing condition together (duplicates do not mask omissions)', () => {
    const f = makeFixture()
    const id = f.derived.subtasks.natural.itemIds[0]!
    const rows = readItem(f, 'natural', id)
    rows[15] = { ...rows[0]! }
    writeItem(f, 'natural', id, rows)
    const result = scan(f)
    expect(hasCode(result.subtasks.natural.anomalies, 'duplicate_key')).toBe(true)
    expect(hasCode(result.subtasks.natural.anomalies, 'missing_condition')).toBe(true)
    expect(result.subtasks.natural.verifiedItems).toBe(31)
    expect(result.subtasks.natural.verifiedIds).not.toContain(id)
  })

  it('reports wrong revision and wrong data hash separately', () => {
    const f = makeFixture()
    const run = readRun(f)
    run.revision = 'f'.repeat(40)
    writeRun(f, run)
    let result = scan(f)
    expect(hasCode(result.run.anomalies, 'identity_mismatch')).toBe(true)
    expect(result.run.identity?.revision).toBe('f'.repeat(40))
    expect(result.analysis.ok).toBe(false)

    const g = makeFixture()
    const run2 = readRun(g)
    run2.data = 'a'.repeat(64)
    writeRun(g, run2)
    result = scan(g)
    expect(hasCode(result.run.anomalies, 'data_mismatch')).toBe(true)
    expect(result.run.identity?.data).toBe('a'.repeat(64))
  })

  it('flags a 1e999 metric as non_finite_metric', () => {
    const f = makeFixture()
    const id = f.derived.subtasks.natural.itemIds[0]!
    withRawToken(f, 'natural', id, 0, 'delta', '1e999')
    const result = scan(f)
    expect(hasCode(result.subtasks.natural.anomalies, 'non_finite_metric')).toBe(true)
    expect(result.subtasks.natural.verifiedIds).not.toContain(id)
    expect(result.subtasks.natural.verifiedItems).toBe(31)
  })

  it('flags a wrong row count', () => {
    const f = makeFixture()
    const id = f.derived.subtasks.natural.itemIds[0]!
    const rows = readItem(f, 'natural', id)
    rows.pop()
    writeItem(f, 'natural', id, rows)
    const result = scan(f)
    expect(hasCode(result.subtasks.natural.anomalies, 'wrong_row_count')).toBe(true)
    expect(result.subtasks.natural.verifiedItems).toBe(31)
  })

  it('flags a corrupt item file', () => {
    const f = makeFixture()
    const id = f.derived.subtasks.retrieval.itemIds[0]!
    writeFileSync(itemPath(f, 'retrieval', id), '{ not valid json', 'utf8')
    const result = scan(f)
    expect(hasCode(result.subtasks.retrieval.anomalies, 'corrupt_file')).toBe(true)
    expect(result.subtasks.retrieval.verifiedItems).toBe(31)
  })

  it('flags a stale completed digest as completed_mismatch and drops the item from verifiedIds', () => {
    const f = makeFixture()
    const completed = readCompleted(f)
    const key = 'by_item/p35-zh-01.json'
    completed[key] = '0'.repeat(64)
    writeCompleted(f, completed)
    const result = scan(f)
    expect(hasCode(result.completed.anomalies, 'completed_mismatch')).toBe(true)
    expect(result.subtasks.natural.verifiedIds).not.toContain('p35-zh-01')
    expect(result.subtasks.natural.verifiedItems).toBe(31)
  })

  it('flags an analysis table sha mismatch', () => {
    const f = makeFixture()
    writeFileSync(join(f.runDir, 'natural.csv'), readFileSync(join(f.runDir, 'natural.csv'), 'utf8') + '\n# tampered\n', 'utf8')
    const result = scan(f)
    expect(result.analysis.ok).toBe(false)
    expect(hasCode(result.analysis.anomalies, 'analysis_table_sha_mismatch')).toBe(true)
  })

  it('ignores temporary files in by_item directories', () => {
    const f = makeFixture()
    writeFileSync(join(f.runDir, 'by_item', 'p35-zh-01.json.tmp'), '{}', 'utf8')
    writeFileSync(join(f.runDir, 'by_item', 'scratch.partial'), '{}', 'utf8')
    mkdirSync(join(f.runDir, 'by_item', 'tmp'), { recursive: true })
    const result = scan(f)
    expect(result.subtasks.natural.verifiedItems).toBe(32)
    expect(result.subtasks.natural.anomalies).toEqual([])
    expect(result.anomalies).toEqual([])
  })

  it('accepts a negative delta as a legal measurement', () => {
    const f = makeFixture()
    const id = f.derived.subtasks.natural.itemIds[0]!
    const rows = readItem(f, 'natural', id)
    rows[0] = { ...rows[0]!, delta: -0.25, loss: rows[0]!.full_loss - 0.25 }
    writeItem(f, 'natural', id, rows)
    refreshCompleted(f)
    const result = scan(f)
    expect(result.subtasks.natural.anomalies).toEqual([])
    expect(result.subtasks.natural.verifiedIds).toContain(id)
    expect(result.subtasks.natural.verifiedItems).toBe(32)
  })

  it('accepts correct=0.5 and clue_visible as a number or a boolean', () => {
    const f = makeFixture()
    const id = f.derived.subtasks.retrieval.itemIds[0]!
    const rows = readItem(f, 'retrieval', id)
    rows[0] = { ...rows[0]!, correct: 0.5 }
    rows[1] = { ...rows[1]!, clue_visible: true }
    rows[2] = { ...rows[2]!, clue_visible: 0.5 }
    writeItem(f, 'retrieval', id, rows)
    refreshCompleted(f)
    const result = scan(f)
    expect(result.subtasks.retrieval.anomalies).toEqual([])
    expect(result.subtasks.retrieval.verifiedIds).toContain(id)
    expect(result.subtasks.retrieval.verifiedItems).toBe(32)
  })

  it('validates n, identity, variant, distance, correct and clue_visible bounds', () => {
    const f = makeFixture()
    const naturalId = f.derived.subtasks.natural.itemIds[0]!
    withRowField(f, 'natural', naturalId, 0, { n: 126 })
    let result = scan(f)
    expect(hasCode(result.subtasks.natural.anomalies, 'wrong_n')).toBe(true)

    const g = makeFixture()
    const naturalId2 = g.derived.subtasks.natural.itemIds[0]!
    withRowField(g, 'natural', naturalId2, 0, { doc: 'p35-zh-99' })
    result = scan(g)
    expect(hasCode(result.subtasks.natural.anomalies, 'wrong_identity')).toBe(true)

    const h = makeFixture()
    const retrievalId = h.derived.subtasks.retrieval.itemIds[0]!
    withRowField(h, 'retrieval', retrievalId, 0, { variant: 2 })
    withRowField(h, 'retrieval', retrievalId, 1, { distance: 999 })
    withRowField(h, 'retrieval', retrievalId, 2, { correct: 0.7 })
    withRowField(h, 'retrieval', retrievalId, 3, { clue_visible: 1.5 })
    result = scan(h)
    expect(hasCode(result.subtasks.retrieval.anomalies, 'invalid_field')).toBe(true)
    expect(codes(result.subtasks.retrieval.anomalies).filter(code => code === 'invalid_field').length).toBeGreaterThanOrEqual(4)
  })
})
