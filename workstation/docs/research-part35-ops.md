# dsh-workstation 科研模式 · Part 3.5 项目迁移与运维说明

> 适用范围：KV Cache 层敏感度研究项目 `kv-cache-layer-sensitivity` 的本地导入与运维。
> 配套文档：上一轮模拟基线的接入说明 [`research-mode.md`](research-mode.md)；AC 证据矩阵 [`research-part35-ac-matrix.md`](research-part35-ac-matrix.md)；维护报告 [`research-part35-migration-report.md`](research-part35-migration-report.md)；CPU 入口证据附录 [`research-part35-cpu-evidence.md`](research-part35-cpu-evidence.md)。
> 基线：DSH `0.3.0-rc.3`（`dsh-workstation` 0.1.0），worktree 分支 `dsh-b9047b5a-fc7f`，开工 HEAD `92ed8495`（模拟验收基线提交 `7c8fd976`）。
> 数据性质：Part 3.5 结果是**源目录里已冻结的外部运行**（`imported_external_run`），不是本工作台执行；本轮不启动真实 GPU 推理。

## 0. 一页速览

| 我要做什么 | 入口 / 命令 | 关键约束 |
|---|---|---|
| 打开科研模式 | `PUT /workstation/api/research/config` `{enabled:true}` | 非 GET 必须带同源 `Origin` 头 |
| 看 Part 3.5 看板 | `GET /workstation/api/research/part35/board` | 只读 |
| 登记/读取项目 | `POST /workstation/api/research/part35/projects`（body = `ResearchProjectProfile`） | 项目 id 固定 `kv-cache-layer-sensitivity` |
| 导入冻结方案/清单/结果 | `POST /workstation/api/research/part35/import` | 幂等；不触发 GPU/权重/外网/脚本 |
| 授权并启动（仅授权后） | `POST .../part35/authorize` → `POST .../part35/start` | action 只有 `test`；授权一次性 |
| 恢复 | 重启时 `ResearchPart35Service.start()` 自动执行；或 `POST .../part35/recover` | 只观察核验，不杀进程 |
| CPU 复核 | 项目卡 `POST .../part35/cpu-check {batchId}`，或 §11 的命令行 | 不访问 GPU |
| 归档 | `POST .../part35/archive {batchId}` | 复制并记 SHA-256，不删源 |
| 备份 | `POST /workstation/api/backup`（+ 手动备份项目空间） | 见 §6 |
| 停用 | `PUT .../config {enabled:false}` | 不影响命令行工作流 |

路由前缀缩写：下文 `$base = http://127.0.0.1:18082/workstation/api/research`（端口以启动器打印的实际 origin 为准；默认安装端口 18082），Part 3.5 路由在 `$base/part35` 下。

接线前提（实现侧）：`workstation/src/host/research-part35-http.ts` 导出 `routeResearchPart35(req, res, url, service)`，需挂在通用 research 路由之前（通用前缀也会匹配 `/workstation/api/research/part35/*`）；`WorkstationRuntime` 持有 `ResearchPart35Service` 并调用 `start()`（无参恢复 lifecycle）。HTTP 没有模型登记路由，模型外部资产用 `service.registerModels(buildModelRegistry(sourceRoot))` 写入（或 `registerModel`）；以 lead 最终接线为准。

## 1. 本地路径配置

### 1.1 dataDir（工作台数据目录）

`dataDir` 是 `dsh-workstation` profile 的必需配置字段（绝对路径），不是环境变量，也不在仓库内。

- 配置文件：`<DSH_HOME>/profiles/workstation/cordis.patch.yml`（Windows 默认安装 `D:\dsh-workstation\data\profiles\workstation\cordis.patch.yml`）里的 `dsh-workstation` 条目：

  ```yaml
  - id: dsh-workstation
    config:
      dataDir: 'D:\dsh-workstation\data\workstation'
      appDir: 'D:\dsh-workstation\app'
      sandboxDir: 'D:\dsh-workstation\sandbox'
  ```

