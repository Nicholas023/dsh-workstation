/**
 * Read-only KV Cache adapter. Pure validation and evidence scanning: this
 * module never writes, renames or deletes anything under runDir.
 *
 * Stable anomaly codes (all anomalies have preserved: true):
 *   invalid_plan          deriveKvPlan throws Error("invalid_plan: ...").
 *   identity_mismatch     run.json model/revision/dtype/split/seed differs.
 *   dataset_mismatch      run.json dataset differs from expected.datasetSha256.
 *   implementation_mismatch  run.json implementation fingerprint differs.
 *   wrong_n               natural row n is not the number 127.
 *   non_finite_metric     non-finite numeric metric (also bare Python NaN/Infinity).
 *   invalid_correct       retrieval correct is not one of 0, 0.5, 1.
 *   invalid_field         missing/wrong-typed field, wrong doc/pair, bad variant, bad clue_visible
 *                         (clue_visible accepts boolean or a finite number in [0, 1]).
 *   duplicate_key         duplicate natural doc+condition or retrieval pair+variant+condition.
 *   missing_condition     a condition from the suite has no exact natural row.
 *   extra_condition       row condition is not in the suite for that subtask.
 *   incomplete_item       retrieval lacks an expected condition x variant key, or item row count differs.
 *   corrupt_file          unparseable JSON, non-array by_item payload, non-object root, unreadable file.
 *   consistency_failed    consistency checks fail or the report is malformed/unrecognised.
 *   unexpected_file       non-scratch file in by_item whose name is not an expected item id+".json".
 *   marker_status         a marker status is not one of the recognised success statuses.
 *   marker_exit_nonzero   a marker records an exit code other than 0.
 *
 * Paths are path.join(runDir, ...) so they stay relative when runDir is relative.
 * row is the zero-based index in the by_item JSON array. Missing files and
 * missing artifacts/markers are reported only through present flags, missingIds
 * and missing optional fields; they are not themselves anomalies. missingIds
 * lists expected item ids whose by_item file is absent, and also an item whose
 * existing JSON array contains no row attributable to that item at all (for
 * example a file copied from another item). A present but invalid file is
 * excluded from verifiedIds and produces an anomaly instead. A marker is never
 * judged stale here: the core compares attemptId.
 *
 * @module dsh-workstation/host/research-kv
 */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { join } from 'node:path'
import { RESEARCH_ACTIONS, RESEARCH_SUBTASKS } from '../shared/research.ts'
import type { ResearchActionName, ResearchAnomaly, ResearchSubtaskName } from '../shared/research.ts'
import type { DeriveKvPlan, KvArtifact, KvDerived, KvExpectedIdentity, KvExpectedSubtask, KvMarker, KvScan, KvSubtaskScan, ScanKvResults } from './research-adapter.ts'

type AnomalyLocation = { subtask?: ResearchSubtaskName; itemId?: string; path?: string; row?: number }

const PILOT_ITEM = 'zh-01'
const EXPLORE_SUBTASKS: Readonly<Record<ResearchSubtaskName, { items: number; rows: number }>> = {
  history: { items: 32, rows: 160 },
  recall: { items: 32, rows: 128 },
  layers: { items: 32, rows: 960 },
  select: { items: 32, rows: 288 },
  retrieval: { items: 32, rows: 576 },
}
const EXPLORE_TOTALS: Readonly<Record<'pilot' | 'stage1' | 'stage2' | 'all', { expectedItems: number; expectedRows: number }>> = {
  pilot: { expectedItems: 1, expectedRows: 30 },
  stage1: { expectedItems: 96, expectedRows: 1248 },
  stage2: { expectedItems: 64, expectedRows: 864 },
  all: { expectedItems: 160, expectedRows: 2112 },
}
const STAGE1_NAMES: readonly ResearchSubtaskName[] = ['history', 'recall', 'layers']
const STAGE2_NAMES: readonly ResearchSubtaskName[] = ['select', 'retrieval']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isSafeFileStem(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return false
  if (value === '.' || value === '..' || value.startsWith('.')) return false
  if (value.includes('/') || value.includes('\\') || value.endsWith('.')) return false
  return !/[<>:"|?*\u0000-\u001f]/.test(value)
}

function invalidPlan(detail: string): never {
  throw new Error('invalid_plan: ' + detail)
}

function anomaly(code: string, message: string, where: AnomalyLocation = {}): ResearchAnomaly {
  const out: { code: string; message: string; preserved: true; subtask?: ResearchSubtaskName; itemId?: string; path?: string; row?: number } = { code, message, preserved: true }
  if (where.subtask !== undefined) out.subtask = where.subtask
  if (where.itemId !== undefined) out.itemId = where.itemId
  if (where.path !== undefined) out.path = where.path
  if (where.row !== undefined) out.row = where.row
  return out
}

function hashBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isAbsentFsError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

type ByteRead = { state: 'missing' } | { state: 'read'; bytes: Buffer } | { state: 'error'; error: unknown }

function readBytes(path: string): ByteRead {
  try {
    return { state: 'read', bytes: readFileSync(path) }
  } catch (error) {
    return isAbsentFsError(error) ? { state: 'missing' } : { state: 'error', error }
  }
}

function sameStringRecord(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const ak = Object.keys(a)
  if (ak.length !== Object.keys(b).length) return false
  for (const key of ak) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false
  }
  return true
}

