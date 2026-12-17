/**
 * Read-only Part 3.5 (KV Cache layer sensitivity) adapter.
 *
 * Pure plan derivation and evidence scanning for the imported external run.
 * This module never writes, renames, deletes or normalises anything under
 * runDir. It is the Part 3.5 counterpart of research-kv.ts and keeps the
 * same conventions (all anomalies have preserved: true; missing files are
 * reported through present flags and missingIds, never as anomalies).
 *
 * Stable anomaly codes:
 *   corrupt_file            unparseable JSON, non-array by_item payload, unreadable file.
 *   non_finite_metric       NaN / Infinity / 1e999 numeric value in a metric.
 *   wrong_n                 natural row n is not 127.
 *   wrong_identity          row doc/pair (or retrieval doc) does not match the item.
 *   invalid_field           missing/wrong-typed field, bad condition, out-of-sequence
 *                           condition/variant, bad distance, bad clue_visible, bad correct.
 *   wrong_row_count         item array length differs from rowsPerItem.
 *   missing_condition       an expected condition (or variant/condition) key has no row.
 *   duplicate_key           duplicate natural doc+condition or retrieval pair+variant+condition
 *                           inside this subtask (duplicates never hide missing keys).
 *   completed_missing       completed.json lacks an expected file entry, or its file is absent.
 *   completed_mismatch      completed.json sha256 differs from the file's actual sha256.
 *   completed_extra         completed.json has an entry for an unexpected path.
 *   analysis_sha_mismatch   analysis plan/frozen/run/completed sha256 disagrees.
 *   analysis_table_sha_mismatch  a CSV sha256 in analysis.table_sha256 disagrees.
 *   analysis_primary_invalid     analysis.primary lacks claim/passed/verdict.
 *   analysis_comparison_missing  a required comparison is absent from analysis.comparisons.
 *   analysis_comparison_invalid  a comparison lacks finite mean/lo95/hi95.
 *   analysis_table_missing       a required table sha256 entry or CSV file is missing.
 *   consistency_failed      a consistency threshold fails or a block is malformed.
 *   identity_mismatch       run.json model/revision/dtype/attention/seed/sha disagrees.
 *   data_mismatch           run.json data disagrees with identity.dataSha256.
 *
 * @module dsh-workstation/host/research-part35-adapter
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ResearchPart35Anomaly, ResearchPart35SubtaskName } from '../shared/research-part35.ts'

export type P35Anomaly = ResearchPart35Anomaly

export interface P35ExpectedSubtask {
  name: 'natural' | 'retrieval'
  itemIds: string[]
  conditions: string[]
  variants: number
  rowsPerItem: number
  expectedRows: number
}

export interface P35Derived {
  schemaVersion: 1
  subtasks: { natural: P35ExpectedSubtask; retrieval: P35ExpectedSubtask }
  totalItems: number
  totalRows: number
  expectedCompletedFiles: number
  conditionsNatural: string[]
  conditionsRetrieval: string[]
}

export interface P35Identity {
  model: string
  revision: string
  dtype: string
  attention: string
  seed?: number
  dataSha256: string
  planSha256: string
  frozenSha256: string
  schemeSha256?: string
  weightsSha256?: string
  implementation: Readonly<Record<string, string>>
}

export interface P35SubtaskScan {
  verifiedItems: number
  verifiedRows: number
  verifiedIds: string[]
  missingIds: string[]
  anomalies: P35Anomaly[]
  evidencePaths: string[]
  lastProgressAt?: string
}

export interface P35Scan {
  subtasks: { natural: P35SubtaskScan; retrieval: P35SubtaskScan }
  completed: { present: boolean; entries: number; anomalies: P35Anomaly[] }
  analysis: {
    present: boolean
    ok: boolean
    primary?: { claim: string; passed: boolean; verdict: string }
    comparisons?: Record<string, { mean: number; median?: number; lo95: number; hi95: number }>
    tableSha256?: Record<string, string>
    anomalies: P35Anomaly[]
  }
  consistency: { present: boolean; ok?: boolean; anomalies: P35Anomaly[] }
  run: {
    present: boolean
    identity?: {
      model?: string
      revision?: string
      dtype?: string
      attention?: string
      seed?: number
      data?: string
      planSha256?: string
      frozenSha256?: string
      weightsSha256?: string
    }
    anomalies: P35Anomaly[]
  }
  device: { present: boolean; gpu?: string; cuda?: string }
  marker: { present: boolean; action?: string; timeUtc?: string; peakAllocated?: number; peakReserved?: number }
  anomalies: P35Anomaly[]
}

type AnomalyLocation = { subtask?: ResearchPart35SubtaskName; itemId?: string; path?: string; row?: number }

const FIXED_CONDITIONS = ['A', 'C', 'U', 'S35', 'S26', 'S17', 'S08'] as const
const FINAL_CONDITION = 'D26'
const ACCEPTANCE = { naturalItems: 32, retrievalItems: 32, naturalRows: 512, retrievalRows: 512, totalItems: 64, totalRows: 1024 } as const
const REQUIRED_COMPARISONS = ['S35_minus_U', 'S35_minus_Rmean', 'S26_minus_S35', 'S17_minus_S26', 'S08_minus_S17', 'D26_minus_S26'] as const
const CONSISTENCY_BLOCKS = ['full_vs_cached', 'step_vs_cached', 'identity', 'crop_vs_mask'] as const
const TABLE_FILES = ['natural.csv', 'random.csv', 'retrieval.csv'] as const
const NATURAL_FIELDS = ['full_loss', 'loss', 'delta', 'kl'] as const
const KEY_SEP = '\u001f'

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

function invalid(detail: string): never {
  throw new Error('invalid_part35_plan: ' + detail)
}

function anomaly(code: string, message: string, where: AnomalyLocation = {}): P35Anomaly {
  const out: {
    code: string
    message: string
    preserved: true
    subtask?: ResearchPart35SubtaskName
    itemId?: string
    path?: string
    row?: number
  } = { code, message, preserved: true }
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

function shaOfFile(path: string): string | undefined {
  const read = readBytes(path)
  return read.state === 'read' ? hashBytes(read.bytes) : undefined
}

function naturalKey(doc: string, condition: string): string {
  return doc + KEY_SEP + condition
}

function retrievalKey(pair: string, variant: number, condition: string): string {
  return pair + KEY_SEP + String(variant) + KEY_SEP + condition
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

const NONFINITE_PREFIX = '__P35_NONFINITE_LITERAL_'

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

function locateNonFinite(value: unknown, hitCount: number): Array<{ row?: number; field?: string }> {
  const found = new Map<number, { row?: number; field?: string }>()
  const visit = (candidate: unknown, row: number | undefined, field: string | undefined): void => {
    const placeholder = placeholderIndex(candidate)
    if (placeholder !== undefined) {
      if (placeholder < hitCount && !found.has(placeholder)) {
        const location: { row?: number; field?: string } = {}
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
  const output: Array<{ row?: number; field?: string }> = []
  for (let index = 0; index < hitCount; index++) output.push(found.get(index) ?? {})
  return output
}

interface ItemParseResult { rows?: unknown[]; anomalies: P35Anomaly[] }

function parseItemPayload(bytes: Buffer, where: AnomalyLocation): ItemParseResult {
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
      if (location.field !== undefined) message += ' (' + location.field + ')'
      return anomaly('non_finite_metric', message, locationWhere)
    })
    return { anomalies }
  }
  if (!Array.isArray(value)) return { anomalies: [anomaly('corrupt_file', 'item file must be a JSON array', where)] }
  return { rows: value, anomalies: [] }
}

interface RowValidation {
  anomalies: P35Anomaly[]
  occurrences: Array<{ key: string; row: number }>
  allCovered: boolean
}

function validateItemRows(
  name: ResearchPart35SubtaskName,
  spec: P35ExpectedSubtask,
  itemId: string,
  path: string,
  rows: readonly unknown[],
): RowValidation {
  const anomalies: P35Anomaly[] = []
  const occurrences: Array<{ key: string; row: number }> = []
  const matched = new Map<string, number>()
  const where = (row?: number): AnomalyLocation => {
    const location: AnomalyLocation = { subtask: name, itemId, path }
    if (row !== undefined) location.row = row
    return location
  }
  const note = (code: string, message: string, row?: number): void => {
    anomalies.push(anomaly(code, message, where(row)))
  }
  const conditions = spec.conditions
  const conditionSet = new Set(conditions)
  const perVariant = conditions.length
  const expectedDoc = name === 'retrieval' ? itemId.replace(/-d\d+$/, '') : itemId
  const distanceMatch = /-d(\d+)$/.exec(itemId)
  const expectedDistance = distanceMatch === null ? undefined : Number(distanceMatch[1])

  rows.forEach((raw, index) => {
    if (!isRecord(raw)) { note('invalid_field', 'item row must be a JSON object', index); return }
    const expectedVariant = spec.variants === 2 ? Math.floor(index / perVariant) : 0
    const expectedCondition = index < perVariant * spec.variants ? conditions[index % perVariant] : undefined

    if (name === 'natural') {
      const doc = raw.doc
      const condition = raw.condition
      if (typeof doc !== 'string' || doc.length === 0) note('invalid_field', 'row doc must be a non-empty string', index)
      else if (doc !== itemId) note('wrong_identity', 'row doc does not match the expected item id', index)
      if (typeof condition !== 'string' || condition.length === 0) note('invalid_field', 'row condition must be a non-empty string', index)
      else if (!conditionSet.has(condition)) note('invalid_field', 'row condition is not in this subtask condition set', index)
      else if (expectedCondition !== undefined && condition !== expectedCondition) note('invalid_field', 'row condition is out of sequence', index)

      if (typeof doc === 'string' && typeof condition === 'string') occurrences.push({ key: naturalKey(doc, condition), row: index })
      if (doc === itemId && typeof condition === 'string' && conditionSet.has(condition)) {
        const key = naturalKey(itemId, condition)
        matched.set(key, (matched.get(key) ?? 0) + 1)
      }

      const n = raw.n
      if (typeof n !== 'number') note('invalid_field', 'row n must be a finite number', index)
      else if (!Number.isFinite(n)) note('non_finite_metric', 'row n is not finite', index)
      else if (n !== 127) note('wrong_n', 'row n must equal 127', index)

      for (const field of NATURAL_FIELDS) {
        const value = raw[field]
        if (typeof value !== 'number') note('invalid_field', 'row ' + field + ' must be a finite number', index)
        else if (!Number.isFinite(value)) note('non_finite_metric', 'row ' + field + ' is not finite', index)
      }
      const maxLogp = raw.max_logp_diff
      if (maxLogp !== undefined) {
        if (typeof maxLogp !== 'number') note('invalid_field', 'row max_logp_diff must be a finite number', index)
        else if (!Number.isFinite(maxLogp)) note('non_finite_metric', 'row max_logp_diff is not finite', index)
      }
    } else {
      const pair = raw.pair
      const condition = raw.condition
      const variant = raw.variant
      const distance = raw.distance
      const doc = raw.doc

      if (typeof pair !== 'string' || pair.length === 0) note('invalid_field', 'row pair must be a non-empty string', index)
      else if (pair !== itemId) note('wrong_identity', 'row pair does not match the expected item id', index)

      if (typeof doc !== 'string' || doc.length === 0) note('invalid_field', 'row doc must be a non-empty string', index)
      else if (doc !== expectedDoc) note('wrong_identity', 'row doc does not match the pair document', index)

      if (typeof condition !== 'string' || condition.length === 0) note('invalid_field', 'row condition must be a non-empty string', index)
      else if (!conditionSet.has(condition)) note('invalid_field', 'row condition is not in this subtask condition set', index)
      else if (expectedCondition !== undefined && condition !== expectedCondition) note('invalid_field', 'row condition is out of sequence', index)

      const variantValid = typeof variant === 'number' && Number.isFinite(variant) && Number.isInteger(variant) && (variant === 0 || variant === 1)
      if (!variantValid) note('invalid_field', 'row variant must be 0 or 1', index)
      else if (variant !== expectedVariant) note('invalid_field', 'row variant is out of sequence', index)

      if (typeof distance !== 'number' || !Number.isFinite(distance)) note('invalid_field', 'row distance must be a finite number', index)
      else if (expectedDistance !== undefined && distance !== expectedDistance) note('invalid_field', 'row distance does not match the pair id', index)

      if (typeof pair === 'string' && typeof condition === 'string' && variantValid) {
        occurrences.push({ key: retrievalKey(pair, variant as number, condition), row: index })
      }
      if (pair === itemId && variantValid && typeof condition === 'string' && conditionSet.has(condition)) {
        const key = retrievalKey(itemId, variant as number, condition)
        matched.set(key, (matched.get(key) ?? 0) + 1)
      }

      const margin = raw.margin
      if (typeof margin !== 'number') note('invalid_field', 'row margin must be a finite number', index)
      else if (!Number.isFinite(margin)) note('non_finite_metric', 'row margin is not finite', index)

      const correct = raw.correct
      if (typeof correct !== 'number') note('invalid_field', 'row correct must be 0, 0.5 or 1', index)
      else if (!Number.isFinite(correct)) note('non_finite_metric', 'row correct is not finite', index)
      else if (!(correct === 0 || correct === 0.5 || correct === 1)) note('invalid_field', 'row correct must be 0, 0.5 or 1', index)

      const clue = raw.clue_visible
      if (typeof clue === 'boolean') {
        // A boolean clue visibility is accepted by contract.
      } else if (typeof clue === 'number') {
        if (!Number.isFinite(clue)) note('non_finite_metric', 'row clue_visible is not finite', index)
        else if (clue < 0 || clue > 1) note('invalid_field', 'row clue_visible must be a finite number in [0, 1]', index)
      } else {
        note('invalid_field', 'row clue_visible must be a boolean or a finite number in [0, 1]', index)
      }
    }
  })

  let allCovered = true
  if (name === 'natural') {
    for (const condition of conditions) {
      const key = naturalKey(itemId, condition)
      if ((matched.get(key) ?? 0) === 0) {
        allCovered = false
        note('missing_condition', 'expected condition row is missing: ' + condition)
      }
    }
  } else {
    for (let variant = 0; variant < spec.variants; variant++) {
      for (const condition of conditions) {
        const key = retrievalKey(itemId, variant, condition)
        if ((matched.get(key) ?? 0) === 0) {
          allCovered = false
          note('missing_condition', 'expected condition/variant row is missing: ' + String(variant) + '/' + condition)
        }
      }
    }
  }
  if (rows.length !== spec.rowsPerItem) {
    allCovered = false
    note('wrong_row_count', 'item row count is ' + String(rows.length) + ', expected ' + String(spec.rowsPerItem))
  }
  return { anomalies, occurrences, allCovered }
}

interface ItemState {
  valid: boolean
  rowCount: number
  sha256: string
  occurrences: Array<{ key: string; row: number }>
}

interface CompletedScan {
  completed: P35Scan['completed']
  byPath: Map<string, string>
}

function completedPathOf(name: ResearchPart35SubtaskName, itemId: string): string {
  return (name === 'natural' ? 'by_item/' : 'retrieval/by_item/') + itemId + '.json'
}

function scanCompletedFile(runDir: string, derived: P35Derived): CompletedScan {
  const path = join(runDir, 'completed.json')
  const byPath = new Map<string, string>()
  const read = readBytes(path)
  if (read.state === 'missing') return { completed: { present: false, entries: 0, anomalies: [] }, byPath }
  if (read.state === 'error') {
    return { completed: { present: true, entries: 0, anomalies: [anomaly('corrupt_file', 'completed.json could not be read', { path })] }, byPath }
  }
  const text = read.bytes.toString('utf8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const hits = findBareNonFinite(text)
    const code = hits.length > 0 ? 'non_finite_metric' : 'corrupt_file'
    return { completed: { present: true, entries: 0, anomalies: [anomaly(code, 'completed.json is not valid JSON', { path })] }, byPath }
  }
  if (!isRecord(value)) {
    return { completed: { present: true, entries: 0, anomalies: [anomaly('corrupt_file', 'completed.json must be a JSON object', { path })] }, byPath }
  }

  const anomalies: P35Anomaly[] = []
  const entries = Object.keys(value).length
  const expected = new Set<string>()
  for (const name of ['natural', 'retrieval'] as const) {
    for (const itemId of derived.subtasks[name].itemIds) expected.add(completedPathOf(name, itemId))
  }

  for (const [key, rawSha] of Object.entries(value)) {
    if (!expected.has(key)) {
      anomalies.push(anomaly('completed_extra', 'completed.json has an entry for an unexpected file: ' + key, { path }))
      continue
    }
    if (typeof rawSha !== 'string' || !/^[0-9a-fA-F]{64}$/.test(rawSha)) {
      anomalies.push(anomaly('invalid_field', 'completed.json entry for ' + key + ' must be a SHA-256 hex string', { path }))
      continue
    }
    const sha = rawSha.toLowerCase()
    byPath.set(key, sha)
    const abs = join(runDir, key)
    const fileRead = readBytes(abs)
    if (fileRead.state === 'missing') {
      anomalies.push(anomaly('completed_missing', 'file listed in completed.json is missing: ' + key, { path: abs }))
      continue
    }
    if (fileRead.state === 'error') {
      anomalies.push(anomaly('corrupt_file', 'file listed in completed.json could not be read: ' + key, { path: abs }))
      continue
    }
    if (hashBytes(fileRead.bytes) !== sha) {
      anomalies.push(anomaly('completed_mismatch', 'completed.json sha256 does not match ' + key, { path: abs }))
    }
  }

  for (const rel of expected) {
    if (!Object.prototype.hasOwnProperty.call(value, rel)) {
      anomalies.push(anomaly('completed_missing', 'completed.json has no entry for expected file ' + rel, { path: join(runDir, rel) }))
    }
  }
  return { completed: { present: true, entries, anomalies }, byPath }
}

function scanSubtask(
  runDir: string,
  name: ResearchPart35SubtaskName,
  spec: P35ExpectedSubtask,
  completedByPath: ReadonlyMap<string, string>,
  crossAnomalies: P35Anomaly[],
): P35SubtaskScan {
  const relativePrefix = name === 'natural' ? 'by_item/' : 'retrieval/by_item/'
  const directory = name === 'natural' ? join(runDir, 'by_item') : join(runDir, 'retrieval', 'by_item')
  const anomalies: P35Anomaly[] = []
  const evidencePaths: string[] = []
  const missingIds: string[] = []
  const states = new Map<string, ItemState>()
  let latestMtime: number | undefined

  for (const itemId of spec.itemIds) {
    const path = join(directory, itemId + '.json')
    const read = readBytes(path)
    if (read.state === 'missing') { missingIds.push(itemId); continue }
    if (read.state === 'error') {
      anomalies.push(anomaly('corrupt_file', 'item file could not be read', { subtask: name, itemId, path }))
      evidencePaths.push(path)
      continue
    }
    evidencePaths.push(path)
    try {
      const stats = statSync(path)
      if (stats.isFile() && (latestMtime === undefined || stats.mtimeMs > latestMtime)) latestMtime = stats.mtimeMs
    } catch {
      // The successful read is enough evidence that the file exists.
    }
    const parsed = parseItemPayload(read.bytes, { subtask: name, itemId, path })
    if (parsed.rows === undefined) {
      for (const itemAnomaly of parsed.anomalies) anomalies.push(itemAnomaly)
      continue
    }
    const validation = validateItemRows(name, spec, itemId, path, parsed.rows)
    for (const itemAnomaly of validation.anomalies) anomalies.push(itemAnomaly)
    states.set(itemId, {
      valid: validation.anomalies.length === 0 && validation.allCovered && parsed.rows.length === spec.rowsPerItem,
      rowCount: parsed.rows.length,
      sha256: hashBytes(read.bytes),
      occurrences: validation.occurrences,
    })
  }

  // Duplicate keys anywhere in this subtask (same file or across files) invalidate
  // every item involved. Missing conditions were already reported above: a
  // duplicate never masks a missing key.
  const occurrencesByKey = new Map<string, Array<{ itemId: string; row: number; path: string }>>()
  for (const [itemId, state] of states) {
    const path = join(directory, itemId + '.json')
    for (const occurrence of state.occurrences) {
      const list = occurrencesByKey.get(occurrence.key)
      const entry = { itemId, row: occurrence.row, path }
      if (list === undefined) occurrencesByKey.set(occurrence.key, [entry])
      else list.push(entry)
    }
  }
  for (const [key, list] of occurrencesByKey) {
    if (list.length <= 1) continue
    const involved = [...new Set(list.map(occurrence => occurrence.itemId))]
    for (const itemId of involved) {
      const state = states.get(itemId)
      if (state !== undefined) state.valid = false
      const first = list.find(occurrence => occurrence.itemId === itemId)
      if (first === undefined) continue
      anomalies.push(anomaly('duplicate_key', 'row key is duplicated within this subtask: ' + key.split(KEY_SEP).join(' | '), {
        subtask: name, itemId, path: first.path, row: first.row,
      }))
    }
    if (involved.length > 1) {
      const first = list[0]!
      crossAnomalies.push(anomaly('duplicate_key', 'row key is duplicated across item files in this subtask', {
        subtask: name, itemId: first.itemId, path: first.path, row: first.row,
      }))
    }
  }

  const verifiedIds: string[] = []
  let verifiedRows = 0
  for (const itemId of spec.itemIds) {
    const state = states.get(itemId)
    if (state === undefined || !state.valid) continue
    const expectedSha = completedByPath.get(relativePrefix + itemId + '.json')
    if (expectedSha === undefined || expectedSha !== state.sha256) continue
    verifiedIds.push(itemId)
    verifiedRows += state.rowCount
  }

  const result: P35SubtaskScan = {
    verifiedItems: verifiedIds.length,
    verifiedRows,
    verifiedIds,
    missingIds,
    anomalies,
    evidencePaths,
  }
  if (latestMtime !== undefined) result.lastProgressAt = new Date(latestMtime).toISOString()
  return result
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function scanAnalysisFile(
  runDir: string,
  identity: P35Identity,
  runSha: string | undefined,
  completedSha: string | undefined,
): P35Scan['analysis'] {
  const path = join(runDir, 'analysis.json')
  const read = readBytes(path)
  if (read.state === 'missing') return { present: false, ok: false, anomalies: [] }
  if (read.state === 'error') return { present: true, ok: false, anomalies: [anomaly('corrupt_file', 'analysis.json could not be read', { path })] }
  const text = read.bytes.toString('utf8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const hits = findBareNonFinite(text)
    const code = hits.length > 0 ? 'non_finite_metric' : 'corrupt_file'
    return { present: true, ok: false, anomalies: [anomaly(code, 'analysis.json is not valid JSON', { path })] }
  }
  if (!isRecord(value)) return { present: true, ok: false, anomalies: [anomaly('corrupt_file', 'analysis.json must be a JSON object', { path })] }

  const anomalies: P35Anomaly[] = []

  const shaChecks: ReadonlyArray<[string, unknown, string | undefined]> = [
    ['plan_sha256', value.plan_sha256, identity.planSha256],
    ['frozen_sha256', value.frozen_sha256, identity.frozenSha256],
    ['run_sha256', value.run_sha256, runSha],
    ['complete_sha256', value.complete_sha256, completedSha],
  ]
  for (const [field, actual, expected] of shaChecks) {
    if (typeof actual !== 'string') {
      anomalies.push(anomaly('invalid_field', 'analysis.' + field + ' must be a string', { path }))
      continue
    }
    if (expected === undefined) {
      anomalies.push(anomaly('analysis_sha_mismatch', 'analysis.' + field + ' cannot be verified: the referenced file is missing', { path }))
      continue
    }
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      anomalies.push(anomaly('analysis_sha_mismatch', 'analysis.' + field + ' does not match the actual file sha256', { path }))
    }
  }

  let primary: P35Scan['analysis']['primary']
  const primaryRaw = value.primary
  if (!isRecord(primaryRaw) || !isNonEmptyString(primaryRaw.claim) || typeof primaryRaw.passed !== 'boolean' || !isNonEmptyString(primaryRaw.verdict)) {
    anomalies.push(anomaly('analysis_primary_invalid', 'analysis.primary must have claim, passed and verdict', { path }))
  } else {
    primary = { claim: primaryRaw.claim, passed: primaryRaw.passed, verdict: primaryRaw.verdict }
  }

  let comparisons: Record<string, { mean: number; median?: number; lo95: number; hi95: number }> | undefined
  const comparisonsRaw = value.comparisons
  if (!isRecord(comparisonsRaw)) {
    anomalies.push(anomaly('analysis_comparison_missing', 'analysis.comparisons must be an object', { path }))
  } else {
    const parsed: Record<string, { mean: number; median?: number; lo95: number; hi95: number }> = {}
    for (const [name, entry] of Object.entries(comparisonsRaw)) {
      if (!isRecord(entry) || !isFiniteNumber(entry.mean) || !isFiniteNumber(entry.lo95) || !isFiniteNumber(entry.hi95)) continue
      if (entry.median !== undefined && !isFiniteNumber(entry.median)) continue
      const item: { mean: number; median?: number; lo95: number; hi95: number } = { mean: entry.mean, lo95: entry.lo95, hi95: entry.hi95 }
      if (entry.median !== undefined) item.median = entry.median
      parsed[name] = item
    }
    for (const required of REQUIRED_COMPARISONS) {
      if (!Object.prototype.hasOwnProperty.call(comparisonsRaw, required)) {
        anomalies.push(anomaly('analysis_comparison_missing', 'analysis.comparisons is missing ' + required, { path }))
      } else if (parsed[required] === undefined) {
        anomalies.push(anomaly('analysis_comparison_invalid', 'analysis.comparisons.' + required + ' must have finite mean, lo95 and hi95', { path }))
      }
    }
    if (Object.keys(parsed).length > 0) comparisons = parsed
  }

  let tableSha256: Record<string, string> | undefined
  const tableRaw = value.table_sha256
  if (!isRecord(tableRaw)) {
    anomalies.push(anomaly('analysis_table_missing', 'analysis.table_sha256 must be an object', { path }))
  } else {
    const table: Record<string, string> = {}
    for (const [name, sha] of Object.entries(tableRaw)) {
      if (typeof sha === 'string') table[name] = sha
    }
    for (const file of TABLE_FILES) {
      const expectedSha = tableRaw[file]
      if (typeof expectedSha !== 'string') {
        anomalies.push(anomaly('analysis_table_missing', 'analysis.table_sha256 is missing ' + file, { path }))
        continue
      }
      const csvPath = join(runDir, file)
      const csvRead = readBytes(csvPath)
      if (csvRead.state !== 'read') {
        anomalies.push(anomaly('analysis_table_missing', 'table file is missing: ' + file, { path: csvPath }))
        continue
      }
      if (hashBytes(csvRead.bytes) !== expectedSha.toLowerCase()) {
        anomalies.push(anomaly('analysis_table_sha_mismatch', 'analysis.table_sha256.' + file + ' does not match the actual CSV sha256', { path: csvPath }))
      }
    }
    if (Object.keys(table).length > 0) tableSha256 = table
  }

  const ok = anomalies.length === 0 && primary !== undefined && comparisons !== undefined && tableSha256 !== undefined
  const result: P35Scan['analysis'] = { present: true, ok, anomalies }
  if (primary !== undefined) result.primary = primary
  if (comparisons !== undefined) result.comparisons = comparisons
  if (tableSha256 !== undefined) result.tableSha256 = tableSha256
  return result
}

function scanConsistencyFile(runDir: string): P35Scan['consistency'] {
  const path = join(runDir, 'consistency.json')
  const read = readBytes(path)
  if (read.state === 'missing') return { present: false, anomalies: [] }
  if (read.state === 'error') return { present: true, ok: false, anomalies: [anomaly('corrupt_file', 'consistency.json could not be read', { path })] }
  const text = read.bytes.toString('utf8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const hits = findBareNonFinite(text)
    const code = hits.length > 0 ? 'non_finite_metric' : 'corrupt_file'
    return { present: true, ok: false, anomalies: [anomaly(code, 'consistency.json is not valid JSON', { path })] }
  }
  if (!isRecord(value)) return { present: true, ok: false, anomalies: [anomaly('corrupt_file', 'consistency.json must be a JSON object', { path })] }

  const anomalies: P35Anomaly[] = []
  let ok = true
  for (const name of CONSISTENCY_BLOCKS) {
    const block = value[name]
    if (!isRecord(block)) {
      ok = false
      anomalies.push(anomaly('consistency_failed', 'consistency.' + name + ' block is missing or not an object', { path }))
      continue
    }
    if (name === 'identity') {
      const maxLogpDiff = block.max_logp_diff
      if (!isFiniteNumber(maxLogpDiff)) {
        ok = false
        anomalies.push(anomaly('consistency_failed', 'consistency.identity.max_logp_diff must be a finite number', { path }))
      } else if (maxLogpDiff > 1e-5) {
        ok = false
        anomalies.push(anomaly('consistency_failed', 'consistency.identity.max_logp_diff exceeds 1e-5', { path }))
      }
    } else {
      const delta = block.delta
      if (!isFiniteNumber(delta)) {
        ok = false
        anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.delta must be a finite number', { path }))
      } else if (Math.abs(delta) > 0.05) {
        ok = false
        anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.abs(delta) exceeds 0.05', { path }))
      }
      const kl = block.kl
      if (!isFiniteNumber(kl)) {
        ok = false
        anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.kl must be a finite number', { path }))
      } else if (kl > 0.02) {
        ok = false
        anomalies.push(anomaly('consistency_failed', 'consistency.' + name + '.kl exceeds 0.02', { path }))
      }
    }
  }
  return { present: true, ok, anomalies }
}

function scanRunFile(runDir: string, identity: P35Identity): P35Scan['run'] {
  const path = join(runDir, 'run.json')
  const read = readBytes(path)
  if (read.state === 'missing') return { present: false, anomalies: [] }
  if (read.state === 'error') return { present: true, anomalies: [anomaly('corrupt_file', 'run.json could not be read', { path })] }
  const text = read.bytes.toString('utf8')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const hits = findBareNonFinite(text)
    const code = hits.length > 0 ? 'non_finite_metric' : 'corrupt_file'
    return { present: true, anomalies: [anomaly(code, 'run.json is not valid JSON', { path })] }
  }
  if (!isRecord(value)) return { present: true, anomalies: [anomaly('corrupt_file', 'run.json must be a JSON object', { path })] }

  const anomalies: P35Anomaly[] = []
  const out: NonNullable<P35Scan['run']['identity']> = {}
  const stringFields: ReadonlyArray<['model' | 'revision' | 'dtype' | 'attention', string]> = [
    ['model', identity.model], ['revision', identity.revision], ['dtype', identity.dtype], ['attention', identity.attention],
  ]
  for (const [field, wanted] of stringFields) {
    const actual = value[field]
    if (typeof actual !== 'string') {
      anomalies.push(anomaly('invalid_field', 'run.json ' + field + ' must be a string', { path }))
      continue
    }
    out[field] = actual
    if (actual !== wanted) anomalies.push(anomaly('identity_mismatch', 'run.json ' + field + ' does not match the expected identity', { path }))
  }

  const seed = value.seed
  if (identity.seed !== undefined) {
    if (typeof seed !== 'number' || !Number.isFinite(seed)) {
      anomalies.push(anomaly('invalid_field', 'run.json seed must be a finite number', { path }))
    } else {
      out.seed = seed
      if (seed !== identity.seed) anomalies.push(anomaly('identity_mismatch', 'run.json seed does not match the expected identity', { path }))
    }
  } else if (seed !== undefined) {
    if (typeof seed !== 'number' || !Number.isFinite(seed)) anomalies.push(anomaly('invalid_field', 'run.json seed must be a finite number', { path }))
    else out.seed = seed
  }

  const data = value.data
  if (typeof data !== 'string') anomalies.push(anomaly('invalid_field', 'run.json data must be a string', { path }))
  else {
    out.data = data
    if (data !== identity.dataSha256) anomalies.push(anomaly('data_mismatch', 'run.json data does not equal identity.dataSha256', { path }))
  }

  const planSha = value.plan_sha256
  if (typeof planSha !== 'string') anomalies.push(anomaly('invalid_field', 'run.json plan_sha256 must be a string', { path }))
  else {
    out.planSha256 = planSha
    if (planSha !== identity.planSha256) anomalies.push(anomaly('identity_mismatch', 'run.json plan_sha256 does not match the expected identity', { path }))
  }

  const frozenSha = value.frozen_sha256
  if (typeof frozenSha !== 'string') anomalies.push(anomaly('invalid_field', 'run.json frozen_sha256 must be a string', { path }))
  else {
    out.frozenSha256 = frozenSha
    if (frozenSha !== identity.frozenSha256) anomalies.push(anomaly('identity_mismatch', 'run.json frozen_sha256 does not match the expected identity', { path }))
  }

  const weights = value.weights_sha256
  if (typeof weights === 'string') {
    out.weightsSha256 = weights
    if (identity.weightsSha256 !== undefined && weights !== identity.weightsSha256) {
      anomalies.push(anomaly('identity_mismatch', 'run.json weights_sha256 does not match the expected identity', { path }))
    }
  } else if (weights !== undefined) {
    anomalies.push(anomaly('invalid_field', 'run.json weights_sha256 must be a string', { path }))
  }

  return { present: true, identity: out, anomalies }
}

function scanDeviceFile(runDir: string): P35Scan['device'] {
  const path = join(runDir, 'device.json')
  const read = readBytes(path)
  if (read.state === 'missing') return { present: false }
  if (read.state === 'error') return { present: true }
  try {
    const value: unknown = JSON.parse(read.bytes.toString('utf8'))
    if (!isRecord(value)) return { present: true }
    const out: P35Scan['device'] = { present: true }
    if (typeof value.gpu === 'string') out.gpu = value.gpu
    if (typeof value.cuda === 'string') out.cuda = value.cuda
    return out
  } catch {
    return { present: true }
  }
}

function scanMarkerFile(runDir: string): P35Scan['marker'] {
  const path = join(runDir, 'last-test.json')
  const read = readBytes(path)
  if (read.state === 'missing') return { present: false }
  if (read.state === 'error') return { present: true }
  try {
    const value: unknown = JSON.parse(read.bytes.toString('utf8'))
    if (!isRecord(value)) return { present: true }
    const out: P35Scan['marker'] = { present: true }
    if (typeof value.action === 'string') out.action = value.action
    if (typeof value.time_utc === 'string') out.timeUtc = value.time_utc
    if (isFiniteNumber(value.peak_allocated)) out.peakAllocated = value.peak_allocated
    if (isFiniteNumber(value.peak_reserved)) out.peakReserved = value.peak_reserved
    return out
  } catch {
    return { present: true }
  }
}

/** Validate plan+manifest+frozen and return the deterministic, JSON-serialisable derivation. */
export function derivePart35Plan(
  plan: unknown,
  manifest: unknown,
  frozen: unknown,
  opts: { planSha256: string; manifestSha256: string; frozenSha256: string; schemeSha256?: string },
): P35Derived {
  if (!isRecord(plan)) invalid('plan must be a JSON object')
  if (!isRecord(manifest)) invalid('manifest must be a JSON object')
  if (!isRecord(frozen)) invalid('frozen must be a JSON object')
  if (!isRecord(opts)) invalid('opts must be an object')
  if (!isNonEmptyString(opts.planSha256)) invalid('opts.planSha256 must be a non-empty string')
  if (!isNonEmptyString(opts.manifestSha256)) invalid('opts.manifestSha256 must be a non-empty string')
  if (!isNonEmptyString(opts.frozenSha256)) invalid('opts.frozenSha256 must be a non-empty string')
  if (opts.schemeSha256 !== undefined && !isNonEmptyString(opts.schemeSha256)) invalid('opts.schemeSha256 must be a non-empty string when given')

  if (plan.version !== 'part3.5-v1') invalid('plan.version must be "part3.5-v1"')
  if (plan.data_manifest !== opts.manifestSha256) invalid('plan.data_manifest does not equal the supplied manifest SHA-256')
  // Contract note (verified against the real frozen files): plan.part3_calibration_frozen
  // is the SHA-256 of results/.../part3-v1/calibration/frozen.json (the Part 3
  // calibration freeze referenced by the Part 3.5 plan), NOT the Part 3.5
  // calibration frozen.json (ae1ef194...). The Part 3.5 frozen file is linked by
  // frozen.plan_sha256 === opts.planSha256 and by the shared s35/random vectors.
  if (typeof plan.part3_calibration_frozen !== 'string' || !/^[0-9a-fA-F]{64}$/.test(plan.part3_calibration_frozen)) {
    invalid('plan.part3_calibration_frozen must be the referenced Part 3 calibration SHA-256 hex string')
  }
  if (opts.schemeSha256 !== undefined && plan.scheme !== opts.schemeSha256) invalid('plan.scheme does not equal the supplied scheme SHA-256')
  if (frozen.plan_sha256 !== opts.planSha256) invalid('frozen.plan_sha256 does not equal the supplied plan SHA-256')
  if (Array.isArray(frozen.s35) && Array.isArray(plan.s35) && JSON.stringify(frozen.s35) !== JSON.stringify(plan.s35)) {
    invalid('frozen.s35 does not match plan.s35')
  }
  if (Array.isArray(frozen.random_allocations) && Array.isArray(plan.random_allocations) && JSON.stringify(frozen.random_allocations) !== JSON.stringify(plan.random_allocations)) {
    invalid('frozen.random_allocations does not match plan.random_allocations')
  }
  if (Array.isArray(frozen.calibration_docs) && typeof plan.calibration_documents === 'number' && frozen.calibration_docs.length !== plan.calibration_documents) {
    invalid('frozen.calibration_docs length does not match plan.calibration_documents')
  }

  const model = plan.model
  if (!isNonEmptyString(model)) invalid('plan.model must be a non-empty string')
  if (manifest.model !== undefined && manifest.model !== model) invalid('manifest.model does not match plan.model')

  const seed = plan.seed
  if (seed !== undefined && (typeof seed !== 'number' || !Number.isSafeInteger(seed))) invalid('plan.seed must be a finite integer when present')
  if (seed !== undefined && manifest.seed !== undefined && manifest.seed !== seed) invalid('manifest.seed does not match plan.seed')

  const randomSeeds = plan.random_seeds
  if (!Array.isArray(randomSeeds)) invalid('plan.random_seeds must be an array')
  for (let index = 0; index < randomSeeds.length; index++) {
    const value = randomSeeds[index]
    if (typeof value !== 'number' || !Number.isFinite(value)) invalid('plan.random_seeds[' + String(index) + '] must be a finite number')
  }
  const randomConditions = randomSeeds.map((_, index) => 'R' + String(index + 1).padStart(2, '0'))

  const documentsRaw = manifest.documents
  if (!Array.isArray(documentsRaw)) invalid('manifest.documents must be an array')
  const documents: Array<{ id: string; domain: string; split: string }> = []
  const seenDocIds = new Set<string>()
  for (let index = 0; index < documentsRaw.length; index++) {
    const raw = documentsRaw[index]
    if (!isRecord(raw)) invalid('manifest.documents[' + String(index) + '] must be an object')
    const id = raw.id
    const domain = raw.domain
    const split = raw.split
    if (!isSafeFileStem(id)) invalid('manifest.documents[' + String(index) + '].id must be a safe non-empty file-name stem')
    if (!isNonEmptyString(domain)) invalid('manifest.documents[' + String(index) + '].domain must be a non-empty string')
    if (!isNonEmptyString(split)) invalid('manifest.documents[' + String(index) + '].split must be a non-empty string')
    if (seenDocIds.has(id)) invalid('manifest.documents contains duplicate document ids')
    seenDocIds.add(id)
    documents.push({ id, domain, split })
  }
  const testDocs = documents.filter(document => document.split === 'test')
  if (testDocs.length === 0) invalid('manifest.documents has no split="test" documents')
  const naturalIds = testDocs.map(document => document.id)

  const distancesRaw = manifest.distances
  if (!Array.isArray(distancesRaw) || distancesRaw.length === 0) invalid('manifest.distances must be a non-empty array')
  const distances: number[] = []
  const seenDistances = new Set<number>()
  for (const distance of distancesRaw) {
    if (typeof distance !== 'number' || !Number.isSafeInteger(distance) || distance <= 0) invalid('manifest.distances must contain positive integers')
    if (seenDistances.has(distance)) invalid('manifest.distances must not contain duplicates')
    seenDistances.add(distance)
    distances.push(distance)
  }

  let retrievalIds: string[]
  if (Array.isArray(manifest.pairs)) {
    retrievalIds = []
    const seenPairs = new Set<string>()
    for (let index = 0; index < manifest.pairs.length; index++) {
      const pair = manifest.pairs[index]
      if (!isRecord(pair)) invalid('manifest.pairs[' + String(index) + '] must be an object')
      const id = pair.id
      const distance = pair.distance
      if (!isSafeFileStem(id)) invalid('manifest.pairs[' + String(index) + '].id must be a safe non-empty file-name stem')
      if (typeof distance !== 'number' || !Number.isSafeInteger(distance) || distance <= 0) invalid('manifest.pairs[' + String(index) + '].distance must be a positive integer')
      if (seenPairs.has(id)) invalid('manifest.pairs contains duplicate pair ids')
      seenPairs.add(id)
      retrievalIds.push(id)
    }
  } else if (typeof manifest.pairs === 'number') {
    if (!Number.isSafeInteger(manifest.pairs) || manifest.pairs < 0) invalid('manifest.pairs must be a non-negative integer count')
    const englishDocs = testDocs.filter(document => document.domain === 'en')
    if (englishDocs.length === 0) invalid('manifest.documents has no domain="en" split="test" documents for the retrieval pairs')
    retrievalIds = []
    for (const document of englishDocs) {
      for (const distance of distances) retrievalIds.push(document.id + '-d' + String(distance))
    }
    if (manifest.pairs !== retrievalIds.length) invalid('manifest.pairs does not equal the derived retrieval pair count')
  } else {
    invalid('manifest.pairs must be a number (pair count)')
  }
  if (new Set(retrievalIds).size !== retrievalIds.length) invalid('derived retrieval item ids contain duplicates')

  if (plan.test_documents !== undefined && plan.test_documents !== naturalIds.length) {
    invalid('plan.test_documents does not equal the number of split="test" manifest documents')
  }
  if (plan.retrieval_pairs !== undefined && plan.retrieval_pairs !== retrievalIds.length) {
    invalid('plan.retrieval_pairs does not equal the derived retrieval pair count')
  }

  const conditionsNatural = [...FIXED_CONDITIONS, ...randomConditions, FINAL_CONDITION]
  const conditionsRetrieval = [...FIXED_CONDITIONS, FINAL_CONDITION]
  if (conditionsNatural.length !== 16) invalid('derived natural condition count must be 16 (7 fixed + random_seeds + D26)')
  if (conditionsRetrieval.length !== 8) invalid('derived retrieval condition count must be 8')
  if (new Set(conditionsNatural).size !== conditionsNatural.length) invalid('derived natural conditions contain duplicates')
  if (new Set(conditionsRetrieval).size !== conditionsRetrieval.length) invalid('derived retrieval conditions contain duplicates')

  const naturalVariants = 1
  const retrievalVariants = 2
  const naturalRowsPerItem = conditionsNatural.length * naturalVariants
  const retrievalRowsPerItem = conditionsRetrieval.length * retrievalVariants
  const naturalExpectedRows = naturalIds.length * naturalRowsPerItem
  const retrievalExpectedRows = retrievalIds.length * retrievalRowsPerItem

  if (naturalIds.length !== ACCEPTANCE.naturalItems || naturalExpectedRows !== ACCEPTANCE.naturalRows) {
    invalid('derived natural subtask does not match the frozen acceptance expectation (32 items, 512 rows)')
  }
  if (retrievalIds.length !== ACCEPTANCE.retrievalItems || retrievalExpectedRows !== ACCEPTANCE.retrievalRows) {
    invalid('derived retrieval subtask does not match the frozen acceptance expectation (32 items, 512 rows)')
  }

  const expected = plan.expected
  if (expected !== undefined) {
    if (!isRecord(expected)) invalid('plan.expected must be an object when present')
    if (typeof expected.test_natural_rows === 'number' && expected.test_natural_rows !== naturalExpectedRows) {
      invalid('plan.expected.test_natural_rows does not equal the derived natural row count')
    }
    if (typeof expected.retrieval_variant_rows === 'number' && expected.retrieval_variant_rows !== retrievalExpectedRows) {
      invalid('plan.expected.retrieval_variant_rows does not equal the derived retrieval row count')
    }
  }

  const totalItems = naturalIds.length + retrievalIds.length
  const totalRows = naturalExpectedRows + retrievalExpectedRows
  const expectedCompletedFiles = totalItems
  if (totalItems !== ACCEPTANCE.totalItems || totalRows !== ACCEPTANCE.totalRows) {
    invalid('derived part35 totals do not match the frozen acceptance expectation (64 items, 1024 rows)')
  }

  const natural: P35ExpectedSubtask = {
    name: 'natural',
    itemIds: naturalIds,
    conditions: conditionsNatural,
    variants: naturalVariants,
    rowsPerItem: naturalRowsPerItem,
    expectedRows: naturalExpectedRows,
  }
  const retrieval: P35ExpectedSubtask = {
    name: 'retrieval',
    itemIds: retrievalIds,
    conditions: conditionsRetrieval,
    variants: retrievalVariants,
    rowsPerItem: retrievalRowsPerItem,
    expectedRows: retrievalExpectedRows,
  }
  return {
    schemaVersion: 1,
    subtasks: { natural, retrieval },
    totalItems,
    totalRows,
    expectedCompletedFiles,
    conditionsNatural,
    conditionsRetrieval,
  }
}