- 安装器 `workstation/scripts/install.ps1` 默认 `-DataDir D:\dsh-workstation\data`，并把 `dataDir` 写成 `<DataDir>\workstation`（即 `D:\dsh-workstation\data\workstation`）。装到别处时用 `-DataDir` 指定。
- 没有 `dataDir` 时 `dsh-workstation` 直接抛错（`workstation/src/index.ts`），不会悄悄用默认目录。
- `dataDir` 里存：`workstation.sqlite`（任务账本 + 本轮 `research_*` 表）、`settings.json`、会话数据；本轮科研模式的报告/归档也在这里（见 1.2）。

### 1.2 科研项目空间 `<dataDir>/research/projects/kv-cache-layer-sensitivity/`

迁移复制来的研究项目资产放在**工作台本地项目空间**：

```text
<dataDir>/research/projects/kv-cache-layer-sensitivity/   ← 项目资产（docs/scripts/data/results/work/models/benchmarks）
<dataDir>/research/reports/                                ← 生成的报告（round-1 起）
<dataDir>/research/archives/<batchId>-<stamp>/             ← archive 归档 + archive-manifest.json
<dataDir>/workstation.sqlite                               ← research_* 表（项目/批次/授权/尝试/事件）
```

- **项目数据不进入 git。** `dataDir` 在工作树之外（默认 `D:\dsh-workstation\data\workstation`），仓库 `.gitignore` 也已忽略 `data/`、`.agents/` 等。核对：`git -C <worktree> status --short` 不应出现项目空间或研究数据文件。
- 源目录（只读）`D:\基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究`：工作台只读、不改写、不删除。源目录**没有 `.git`**（`Test-Path <源目录>\.git` 为 `False`），迁移不会初始化 Git。
- 迁移后项目空间保持与源目录相同的相对路径（`copyMigration` 保留相对路径）。

### 1.3 源目录 → 项目空间的分类与排除（`classifyMigrationPath`）

| 源相对路径 | category | 是否复制 | 说明 |
|---|---|---|---|
| 根级 `*.md`（README、RUN、研究记录、方案、报告） | `docs` | 是 | — |
| `scripts/**`、`requirements.txt`、`.gitignore` | `code` | 是 | 不含 `__pycache__` |
| `data/part35b-v1/**` | `data` | 是（`active:true`） | **Part 3.5 正式测试集** |
| `data/part35-v1/**` | `data` | 是（`active:false`） | **停用草稿**（`retiredDrafts`） |
| `data/v1/**`、`data/part3-v1/**` | `data` | 是（`active:false`） | 更早数据集，保留用途关系 |
| `results/**` 下 `plan.json`/`frozen.json`/`checks.json`/`*plan*.json` | `frozen-plan` | 是 | 冻结方案/校准/校验 |
| `results/**` 其余 | `results` | 是 | 完整原始结果/派生 |
| `work/**`（除临时项） | `work-evidence` | 是 | 研究证据（日志/遥测/探针/计划） |
| `work/pip-cache/**`、`work/install.log`、`*.ready/.out/.err/.request/.tmp/.lock/.pid` | `cache` / `work-temp` | **否** | 环境/临时 |
| `models/model_manifest.json`、模型 `config.json`/`tokenizer*`/`README`/`LICENSE` | `model-config` | 是 | 元数据与许可 |
| `models/*/model.safetensors` 等权重 | `model-weights` | **否**（`external-asset`） | 仅登记外部引用，见 §10 |
| `.venv/**`、`.runtime/**` | `env` | **否** | 环境 |
| `**/__pycache__/**`、`*.pyc`、`.git/**` | `cache` | **否** | 缓存/git 元数据 |
| `benchmarks/**` | `benchmarks` | 是 | — |

## 2. 导入（冻结方案 / 清单 / 结果；幂等）

迁移库在 `workstation/src/host/research-migration.ts`（纯函数，只读写文件、不跑 Python/CUDA/模型/网络）。CLI 入口由 lead 接线，路径以其实际落盘为准；下面给出库调用与 HTTP 导入两步。

