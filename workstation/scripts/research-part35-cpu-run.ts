/**
 * CPU re-verification of the migrated Part 3.5 project (AC-07).
 *
 * Runs only fixed, registered CPU entry points inside the migrated copy:
 *   - service.cpuCheck(batchId)  -> python -B scripts/run_part35_analysis.py
 *   - scripts/part35_fit.py      -> train/verify, writes nothing without --freeze
 *   - scripts/test_part35_cpu.py -> CPU smoke test (torch CPU, CUDA masked)
 * Never touches the source research directory and never runs --cuda.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ResearchPart35Service } from '../src/host/research-part35-service.ts'

const DATA_DIR = process.env['DSH_RESEARCH_DATA_DIR'] ?? 'D:\\dsh-workstation\\data\\workstation'
const PROJECT_DIR = join(DATA_DIR, 'research', 'projects', 'kv-cache-layer-sensitivity')
const sha256 = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')

function runFixed(python: string, cwd: string, script: string, args: string[], timeoutMs: number) {
  const started = Date.now()
  const result = spawnSync(python, ['-B', script, ...args], {
    cwd, timeout: timeoutMs, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '-1', PYTHONDONTWRITEBYTECODE: '1' },
  })
  return { script, args, status: result.status, signal: result.signal, ms: Date.now() - started, stderrTail: String(result.stderr ?? '').slice(-400) }
}

const service = new ResearchPart35Service({ dataDir: DATA_DIR })
try {
  const board = service.board()
  const batch = board.batch
  if (batch === undefined) throw new Error('no part35 batch registered')
  const python = board.project?.interpreterPath ?? ''
  const cwd = board.project?.managedDir ?? ''
  const testDir = join(cwd, 'results', 'Qwen3-0.6B-Base', 'bf16', 'part3.5-v1', 'test')
  const before = {
    analysis: sha256(join(testDir, 'analysis.json')),
    natural: sha256(join(testDir, 'natural.csv')),
    random: sha256(join(testDir, 'random.csv')),
    retrieval: sha256(join(testDir, 'retrieval.csv')),
  }
  const checks = await service.cpuCheck(batch.id)
  const after = {
    analysis: sha256(join(testDir, 'analysis.json')),
    natural: sha256(join(testDir, 'natural.csv')),
    random: sha256(join(testDir, 'random.csv')),
    retrieval: sha256(join(testDir, 'retrieval.csv')),
  }
  const fit = runFixed(python, cwd, join(cwd, 'scripts', 'part35_fit.py'), [], 180_000)
  const smoke = runFixed(python, cwd, join(cwd, 'scripts', 'test_part35_cpu.py'), [], 420_000)
  const log = {
    generatedAt: new Date().toISOString(),
    dataDir: DATA_DIR, managedDir: cwd, interpreter: python, batchId: batch.id,
    cpuCheck: checks.map(check => ({ id: check.id, ok: check.ok, label: check.label, evidence: check.evidence.length, note: check.note })),
    hashes: { before, after, unchanged: JSON.stringify(before) === JSON.stringify(after) },
    part35_fit: fit,
    test_part35_cpu: smoke,
  }
  writeFileSync(join(PROJECT_DIR, 'manifests', 'cpu-check-log.json'), JSON.stringify(log, null, 2) + '\n', 'utf8')
  console.log(JSON.stringify({ cpuCheck: log.cpuCheck, hashesUnchanged: log.hashes.unchanged, fit: fit.status, smoke: smoke.status, smokeMs: smoke.ms }, null, 2))
} finally { service.close() }