/** Validate plan+manifest and return the deterministic, JSON-serialisable derivation. */
export const deriveKvPlan: DeriveKvPlan = (plan, manifest, manifestSha256) => {
  if (!isRecord(plan)) invalidPlan('plan must be a JSON object')
  if (!isRecord(manifest)) invalidPlan('manifest must be a JSON object')
  if (!isNonEmptyString(manifestSha256)) invalidPlan('manifestSha256 must be a non-empty string')
  const planObject = plan
  const manifestObject = manifest

  const model = planObject.model
  if (!isNonEmptyString(model)) invalidPlan('plan.model must be a non-empty string')
  const revision = planObject.revision
  if (!isNonEmptyString(revision)) invalidPlan('plan.revision must be a non-empty string')
  const split = planObject.split
  if (!isNonEmptyString(split)) invalidPlan('plan.split must be a non-empty string')
  const data = planObject.data
  if (!isNonEmptyString(data)) invalidPlan('plan.data must be a non-empty string')
  if (data !== manifestSha256) invalidPlan('plan.data does not equal the supplied manifest SHA-256')

  const implementationRaw = planObject.implementation
  if (!isRecord(implementationRaw)) invalidPlan('plan.implementation must be an object')
  const implementationKeys = Object.keys(implementationRaw)
  if (implementationKeys.length === 0) invalidPlan('plan.implementation must map script names to SHA-256 fingerprints')
  const implementation: Record<string, string> = {}
  for (const key of implementationKeys) {
    const value = implementationRaw[key]
    if (!isNonEmptyString(key)) invalidPlan('plan.implementation keys must be non-empty strings')
    if (!isNonEmptyString(value)) invalidPlan('plan.implementation values must be non-empty strings')
    implementation[key] = value
  }

  const planProtocol = planObject.protocol
  if (!isRecord(planProtocol)) invalidPlan('plan.protocol must be an object')
  const suitesRaw = planProtocol.suites
  if (!isRecord(suitesRaw)) invalidPlan('plan.protocol.suites must be an object')
  const suites = {} as Record<ResearchSubtaskName, readonly string[]>
  for (const name of RESEARCH_SUBTASKS) {
    const rawConditions = suitesRaw[name]
    if (!Array.isArray(rawConditions) || rawConditions.length === 0) {
      invalidPlan('plan.protocol.suites.' + name + ' must be a non-empty array')
    }
    const conditions: string[] = []
    const seen = new Set<string>()
    for (let index = 0; index < rawConditions.length; index++) {
      const condition = rawConditions[index]
      if (!isNonEmptyString(condition)) invalidPlan('plan.protocol.suites.' + name + '[' + index + '] must be a non-empty string')
      if (seen.has(condition)) invalidPlan('plan.protocol.suites.' + name + ' contains duplicate conditions')
      seen.add(condition)
      conditions.push(condition)
    }
    suites[name] = conditions
  }

  const manifestProtocol = manifestObject.protocol
  if (!isRecord(manifestProtocol)) invalidPlan('manifest.protocol must be an object')
  const distancesRaw = manifestProtocol.distances
  if (!Array.isArray(distancesRaw) || distancesRaw.length === 0) invalidPlan('manifest.protocol.distances must be a non-empty array')
  const distances: number[] = []
  const distanceSet = new Set<number>()
  for (const distance of distancesRaw) {
    if (typeof distance !== 'number' || !Number.isSafeInteger(distance) || distance <= 0) invalidPlan('manifest.protocol.distances must contain positive integers')
    if (distanceSet.has(distance)) invalidPlan('manifest.protocol.distances must not contain duplicates')
    distanceSet.add(distance)
    distances.push(distance)
  }
  const seed = manifestProtocol.seed
  if (typeof seed !== 'number' || !Number.isFinite(seed) || !Number.isSafeInteger(seed)) invalidPlan('manifest.protocol.seed must be a finite integer')

  const documentsRaw = manifestObject.documents
  if (!Array.isArray(documentsRaw)) invalidPlan('manifest.documents must be an array')
  const documentsInSplit: Array<{ id: string; domain: string }> = []
  const allDocumentIds = new Set<string>()
  for (let index = 0; index < documentsRaw.length; index++) {
    const document = documentsRaw[index]
    if (!isRecord(document)) invalidPlan('manifest.documents[' + index + '] must be an object')
    const id = document.id
    const domain = document.domain
    const documentSplit = document.split
    if (!isSafeFileStem(id)) invalidPlan('manifest.documents[' + index + '].id must be a safe non-empty file-name stem')
    if (!isNonEmptyString(domain)) invalidPlan('manifest.documents[' + index + '].domain must be a non-empty string')
    if (!isNonEmptyString(documentSplit)) invalidPlan('manifest.documents[' + index + '].split must be a non-empty string')
    if (allDocumentIds.has(id)) invalidPlan('manifest.documents contains duplicate document ids')
    allDocumentIds.add(id)
    if (documentSplit === split) documentsInSplit.push({ id, domain })
  }
  if (documentsInSplit.length === 0) invalidPlan('manifest has no documents for split ' + split)
  const englishDocuments = documentsInSplit.filter(document => document.domain === 'en')

  const counts = planObject.counts
  if (!isRecord(counts)) invalidPlan('plan.counts must be an object')
  const subtasks = {} as Record<ResearchSubtaskName, KvExpectedSubtask>
  for (const name of RESEARCH_SUBTASKS) {
    const conditions = suites[name]
    const kind: 'natural' | 'retrieval' = name === 'recall' || name === 'retrieval' ? 'retrieval' : 'natural'
    const action: 'stage1' | 'stage2' = name === 'history' || name === 'recall' || name === 'layers' ? 'stage1' : 'stage2'
    const itemIds: string[] = []
    if (kind === 'natural') {
      for (const document of documentsInSplit) itemIds.push(document.id)
    } else {
      if (englishDocuments.length === 0) invalidPlan('manifest has no domain=en documents for split ' + split)
      for (const document of englishDocuments) {
        for (const distance of distances) itemIds.push(document.id + '-d' + String(distance))
      }
    }
    if (new Set(itemIds).size !== itemIds.length) invalidPlan('derived item ids for ' + name + ' contain duplicates')
    const variants = kind === 'retrieval' ? 2 : 1
    const rowsPerItem = conditions.length * variants
    const expectedRows = itemIds.length * rowsPerItem
    const count = counts[name]
    if (!isRecord(count)) invalidPlan('plan.counts.' + name + ' must be an object with items and rows')
    if (typeof count.items !== 'number' || !Number.isSafeInteger(count.items) || count.items < 0) {
      invalidPlan('plan.counts.' + name + '.items must be a non-negative integer')
    }
    if (typeof count.rows !== 'number' || !Number.isSafeInteger(count.rows) || count.rows < 0) {
      invalidPlan('plan.counts.' + name + '.rows must be a non-negative integer')
    }
    if (count.items !== itemIds.length) invalidPlan('plan.counts.' + name + '.items does not equal derived item count')
    if (count.rows !== expectedRows) invalidPlan('plan.counts.' + name + '.rows does not equal derived rowsPerItem * items')
    subtasks[name] = { name, action, kind, conditions, variants, itemIds, rowsPerItem, expectedRows }
  }

  if (split === 'explore') {
    for (const name of RESEARCH_SUBTASKS) {
      const expected = EXPLORE_SUBTASKS[name]
      const derived = subtasks[name]
      if (derived.itemIds.length !== expected.items || derived.expectedRows !== expected.rows) {
        invalidPlan('derived ' + name + ' counts do not match the explore acceptance expectation')
      }
    }
  }

 const layersSubtask = subtasks.layers
  // The fixed acceptance sample (explore) always contains zh-01. Other splits remain
  // plan-derived and are not forced to contain the explore pilot document.
  if (split === 'explore' && !layersSubtask.itemIds.includes(PILOT_ITEM)) invalidPlan('pilot item ' + PILOT_ITEM + ' is not present in the layers item ids')
 const pilot = { expectedItems: 1, expectedRows: layersSubtask.rowsPerItem }
  const sumTotals = (names: readonly ResearchSubtaskName[]) => {
    let expectedItems = 0
    let expectedRows = 0
    for (const name of names) {
      expectedItems += subtasks[name].itemIds.length
      expectedRows += subtasks[name].expectedRows
    }
    return { expectedItems, expectedRows }
  }
  const totals: Readonly<Record<'pilot' | 'stage1' | 'stage2' | 'all', { expectedItems: number; expectedRows: number }>> = {
    pilot,
    stage1: sumTotals(STAGE1_NAMES),
    stage2: sumTotals(STAGE2_NAMES),
    all: sumTotals(RESEARCH_SUBTASKS),
  }
  if (split === 'explore') {
    for (const key of ['pilot', 'stage1', 'stage2', 'all'] as const) {
      const expected = EXPLORE_TOTALS[key]
      const derived = totals[key]
      if (derived.expectedItems !== expected.expectedItems || derived.expectedRows !== expected.expectedRows) {
        invalidPlan('derived ' + key + ' totals do not match the explore acceptance expectation')
      }
    }
  }

  return { schemaVersion: 1, pilotItem: PILOT_ITEM, subtasks, totals }
}