### 2.1 生成并核对迁移 manifest（库调用）

```ts
import { buildSourceManifest, copyMigration, verifyMigration, buildModelRegistry, writeJson } from './src/host/research-migration.ts'
const manifest = buildSourceManifest(sourceRoot)          // 逐文件 size/sha256/category/active/excluded/licenseHint
writeJson(manifestPath, manifest)                        // 建议文件名 migration-source-manifest.json
const report = copyMigration(sourceRoot, destinationRoot, manifest)  // 复制非排除项并返回校验报告
writeJson(reportPath, report)                            // 建议文件名 migration-verification-report.json
const models = buildModelRegistry(sourceRoot)            // 两个模型的只读外部资产登记
```

- `verifyMigration(sourceRoot, destinationRoot, manifest)` 给出 `MIG-01..MIG-05` 五项检查与 `mismatches`：`MIG-01` 源目录未变、`MIG-02` 复制数量/字节一致、`MIG-03` 逐文件 SHA-256 一致、`MIG-04` 排除项未复制/无多余文件、`MIG-05` 停用草稿未当正式。`report.ok === true` 才算通过。
- `copyMigration` 不覆盖已存在且内容不同的目标文件（记为 mismatch），也拒绝把 destination 设为 source 或其子目录。
- 可复现的固定摘要见 [`research-part35-ac-matrix.md`](research-part35-ac-matrix.md) §2（plan `2bd5edc2…`、frozen `ae1ef194…`、completed `66dcd6fd…`）。

### 2.2 HTTP 导入（冻结方案 + 清单 + 结果）

登记项目（`POST $base/part35/projects`）必填字符串字段：`id`、`name`、`sourceRoot`、`managedDir`、`privacy`、`createdAt`、`stage`、`interpreterPath`（`sourceRoot`/`managedDir`/`interpreterPath` 须为绝对路径）；按 `id` upsert，可重复调用。

导入路径字段必须是 **`managedDir` 内的绝对路径**（`resolveManagedFile` 要求 `isAbsolute`，并 `realpath` 复核仍在 `managedDir` 内；否则 400 `invalid_input` / `path_outside_managed_dir`）。

```powershell
$origin = 'http://127.0.0.1:18082'
$base = "$origin/workstation/api/research"
$h = @{ Origin = $origin }   # 所有非 GET 必须同源 Origin
$dataDir = 'D:\dsh-workstation\data\workstation'   # 以 profile 的 dataDir 为准
$managed = Join-Path $dataDir 'research\projects\kv-cache-layer-sensitivity'   # 项目空间根
# 1) 打开科研模式（默认 false）
Invoke-RestMethod -Method Put -Uri "$base/config" -Headers $h -ContentType 'application/json' -Body '{"enabled":true}'
# 2) 看板（确认项目与批次）
Invoke-RestMethod "$base/part35/board"
# 3) 导入（字段白名单；路径是 managedDir 内绝对路径）
$body = @{
  projectId='kv-cache-layer-sensitivity'
  planPath=(Join-Path $managed 'results\part35c-v1-cpu\plan.json')
  frozenPath=(Join-Path $managed 'results\Qwen3-0.6B-Base\bf16\part3.5-v1\calibration\frozen.json')
  manifestPath=(Join-Path $managed 'data\part35b-v1\manifest.json')
  runDir=(Join-Path $managed 'results\Qwen3-0.6B-Base\bf16\part3.5-v1\test')
  reportPath=(Join-Path $managed 'Part3.5实验报告-20261217.md')
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$base/part35/import" -Headers $h -ContentType 'application/json' -Body $body
```