/** Read-only scan. Never throws for missing, malformed or inconsistent result files. */
export function scanPart35Results(runDir: string, derived: P35Derived, identity: P35Identity): P35Scan {
  const completedScan = scanCompletedFile(runDir, derived)
  const crossAnomalies: P35Anomaly[] = []
  const natural = scanSubtask(runDir, 'natural', derived.subtasks.natural, completedScan.byPath, crossAnomalies)
  const retrieval = scanSubtask(runDir, 'retrieval', derived.subtasks.retrieval, completedScan.byPath, crossAnomalies)

  const run = scanRunFile(runDir, identity)
  const consistency = scanConsistencyFile(runDir)
  const runSha = shaOfFile(join(runDir, 'run.json'))
  const completedSha = shaOfFile(join(runDir, 'completed.json'))
  const analysis = scanAnalysisFile(runDir, identity, runSha, completedSha)
  const device = scanDeviceFile(runDir)
  const marker = scanMarkerFile(runDir)

  const anomalies: P35Anomaly[] = [
    ...completedScan.completed.anomalies,
    ...analysis.anomalies,
    ...consistency.anomalies,
    ...run.anomalies,
    ...crossAnomalies,
  ]

  return {
    subtasks: { natural, retrieval },
    completed: completedScan.completed,
    analysis,
    consistency,
    run,
    device,
    marker,
    anomalies,
  }
}