interface BareNonFinite { readonly index: number; readonly token: string }

function isIdentifierChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

/** Locate bare Python-style NaN / Infinity literals outside JSON strings. */
function findBareNonFinite(text: string): BareNonFinite[] {
  const hits: BareNonFinite[] = []
  const tokens = ['-Infinity', '+Infinity', 'Infinity', 'NaN']
  let inString = false
  let index = 0
  while (index < text.length) {
    const ch = text.charAt(index)
    if (inString) {
      if (ch === '\\') { index += 2; continue }
      if (ch === '"') inString = false
      index += 1
      continue
    }
    if (ch === '"') { inString = true; index += 1; continue }
    let matched: string | undefined
    for (const token of tokens) {
      if (text.startsWith(token, index)) { matched = token; break }
    }
    if (matched !== undefined && !isIdentifierChar(text.charAt(index - 1)) && !isIdentifierChar(text.charAt(index + matched.length))) {
      hits.push({ index, token: matched })
      index += matched.length
      continue
    }
    index += 1
  }
  return hits
}

const NONFINITE_PREFIX = '__KV_NONFINITE_LITERAL_'

function sanitizeNonFinite(text: string, hits: readonly BareNonFinite[]): string {
  let result = ''
  let cursor = 0
  for (const [position, hit] of hits.entries()) {
    result += text.slice(cursor, hit.index)
    result += '"' + NONFINITE_PREFIX + String(position) + '"'
    cursor = hit.index + hit.token.length
  }
  return result + text.slice(cursor)
}