- 请求体字段：`projectId`、`planPath`、`frozenPath`、`manifestPath`、`runDir`，可选 `reportPath`、`title`、`schemeSha256`（多字段 400 `unknown_field`）。
- 导入会核对：`plan.data_manifest` 与 `manifestPath` 文件 SHA-256 一致；`plan.scheme` 能在 `managedDir` 里找到一个同 SHA-256 的方案 md（也可由 `reportPath` 命中）；`plan.scripts` 声明的每个脚本在 `<managedDir>/scripts/` 存在且 SHA-256 一致（不符 400 `implementation_mismatch`）；`derivePart35Plan` 派生计数成功。
- **幂等**：幂等键 = `projectId + planSha256 + runDir`（`pathKey`）；重复导入返回原批次（不新增批次、不重复计数、不启动任何东西）。
- 导入**只读**文件、算哈希、派生计数：不触发 GPU、不加载权重、不访问外网/DeepSeek、不执行真实脚本。
- 导入后批次 `origin` 为 `imported_external_run`；不把它显示成「本工作台执行」。
- 注：`/part35/import` 不做 `enabled` 门（`enabled` 只在 `start` 处检查）；想隐藏看板就关开关。

## 3. 重试（每次新 attempt、重新授权）


Part 3.5 只有单一动作 `test`（冻结启动器 `scripts/part35_run.py test --cuda`）。导入和 CPU 复核都不需要授权；只有真实 GPU 运行才需要。

```powershell
# 授权（一次一份，资源必须含 gpu；不接受自由命令/路径/参数）
$b = @{ batchId=$batchId; action='test'; resources=@('gpu') } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$base/part35/authorize" -Headers $h -ContentType 'application/json' -Body $b
# 启动（只接受 batchId + action）
$s = @{ batchId=$batchId; action='test' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$base/part35/start" -Headers $h -ContentType 'application/json' -Body $s
```

- 授权一次性消耗（`consumedAt` / `consumedByAttemptId`）：成功、失败、异常、中断都**不能继承**。
- 授权在 `authorize` 时绑定当时的 `planSha256`、`scriptSha256`（`<managedDir>/scripts/part35_run.py`）与 `outputDir`（= 批次 `runDir`）；`start` 时复核，任一变化 → 409 `plan_changed` / `script_changed` / `output_mismatch`。
- `authorize` 的 `resources` 只允许 `gpu`（非空、无重复）；`action` 只允许 `test`。
- **重试 = 重新 `authorize` → 再 `start`**：生成新 attempt（`attemptNo` 自增），旧 attempt 保留在账本。
- 已有 `verified` 动作不能重复启动（`already_completed`）；同批次活跃尝试 → `attempt_active`；别批次占用同一 runDir → `run_dir_busy`；全局有活跃尝试 → `gpu_busy`（串行，不排队）。
- 每次 `start` 生成新 attempt id 并注入子进程环境 `DSH_RESEARCH_ATTEMPT_ID`；成功 marker 的 `attemptId` 必须等于本次值。
- 异常/冲突只记录（`blockedReason`、`start_rejected`），**不自动重试**、不清理、不覆盖现场；是否重跑由用户/科研负责人决定。

## 4. 恢复（重启后按进程身份核对；不杀进程）

- 工作台启动路径在 HTTP 注册前调用 `ResearchPart35Service.start()`（无参重载 = 恢复 lifecycle）；也可显式 `POST $base/part35/recover`（body `{}`）。
- 恢复**只观察和核验**：不启动新动作，不授予/消耗授权。
- **进程身份核对**：用账本里的 PID + 启动时持久化的进程创建时间 `creationDate` + `commandLine` 共同比对；一致才重连（`recovered_running`），并继续观察其退出。
- 进程已退出 → 只读扫描落盘证据（`completed.json`、`by_item/*.json`、`analysis.json`、`consistency.json`）后进入核验。
- 身份不明/记录矛盾（PID 被复用、缺身份、批次状态矛盾）→ attempt `unknown`、批次 `needs_attention`，暂停人工处理。
- **绝不自动杀进程、不终止无关进程**；`close()` 只解除监听与定时器，不杀子进程。
- 续跑以科研程序自身逐条保存机制为准；坏文件、重复键、漏项、摘要不符 → `needs_review`，不修补原始数据、不静默重试。
- 恢复后重试仍需重新授权（§3）；`POST $base/part35/tick` 只做核对（可轮询）。

