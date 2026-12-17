/**
 * Part 3.5 research-project asset inventory and migration helpers.
 *
 * Pure / filesystem-only: nothing here runs Python, CUDA, a model, the network
 * or a research script. The source directory is read-only by contract;
 * copyMigration only ever writes under destinationRoot and never overwrites a
 * destination file that already has different content (it reports a mismatch).
 *
 * Categories returned by classifyMigrationPath:
 *   docs          root-level markdown (README / RUN / research notes / plans / reports)
 *   code          scripts/** (minus caches) plus root metadata (requirements.txt, .gitignore)
 *   data          data/** (part35b-v1 active; part35-v1 retired draft)
 *   frozen-plan   results/** plan.json / frozen.json / checks.json / *plan*.json
 *   results       everything else under results/**
 *   work-evidence research evidence under work/** (logs, telemetry, plans, probes)
 *   work-temp     coordination markers under work/** (excluded)
 *   model-config  models/model_manifest.json plus LICENSE / README / config / tokenizer
 *   model-weights models/<name>/*.safetensors etc. (excluded: external-asset)
 *   env           .venv/**, .runtime/** (excluded)
 *   cache         __pycache__/**, *.pyc, work/pip-cache/**, work/install.log, .git (excluded)
 *   benchmarks    benchmarks/**
 *   other         anything not covered above (kept, not excluded)
 *
 * @module dsh-workstation/host/research-migration
 */
import { createHash } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import type { Dirent } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { ResearchCheck } from '../shared/research.ts'
import type {
  MigrationEntry,
  MigrationSourceManifest,
  MigrationVerificationReport,
  ResearchModelAsset,
} from '../shared/research-part35.ts'

/** Result of classifying one source-relative path. */
export interface MigrationPathClassification {
  readonly category: string
  readonly excluded: boolean
  readonly exclusionReason?: string
  readonly licenseHint?: string
}

/** Optional classifier override for buildSourceManifest. */
export type MigrationPathClassifier = (relPath: string) => MigrationPathClassification | undefined

export interface BuildSourceManifestOptions {
  readonly now?: () => Date
  /** Replaces the built-in classifier for a path; return undefined to fall back. */
  readonly excludeRules?: MigrationPathClassifier
  /** When false, excluded files are recorded with sha256 '' instead of being hashed. */
  readonly hashExcluded?: boolean
}

export interface MigrationRunOptions {
  readonly now?: () => Date
}

const MODEL_WEIGHT_EXT = /\.(safetensors|bin|pt|pth|ckpt|gguf|onnx)$/i
const WORK_TEMP_EXT = /\.(ready|out|err|request|tmp|lock|pid)$/i

const RETIRED_DRAFT = 'data/part35-v1'
const ACTIVE_TEST_SET = 'data/part35b-v1'
const EARLIER_DATA: readonly string[] = ['data/v1', 'data/part3-v1']

type Mismatch = { path: string; expected: string; actual: string }
interface FileFact { readonly rel: string; readonly size: number }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalize a relative path to forward slashes without leading './' or '/' . */
export function normalizeMigrationPath(relPath: string): string {
  let p = relPath.replace(/\\/g, '/').trim()
  while (p.startsWith('./')) p = p.slice(2)
  p = p.replace(/^\/+/, '').replace(/\/+/g, '/')
  if (p.length > 1) p = p.replace(/\/+$/, '')
  return p
}

function baseName(p: string): string {
  const index = p.lastIndexOf('/')
  return index >= 0 ? p.slice(index + 1) : p
}

function isFrozenPlanPath(p: string): boolean {
  const base = baseName(p)
  if (base === 'plan.json' || base === 'frozen.json' || base === 'checks.json') return true
  return /plan/i.test(base) && base.endsWith('.json')
}

/**
 * Classify a source-relative path into a migration category and exclusion state.
 * Pure: no filesystem access. Accepts either slash style.
 */