function placeholderIndex(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value.startsWith(NONFINITE_PREFIX)) return undefined
  const suffix = value.slice(NONFINITE_PREFIX.length)
  if (!/^\d+$/.test(suffix)) return undefined
  const parsed = Number(suffix)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

interface NonFiniteLocation { row?: number; field?: string }

function locateNonFinite(value: unknown, hitCount: number): NonFiniteLocation[] {
  const found = new Map<number, NonFiniteLocation>()
  const visit = (candidate: unknown, row: number | undefined, field: string | undefined): void => {
    const placeholder = placeholderIndex(candidate)
    if (placeholder !== undefined) {
      if (placeholder < hitCount && !found.has(placeholder)) {
        const location: NonFiniteLocation = {}
        if (row !== undefined) location.row = row
        if (field !== undefined) location.field = field
        found.set(placeholder, location)
      }
      return
    }
    if (Array.isArray(candidate)) {
      candidate.forEach((child, childIndex) => visit(child, row === undefined ? childIndex : row, field))
      return
    }
    if (isRecord(candidate)) {
      for (const [key, child] of Object.entries(candidate)) visit(child, row, field === undefined ? key : field)
    }
  }
  if (Array.isArray(value)) value.forEach((element, index) => visit(element, index, undefined))
  else visit(value, undefined, undefined)
  const output: NonFiniteLocation[] = []
  for (let index = 0; index < hitCount; index++) output.push(found.get(index) ?? {})
  return output
}

const KNOWN_METRIC_FIELDS = new Set(['full_loss', 'loss', 'delta', 'kl', 'margin', 'correct', 'n'])

function parseItemPayload(bytes: Buffer, where: AnomalyLocation): { rows?: unknown[]; anomalies: ResearchAnomaly[] } {
  const text = bytes.toString('utf8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const hits = findBareNonFinite(text)
    if (hits.length === 0) return { anomalies: [anomaly('corrupt_file', 'item file is not valid JSON', where)] }
    let sanitized: unknown
    try { sanitized = JSON.parse(sanitizeNonFinite(text, hits)) } catch {
      return { anomalies: [anomaly('corrupt_file', 'item file is not valid JSON', where)] }
    }
    if (!Array.isArray(sanitized)) return { anomalies: [anomaly('corrupt_file', 'item file must be a JSON array', where)] }
    const locations = locateNonFinite(sanitized, hits.length)
    const anomalies = locations.map(location => {
      const locationWhere: AnomalyLocation = { ...where }
      if (location.row !== undefined) locationWhere.row = location.row
      let message = 'non-finite numeric literal' + (location.row !== undefined ? ' in row ' + String(location.row) : '')
      if (location.field !== undefined && KNOWN_METRIC_FIELDS.has(location.field)) message += ' (' + location.field + ')'
      return anomaly('non_finite_metric', message, locationWhere)
    })
    return { anomalies }
  }
  if (!Array.isArray(value)) return { anomalies: [anomaly('corrupt_file', 'item file must be a JSON array', where)] }
  return { rows: value, anomalies: [] }
}

function naturalRowKey(doc: string, condition: string): string {
  return doc + '\u001f' + condition
}

function retrievalRowKey(pair: string, variant: number, condition: string): string {
  return pair + '\u001f' + String(variant) + '\u001f' + condition
}

const NATURAL_METRIC_FIELDS = ['full_loss', 'loss', 'delta', 'kl'] as const

interface RowValidation {
  readonly anomalies: ResearchAnomaly[]
  readonly matched: Set<string>
  readonly occurrences: Array<{ key: string; row: number }>
}

