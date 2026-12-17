/**
 * Acceptance tests for the Part 3.5 research-project migration helpers.
 *
 * Every fixture is a small tree built from scratch under the OS temporary
 * directory. The real research source directory is never touched or copied.
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildModelRegistry,
  buildSourceManifest,
  classifyMigrationPath,
  copyMigration,
  verifyMigration,
  writeJson,
} from '../src/host/research-migration.ts'

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

const tempDirs: string[] = []

// Prefer the OS temp dir, but tolerate an empty environment where os.tmpdir()
// would return a bogus relative path (e.g. 'undefined\\temp').
const fallbackTempBase = join(process.cwd(), '.research-migration-tmp')
const tempBase = (() => {
  const envBase = process.env.TEMP ?? process.env.TMP ?? process.env.TMPDIR
  if (envBase !== undefined && envBase.length > 0) return envBase
  const fromOs = tmpdir()
  if (fromOs.length > 0 && !fromOs.includes('undefined')) return fromOs
  return fallbackTempBase
})()

function makeTempDir(): string {
  mkdirSync(tempBase, { recursive: true })
  const dir = mkdtempSync(join(tempBase, 'dsh-research-migration-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
  if (tempBase === fallbackTempBase) rmSync(tempBase, { recursive: true, force: true })
})

function put(root: string, rel: string, content: string | Buffer): void {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel === '' ? entry.name : rel + '/' + entry.name
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs, childRel)
      else out[childRel] = sha256(readFileSync(abs))
    }
  }
  walk(root, '')
  return out
}

const WEIGHTS_06 = 'WEIGHTS-06'
const WEIGHTS_17 = 'WEIGHTS-17'

function modelManifest(): string {
  return JSON.stringify([
    {
      model_id: 'Qwen/Qwen3-0.6B-Base',
      revision: 'rev-06',
      files: [
        { path: 'LICENSE', size: 19, digest: 'a'.repeat(40), digest_type: 'git-blob-sha1' },
        { path: 'model.safetensors', size: Buffer.byteLength(WEIGHTS_06), digest: sha256(WEIGHTS_06), digest_type: 'sha256' },
      ],
    },
    {
      model_id: 'Qwen/Qwen3-1.7B-Base',
      revision: 'rev-17',
      files: [
        { path: 'LICENSE', size: 19, digest: 'a'.repeat(40), digest_type: 'git-blob-sha1' },
        { path: 'model.safetensors', size: Buffer.byteLength(WEIGHTS_17), digest: sha256(WEIGHTS_17), digest_type: 'sha256' },
      ],
    },
  ], null, 2)
}

function buildFixture(): string {
  const root = makeTempDir()
  // docs
  put(root, 'README.md', '# KV cache research\n')
  put(root, 'RUN.md', '# RUN\n')
  put(root, '研究记录-20261217.md', '研究记录\n')
  put(root, 'Part3.5实验方案-20261217.md', '方案\n')
  put(root, 'Part3.5实验报告-20261217.md', '报告\n')
  put(root, 'requirements.txt', 'torch==2.11.0\n')
  // code
  put(root, 'scripts/part35_plan.py', 'print(1)\n')
  put(root, 'scripts/run_part35_analysis.py', 'print(2)\n')
  put(root, 'scripts/__pycache__/part35_plan.cpython-312.pyc', 'pycache-bytes')
  // data: active test set and retired draft
  put(root, 'data/part35b-v1/manifest.json', '{"name":"part35b"}\n')
  put(root, 'data/part35b-v1/natural.jsonl', '{"id":"p35-zh-01"}\n')
  put(root, 'data/part35b-v1/pairs.jsonl', '{"id":"pair-1"}\n')
  put(root, 'data/part35-v1/manifest.json', '{"name":"part35-retired"}\n')
  put(root, 'data/part35-v1/natural.jsonl', '{"id":"retired"}\n')
  put(root, 'data/v1/manifest.json', '{"name":"v1"}\n')
  put(root, 'data/part3-v1/manifest.json', '{"name":"part3"}\n')
  // results: frozen plans and ordinary results
  put(root, 'results/part35c-v1-cpu/plan.json', '{"plan":"part35c"}\n')
  put(root, 'results/part35c-v1-cpu/checks.json', '{"status":"PASS"}\n')
  put(root, 'results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json', '{"frozen":true}\n')
  put(root, 'results/Qwen3-0.6B-Base/bf16/part3.5-v1/test/completed.json', '{"completed":64}\n')
  put(root, 'results/Qwen3-0.6B-Base/bf16/part3.5-v1/test/analysis.json', '{"ok":true}\n')
  // work: evidence vs temporary markers and pip cache
  put(root, 'work/cpu-validation.json', '{"status":"PASS"}\n')
  put(root, 'work/night-20261217/sensitivity.log', 'log line\n')
  put(root, 'work/night-20261217/telemetry.csv', 'a,b\n1,2\n')
  put(root, 'work/night-20261217/extra.ready', '')
  put(root, 'work/night-20261217/host.err', '')
  put(root, 'work/pip-cache/http-v2/x.body', 'cached')
  put(root, 'work/install.log', 'Requirement already satisfied\n')
  // models: config kept, weights excluded
  put(root, 'models/model_manifest.json', modelManifest())
  put(root, 'models/Qwen3-0.6B-Base/LICENSE', 'Apache License 2.0\n')
  put(root, 'models/Qwen3-0.6B-Base/README.md', '# model card\n')
  put(root, 'models/Qwen3-0.6B-Base/config.json', '{"hidden_size":1024}\n')
  put(root, 'models/Qwen3-0.6B-Base/tokenizer.json', '{"tokenizer":true}\n')
  put(root, 'models/Qwen3-0.6B-Base/model.safetensors', WEIGHTS_06)
  put(root, 'models/Qwen3-1.7B-Base/LICENSE', 'Apache License 2.0\n')
  put(root, 'models/Qwen3-1.7B-Base/model.safetensors', WEIGHTS_17)
  // environment and runtime
  put(root, '.venv/Scripts/python.exe', 'exe')
  put(root, '.venv/pyvenv.cfg', 'home = somewhere\n')
  put(root, '.runtime/python/python.exe', 'exe')
  // benchmarks
  put(root, 'benchmarks/20261216-165856/timing.json', '{"t":1}\n')
  return root
}

describe('classifyMigrationPath', () => {
  const cases: readonly [string, string, boolean, string?][] = [
    ['README.md', 'docs', false],
    ['Part3.5实验方案-20261217.md', 'docs', false],
    ['requirements.txt', 'code', false],
    ['scripts/run_part35_analysis.py', 'code', false],
    ['scripts\\part35_plan.py', 'code', false],
    ['data/part35b-v1/natural.jsonl', 'data', false],
    ['data/part35-v1/natural.jsonl', 'data', false],
    ['results/part35c-v1-cpu/plan.json', 'frozen-plan', false],
    ['results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json', 'frozen-plan', false],
    ['results/part35c-v1-cpu/checks.json', 'frozen-plan', false],
    ['results/Qwen3-0.6B-Base/bf16/part3.5-v1/test/analysis.json', 'results', false],
    ['work/night-20261217/sensitivity.log', 'work-evidence', false],
    ['work/night-20261217/extra.ready', 'work-temp', true],
    ['work/night-20261217/host.err', 'work-temp', true],
    ['work/pip-cache/http-v2/x.body', 'cache', true],
    ['work/install.log', 'cache', true],
    ['scripts/__pycache__/part35_plan.cpython-312.pyc', 'cache', true],
    ['models/Qwen3-0.6B-Base/model.safetensors', 'model-weights', true],
    ['models/Qwen3-0.6B-Base/LICENSE', 'model-config', false],
    ['models/model_manifest.json', 'model-config', false],
    ['.venv/Scripts/python.exe', 'env', true],
    ['.runtime/python/python.exe', 'env', true],
    ['.git/HEAD', 'cache', true],
    ['benchmarks/20261216-165856/timing.json', 'benchmarks', false],
  ]

  for (const [relPath, category, excluded] of cases) {
    it('classifies ' + relPath + ' as ' + category, () => {
      const result = classifyMigrationPath(relPath)
      expect(result.category).toBe(category)
      expect(result.excluded).toBe(excluded)
    })
  }

  it('gives model weights the external-asset reason and a license hint', () => {
    const result = classifyMigrationPath('models/Qwen3-0.6B-Base/model.safetensors')
    expect(result.exclusionReason).toBe('external-asset')
    expect(result.licenseHint).toContain('Apache-2.0')
    expect(classifyMigrationPath('models/Qwen3-0.6B-Base/LICENSE').licenseHint).toContain('Apache-2.0')
    expect(classifyMigrationPath('data/part35b-v1/natural.jsonl').licenseHint).toBeDefined()
  })

  it('reports a .git path as excluded git-metadata', () => {
    const result = classifyMigrationPath('.git/HEAD')
    expect(result.excluded).toBe(true)
    expect(result.exclusionReason).toBe('git-metadata')
  })
})

describe('buildSourceManifest', () => {
  it('records per-file sha256/size, categories, exclusions and active flags', () => {
    const src = buildFixture()
    const manifest = buildSourceManifest(src, { now: () => new Date('2026-12-17T00:00:00.000Z') })

    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.generatedAt).toBe('2026-12-17T00:00:00.000Z')
    expect(manifest.sourceRoot).toBe(resolve(src))
    expect(manifest.totalFiles).toBe(manifest.entries.length)
    expect(manifest.totalBytes).toBe(manifest.entries.reduce((sum, entry) => sum + entry.size, 0))

    const paths = manifest.entries.map(entry => entry.path)
    expect(paths).toEqual([...paths].sort())
    for (const entry of manifest.entries) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/)
    }

    const categoryFiles = Object.values(manifest.categories).reduce((sum, bucket) => sum + bucket.files, 0)
    const categoryBytes = Object.values(manifest.categories).reduce((sum, bucket) => sum + bucket.bytes, 0)
    expect(categoryFiles).toBe(manifest.totalFiles)
    expect(categoryBytes).toBe(manifest.totalBytes)
    for (const category of ['docs', 'code', 'data', 'frozen-plan', 'results', 'work-evidence', 'work-temp', 'model-config', 'model-weights', 'env', 'cache']) {
      expect(manifest.categories[category]).toBeDefined()
    }

    const excludedReasons = new Map(manifest.excluded.map(item => [item.path, item.reason]))
    expect(excludedReasons.get('models/Qwen3-0.6B-Base/model.safetensors')).toBe('external-asset')
    expect(excludedReasons.get('models/Qwen3-1.7B-Base/model.safetensors')).toBe('external-asset')
    expect(excludedReasons.get('.venv/Scripts/python.exe')).toBe('environment')
    expect(excludedReasons.get('.runtime/python/python.exe')).toBe('environment')
    expect(excludedReasons.get('scripts/__pycache__/part35_plan.cpython-312.pyc')).toBe('pycache')
    expect(excludedReasons.get('work/pip-cache/http-v2/x.body')).toBe('pip-cache')
    expect(excludedReasons.get('work/install.log')).toBe('install-log')
    expect(excludedReasons.get('work/night-20261217/extra.ready')).toBe('work-temp')
    // non-excluded entries never appear in the excluded list
    expect(manifest.excluded.some(item => item.path === 'README.md')).toBe(false)
    expect(manifest.excluded.some(item => item.path === 'data/part35b-v1/natural.jsonl')).toBe(false)

    expect(manifest.retiredDrafts).toContain('data/part35-v1')
    const byPath = new Map(manifest.entries.map(entry => [entry.path, entry]))
    expect(byPath.get('data/part35b-v1/natural.jsonl')?.active).toBe(true)
    expect(byPath.get('data/part35-v1/natural.jsonl')?.active).toBe(false)
    expect(byPath.get('data/v1/manifest.json')?.active).toBe(false)
    expect(byPath.get('data/part3-v1/manifest.json')?.active).toBe(false)
    expect(byPath.get('README.md')?.active).toBe(true)
  })

  it('can skip hashing excluded files', () => {
    const src = buildFixture()
    const manifest = buildSourceManifest(src, { hashExcluded: false })
    for (const entry of manifest.entries) {
      if (entry.excluded) expect(entry.sha256).toBe('')
      else expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('honours an excludeRules override', () => {
    const src = buildFixture()
    const manifest = buildSourceManifest(src, {
      excludeRules: rel => rel === 'benchmarks/20261216-165856/timing.json'
        ? { category: 'cache', excluded: true, exclusionReason: 'custom-rule' }
        : undefined,
    })
    const entry = manifest.entries.find(item => item.path === 'benchmarks/20261216-165856/timing.json')
    expect(entry?.excluded).toBe(true)
    expect(entry?.exclusionReason).toBe('custom-rule')
  })

  it('reports a .git directory if one exists in the source', () => {
    const src = makeTempDir()
    put(src, 'README.md', '# doc\n')
    put(src, '.git/HEAD', 'ref: refs/heads/main\n')
    const manifest = buildSourceManifest(src)
    const excluded = manifest.excluded.find(item => item.path === '.git/HEAD')
    expect(excluded?.reason).toBe('git-metadata')
  })
})

describe('copyMigration / verifyMigration', () => {
  it('copies only non-excluded entries and verifies every sha', () => {
    const src = buildFixture()
    const dest = makeTempDir()
    const manifest = buildSourceManifest(src)
    const before = snapshot(src)

    const report = copyMigration(src, dest, manifest, { now: () => new Date('2026-12-17T00:00:00.000Z') })
    const included = manifest.entries.filter(entry => !entry.excluded)

    expect(report.ok).toBe(true)
    expect(report.sourceUnchanged).toBe(true)
    expect(report.mismatches).toEqual([])
    expect(report.copiedFiles).toBe(included.length)
    expect(report.copiedBytes).toBe(included.reduce((sum, entry) => sum + entry.size, 0))
    expect(report.checks.map(check => check.id)).toEqual(['MIG-01', 'MIG-02', 'MIG-03', 'MIG-04', 'MIG-05'])
    expect(report.checks.every(check => check.ok)).toBe(true)
    expect(report.checks.every(check => check.scope === 'program_completion')).toBe(true)

    for (const entry of included) {
      expect(sha256(readFileSync(join(dest, entry.path)))).toBe(entry.sha256)
    }
    expect(existsSync(join(dest, '.venv/Scripts/python.exe'))).toBe(false)
    expect(existsSync(join(dest, 'models/Qwen3-0.6B-Base/model.safetensors'))).toBe(false)
    expect(existsSync(join(dest, 'scripts/__pycache__/part35_plan.cpython-312.pyc'))).toBe(false)
    expect(existsSync(join(dest, 'work/pip-cache/http-v2/x.body'))).toBe(false)
    expect(existsSync(join(dest, 'work/night-20261217/extra.ready'))).toBe(false)
    // retired draft and active test set both kept, but only part35b is active
    expect(existsSync(join(dest, 'data/part35-v1/natural.jsonl'))).toBe(true)
    expect(existsSync(join(dest, 'data/part35b-v1/natural.jsonl'))).toBe(true)

    expect(snapshot(src)).toEqual(before)

    const verified = verifyMigration(src, dest, manifest)
    expect(verified.ok).toBe(true)
    expect(verified.copiedFiles).toBe(included.length)
  })

  it('detects a one-byte tamper in a copied file', () => {
    const src = buildFixture()
    const dest = makeTempDir()
    const manifest = buildSourceManifest(src)
    copyMigration(src, dest, manifest)

    put(dest, 'README.md', '# KV cache research X\n')
    const report = verifyMigration(src, dest, manifest)
    expect(report.ok).toBe(false)
    expect(report.sourceUnchanged).toBe(true)
    const mismatch = report.mismatches.find(item => item.path === 'README.md')
    expect(mismatch).toBeDefined()
    expect(mismatch?.actual).toBe(sha256('# KV cache research X\n'))
    expect(report.checks.find(check => check.id === 'MIG-03')?.ok).toBe(false)
    expect(report.checks.find(check => check.id === 'MIG-01')?.ok).toBe(true)
  })

  it('detects a missing copied file and an extra/excluded file in the destination', () => {
    const src = buildFixture()
    const dest = makeTempDir()
    const manifest = buildSourceManifest(src)
    copyMigration(src, dest, manifest)

    rmSync(join(dest, 'scripts/part35_plan.py'))
    const missing = verifyMigration(src, dest, manifest)
    expect(missing.ok).toBe(false)
    expect(missing.mismatches.find(item => item.path === 'scripts/part35_plan.py')?.actual).toBe('<missing>')
    expect(missing.checks.find(check => check.id === 'MIG-03')?.ok).toBe(false)

    // a copied excluded entry breaks MIG-04
    put(dest, '.venv/Scripts/python.exe', 'exe')
    const excluded = verifyMigration(src, dest, manifest)
    expect(excluded.checks.find(check => check.id === 'MIG-04')?.ok).toBe(false)
    expect(excluded.mismatches.some(item => item.path === '.venv/Scripts/python.exe')).toBe(true)

    // a stray file also breaks MIG-04
    put(dest, 'stray.txt', 'stray')
    const stray = verifyMigration(src, dest, manifest)
    expect(stray.checks.find(check => check.id === 'MIG-04')?.ok).toBe(false)
    expect(stray.mismatches.some(item => item.path === 'stray.txt')).toBe(true)
  })

  it('detects a source file changed after the manifest was built', () => {
    const src = buildFixture()
    const dest = makeTempDir()
    const manifest = buildSourceManifest(src)
    copyMigration(src, dest, manifest)

    put(src, 'README.md', '# changed after manifest\n')
    const report = verifyMigration(src, dest, manifest)
    expect(report.sourceUnchanged).toBe(false)
    expect(report.ok).toBe(false)
    expect(report.checks.find(check => check.id === 'MIG-01')?.ok).toBe(false)
    expect(report.mismatches.some(item => item.path === 'README.md')).toBe(true)
  })

  it('never overwrites differing destination content and reports a mismatch', () => {
    const src = buildFixture()
    const dest = makeTempDir()
    const manifest = buildSourceManifest(src)
    put(dest, 'README.md', 'different content\n')

    const report = copyMigration(src, dest, manifest)
    expect(report.ok).toBe(false)
    const mismatch = report.mismatches.find(item => item.path === 'README.md')
    expect(mismatch?.expected).toBe(manifest.entries.find(entry => entry.path === 'README.md')?.sha256)
    expect(readFileSync(join(dest, 'README.md'), 'utf8')).toBe('different content\n')
  })

  it('is idempotent when run twice into the same destination', () => {
    const src = buildFixture()
    const dest = makeTempDir()
    const manifest = buildSourceManifest(src)
    const first = copyMigration(src, dest, manifest)
    const second = copyMigration(src, dest, manifest)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(second.copiedFiles).toBe(first.copiedFiles)
  })

  it('refuses a destination inside or equal to the source root', () => {
    const src = buildFixture()
    const manifest = buildSourceManifest(src)
    expect(() => copyMigration(src, join(src, 'migrated'), manifest)).toThrow(/inside sourceRoot/)
    expect(() => copyMigration(src, src, manifest)).toThrow(/differ from sourceRoot/)
  })
})

describe('buildModelRegistry', () => {
  it('parses both models from model_manifest.json with in-place read-only paths', () => {
    const src = buildFixture()
    const assets = buildModelRegistry(src)
    expect(assets).toHaveLength(2)

    const small = assets.find(asset => asset.modelId === 'Qwen/Qwen3-0.6B-Base')
    expect(small).toBeDefined()
    expect(small?.revision).toBe('rev-06')
    expect(small?.weightsSha256).toBe(sha256(WEIGHTS_06))
    expect(small?.sizeBytes).toBe(Buffer.byteLength(WEIGHTS_06))
    expect(small?.path).toBe(join(resolve(src), 'models', 'Qwen3-0.6B-Base', 'model.safetensors'))
    expect(small?.licensePath).toBe(join(resolve(src), 'models', 'Qwen3-0.6B-Base', 'LICENSE'))
    expect(small?.readOnly).toBe(true)

    const large = assets.find(asset => asset.modelId === 'Qwen/Qwen3-1.7B-Base')
    expect(large?.revision).toBe('rev-17')
    expect(large?.weightsSha256).toBe(sha256(WEIGHTS_17))
    expect(large?.sizeBytes).toBe(Buffer.byteLength(WEIGHTS_17))
    expect(large?.readOnly).toBe(true)
  })
})

describe('writeJson', () => {
  it('writes pretty JSON and creates parent directories', () => {
    const dir = makeTempDir()
    const file = join(dir, 'nested', 'report.json')
    writeJson(file, { ok: true, checks: [1, 2, 3] })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ok: true, checks: [1, 2, 3] })
  })
})