## 5. 结果验收（程序完成 vs 科研判据分开）

看板把三组状态分开（类型见 `workstation/src/shared/research-part35.ts`）：

| 轴 | 字段 | 取值 / 中文标签 |
|---|---|---|
| 来源 | `origin` | `imported_external_run`「外部已完成运行（导入）」/ `workstation_executed`「本工作台执行」 |
| 执行完整性 | `integrity` | `not_run` 未运行 / `running` 进行中 / `interrupted` 中断 / `complete` 完整 / `needs_review` 需核验 |
| 科研判据 | `scientific` | `passed` 判据通过 / `not_passed` 判据未通过 / `interval_crosses_zero` 区间跨零 / `not_registered` 未登记判据 |
| 人工复核 | `manualReview` | `not_reviewed` 未人工复核 / `reviewed` 已人工复核 |
| 程序完成 | `programCompletion` | `pending` / `pass` / `fail` |
| 科研解释 | `researchInterpretation` | 恒为 `not_evaluated`（工作台不按指标方向下科研结论） |

导入后（本工作台没有 attempt）按只读核验得出：`origin=imported_external_run`、`integrity=complete`、`scientific=passed`、`programCompletion=pass`、`state=completed`、`attempts=[]`。`programCompletion` 只表示 8 项 `PC-01`..`PC-08` 证据检查齐全，**不代表**科研结论成立；`scientific` 单独由 `analysis.json.primary` 的 `passed` 给出。
**Part 3.5 的判据**（`criteria` 来自 `analysis.json`）：`primary = { claim: "S35 beats Rmean and S26 beats S35", passed: true, verdict: "joint directional support" }`。但必须同时看到：`D26_minus_S26` 退化（+0.00507，95% 区间 [+0.00171, +0.00841]）、`S35_minus_U` 区间跨零、样本量有限、以及「可见性掩码模拟」的边界。**批次完整 ≠ 方法正确 ≠ 系统收益已证实。**

验收顺序：
1. **执行完整性**：64 个逐项文件（`test/by_item` 32 + `test/retrieval/by_item` 32）、512 + 512 行、`completed.json` 的 64 条 path→sha256、`analysis.json` 的 `primary` / `comparisons` 与源目录一致（见 AC 矩阵 §2）。
2. **科研判据**：只读 `criteria` 的结构化字段；不把 `programCompletion=pass` 当成「方法正确」。
3. 报告只从已核验结构化字段生成；模型摘要默认关闭。

## 6. 备份

- **工作台备份**：`POST /workstation/api/backup`（`workstation/src/host/backup.ts`）把 `tasks/`、`settings.json`、`workstation.sqlite`（用 `VACUUM INTO` 一致性快照，含 `research_*` 表）复制到 `<dataDir>/backups/<yyyyMMdd-HHmmss>/`。返回 `{ok:true, path, files}`。
- 备份**不含** `<dataDir>/research/projects/...`、`<dataDir>/research/archives/...`、`<dataDir>/research/reports/`——这三处请单独复制（项目空间可直接按 `verifyMigration` 的 manifest 复核；归档自带 `archive-manifest.json`）。
- **归档**：`POST $base/part35/archive`（body `{batchId}`）把运行目录复制到 `<dataDir>/research/archives/<batchId>-<stamp>/`，`archive-manifest.json` 逐文件记 `path/size/sha256`；不删除、不移动、不改写源结果。
- 源目录保持不动；不要删除源副本或自动清理已迁移资产（不在本轮授权内）。
- 建议顺序：先 `POST /workstation/api/backup` → 再 `archive` → 再复制 `<dataDir>/research/projects/...` 到外部备份介质。

## 7. 停用（关闭科研模式不影响命令行）

```powershell
Invoke-RestMethod -Method Put -Uri "$base/config" -Headers $h -ContentType 'application/json' -Body '{"enabled":false}'
```