function validateItemRows(name: ResearchSubtaskName, spec: KvExpectedSubtask, itemId: string, path: string, rows: readonly unknown[]): RowValidation {
  const anomalies: ResearchAnomaly[] = []
  const matched = new Set<string>()
  const occurrences: Array<{ key: string; row: number }> = []
  const seenKeys = new Map<string, number>()
  const suiteConditions = new Set(spec.conditions)
  const where = (row?: number): AnomalyLocation => {
    const location: AnomalyLocation = { subtask: name, itemId, path }
    if (row !== undefined) location.row = row
    return location
  }
  const note = (code: string, message: string, row?: number): void => {
    anomalies.push(anomaly(code, message, where(row)))
  }

  rows.forEach((raw, row) => {
    if (!isRecord(raw)) { note('invalid_field', 'item row must be a JSON object', row); return }
    let key: string | undefined
    if (spec.kind === 'natural') {
      const doc = raw.doc
      const condition = raw.condition
      if (typeof doc !== 'string' || doc.length === 0) note('invalid_field', 'row doc must be a non-empty string', row)
      else if (doc !== itemId) note('invalid_field', 'row doc does not match expected item id', row)
      if (typeof condition !== 'string' || condition.length === 0) note('invalid_field', 'row condition must be a non-empty string', row)
      else if (!suiteConditions.has(condition)) note('extra_condition', 'row condition is not in this subtask suite', row)
      if (typeof doc === 'string' && typeof condition === 'string') key = naturalRowKey(doc, condition)
      if (doc === itemId && typeof condition === 'string' && suiteConditions.has(condition)) matched.add(naturalRowKey(itemId, condition))
      const n = raw.n
      if (typeof n !== 'number') note('invalid_field', 'row n must be a finite number', row)
      else if (!Number.isFinite(n)) note('non_finite_metric', 'row n is not finite', row)
      else if (n !== 127) note('wrong_n', 'row n must equal 127', row)
      for (const field of NATURAL_METRIC_FIELDS) {
        const value = raw[field]
        if (typeof value !== 'number') note('invalid_field', 'row ' + field + ' must be a finite number', row)
        else if (!Number.isFinite(value)) note('non_finite_metric', 'row ' + field + ' is not finite', row)
      }
    } else {
      const pair = raw.pair
      const condition = raw.condition
      const variant = raw.variant
      if (typeof pair !== 'string' || pair.length === 0) note('invalid_field', 'row pair must be a non-empty string', row)
      else if (pair !== itemId) note('invalid_field', 'row pair does not match expected item id', row)
      if (typeof condition !== 'string' || condition.length === 0) note('invalid_field', 'row condition must be a non-empty string', row)
      else if (!suiteConditions.has(condition)) note('extra_condition', 'row condition is not in this subtask suite', row)
      if (typeof variant !== 'number' || !Number.isFinite(variant) || !Number.isInteger(variant) || (variant !== 0 && variant !== 1)) {
        note('invalid_field', 'row variant must be 0 or 1', row)
      }
      if (typeof pair === 'string' && typeof condition === 'string' && typeof variant === 'number') key = retrievalRowKey(pair, variant, condition)
      if (pair === itemId && typeof condition === 'string' && suiteConditions.has(condition) && (variant === 0 || variant === 1)) {
        matched.add(retrievalRowKey(itemId, variant, condition))
      }
      const margin = raw.margin
      if (typeof margin !== 'number') note('invalid_field', 'row margin must be a finite number', row)
      else if (!Number.isFinite(margin)) note('non_finite_metric', 'row margin is not finite', row)
      const correct = raw.correct
      if (typeof correct !== 'number' || !Number.isFinite(correct) || !(correct === 0 || correct === 0.5 || correct === 1)) {
        note('invalid_correct', 'row correct must be 0, 0.5 or 1', row)
      }
      const clueVisible = raw.clue_visible
      const clueVisibleValid = typeof clueVisible === 'boolean'
        || (typeof clueVisible === 'number' && Number.isFinite(clueVisible) && clueVisible >= 0 && clueVisible <= 1)
      if (!clueVisibleValid) note('invalid_field', 'row clue_visible must be a boolean or a finite number in [0, 1]', row)
    }
    if (key !== undefined) {
      occurrences.push({ key, row })
      const prior = seenKeys.get(key)
      if (prior !== undefined) note('duplicate_key', 'row key is duplicated within this item file', row)
      else seenKeys.set(key, row)
    }
  })

  if (spec.kind === 'natural') {
    for (const condition of spec.conditions) {
      if (!matched.has(naturalRowKey(itemId, condition))) note('missing_condition', 'expected condition row is missing for this item')
    }
  } else {
    for (const condition of spec.conditions) {
      for (let variant = 0; variant < spec.variants; variant++) {
        if (!matched.has(retrievalRowKey(itemId, variant, condition))) note('incomplete_item', 'expected condition/variant row is missing for this item')
      }
    }
  }
  if (rows.length !== spec.rowsPerItem) {
    note('incomplete_item', 'item row count does not equal rowsPerItem', undefined)
  }
  return { anomalies, matched, occurrences }
}

const ARTIFACT_FILES: Readonly<Record<ResearchSubtaskName, readonly string[]>> = {
  history: ['raw.csv', 'summary.csv'],
  recall: ['raw.csv', 'summary.csv', 'paired.csv'],
  layers: ['raw.csv', 'summary.csv', 'ranking.csv'],
  select: ['raw.csv', 'summary.csv', 'vs_C.csv'],
  retrieval: ['raw.csv', 'summary.csv', 'paired.csv'],
}

function scanArtifacts(subtaskDir: string, name: ResearchSubtaskName): KvArtifact[] {
  const artifacts: KvArtifact[] = []
  for (const file of ARTIFACT_FILES[name]) {
    const path = join(subtaskDir, file)
    try {
      const bytes = readFileSync(path)
      artifacts.push({ path, present: true, sha256: hashBytes(bytes), size: bytes.length })
    } catch (error) {
      if (isAbsentFsError(error)) {
        artifacts.push({ path, present: false })
        continue
      }
      let present = false
      try { present = statSync(path).isFile() } catch {}
      artifacts.push({ path, present })
    }
  }
  return artifacts
}

const MARKER_FILES: Readonly<Record<ResearchActionName, string>> = { pilot: 'last-pilot.json', stage1: 'last-stage1.json', stage2: 'last-stage2.json' }
const MARKER_SUCCESS_STATUSES = new Set(['success', 'successful', 'succeeded', 'ok', 'pass', 'passed', 'completed', 'complete', 'done', 'verified'])

function isScratchName(name: string): boolean {
  if (name.startsWith('.')) return true
  const lower = name.toLowerCase()
  if (lower.endsWith('tmp')) return true
  const parts = lower.split('.')
  return parts.some(part => part === 'tmp' || part === 'part' || part === 'partial' || part === 'bak')
}

interface KeyOccurrence { readonly itemId: string; readonly row: number; readonly path: string }

