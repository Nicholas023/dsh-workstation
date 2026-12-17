/**
 * One-shot migration of the KV Cache Part 3.5 research project into the
 * workstation's local research project space.
 *
 * Read-only on the source; copies only non-excluded assets into
 * <dataDir>/research/projects/kv-cache-layer-sensitivity/assets, writes the
 * source manifest, verification report, model registry and the project card,
 * then registers the project + the imported external batch in the ledger.
 *
 * Usage (from workstation/):
 *   pnpm exec tsx scripts/research-migrate-part35.ts
 * Optional env: DSH_RESEARCH_SOURCE, DSH_RESEARCH_DATA_DIR.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildModelRegistry, buildSourceManifest, copyMigration, verifyMigration } from '../src/host/research-migration.ts'
import { ResearchPart35Service } from '../src/host/research-part35-service.ts'
import type { ResearchProjectProfile, ResearchStageRow } from '../src/shared/research-part35.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = resolve(process.env['DSH_RESEARCH_SOURCE'] ?? 'D:\\基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究')
const DATA_DIR = resolve(process.env['DSH_RESEARCH_DATA_DIR'] ?? 'D:\\dsh-workstation\\data\\workstation')
const PROJECT_ID = 'kv-cache-layer-sensitivity'
const PROJECT_DIR = join(DATA_DIR, 'research', 'projects', PROJECT_ID)
const ASSETS = join(PROJECT_DIR, 'assets')
const MANIFESTS = join(PROJECT_DIR, 'manifests')

const sha256File = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')
const writeJson = (path: string, value: unknown): void => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8') }

const STAGE_TABLE: readonly ResearchStageRow[] = [
  { stage: 'Part 0', status: '已完成', note: '环境与本机基准' },
  { stage: 'Part 1', status: '探索集已完成', note: '截断与 KV 量化结果，仍为模拟量化' },
  { stage: 'Part 1.5', status: '部分完成', note: '逐头、起点 K/V 分离和干预前预测仍待做' },
  { stage: 'Part 2', status: '留出集初步复现', note: 'A 至 G 掩码选块结果，样本量有限' },
  { stage: 'Part 3', status: '首轮完成', note: '固定与动态预算比较，动态组联合主张未通过' },
  { stage: 'Part 3.5', status: '冻结留出集完成', note: 'S35 优于随机分配均值，S26 优于 S35；D26 未优于 S26' },
  { stage: 'Part 4', status: '未开展', note: '真实缓存打包、CPU 卸载、回传和解码延迟' },
  { stage: 'Part 5/6', status: '待开展', note: '跨模型/架构泛化、公开方法对比与论文工作' },
]

async function main(): Promise<void> {
  const nowIso = new Date().toISOString()
  console.log('source =', SOURCE)
  console.log('dataDir =', DATA_DIR)
  if (!existsSync(SOURCE)) throw new Error('source root not found: ' + SOURCE)
  mkdirSync(MANIFESTS, { recursive: true })

  // 1) Source manifest (read-only walk).
  const manifest = buildSourceManifest(SOURCE, { hashExcluded: false, now: () => new Date(nowIso) })
  writeJson(join(MANIFESTS, 'migration-source-manifest.json'), manifest)
  console.log('manifest: files=%d bytes=%d excluded=%d retiredDrafts=%s', manifest.totalFiles, manifest.totalBytes, manifest.excluded.length, manifest.retiredDrafts.join(','))

  // 2) Copy non-excluded assets into the project space and verify every hash.
  const copyReport = copyMigration(SOURCE, ASSETS, manifest, { now: () => new Date(nowIso) })
  writeJson(join(MANIFESTS, 'migration-verification-report.json'), copyReport)
  console.log('copy: files=%d bytes=%d ok=%s sourceUnchanged=%s mismatches=%d', copyReport.copiedFiles, copyReport.copiedBytes, copyReport.ok, copyReport.sourceUnchanged, copyReport.mismatches.length)
  if (!copyReport.ok) throw new Error('migration verification failed: ' + JSON.stringify(copyReport.mismatches.slice(0, 5)))

  // 3) Re-verify against the source (independent second pass).
  const verifyReport = verifyMigration(SOURCE, ASSETS, manifest, { now: () => new Date(nowIso) })
  writeJson(join(MANIFESTS, 'migration-verification-report.recheck.json'), verifyReport)
  console.log('verify: ok=%s sourceUnchanged=%s', verifyReport.ok, verifyReport.sourceUnchanged)
  if (!verifyReport.ok) throw new Error('recheck failed')

  // 4) Model registry (external references; weights are not copied into git).
  const models = buildModelRegistry(SOURCE)
  writeJson(join(PROJECT_DIR, 'model-registry.json'), models)
  console.log('models: %d', models.length)

  // 5) Project profile and batch import through the real service.
  const planPath = join(ASSETS, 'results', 'part35c-v1-cpu', 'plan.json')
  const frozenPath = join(ASSETS, 'results', 'Qwen3-0.6B-Base', 'bf16', 'part3.5-v1', 'calibration', 'frozen.json')
  const manifestPath = join(ASSETS, 'data', 'part35b-v1', 'manifest.json')
  const runDir = join(ASSETS, 'results', 'Qwen3-0.6B-Base', 'bf16', 'part3.5-v1', 'test')
  const reportPath = join(ASSETS, 'Part3.5实验报告-20261217.md')
  const schemePath = join(ASSETS, 'Part3.5实验方案-20261217.md')
  const plan = JSON.parse(readFileSync(planPath, 'utf8')) as Record<string, unknown>
  const manifestDoc = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  const planSha256 = sha256File(planPath)
  const frozenSha256 = sha256File(frozenPath)
  const dataManifestSha256 = sha256File(manifestPath)
  const schemeSha256 = sha256File(schemePath)
  const interpreterPath = join(SOURCE, '.venv', 'Scripts', 'python.exe')
  if (!existsSync(interpreterPath)) throw new Error('interpreter not found: ' + interpreterPath)

  const profile: ResearchProjectProfile = {
    id: PROJECT_ID,
    name: '基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究',
    sourceRoot: SOURCE,
    managedDir: ASSETS,
    owner: '科研负责人',
    privacy: 'local-only',
    createdAt: nowIso,
    importedAt: nowIso,
    stage: 'Part 3.5 冻结留出集完成（已验收）；Part 4 待设计和登记',
    question: '在固定总预算下，按注意力层敏感度分级的 KV Cache 保留策略是否优于均匀或随机分配？',
    hypothesis: '预登记联合方向性判据：S35 优于随机分配均值，S26 优于 S35。',
    restorePoint: 'Part 3.5 已验收，Part 4 待科研负责人登记方案',
    planPath,
    planSha256,
    methodVersion: 'part3.5-v1',
    dataManifestPath: manifestPath,
    dataManifestSha256,
    model: String(plan['model'] ?? 'Qwen3-0.6B-Base'),
    revision: 'da87bfb608c14b7cf20ba1ce41287e8de496c0cd',
    weightsSha256: 'cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba',
    dtype: 'bf16',
    attention: 'sdpa',
    tokenizerSha256: String(manifestDoc['tokenizer_sha256'] ?? ''),
    software: { torch: '2.11.0+cu130', transformers: '4.57.6', tokenizers: '0.22.2', accelerate: '1.12.0', numpy: '2.3.5', python: '3.12.14' },
    device: 'NVIDIA GeForce RTX 3050 Ti Laptop GPU / CUDA 13.0',
    simulated: false,
    interpreterPath,
    stageTable: STAGE_TABLE,
    notes: [
      '正式测试数据：data/part35b-v1；data/part35-v1 是停用的未推理草稿（retired-draft），不作为当前测试集。',
      '模型权重约 4.34 GiB，只以外部资产引用登记（models/model-registry.json），未复制进项目空间，未进入 Git。',
      '环境（.venv）、.runtime、__pycache__、pip 缓存和临时文件按迁移清单排除；解释器只读引用源 .venv。',
      'Part 3.5 是外部已完成运行（imported_external_run）；本工作台未重跑、未推理、未加载权重。',
      '所有证据是可见性掩码下的质量测量，不代表真实 KV 压缩、卸载或解码性能。',
    ],
  }

  const service = new ResearchPart35Service({ dataDir: DATA_DIR })
  try {
    service.setEnabled(true)
    service.registerProject(profile)
    service.registerModels(models)
    const batch = service.importBatch({
      projectId: PROJECT_ID,
      planPath, frozenPath, manifestPath, runDir, reportPath, schemeSha256,
      title: 'Part 3.5 冻结留出集测试（导入的外部已完成运行）',
    })
    console.log('batch: id=%s state=%s verifiedItems=%d/%d verifiedRows=%d/%d checks=%d/%d scientific=%s integrity=%s',
      batch.id, batch.state, batch.verifiedItems, batch.expectedItems, batch.verifiedRows, batch.expectedRows,
      batch.checks.filter(c => c.ok).length, batch.checks.length, batch.scientific, batch.integrity)

    // 6) Project card export (JSON + Markdown) and a migration summary.
    const board = service.board()
    writeJson(join(PROJECT_DIR, 'card.json'), board)
    const lines: string[] = []
    lines.push('# Part 3.5 科研项目卡（导出）', '')
    lines.push('- 项目：' + profile.id + ' — ' + profile.name)
    lines.push('- 阶段：' + profile.stage)
    lines.push('- 恢复点：' + (profile.restorePoint ?? ''))
    lines.push('- 来源：' + batch.origin + '（' + (batch.origin === 'imported_external_run' ? '外部已完成运行（导入）' : '本工作台执行') + '）')
    lines.push('- 执行完整性：' + batch.integrity + '；科研判据：' + batch.scientific + '；人工复核：' + batch.manualReview)
    lines.push('- 模型：' + batch.model + ' revision ' + batch.revision + ' · ' + batch.dtype + ' · ' + batch.attention)
    lines.push('- 冻结方案 SHA-256：' + batch.planSha256)
    lines.push('- 校准冻结 SHA-256：' + batch.frozenSha256)
    lines.push('- 数据清单 SHA-256：' + batch.dataSha256)
    lines.push('- 完成度：' + batch.verifiedItems + '/' + batch.expectedItems + ' 条目，' + batch.verifiedRows + '/' + batch.expectedRows + ' 行')
    lines.push('', '| 子任务 | 已验证条目/预计 | 已验证行/预计 | 状态 |', '|---|---:|---:|---|')
    for (const subtask of batch.subtasks) lines.push('| ' + subtask.name + ' | ' + subtask.verifiedItems + '/' + subtask.expectedItems + ' | ' + subtask.verifiedRows + '/' + subtask.expectedRows + ' | ' + subtask.verification + ' |')
    lines.push('', '| 检查 | 结果 |', '|---|---|')
    for (const check of batch.checks) lines.push('| ' + check.id + ' ' + check.label + ' | ' + (check.ok ? '通过' : '未通过') + ' |')
    if (batch.criteria) {
      lines.push('', '## 科研判据', '', '- 主张：' + batch.criteria.claim, '- 结论：' + batch.criteria.verdict + '（passed=' + batch.criteria.passed + '）', '- 样本：' + (batch.criteria.sampleNote ?? ''), '- 限制：' + (batch.criteria.limits ?? []).join('；'), '', '| 比较 | 平均差 | 95% 区间 |', '|---|---:|---|')
      for (const [name, value] of Object.entries(batch.criteria.comparisons)) lines.push('| ' + name + ' | ' + value.mean.toFixed(6) + ' | [' + value.lo95.toFixed(6) + ', ' + value.hi95.toFixed(6) + '] |')
    }
    if (batch.externalRun) lines.push('', '## 外部运行来源', '', '- GPU：' + (batch.externalRun.gpu ?? '未记录') + '；CUDA：' + (batch.externalRun.cuda ?? '未记录'), '- 运行时间：' + (batch.externalRun.ranAt ?? '未记录'), '- 完成清单条目：' + String(batch.externalRun.completedEntries ?? '') + '；源路径：' + batch.externalRun.sourceRoot)
    lines.push('', '> 本卡为导入的外部已完成运行；本工作台未执行推理，科研解释字段固定为 not_evaluated。', '')
    writeFileSync(join(PROJECT_DIR, 'card.md'), lines.join('\n'), 'utf8')

    const summary = {
      generatedAt: nowIso,
      sourceRoot: SOURCE,
      projectId: PROJECT_ID,
      projectDir: PROJECT_DIR,
      managedDir: ASSETS,
      source: { files: manifest.totalFiles, bytes: manifest.totalBytes, excluded: manifest.excluded.length },
      migrated: { files: copyReport.copiedFiles, bytes: copyReport.copiedBytes, ok: copyReport.ok, sourceUnchanged: copyReport.sourceUnchanged },
      keyHashes: { planSha256, frozenSha256, dataManifestSha256, schemeSha256 },
      batchId: batch.id,
      batch: { state: batch.state, origin: batch.origin, integrity: batch.integrity, scientific: batch.scientific, verifiedItems: batch.verifiedItems, expectedItems: batch.expectedItems, verifiedRows: batch.verifiedRows, expectedRows: batch.expectedRows, programCompletion: batch.programCompletion },
      models: models.map(model => ({ modelId: model.modelId, revision: model.revision, weightsSha256: model.weightsSha256, sizeBytes: model.sizeBytes, path: model.path, readOnly: model.readOnly })),
      excludedCategories: manifest.excluded.reduce((acc: Record<string, number>, item) => { acc[item.reason] = (acc[item.reason] ?? 0) + 1; return acc }, {}),
      retiredDrafts: manifest.retiredDrafts,
    }
    writeJson(join(PROJECT_DIR, 'migration-summary.json'), summary)
    console.log('card written:', join(PROJECT_DIR, 'card.json'))
    console.log('summary:', JSON.stringify(summary.migrated))
  } finally {
    service.close()
  }
}

await main()