- 关闭后看板不展示批次/证据/授权控件；`/part35/start` 返回 403 `research_disabled`（round-1 的 `/workstation/api/research/import` 同样拒绝）。已有项目、批次、授权、尝试、报告、归档都保留，重新启用后从同一 SQLite 读取，不重新计数、不重新启动。
- **停用不是终止开关**：不杀已运行的科研进程，也不删除在途尝试。要避免继续观察，请在启用前决定是否授权。
- **不影响命令行**：科研侧在源目录独立使用自己的 `.venv` 仍可运行：

  ```powershell
  $env:CUDA_VISIBLE_DEVICES = '-1'
  .\.venv\Scripts\python.exe -B scripts\run_part35_analysis.py
  ```

- 没有删除 API，也没有「清空科研数据」入口。

## 8. 隐私（不外发原文 / token / 权重 / 完整日志）

- **不外发**：原文与 token（`data/part35b-v1/natural.jsonl`、`pairs.jsonl`）、模型权重（`models/*/model.safetensors`）、完整逐项记录、完整日志、私有绝对路径。
- 科研模式模块没有外部网络调用；不把模型消息拼成命令。
- 模型摘要（`summaryEnabled`，默认 `false`）只接收用户核准的去标识结构化 facts；关闭或不生成报告时绝不调用模型；服务不可用时本地报告照常生成。
- 报告只从已核验结构化字段生成。

## 9. 新实验创建（新方案 / 新批次不覆盖旧方案）

- 一张任务卡 = 一份冻结方案的一次批次。方案修改、数据变化、脚本指纹变化或新标签都建立**新批次**，不覆盖旧方案或输出。
- 不修改：`Part3.5实验方案-20261217.md`、`results/part35c-v1-cpu/plan.json`、已冻结校准 `calibration/frozen.json`、Part 3 / Part 3.5 的原始逐项结果与已发布统计结论。
- 新实验流程：科研侧出新方案（新 SHA）+ 新结果目录（新 tag/新 plan）→ 在项目空间登记 → 工作台按新指纹导入成新批次 → 需新的授权。
- 当前默认恢复点是 **Part 3.5 已验收，Part 4 待设计和登记**。**不要把 Part 4 自动建成 GPU 任务**，也不按当前结果自动选系统实现策略；由科研负责人决定先做 Part 4 还是追加 Part 3.5 独立确认。
- 旧批次 `verified` 后不能重复启动（`already_completed`）；要重跑必须用新标签/新计划生成新批次。

## 10. 模型外部资产引用登记（权重不进 git）

`buildModelRegistry(sourceRoot)` 读 `<sourceRoot>/models/model_manifest.json`，返回只读的 `ResearchModelAsset[]`（`modelId`、`revision`、`weightsSha256`、`sizeBytes`、`path`=源绝对路径、`licensePath`、`readOnly:true`）：

| 模型 | revision | 权重字节 | 权重 SHA-256 | 许可 |
|---|---|---:|---|---|
| `Qwen/Qwen3-0.6B-Base` | `da87bfb608c14b7cf20ba1ce41287e8de496c0cd` | 1192135096 | `cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba` | `models/Qwen3-0.6B-Base/LICENSE`（Apache-2.0） |
| `Qwen/Qwen3-1.7B-Base` | `ea980cb0a6c2ae4b936e82123acc929f1cec04c1` | 3441185608 | `6df85b39330e5a425ee36253d0f894e4387e4f0a15b9c53cb467d668e6b3a841` | `models/Qwen3-1.7B-Base/LICENSE`（Apache-2.0） |

- 权重**不复制**进项目空间、不进 Git；只登记源路径、revision、大小、SHA-256、许可路径与只读状态。`classifyMigrationPath` 把 `model-weights` 标为 `excluded: external-asset`。
- 写入登记：`service.registerModels(buildModelRegistry(sourceRoot))`（按 `modelId + revision` 幂等 upsert；无独立 HTTP 路由），登记后 `GET $base/part35/board` 的 `models` 返回这些只读资产。
- 若必须管理独立副本：先在用户指定的本地存储复制并逐文件校验，验收后仍保留源副本，等用户明确同意后才可清理（本轮未授权）。