function scanSubtask(runDir: string, name: ResearchSubtaskName, spec: KvExpectedSubtask, cross: ResearchAnomaly[]): KvSubtaskScan {
  const subtaskDir = join(runDir, name)
  const byItemDir = join(subtaskDir, 'by_item')
  const anomalies: ResearchAnomaly[] = []
  const evidencePaths: string[] = []
  const missingIds: string[] = []
  const candidateIds = new Set<string>()
  const candidateRows = new Map<string, number>()
  const invalidAcrossItems = new Set<string>()
  const occurrencesByKey = new Map<string, KeyOccurrence[]>()
  let latestMtime: number | undefined

  const expectedFileNames = new Set(spec.itemIds.map(itemId => itemId + '.json'))
  try {
    for (const entry of readdirSync(byItemDir, { withFileTypes: true })) {
      if (isScratchName(entry.name) || expectedFileNames.has(entry.name)) continue
      if (!entry.isFile()) continue
      cross.push(anomaly('unexpected_file', 'unexpected file in subtask by_item directory', { subtask: name, path: join(byItemDir, entry.name) }))
    }
  } catch {
    // An absent or unreadable by_item directory surfaces through missingIds.
  }

  for (const itemId of spec.itemIds) {
    const path = join(byItemDir, itemId + '.json')
    let bytes: Buffer
    try {
      bytes = readFileSync(path)
    } catch (error) {
      if (isAbsentFsError(error)) { missingIds.push(itemId); continue }
      evidencePaths.push(path)
      anomalies.push(anomaly('corrupt_file', 'candidate item file could not be read', { subtask: name, itemId, path }))
      continue
    }
    evidencePaths.push(path)
    try {
      const stats = statSync(path)
      if (stats.isFile() && (latestMtime === undefined || stats.mtimeMs > latestMtime)) latestMtime = stats.mtimeMs
    } catch {
      // The successful read above is enough evidence that the candidate exists.
    }
    const parsed = parseItemPayload(bytes, { subtask: name, itemId, path })
    if (parsed.rows === undefined) {
      for (const itemAnomaly of parsed.anomalies) anomalies.push(itemAnomaly)
      continue
    }
    const validation = validateItemRows(name, spec, itemId, path, parsed.rows)
    for (const itemAnomaly of validation.anomalies) anomalies.push(itemAnomaly)
    // A file that exists but has no row attributable to this item (for example
    // a copy of another item's file) still leaves the expected item missing.
    if (validation.matched.size === 0) missingIds.push(itemId)
    for (const occurrence of validation.occurrences) {
      const list = occurrencesByKey.get(occurrence.key)
      const entry: KeyOccurrence = { itemId, row: occurrence.row, path }
      if (list === undefined) occurrencesByKey.set(occurrence.key, [entry])
      else list.push(entry)
    }
    const targetRows = spec.conditions.length * spec.variants
    if (validation.anomalies.length === 0 && parsed.rows.length === spec.rowsPerItem && validation.matched.size === targetRows) {
      candidateIds.add(itemId)
      candidateRows.set(itemId, parsed.rows.length)
    }
  }

  for (const occurrences of occurrencesByKey.values()) {
    const involved = [...new Set(occurrences.map(occurrence => occurrence.itemId))]
    if (involved.length < 2) continue
    for (const itemId of involved) invalidAcrossItems.add(itemId)
    const first = occurrences[0]
    if (first === undefined) continue
    const second = occurrences.find(occurrence => occurrence.itemId !== first.itemId) ?? first
    cross.push(anomaly('duplicate_key', 'row key is duplicated across item files in this subtask', { subtask: name, itemId: second.itemId, path: second.path, row: second.row }))
    for (const itemId of involved) {
      const occurrence = occurrences.find(candidate => candidate.itemId === itemId)
      if (occurrence === undefined) continue
      anomalies.push(anomaly('duplicate_key', 'row key is not unique across this subtask', { subtask: name, itemId, path: occurrence.path, row: occurrence.row }))
    }
  }

  const verifiedIds = spec.itemIds.filter(itemId => candidateIds.has(itemId) && !invalidAcrossItems.has(itemId))
  let verifiedRows = 0
  for (const itemId of verifiedIds) verifiedRows += candidateRows.get(itemId) ?? 0
  const artifacts = scanArtifacts(subtaskDir, name)
  const result: {
    verifiedItems: number
    verifiedRows: number
    verifiedIds: readonly string[]
    missingIds: readonly string[]
    anomalies: readonly ResearchAnomaly[]
    evidencePaths: readonly string[]
    lastProgressAt?: string
    artifacts: readonly KvArtifact[]
  } = { verifiedItems: verifiedIds.length, verifiedRows, verifiedIds, missingIds, anomalies, evidencePaths, artifacts }
  if (latestMtime !== undefined) result.lastProgressAt = new Date(latestMtime).toISOString()
  return result
}

