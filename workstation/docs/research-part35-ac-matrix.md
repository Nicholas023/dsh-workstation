# Part 3.5 科研模式实装与项目迁移 · AC-01 至 AC-14 证据矩阵

> 状态：**已填**（2026-12-18；lead 复核，docs35-dev 整理）。AC 原文逐字引用任务书《DSH-Workstation-科研模式实装与项目迁移任务书-20261217.md》§6。
> 基线：DSH `0.3.0-rc.3`（`dsh-workstation` 0.1.0），worktree 分支 `dsh-b9047b5a-fc7f`，本轮开工 HEAD `7c8fd976`（其父 `92ed8495`），本轮交付 `dd741ed7`。
> **证据类别**：`模拟` = 离线 mock 夹具 / 临时目录；`CPU` = 本机 CPU 复核脚本（迁移副本）；`既有 GPU` = 源目录已冻结的 Part 3.5 外部运行结果（只导入、不重跑）。
> **声明**：本表所有「通过」只覆盖上述三类证据。**真实 GPU 推理、CUDA 初始化、模型下载、外发研究资料未执行。**

## 0. 读表约定

- 「验证方法」是已执行的命令或检查；「证据位置」是真实落盘的路径（`dataDir = D:\dsh-workstation\data\workstation`，项目目录 `...\research\projects\kv-cache-layer-sensitivity\`）。
- 状态取值：`通过` / `不通过` / `部分验证` / `未执行（原因）`。
- 最终全量：`pnpm exec vitest run --pool=threads` → **21 个测试文件 / 276 个测试全部通过**；Host 与 UI `tsc --noEmit` 均 exit 0；`vite build` exit 0。

## 1. 主矩阵

| AC | 任务书 §6 原文 | 验证方法（命令 / 检查） | 证据位置（真实落盘） | 证据类别 | 状态 |
|---|---|---|---|---|---|
| **AC-01** 基线 | 维护报告记录 Workstation 真实版本/commit、已完成的模拟功能和本次实现差异。科研项目源目录中未自动初始化 Git。 | 本轮开工 HEAD `7c8fd976`（其父 `92ed8495` 为 0.3.0-rc.3 升级提交）；本轮交付提交 `5488764b`；`git log -3 --oneline`；根 `package.json` `0.3.0-rc.3`、`workstation/package.json` `0.1.0`；`Test-Path 'D:\基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究\.git'` → `False`；对照维护报告 §1「基线」与「本次实现差异」。 | `workstation/docs/research-part35-migration-report.md` §1；`workstation/docs/research-mode.md` §7.1；`git log -3 --oneline` / `Test-Path` 输出。 | 模拟 | **通过** |
| **AC-02** 项目导入 | 看板出现唯一项目 `kv-cache-layer-sensitivity`，内容不依赖聊天记录。导入不触发 GPU、权重加载、外网、DeepSeek 或真实脚本执行。 | `card.json` 的 `project.id === 'kv-cache-layer-sensitivity'`（唯一）；`migration-summary.json`；重复导入幂等（同 batch id、不新增）与「导入不 spawn / 不初始化 CUDA / 不加载权重 / 不联网」由 `research-part35-service.spec.ts` 断言（见维护报告 §7.1）；迁移前后 `sourceUnchanged:true`。 | `...\projects\kv-cache-layer-sensitivity\card.json`；`...\kv-cache-layer-sensitivity\migration-summary.json`；`...\workstation.sqlite` 表 `p35_project` / `p35_batch`；`workstation/tests/research-part35-service.spec.ts`（见维护报告 §7.1）。 | 模拟 | **通过** |
| **AC-03** 来源标记 | Part 3.5 显示为外部已完成导入，并保留原运行时间、GPU、模型 revision 和源路径；UI 不把它伪装成本工作台执行。 | `card.md`「外部运行来源」；`card.json` 批次 `origin === 'imported_external_run'`、`externalRun` = gpu `NVIDIA GeForce RTX 3050 Ti Laptop GPU` / cuda `13.0` / ranAt `2026-12-17T14:58:55.348749+00:00` / `runPath` / `completedPath` / `sourceRoot`；`revision` `da87bfb608c14b7cf20ba1ce41287e8de496c0cd`；UI 标签「外部已完成运行（导入）」。 | `...\kv-cache-layer-sensitivity\card.md`、`card.json`；`workstation/src/shared/research-part35.ts`（`RESEARCH_ORIGIN_LABELS` / `ResearchExternalRun`）；迁移副本 `assets\results\Qwen3-0.6B-Base\bf16\part3.5-v1\test\{device,last-test,run}.json`。 | 既有 GPU | **通过** |
| **AC-04** 完整性 | 迁移 manifest 能与源目录对账。Part 3.5 的 plan/frozen/completed 摘要、64 个逐项文件、原始记录数、汇总表 hash 和主比较结果逐项一致。历史 Part 3 等批次也能通过既有清单复核，或明确列为不兼容待适配。 | `migration-verification-report.json`：`ok=true`、`mismatches=[]`、`sourceUnchanged=true`、`copiedFiles=4924`、`copiedBytes=98912460`、`MIG-01..MIG-05` 全 `true`；`recheck` 同；固定锚点见 §2；64 个逐项文件与 `completed.json` 64 键一致；512+512 行；`analysis.json.table_sha256`；`primary`/`comparisons`；历史 Part 3 列「未适配」。 | `...\manifests\migration-verification-report.json`、`migration-verification-report.recheck.json`、`migration-source-manifest.json`；§2 锚点表；`assets\...\part3.5-v1\test\{completed,analysis}.json`。 | 既有 GPU + CPU | **通过** |
| **AC-05** 活动版本区分 | `part35b-v1` 是正式测试数据，`part35-v1` 是停用草稿。导入器不得合并、覆盖或默认选择草稿。 | manifest `retiredDrafts=["data/part35-v1"]`；`data/part35-v1` 3 entries 全 `active=false`，`data/part35b-v1` 3 entries 全 `active=true`；`MIG-05` 通过；`data/part35b-v1/manifest.json` SHA `3d2f153f…` = plan.`data_manifest`。 | `migration-verification-report.json` 的 `MIG-05` evidence；`migration-source-manifest.json`；`assets\data\part35b-v1\manifest.json`、`assets\data\part35-v1\manifest.json`。 | 模拟 | **通过** |
| **AC-06** 文件分层 | 研究代码、文档、数据和结果位于本地科研项目空间。模型权重及许可在模型登记中可追溯但不进入 Git。环境、pip 缓存和临时文件按清单排除。源文件保持不变。 | manifest 分类与排除：`env` 26396、`model-weights` 2、`cache` 200、`work-temp` 4 等；排除原因 `environment` 26396 / `external-asset` 2 / `pycache` 19 / `pip-cache` 180 / `install-log` 1 / `work-temp` 4；`model-registry.json` 只读引用（源路径 + `readOnly:true`）；`git status --short` 无权重/数据；`sourceUnchanged=true`。 | `migration-source-manifest.json`（`categories`/`excluded`/`entries`）；`...\kv-cache-layer-sensitivity\model-registry.json`；`migration-summary.json`；`git status --short` 输出。 | 模拟 | **通过** |
| **AC-07** CPU 复核 | 迁移后可以通过项目卡执行或按手册执行 CPU 校验和分析，复现 Part 3.5 主判据。CPU 测试不访问 GPU。 | 在迁移副本（`assets\`，不写源目录）跑 `research-part35-cpu-run.ts`：`cpu-check-log.json` 的 `CPU-01..CPU-04` 全 `true`、`hashes.unchanged=true`、`part35_fit.py` exit 0（7,717 ms）、`test_part35_cpu.py` exit 0（85,272 ms，`CUDA_VISIBLE_DEVICES=-1`）；项目卡入口 `POST /workstation/api/research/part35/cpu-check {batchId}`。 | `...\manifests\cpu-check-log.json`；`assets\...\part3.5-v1\test\analysis.json`（sha `63f06ed8…` 前后不变）；`workstation/docs/research-part35-cpu-evidence.md`；`workstation/docs/research-part35-ops.md`「CPU 复核命令」段。 | CPU | **通过** |
| **AC-08** 权限隔离 | 缺少授权或授权与动作、方案 hash、脚本 hash、输出目录不匹配时，固定执行器拒绝启动。任意命令、任意路径、shell 注入和超出白名单参数均被拒绝并留证。 | 未授权 `start` → 403 `authorization_required`；资源不符 → `authorization_resource_mismatch`；请求体带 `command`/`args`/`shell` → 400 `unknown_field`；`plan_changed` / `script_changed` / `output_mismatch` 拒绝；同路径写进程 → `run_dir_busy`；动作只有 `test`；固定入口 `scripts/part35_run.py test --cuda`（未授权绝不启动）。 | `workstation/tests/research-part35-service.spec.ts`（见维护报告 §7.1）；`workstation/src/host/research-part35-{service,http}.ts`；错误响应 JSON 与 `start_rejected` 事件。 | 模拟 | **通过** |
| **AC-09** GPU 边界 | 本任务所有验收、导入和模拟测试均不启动真实推理，不修改 GPU 频率/功耗。不用工作台启动未经批准的新实验。 | cpuCheck 子进程 `CUDA_VISIBLE_DEVICES=-1`（vitest 不触 CUDA）；`research-scope.spec.ts` 静态/工具面断言；未执行 `part35_run.py test --cuda`；`git diff` 无 GPU 频率/功耗改动；未用工作台启动新实验。 | `workstation/tests/research-scope.spec.ts`；测试输出（见维护报告 §7.1）；`workstation/docs/research-part35-ops.md` 边界段。 | 模拟 | **通过（未启动真实推理；静态+测试断言 CUDA/GPU 边界）** |
| **AC-10** 崩溃恢复 | 模拟运行到任意条目中断后重启，能够核对原子落盘记录，只补缺项。对存活子进程可重新连接。未知进程不接管、不杀死。 | `research-part35-recovery.spec.ts` 4 tests：17/32 中断（exitCode 3）→ 重开保留旧 attempt、重新授权只补 15（原 17 文件 hash+mtime 不变）→ 32/32；存活重连（`recovered_running`、同 attempt id、无第二 attempt）；未知身份（PID 存活但 identity 不符/读不到）→ attempt `unknown`、batch `needs_attention`、blockedReason 含 PID、不接管不杀进程。 | `workstation/src/host/research-part35-service.ts`（恢复代码路径）；`workstation/tests/research-part35-adapter.spec.ts`；`workstation/tests/research-part35-recovery.spec.ts`（4 tests：17/32 中断→只补 15、存活重连、未知身份→needs_attention、不杀进程）。 | 模拟 | **通过** |
| **AC-11** 异常定位 | 注入漏项、重复项、重复抵消漏项、错误 revision、错误数据 hash、非有限指标、错误行数、损坏文件和旧完成标记。系统逐项报错，保留现场，不静默覆盖。 | 适配器 `research-part35-adapter.spec.ts`（15 tests）注入并断言逐项定位 + `preserved:true`：`corrupt_file`、`non_finite_metric`、`wrong_n`、`wrong_row_count`、`wrong_identity`、`invalid_field`、`missing_condition`、`duplicate_key`（含重复抵消漏项）、`completed_missing` / `completed_mismatch` / `completed_extra`、`identity_mismatch`、`data_mismatch`、`analysis_*`、`consistency_failed`。 | `workstation/tests/research-part35-adapter.spec.ts`；`workstation/src/host/research-part35-adapter.ts` 头注释的异常码表；`workstation/src/shared/research-part35.ts`（`ResearchPart35Anomaly`）。 | 模拟 | **通过** |
| **AC-12** 结果分层 | 看板分别展示执行完整性和科研判据。指标未达标的完整模拟任务仍可通过程序验收。主张、95% 区间、样本量、辅助结论及模拟限制均能追溯到原报告。 | `card.json` 分字段 `integrity=complete`、`scientific=passed`、`manualReview=not_reviewed`、`programCompletion=pass`、`researchInterpretation=not_evaluated`；`card.md`「科研判据」段含 claim / verdict / 6 comparisons / 样本量 / 限制；`criteria` 来自 `analysis.json`。 | `...\kv-cache-layer-sensitivity\card.md`、`card.json`；`assets\...\test\analysis.json`；`Part3.5实验报告-20261217.md`。 | 既有 GPU + 模拟 | **通过** |
| **AC-13** 隐私与停用 | 原文、token、模型权重和完整日志不发送至外部服务。关闭科研模式不会损坏研究文件，也不阻止命令行继续运行。 | `research-part35-ops.md`「隐私」「停用」两段；`research-scope.spec.ts` 无网络/无新增工具断言；停用后源脚本命令行可独立运行（`run_part35_analysis.py` 只读源）；无 `research_*` 删除 API；摘要默认关闭。 | `workstation/docs/research-part35-ops.md`；`workstation/tests/research-scope.spec.ts`；`workstation/src/host/research-part35-service.ts`（`setConfig/setEnabled` 共用 `research_config`；`board()` 在 enabled=false 时返回 enabled=false 且不返回 project/batch；`start()` 在 disabled 时 403 `research_disabled`）；`workstation/tests/research-part35-service.spec.ts`（含 disabled 断言：enabled=false 时 board() 返回 {enabled:false,models:[]}、start 抛 403 research_disabled 且无 attempt、项目文件未删改）；`workstation/tests/research-scope.spec.ts`。 | 模拟 | **通过** |
| **AC-14** 交接 | 交付维护仓库变更摘要、测试命令和实际结果、模拟批次报告、迁移前后摘要对照、未迁移项目、AC-01 至 AC-13 证据表，以及后续由科研负责人决定的事项。 | 交接件齐备：维护报告、本矩阵、运维说明、CPU 证据附录、批次报告、归档、测试输出。 | `workstation/docs/research-part35-migration-report.md`；本文件 `workstation/docs/research-part35-ac-matrix.md`；`workstation/docs/research-part35-ops.md`；`workstation/docs/research-part35-cpu-evidence.md`；`...\research\reports\p35b_...-batch-...md`；测试输出（见维护报告 §7.1）。 | — | **通过** |

## 2. 可直接引用的硬事实（现场重算）

以下值由 docs35-dev 在源目录（只读）用 Node `crypto` 逐项重算，并与迁移副本一致；可用 PowerShell `Get-FileHash -Algorithm SHA256 <path>` 复算。

| 项 | 值 | 来源文件 |
|---|---|---|
| 冻结方案 SHA-256 | `2bd5edc29ff9570ddd2a1b24445d7f9c7934b05ae50d76007d595590c7a6a42e` | `results/part35c-v1-cpu/plan.json` |
| 校准冻结 SHA-256 | `ae1ef194d41437f1e15af411f69483e3009aa022e339cbe2fdc75d109e671300` | `results/Qwen3-0.6B-Base/bf16/part3.5-v1/calibration/frozen.json` |
| 测试完整性清单 SHA-256 | `66dcd6fd7967b47a746eb23a677e57777b2b0dcee3ef68ade55d9b4855aa1b44` | `.../part3.5-v1/test/completed.json` |
| 正式测试数据清单 SHA-256 | `3d2f153fa7dc290b03c0f1bd98350a87022170bf54026ace4c2e42b1f9eb6c6f` | `data/part35b-v1/manifest.json`（= plan.`data_manifest`） |
| 停用草稿数据清单 SHA-256 | `a41322cf4b3a46573aa98d02bfd035fbb6f8934ec46733c8d5943a06ed7b72b6` | `data/part35-v1/manifest.json` |
| 方案 md（= plan.scheme）SHA-256 | `39aa552e16f833fd469a22ac1d2fb6d7594aa6b858b8860f5f7917aa02d64363` | `Part3.5实验方案-20261217.md` |
| 逐项文件数 | 64（`test/by_item` 32 + `test/retrieval/by_item` 32） | `test/completed.json` 的 64 个键 |
| 原始记录数 | 自然文本 512 行（32×16）；检索 512 行（32 对×2 版×8 条件）；合计 1024 行 | `test/by_item/*.json`、`test/retrieval/by_item/*.json` |
| 汇总表 SHA-256 | natural.csv `e0c9b44241d8ba48c7bde4707b0c5e45c52c41d3ffd03d974f08d3dc2f13de6c`；random.csv `4eba1484bdec852ac411e4847e7c1d607841851864d447ab9099a76e493e2ea9`；retrieval.csv `566f40def02e3ddcf212e75034e8e006f2588c59a26bb340af7a8a0dd249b91c` | `test/analysis.json.table_sha256` |
| 主判据 | `primary = { claim: "S35 beats Rmean and S26 beats S35", passed: true, verdict: "joint directional support" }` | `test/analysis.json.primary` |
| 主比较（均值，95% 区间） | `S35_minus_Rmean` = −0.004424645206120955，[−0.008459192150690324, −0.0007787995568410444]；`S26_minus_S35` = −0.005156582734716204，[−0.009835790977703292, −0.0011115019715677256] | `test/analysis.json.comparisons` |
| 其他比较 | `S35_minus_U` 区间跨零；`D26_minus_S26` = +0.005072394693930275，[+0.0017129851607824863, +0.008410927395182247]（D26 未优于 S26） | `test/analysis.json.comparisons` |
| 外部运行身份 | GPU `NVIDIA GeForce RTX 3050 Ti Laptop GPU`，CUDA `13.0`；`time_utc` `2026-12-17T14:58:55.348749+00:00`；revision `da87bfb608c14b7cf20ba1ce41287e8de496c0cd`；dtype `bf16`；attention `sdpa`；seed `20261216` | `test/device.json`、`test/last-test.json`、`test/run.json` |
| 模型权重（不进 Git） | Qwen3-0.6B-Base `model.safetensors` 1192135096 B，sha256 `cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba`；Qwen3-1.7B-Base 3441185608 B，sha256 `6df85b39330e5a425ee36253d0f894e4387e4f0a15b9c53cb467d668e6b3a841` | `models/model_manifest.json`、`model-registry.json` |
| 测试 analysis.json SHA-256 | `63f06ed8dd4ac9b8035a9be66c379cda49cd1eb848f7c577162f98233fc15f3b` | `.../part3.5-v1/test/analysis.json` |
| 测试 run.json SHA-256 | `b08f768736c1ab4addc247de3e7a95b4785c8de5fc55a2a4baa64bbf9df86cb5` | `.../part3.5-v1/test/run.json` |
| CPU checks.json SHA-256 | `f54ca529d5b6b4c8287db8c5dedcb52f9564ba91040e99ec4ab6772a23422e7b` | `results/part35c-v1-cpu/checks.json` |
| 批次报告 SHA-256 | `59b934fd25597c2d74c0a729a624c222eb648da537ee1ac3590c953922d83621` | `...\research\reports\p35b_...-batch-20261217T155938201Z.md` |
| 迁移源清单 | `totalFiles=31526`、`totalBytes=8035176662`、`excluded=26602`；复制 `4924 files / 98912460 B`，`ok=true` | `migration-source-manifest.json`、`migration-verification-report.json` |

## 3. 未执行项与已知边界

| 未执行 / 未验证 | 原因 |
|---|---|
| 真实 GPU 推理、`part35_run.py test --cuda`、CUDA 初始化、GPU 探测 | 未授权、未执行（AC-09） |
| 模型下载 / 外发研究资料 / 原文·token·权重·完整日志外发 | 未执行（AC-13） |
| 历史 Part 3 等批次适配 | 本轮仅接 Part 3.5 适配器；Part 3 列「未适配」 |

## 4. 测试计数

| 文件 | 计数 |
|---|---|
| `workstation/tests/research-part35-adapter.spec.ts` | 15 |
| `workstation/tests/research-migration.spec.ts` | 39 |
| `workstation/tests/research-part35-service.spec.ts` | 22 |
| `workstation/tests/research-part35-recovery.spec.ts` | 4 |
| 全量 `pnpm exec vitest run --pool=threads` | 21 files / 276 tests |

## 5. 证据类别与来源（汇总）

- **既有 GPU**：Part 3.5 源目录已冻结的外部运行结果（`device.json` RTX 3050 Ti / CUDA 13.0、`last-test.json` time_utc、`run.json` revision）。只导入，不重跑。
- **CPU**：迁移副本 `assets\` 上 `cpu-check-log.json` 的 `CPU-01..04`、`part35_fit.py`、`test_part35_cpu.py`（`CUDA_VISIBLE_DEVICES=-1`）。
- **模拟**：`research-part35-adapter.spec.ts`、`research-migration.spec.ts`、`research-part35-service.spec.ts`、`research-part35-recovery.spec.ts`、`research-scope.spec.ts`。

## 6. 配套文件

- 维护报告：`workstation/docs/research-part35-migration-report.md`（基线、实现差异、迁移前后摘要对照、排除项、模型登记、批次与判据、CPU 复核、未迁移项目、后续决定）。
- 运维说明：`workstation/docs/research-part35-ops.md`。
- CPU 入口证据附录：`workstation/docs/research-part35-cpu-evidence.md`。
- 上一轮模拟基线：`workstation/docs/research-mode.md`。

> 本文件为最终版，状态已填；引用源目录数据为只读，本文件不修改源目录。