## 11. CPU 复核命令（在迁移副本内执行，不要在源目录执行）

> 关键：`run_part35_analysis.py` 会就地重写 `test/analysis.json`、`test/natural.csv`、`test/random.csv`、`test/retrieval.csv`；`test_part35_cpu.py` 会重写 `results/part35c-v1-cpu/checks.json`。源目录只读，**不得在源目录跑**——一律在迁移副本（`<managedDir>`）或 OS 临时副本里跑。详见 `research-part35-cpu-evidence.md`。

```powershell
cd <managedDir>    # = <dataDir>\research\projects\kv-cache-layer-sensitivity
$env:CUDA_VISIBLE_DEVICES = '-1'
$env:PYTHONDONTWRITEBYTECODE = '1'
# 只读校验（已存在时只核对不写）
.\.venv\Scripts\python.exe -B scripts\part35_plan.py
.\.venv\Scripts\python.exe -B scripts\part35_fit.py
# 派生汇总（会写 4 个文件：analysis.json / natural.csv / random.csv / retrieval.csv）
.\.venv\Scripts\python.exe -B scripts\run_part35_analysis.py
# 可选（需 torch+transformers；本机实测 >60 s，见 cpu-evidence.md §5）
.\.venv\Scripts\python.exe -B scripts\test_part35_cpu.py
```

- 期望：`run_part35_analysis.py` exit 0 且输出 `{claim:"S35 beats Rmean and S26 beats S35", passed:true, verdict:"joint directional support"}`，`analysis.json` 与源逐字节相同（`63f06ed8…`），三表 sha 与 `table_sha256` 一致（`e0c9…` / `4eba…` / `566f…`）；`part35_fit.py` 核对 `frozen.json` 仍为 `ae1ef194…`；`test_part35_cpu.py` 写 `checks.json` 且 `status=="PASS"`、`cuda_initialized==false`。
- 复核后**只允许**这 4 个派生文件变化；`completed.json`、`run.json`、`frozen.json`、`plan.json` 应保持不变。
- 最小输入集比「方案+校准+结果」更大：还需 `models/model_manifest.json`、两套 `tokenizer.json`、`results/.../stage2-v1/explore/`（Part 3 legacy 归档）、`data/v1`、`data/part3-v1`（见 cpu-evidence.md §6.1）；迁移 manifest 已把非排除项纳入。
- **不要**直接跑 `scripts/part35_analyze.py`（loader 2/3 元组不匹配）；用 `run_part35_analysis.py` 包装器。
- **不要**执行 `scripts/part35_run.py test --cuda`，除非已对该批次、动作 `test`、`gpu` 资源单独授权。
- 项目卡入口：`POST $base/part35/cpu-check`（body `{batchId}`）。它用登记解释器执行 `[interpreter, '-B', 'scripts/run_part35_analysis.py']`（`cwd=<managedDir>`，`CUDA_VISIBLE_DEVICES=-1`，`shell:false`），返回 `CPU-01`..`CPU-04` 四项 `ResearchCheck`：主判据 claim/passed/verdict、表摘要、comparisons（mean 与 95% 区间）、退出码 0。
- 解释器可用源 `.venv\Scripts\python.exe` 的绝对路径（只读使用）；不要联网安装依赖。
## 12. 常见错误与恢复建议