function scanRunFile(runDir: string, expected: KvExpectedIdentity): KvScan['run'] {
  const path = join(runDir, 'run.json')
  const read = readBytes(path)
  if (read.state === 'missing') return { present: false, anomalies: [] }
  if (read.state === 'error') return { present: true, anomalies: [anomaly('corrupt_file', 'run.json could not be read', { path })] }
  const sha256 = hashBytes(read.bytes)
  const text = read.bytes.toString('utf8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const hits = findBareNonFinite(text)
    const code = hits.length > 0 ? 'non_finite_metric' : 'corrupt_file'
    const message = hits.length > 0 ? 'non-finite numeric literal in run.json' : 'run.json is not valid JSON'
    return { present: true, anomalies: [anomaly(code, message, { path })], sha256 }
  }
  if (!isRecord(value)) return { present: true, anomalies: [anomaly('corrupt_file', 'run.json must be a JSON object', { path })], sha256 }
  const anomalies: ResearchAnomaly[] = []
  const identity: { model?: string; revision?: string; dtype?: string; split?: string; dataset?: string; seed?: number; implementation?: Record<string, string> } = {}
  const stringFields: ReadonlyArray<['model' | 'revision' | 'dtype' | 'split', string]> = [
    ['model', expected.model], ['revision', expected.revision], ['dtype', expected.dtype], ['split', expected.split],
  ]
  for (const [field, wanted] of stringFields) {
    const actual = value[field]
    if (typeof actual !== 'string') { anomalies.push(anomaly('invalid_field', 'run.json ' + field + ' must be a string', { path })); continue }
    identity[field] = actual
    if (actual !== wanted) anomalies.push(anomaly('identity_mismatch', 'run.json ' + field + ' does not match the expected identity', { path }))
  }
  const dataset = value.dataset
  if (typeof dataset !== 'string') anomalies.push(anomaly('invalid_field', 'run.json dataset must be a string', { path }))
  else {
    identity.dataset = dataset
    if (dataset !== expected.datasetSha256) anomalies.push(anomaly('dataset_mismatch', 'run.json dataset does not equal expected datasetSha256', { path }))
  }
  const seed = value.seed
  if (expected.seed !== undefined) {
    if (typeof seed !== 'number' || !Number.isFinite(seed)) anomalies.push(anomaly('invalid_field', 'run.json seed must be a finite number', { path }))
    else {
      identity.seed = seed
      if (seed !== expected.seed) anomalies.push(anomaly('identity_mismatch', 'run.json seed does not match the expected identity', { path }))
    }
  } else if (seed !== undefined) {
    if (typeof seed !== 'number' || !Number.isFinite(seed)) anomalies.push(anomaly('invalid_field', 'run.json seed must be a finite number', { path }))
    else identity.seed = seed
  }
  const implementationRaw = value.implementation
  if (!isRecord(implementationRaw)) {
    anomalies.push(anomaly('invalid_field', 'run.json implementation must be an object of string fingerprints', { path }))
  } else {
    const actualImplementation: Record<string, string> = {}
    let allStrings = true
    for (const [key, entry] of Object.entries(implementationRaw)) {
      if (typeof entry === 'string') actualImplementation[key] = entry
      else allStrings = false
    }
    if (!allStrings) {
      anomalies.push(anomaly('invalid_field', 'run.json implementation values must be strings', { path }))
    } else {
      identity.implementation = actualImplementation
      if (!sameStringRecord(actualImplementation, expected.implementation)) anomalies.push(anomaly('implementation_mismatch', 'run.json implementation fingerprint does not match expected implementation', { path }))
    }
  }
  return { present: true, identity, anomalies, sha256 }
}

function scanConsistencyFile(runDir: string): KvScan['consistency'] {
  const path = join(runDir, 'consistency.json')
  const read = readBytes(path)
  if (read.state === 'missing') return { present: false, anomalies: [] }
  if (read.state === 'error') return { present: true, ok: false, anomalies: [anomaly('corrupt_file', 'consistency.json could not be read', { path })] }
  const sha256 = hashBytes(read.bytes)
  const text = read.bytes.toString('utf8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const hits = findBareNonFinite(text)
    const anomalies: ResearchAnomaly[] = [hits.length > 0 ? anomaly('non_finite_metric', 'non-finite numeric literal in consistency.json', { path }) : anomaly('corrupt_file', 'consistency.json is not valid JSON', { path })]
    return { present: true, ok: false, anomalies, sha256 }
  }
  if (!isRecord(value)) return { present: true, ok: false, anomalies: [anomaly('corrupt_file', 'consistency.json must be a JSON object', { path })], sha256 }
  const anomalies: ResearchAnomaly[] = []
  const reported = typeof value.ok === 'boolean' ? value.ok : undefined
  if (value.ok !== undefined && reported === undefined) anomalies.push(anomaly('consistency_failed', 'consistency.ok must be a boolean', { path }))
  const names = ['full_vs_cached', 'step_vs_cached', 'crop_vs_mask', 'identity'] as const
  const hasChecks = names.some(name => value[name] !== undefined)
  let computed: boolean | undefined
  if (hasChecks) {
    computed = true
    for (const name of names) {
      const block = value[name]
      if (!isRecord(block)) {
        computed = false
        anomalies.push(anomaly('consistency_failed', 'consistency.' + name + ' check is missing or not an object', { path }))
        continue
      }
      if (block.n !== undefined && block.n !== 127) {
        computed = false
        anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.n must equal 127', { path }))
      }
      if (name === 'identity') {
        const maxLogpDiff = block.max_logp_diff
        if (typeof maxLogpDiff !== 'number' || !Number.isFinite(maxLogpDiff)) {
          computed = false
          anomalies.push(anomaly('consistency_failed', 'consistency.identity.max_logp_diff must be a finite number', { path }))
        } else if (maxLogpDiff > 1e-5) {
          computed = false
          anomalies.push(anomaly('consistency_failed', 'consistency.identity.max_logp_diff exceeds 1e-5', { path }))
        }
      } else {
        const delta = block.delta
        if (typeof delta !== 'number' || !Number.isFinite(delta)) {
          computed = false
          anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.delta must be a finite number', { path }))
        } else if (Math.abs(delta) > 0.05) {
          computed = false
          anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.abs(delta) exceeds 0.05', { path }))
        }
        const kl = block.kl
        if (typeof kl !== 'number' || !Number.isFinite(kl)) {
          computed = false
          anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.kl must be a finite number', { path }))
        } else if (kl > 0.02) {
          computed = false
          anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.kl exceeds 0.02', { path }))
        }
      }
    }
  }
  let ok: boolean
  if (computed !== undefined) {
    ok = computed && reported !== false
    if (reported === false) anomalies.push(anomaly('consistency_failed', 'consistency.ok is false', { path }))
  } else if (reported !== undefined) {
    ok = reported
    if (!ok) anomalies.push(anomaly('consistency_failed', 'consistency.ok is false', { path }))
  } else {
    ok = false
    anomalies.push(anomaly('consistency_failed', 'consistency.json has no recognised consistency checks', { path }))
  }
  if (value.ok !== undefined && reported === undefined) ok = false
  if (!ok && !anomalies.some(item => item.code === 'consistency_failed')) anomalies.push(anomaly('consistency_failed', 'consistency checks did not pass', { path }))
  return { present: true, ok, anomalies, sha256 }
}