export function classifyMigrationPath(relPath: string): MigrationPathClassification {
  const p = normalizeMigrationPath(relPath)
  if (p === '') return { category: 'other', excluded: false }
  const segments = p.split('/')
  const base = segments[segments.length - 1] ?? ''

  // A .git directory must not exist in the research source; if it does, report it.
  if (segments.includes('.git')) {
    return { category: 'cache', excluded: true, exclusionReason: 'git-metadata' }
  }
  if (p === '.venv' || p.startsWith('.venv/')) {
    return { category: 'env', excluded: true, exclusionReason: 'environment' }
  }
  if (p === '.runtime' || p.startsWith('.runtime/')) {
    return { category: 'env', excluded: true, exclusionReason: 'environment' }
  }
  if (segments.includes('__pycache__') || /\.(pyc|pyo)$/i.test(base)) {
    return { category: 'cache', excluded: true, exclusionReason: 'pycache' }
  }

  if (p.startsWith('work/')) {
    if (p.startsWith('work/pip-cache/')) {
      return { category: 'cache', excluded: true, exclusionReason: 'pip-cache' }
    }
    if (p === 'work/install.log') {
      return { category: 'cache', excluded: true, exclusionReason: 'install-log' }
    }
    if (WORK_TEMP_EXT.test(base)) {
      return { category: 'work-temp', excluded: true, exclusionReason: 'work-temp' }
    }
    return { category: 'work-evidence', excluded: false }
  }

  if (p.startsWith('models/')) {
    const name = segments.length >= 3 ? segments[1] : undefined
    const hint = name !== undefined
      ? 'Apache-2.0 (models/' + name + '/LICENSE)'
      : 'Apache-2.0 (see per-model LICENSE)'
    if (p === 'models/model_manifest.json') {
      return { category: 'model-config', excluded: false, licenseHint: hint }
    }
    if (MODEL_WEIGHT_EXT.test(base)) {
      return { category: 'model-weights', excluded: true, exclusionReason: 'external-asset', licenseHint: hint }
    }
    return { category: 'model-config', excluded: false, licenseHint: hint }
  }

  if (p.startsWith('results/')) {
    if (isFrozenPlanPath(p)) return { category: 'frozen-plan', excluded: false }
    return { category: 'results', excluded: false }
  }

  if (p.startsWith('data/')) {
    return { category: 'data', excluded: false, licenseHint: 'internal research corpus; do not redistribute externally' }
  }
  if (p.startsWith('scripts/')) return { category: 'code', excluded: false }
  if (p.startsWith('benchmarks/')) return { category: 'benchmarks', excluded: false }

  if (base.endsWith('.md')) return { category: 'docs', excluded: false }
  if (p === 'requirements.txt' || p === '.gitignore') return { category: 'code', excluded: false }

  return { category: 'other', excluded: false }
}

/**
 * Whether an entry belongs to the currently active dataset snapshot. Only the
 * earlier datasets (data/v1, data/part3-v1) and the retired draft
 * (data/part35-v1) are inactive; data/part35b-v1 and everything else stay active.
 */
export function isActiveMigrationEntry(relPath: string): boolean {
  const p = normalizeMigrationPath(relPath)
  if (p === RETIRED_DRAFT || p.startsWith(RETIRED_DRAFT + '/')) return false
  for (const prefix of EARLIER_DATA) {
    if (p === prefix || p.startsWith(prefix + '/')) return false
  }
  return true
}