| 错误码 / 检查 | 含义 | 恢复建议 |
|---|---|---|
| `forbidden` (403) | 非 GET 缺/异源 `Origin` | 请求头加 `Origin: <同源 origin>` |
| `unknown_field` (400) | 请求体多出白名单外字段（如 `command`/`args`/`shell`） | 只传该端点白名单字段；不要拼命令 |
| `invalid_input` / `invalid_action` / `invalid_resources` (400) | 类型/动作/资源非法 | Part 3.5 动作只有 `test`，资源只有 `gpu` |
| `invalid_json` / `invalid_body` / `bad_request` / `request_too_large` (400/413) | 请求体不是合法 JSON 对象/过大 | 检查 JSON 与大小（≤128 kB） |
| `research_disabled` (403) | `enabled:false` 时 `start` 被拒 | `PUT /config {enabled:true}` |
| `research_closed` (409) | 服务已 close | 重新挂载/重启服务 |
| `authorization_required` (403) | 没有可用于 `test` 的未消费授权 | 先 `POST /part35/authorize` |
| `authorization_action_mismatch` / `authorization_resource_mismatch` (403) | 授权动作或资源不符 | 重新授权 `action:"test"` + `resources:["gpu"]` |
| `already_completed` (409) | 批次 `completed` 或 `programCompletion=pass` | 不能重跑；要重跑用新标签/新计划新批次 |
| `attempt_active` (409) | 同批次已有活跃尝试 | 等它结束，或 `POST /part35/recover` 后查看 |
| `run_dir_busy` (409) | 别批次在同 `runDir` 有活跃写者 | 等待或换新目录 |
| `gpu_busy` (409) | 全局有活跃科研尝试（串行，不排队） | 等待 |
| `plan_changed` / `script_changed` / `output_mismatch` (409) | 授权后方案/脚本/输出目录变了 | 不改冻结文件；按当前状态重新 `authorize` 再 `start` |
| `interpreter_not_found` / `script_not_found` / `script_outside_root` | 解释器/固定脚本缺失或越界 | 核对 `interpreterPath` 与 `<managedDir>/scripts/part35_run.py` |
| `spawn_failed` (500) | 固定启动器无法 spawn | 看事件与错误文本；核对解释器可执行 |
| `batch_not_found` (404) / `project_not_found` (404) | 批次/项目 ID 不存在 | 先 `GET /part35/board` 取正确 id |
| `invalid_project_root` (409) | 项目 `managedDir` 不存在 | 先完成迁移复制并登记项目 |
| `path_not_found` (400) / `path_outside_managed_dir` (400) | 导入路径不存在或不在 managedDir 内 | 用 managedDir 内绝对路径 |
| `plan_validation_failed` (400) | 方案校验失败（含 `data_manifest` 与 manifest SHA 不一致、`scheme` 找不到、派生失败） | 核对冻结方案、清单与方案 md |
| `implementation_mismatch` (400) | `plan.scripts` 声明的脚本缺失或 SHA-256 不符 | 脚本已变：不要改方案，由科研侧出新方案 |
| `archive_source_missing` (404) / `archive_source_invalid` / `archive_failed` (500) | 归档源缺失/无效/失败 | 确认 runDir 存在且可读；失败后重试 |
| `MIG-01` 失败 | 源目录在 manifest 之后变了 | 若是意外变更：恢复源目录；若确为有意改动：重建 manifest 并重走校验 |
| `MIG-02` / `MIG-03` 失败 | 复制数量/字节或 SHA-256 不一致 | 查看 `mismatches`，按条目重新复制并复核；不静默覆盖 |
| `MIG-04` 失败 | 目标有排除项或多余文件 | 从目标移除多余/排除文件，或修正 manifest 规则后重跑 |
| `MIG-05` 失败 | `data/part35-v1` 未标停用 或 `data/part35b-v1` 非活动 | 核对 `retiredDrafts` 与 `active` 标记 |

注：round-1 通用 `/workstation/api/research/*` 路由的错误码（`manifest_hash_mismatch`、`implementation_hash_mismatch` 等）见 `research-mode.md` §3.2；Part 3.5 用 `/workstation/api/research/part35/*` 自己的错误码（上表）。
通用原则：先定位、保留现场、不静默覆盖、不自动重试；科研侧负责假设、方案、指标与结论，工作台只做导入、编排、核验与展示证据。