function scanMarkersFile(runDir: string, cross: ResearchAnomaly[]): Readonly<Record<ResearchActionName, KvMarker>> {
  const markers = {} as Record<ResearchActionName, KvMarker>
  for (const action of RESEARCH_ACTIONS) {
    const path = join(runDir, MARKER_FILES[action])
    const read = readBytes(path)
    if (read.state === 'missing') { markers[action] = { present: false }; continue }
    if (read.state === 'error') {
      cross.push(anomaly('corrupt_file', 'marker file could not be read', { path }))
      markers[action] = { present: true }
      continue
    }
    const sha256 = hashBytes(read.bytes)
    const text = read.bytes.toString('utf8')
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      const hits = findBareNonFinite(text)
      cross.push(hits.length > 0 ? anomaly('non_finite_metric', 'non-finite numeric literal in marker file', { path }) : anomaly('corrupt_file', 'marker file is not valid JSON', { path }))
      markers[action] = { present: true, sha256 }
      continue
    }
    if (!isRecord(value)) {
      cross.push(anomaly('corrupt_file', 'marker file must contain a JSON object', { path }))
      markers[action] = { present: true, sha256 }
      continue
    }
    const marker: { present: boolean; action?: string; attemptId?: string; status?: string; finishedAt?: string; exitCode?: number; itemCount?: number; rowCount?: number; sha256?: string } = { present: true, sha256 }
    const badField = (field: string): void => { cross.push(anomaly('invalid_field', 'marker field ' + field + ' has an invalid type', { path })) }
    const markerAction = value.action
    if (typeof markerAction === 'string') {
      marker.action = markerAction
      if (markerAction !== action) cross.push(anomaly('invalid_field', 'marker action does not match its filename', { path }))
    } else if (markerAction !== undefined) badField('action')
    const attemptId = value.attemptId
    if (typeof attemptId === 'string' && attemptId.length > 0) marker.attemptId = attemptId
    else if (attemptId !== undefined) badField('attemptId')
    const status = value.status
    if (typeof status === 'string' && status.length > 0) {
      marker.status = status
      if (!MARKER_SUCCESS_STATUSES.has(status.toLowerCase())) cross.push(anomaly('marker_status', 'marker status is not a recognised success status', { path }))
    } else if (status !== undefined) badField('status')
    const finishedAt = value.finishedAt
    if (typeof finishedAt === 'string' && finishedAt.length > 0) marker.finishedAt = finishedAt
    else if (finishedAt !== undefined) badField('finishedAt')
    const exitCode = value.exitCode
    if (typeof exitCode === 'number' && Number.isInteger(exitCode)) {
      marker.exitCode = exitCode
      if (exitCode !== 0) cross.push(anomaly('marker_exit_nonzero', 'marker records a non-zero exit code', { path }))
    } else if (exitCode !== undefined) badField('exitCode')
    const itemCount = value.itemCount
    if (typeof itemCount === 'number' && Number.isSafeInteger(itemCount) && itemCount >= 0) marker.itemCount = itemCount
    else if (itemCount !== undefined) badField('itemCount')
    const rowCount = value.rowCount
    if (typeof rowCount === 'number' && Number.isSafeInteger(rowCount) && rowCount >= 0) marker.rowCount = rowCount
    else if (rowCount !== undefined) badField('rowCount')
    markers[action] = marker
  }
  return markers
}

/** Read-only scan. Never throws for missing, malformed or inconsistent result files. */
export const scanKvResults: ScanKvResults = (runDir, derived, expected) => {
  const crossAnomalies: ResearchAnomaly[] = []
  const subtasks = {} as Record<ResearchSubtaskName, KvSubtaskScan>
  for (const name of RESEARCH_SUBTASKS) {
    subtasks[name] = scanSubtask(runDir, name, derived.subtasks[name], crossAnomalies)
  }
  const markers = scanMarkersFile(runDir, crossAnomalies)
  const run = scanRunFile(runDir, expected)
  const consistency = scanConsistencyFile(runDir)
  return { subtasks, crossAnomalies, run, consistency, markers }
}