function sha256File(absPath: string): string {
  const hash = createHash('sha256')
  const fd = openSync(absPath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let bytesRead = 0
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function sha256FileIfPresent(absPath: string): string | null {
  try {
    if (!existsSync(absPath)) return null
    if (!statSync(absPath).isFile()) return null
    return sha256File(absPath)
  } catch {
    return null
  }
}

function listFilesRecursive(root: string): FileFact[] {
  const out: FileFact[] = []
  const pending: string[] = ['']
  while (pending.length > 0) {
    const relDir = pending.pop()
    if (relDir === undefined) break
    const absDir = relDir === '' ? root : join(root, relDir)
    let entries: Dirent[]
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : relDir + '/' + entry.name
      const abs = join(root, rel)
      if (entry.isDirectory()) {
        pending.push(rel)
        continue
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      let size = 0
      try {
        size = statSync(abs).size
      } catch {
        continue
      }
      out.push({ rel, size })
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return out
}

function computeRetiredDrafts(entries: readonly MigrationEntry[]): string[] {
  const drafts: string[] = []
  if (entries.some(entry => entry.path === RETIRED_DRAFT || entry.path.startsWith(RETIRED_DRAFT + '/'))) {
    drafts.push(RETIRED_DRAFT)
  }
  return drafts
}

/**
 * Build a full, deterministic source manifest: per-file sha256 and size,
 * category, active flag, exclusion reason and license hint.
 */
export function buildSourceManifest(
  sourceRoot: string,
  opts: BuildSourceManifestOptions = {},
): MigrationSourceManifest {
  const root = resolve(sourceRoot)
  const now = opts.now ?? (() => new Date())
  const hashExcluded = opts.hashExcluded ?? true
  const files = listFilesRecursive(root)

  const entries: MigrationEntry[] = []
  const categories: Record<string, { files: number; bytes: number }> = {}
  const excluded: { path: string; reason: string }[] = []
  let totalBytes = 0

  for (const fact of files) {
    const classification = opts.excludeRules?.(fact.rel) ?? classifyMigrationPath(fact.rel)
    const isExcluded = classification.excluded
    const sha256 = !isExcluded || hashExcluded ? sha256File(join(root, fact.rel)) : ''
    const entry: MigrationEntry = {
      path: fact.rel,
      size: fact.size,
      sha256,
      category: classification.category,
      active: isActiveMigrationEntry(fact.rel),
      excluded: isExcluded,
      ...(classification.exclusionReason !== undefined ? { exclusionReason: classification.exclusionReason } : {}),
      ...(classification.licenseHint !== undefined ? { licenseHint: classification.licenseHint } : {}),
    }
    entries.push(entry)
    totalBytes += fact.size
    const bucket = categories[classification.category] ?? { files: 0, bytes: 0 }
    bucket.files += 1
    bucket.bytes += fact.size
    categories[classification.category] = bucket
    if (isExcluded) excluded.push({ path: fact.rel, reason: classification.exclusionReason ?? 'excluded' })
  }

  return {
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    sourceRoot: root,
    totalFiles: entries.length,
    totalBytes,
    categories,
    excluded,
    entries,
    retiredDrafts: computeRetiredDrafts(entries),
  }
}

function isSafeRelativePath(p: string): boolean {
  if (p.length === 0) return false
  if (isAbsolute(p)) return false
  if (/^[A-Za-z]:/.test(p)) return false
  if (p.includes('\\')) return false
  for (const segment of p.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false
  }
  return true
}

function assertSafeRoots(src: string, dst: string): void {
  const a = src.toLowerCase().replace(/[\\/]+$/, '')
  const b = dst.toLowerCase().replace(/[\\/]+$/, '')
  if (a === b) throw new Error('migration destination must differ from sourceRoot')
  if (b.startsWith(a + sep)) throw new Error('migration destination must not be inside sourceRoot')
}

interface SourceCheck {
  readonly ok: boolean
  readonly mismatches: Mismatch[]
}

function checkSourceUnchanged(sourceRoot: string, manifest: MigrationSourceManifest): SourceCheck {
  const mismatches: Mismatch[] = []
  const known = new Map<string, MigrationEntry>()
  for (const entry of manifest.entries) known.set(entry.path, entry)
  const seen = new Set<string>()
  for (const fact of listFilesRecursive(sourceRoot)) {
    seen.add(fact.rel)
    const entry = known.get(fact.rel)
    if (entry === undefined) {
      mismatches.push({ path: fact.rel, expected: 'not in manifest', actual: 'present (' + fact.size + ' B)' })
      continue
    }
    if (entry.size !== fact.size) {
      mismatches.push({ path: fact.rel, expected: 'size ' + entry.size, actual: 'size ' + fact.size })
      continue
    }
    if (entry.sha256.length > 0) {
      let actual = '<unreadable>'
      try {
        actual = sha256File(join(sourceRoot, fact.rel))
      } catch {
        actual = '<unreadable>'
      }
      if (actual !== entry.sha256) mismatches.push({ path: fact.rel, expected: entry.sha256, actual })
    }
  }
  for (const entry of manifest.entries) {
    if (!seen.has(entry.path)) mismatches.push({ path: entry.path, expected: entry.sha256, actual: '<missing>' })
  }
  return { ok: mismatches.length === 0, mismatches }
}

function retiredDraftCheck(manifest: MigrationSourceManifest): { ok: boolean; evidence: string[] } {
  const hasDraft = manifest.retiredDrafts.includes(RETIRED_DRAFT)
  const draftEntries = manifest.entries.filter(
    entry => entry.path === RETIRED_DRAFT || entry.path.startsWith(RETIRED_DRAFT + '/'))
  const activeEntries = manifest.entries.filter(
    entry => entry.path === ACTIVE_TEST_SET || entry.path.startsWith(ACTIVE_TEST_SET + '/'))
  const draftInactive = draftEntries.length > 0 && draftEntries.every(entry => !entry.active)
  const activeFlag = activeEntries.every(entry => entry.active)
  const ok = hasDraft && draftInactive && activeFlag
  return {
    ok,
    evidence: [
      'retiredDrafts=' + JSON.stringify(manifest.retiredDrafts),
      'data/part35-v1 entries=' + draftEntries.length + ' allInactive=' + draftInactive,
      'data/part35b-v1 entries=' + activeEntries.length + ' allActive=' + activeFlag,
    ],
  }
}

/**
 * Recompute the verification report from the manifest and the current filesystem.
 * Never copies or writes anything.
 */
export function verifyMigration(
  sourceRoot: string,
  destinationRoot: string,
  manifest: MigrationSourceManifest,
  opts: MigrationRunOptions = {},
): MigrationVerificationReport {
  const src = resolve(sourceRoot)
  const dst = resolve(destinationRoot)
  const now = opts.now ?? (() => new Date())

  const included = manifest.entries.filter(entry => !entry.excluded)
  const excludedEntries = manifest.entries.filter(entry => entry.excluded)
  const includedPaths = new Set(included.map(entry => entry.path))
  const excludedPaths = new Set(excludedEntries.map(entry => entry.path))
  const expectedFiles = included.length
  const expectedBytes = included.reduce((total, entry) => total + entry.size, 0)

  const contentMismatches: Mismatch[] = []
  let copiedFiles = 0
  let copiedBytes = 0

  for (const entry of included) {
    if (!isSafeRelativePath(entry.path)) {
      contentMismatches.push({ path: entry.path, expected: entry.sha256, actual: '<unsafe-path>' })
      continue
    }
    const actual = sha256FileIfPresent(join(dst, entry.path))
    if (actual === null) {
      contentMismatches.push({ path: entry.path, expected: entry.sha256, actual: '<missing>' })
      continue
    }
    copiedFiles += 1
    copiedBytes += entry.size
    if (actual !== entry.sha256) {
      contentMismatches.push({ path: entry.path, expected: entry.sha256, actual })
    }
  }

  const excludedViolations: Mismatch[] = []
  for (const entry of excludedEntries) {
    if (!isSafeRelativePath(entry.path)) continue
    if (existsSync(join(dst, entry.path))) {
      excludedViolations.push({
        path: entry.path,
        expected: 'excluded:' + (entry.exclusionReason ?? 'excluded'),
        actual: 'present',
      })
    }
  }

  const extraFiles: Mismatch[] = []
  for (const fact of listFilesRecursive(dst)) {
    if (includedPaths.has(fact.rel) || excludedPaths.has(fact.rel)) continue
    extraFiles.push({ path: fact.rel, expected: 'not in manifest', actual: 'present (' + fact.size + ' B)' })
  }

  const source = checkSourceUnchanged(src, manifest)
  const sourceUnchanged = source.ok
  const draft = retiredDraftCheck(manifest)

  const checks: ResearchCheck[] = [
    {
      id: 'MIG-01',
      label: '源目录未变（逐文件 size/sha256 与 manifest 一致）',
      scope: 'program_completion',
      ok: sourceUnchanged,
      evidence: sourceUnchanged
        ? ['sourceRoot=' + src, 'files=' + manifest.totalFiles]
        : source.mismatches.slice(0, 20).map(m => m.path),
      ...(sourceUnchanged ? {} : { note: source.mismatches.length + ' source difference(s) since manifest' }),
    },
    {
      id: 'MIG-02',
      label: '复制数量/字节与 manifest 非排除项一致',
      scope: 'program_completion',
      ok: copiedFiles === expectedFiles && copiedBytes === expectedBytes,
      evidence: [
        'expectedFiles=' + expectedFiles,
        'copiedFiles=' + copiedFiles,
        'expectedBytes=' + expectedBytes,
        'copiedBytes=' + copiedBytes,
      ],
    },
    {
      id: 'MIG-03',
      label: '逐文件 SHA-256 一致（非排除项）',
      scope: 'program_completion',
      ok: contentMismatches.length === 0,
      evidence: contentMismatches.slice(0, 20).map(m => m.path + ' expected=' + m.expected + ' actual=' + m.actual),
      note: contentMismatches.length === 0
        ? 'all ' + expectedFiles + ' included files match'
        : contentMismatches.length + ' mismatch(es)',
    },
    {
      id: 'MIG-04',
      label: '排除项未复制（目标只含非排除项）',
      scope: 'program_completion',
      ok: excludedViolations.length === 0 && extraFiles.length === 0,
      evidence: [
        ...excludedViolations.slice(0, 20).map(m => m.path),
        ...extraFiles.slice(0, 20).map(m => m.path),
      ],
      note: excludedViolations.length === 0 && extraFiles.length === 0
        ? 'no excluded or stray files in destination'
        : 'excluded=' + excludedViolations.length + ' extra=' + extraFiles.length,
    },
    {
      id: 'MIG-05',
      label: '停用草稿未当正式（data/part35-v1 非活动，data/part35b-v1 活动）',
      scope: 'program_completion',
      ok: draft.ok,
      evidence: draft.evidence,
    },
  ]

  const mismatches: Mismatch[] = [
    ...source.mismatches,
    ...contentMismatches,
    ...excludedViolations,
    ...extraFiles,
  ]

  return {
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    sourceRoot: src,
    destinationRoot: dst,
    copiedFiles,
    copiedBytes,
    mismatches,
    ok: checks.every(check => check.ok) && mismatches.length === 0,
    sourceUnchanged,
    checks,
  }
}

/**
 * Copy every non-excluded manifest entry to destinationRoot, preserving relative
 * paths, then verify. Existing destination files are never overwritten: an
 * identical file is left in place, a differing one becomes a mismatch.
 */
export function copyMigration(
  sourceRoot: string,
  destinationRoot: string,
  manifest: MigrationSourceManifest,
  opts: MigrationRunOptions = {},
): MigrationVerificationReport {
  const src = resolve(sourceRoot)
  const dst = resolve(destinationRoot)
  assertSafeRoots(src, dst)

  for (const entry of manifest.entries) {
    if (entry.excluded) continue
    if (!isSafeRelativePath(entry.path)) continue
    const from = join(src, entry.path)
    const to = join(dst, entry.path)
    if (existsSync(to)) continue
    if (!existsSync(from)) continue
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(from, to)
  }

  return verifyMigration(src, dst, manifest, opts)
}

/**
 * Build the read-only model registry from models/model_manifest.json. Weights
 * stay in place (absolute source path, readOnly: true); only metadata and the
 * license path are recorded.
 */
export function buildModelRegistry(sourceRoot: string): readonly ResearchModelAsset[] {
  const root = resolve(sourceRoot)
  const manifestPath = join(root, 'models', 'model_manifest.json')
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const list: unknown[] | null = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.models)
      ? parsed.models
      : null
  if (list === null) throw new Error('model_manifest.json must be an array of models')

  const assets: ResearchModelAsset[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const modelId = typeof item.model_id === 'string' ? item.model_id : ''
    const revision = typeof item.revision === 'string' ? item.revision : ''
    const files = Array.isArray(item.files) ? item.files : []
    let weightsSha256 = ''
    let sizeBytes = 0
    for (const file of files) {
      if (!isRecord(file) || file.path !== 'model.safetensors') continue
      if (typeof file.digest === 'string') weightsSha256 = file.digest
      if (typeof file.size === 'number') sizeBytes = file.size
      break
    }
    const dirName = modelId.split('/').filter(segment => segment.length > 0).pop() ?? modelId
    const modelDir = join(root, 'models', dirName)
    const licensePath = join(modelDir, 'LICENSE')
    assets.push({
      modelId,
      revision,
      weightsSha256,
      sizeBytes,
      path: join(modelDir, 'model.safetensors'),
      ...(existsSync(licensePath) ? { licensePath } : {}),
      readOnly: true,
      note: 'in-place read-only reference; weights are not copied into git (pinned by models/model_manifest.json)',
    })
  }
  return assets
}

/** Write a JSON document (pretty-printed, trailing newline) creating parent dirs. */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}
