# Part 3.5 科研模式实装与项目迁移 · 维护报告

> 任务 ID：docs35-dev（lead 汇总） · 日期：2026-12-18 · 任务书：《DSH-Workstation-科研模式实装与项目迁移任务书-20261217.md》
> 基线：DSH `0.3.0-rc.3`（`dsh-workstation` 0.1.0），worktree 分支 `dsh-b9047b5a-fc7f`，本轮开工 HEAD = `7c8fd976`（上一轮模拟验收基线提交；其父 `92ed8495` 为 0.3.0-rc.3 升级提交）；本轮交付提交 `5488764b`。
> 结论：Part 3.5 迁移完成并验收（外部已完成运行 `imported_external_run`，未在本工作台重跑）；AC-01..AC-14 全部「通过」；证据类别为 **既有 GPU 外部结果导入 + CPU 复核 + 离线模拟**。**真实 GPU 推理、CUDA 初始化、模型下载、外发研究资料未执行。**

## 1. 基线（AC-01）

| 项 | 值 | 证据 |
|---|---|---|
| DSH 版本 | `0.3.0-rc.3`（根 `package.json`） | `package.json` |
| Workstation 版本 | `0.1.0`（`workstation/package.json`） | `workstation/package.json` |
| worktree 分支 | `dsh-b9047b5a-fc7f` | `git branch --show-current` |
| 本轮开工 HEAD | `7c8fd976`（上一轮模拟验收基线提交；其父 `92ed8495`）；本轮交付 `5488764b` | `git log -3 --oneline` |
| 模拟验收基线提交 | `7c8fd976` `feat(research): simulated research mode baseline (accepted)` | `git log -1 --oneline` |
| 源目录 `.git` | 不存在（未自动初始化 Git） | `Test-Path 'D:\基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究\.git'` → `False` |

**上一轮已完成的模拟功能（未重做）**：`workstation/docs/research-mode.md` §7 记录 —— 17 个测试文件 / 196 个测试通过、`research-sim/selftest.py` 248 PASS、`research-reports/`（complete 2112 行 / anomaly 删产物）、UI 与同源科研路由（`/workstation/api/research/*`）。

**本次实现差异（本轮新增/修改）**：

- 新增共享契约：`workstation/src/shared/research-part35.ts`。
- 新增 Host 模块：`workstation/src/host/research-part35-adapter.ts`（只读派生/扫描纯函数）、`research-part35-ledger.ts`（`p35_*` 账本表）、`research-part35-service.ts`（`ResearchPart35Service`）、`research-part35-http.ts`（`routeResearchPart35`，前缀 `/workstation/api/research/part35`）、`research-migration.ts`（`buildSourceManifest` / `copyMigration` / `verifyMigration` / `buildModelRegistry` 等）。
- 新增脚本：`workstation/scripts/research-migrate-part35.ts`、`research-part35-cpu-run.ts`、`research-part35-report.ts`。
- 新增测试：`workstation/tests/research-part35-adapter.spec.ts`（15）、`research-migration.spec.ts`（39）；`research-part35-service.spec.ts`（22）、`research-part35-recovery.spec.ts`（4）。
- 修改：`src/host/http.ts`（接 `routeResearchPart35` + `registerHttp` 第 4 参）、`src/host/runtime.ts`（`new ResearchPart35Service` + `start/close` 生命周期 + 传入 `registerHttp`）、`tests/research-scope.spec.ts`（白名单 + 断言更新）；UI：`ui/src/pages/ResearchPage.tsx`、`ui/src/research-api.ts`、`ui/src/research.css` 扩展。
- 文档：`workstation/docs/research-part35-ops.md`（运维说明）、`research-part35-ac-matrix.md`（AC 矩阵）、`research-part35-cpu-evidence.md`（CPU 入口只读证据附录）、`research-part35-migration-report.md`（本文件）。

## 2. 迁移产物（真实路径）

数据目录 `dataDir = D:\dsh-workstation\data\workstation`，项目空间 `D:\dsh-workstation\data\workstation\research\projects\kv-cache-layer-sensitivity\`（不在 Git 工作树内）。

| 产物 | 路径 |
|---|---|
| 项目卡 | `...\research\projects\kv-cache-layer-sensitivity\card.json` / `card.md` |
| 迁移摘要 | `...\kv-cache-layer-sensitivity\migration-summary.json` |
| 模型登记 | `...\kv-cache-layer-sensitivity\model-registry.json` |
| 源清单 | `...\kv-cache-layer-sensitivity\manifests\migration-source-manifest.json`（11.4 MB） |
| 校验报告 | `...\manifests\migration-verification-report.json` / `migration-verification-report.recheck.json` |
| CPU 复核日志 | `...\manifests\cpu-check-log.json` |
| 迁移副本（assets） | `...\kv-cache-layer-sensitivity\assets\`（4924 files，98,912,460 bytes） |
| 批次报告 | `...\research\reports\p35b_2a49a28a-9da3-400b-8585-c2e417188d62-batch-20261217T155938201Z.md`（sha256 `59b934fd25597c2d74c0a729a624c222eb648da537ee1ac3590c953922d83621`） |
| 归档 | `...\research\archives\p35b_2a49a28a-9da3-400b-8585-c2e417188d62-20261217-235938\`（archive-manifest 列 73 个复制文件 + manifest 自身，共 74 个文件） |
| 账本 | `D:\dsh-workstation\data\workstation\workstation.sqlite`（表 `p35_project`、`p35_batch`、`p35_subtask`、`p35_attempt`、`p35_authorization`、`p35_check`、`p35_event`、`p35_report`、`p35_archive`、`p35_model`；另有 `research_config`） |

### 2.1 迁移数字（`migration-source-manifest.json` / `migration-summary.json`）

- 源目录：`totalFiles = 31526`，`totalBytes = 8,035,176,662`，`excluded = 26602`。
- 分类（files / bytes）：`env` 26396 / 3,210,444,492；`model-weights` 2 / 4,633,320,704；`cache` 200 / 92,499,006；`results` 4776 / 69,538,295；`model-config` 19 / 23,017,825；`data` 12 / 5,387,150；`code` 52 / 368,276；`docs` 22 / 221,856；`work-evidence` 29 / 216,667；`frozen-plan` 11 / 131,940；`benchmarks` 3 / 30,451；`work-temp` 4 / 0。
- 排除原因计数：`environment` 26396、`external-asset` 2、`pycache` 19、`pip-cache` 180、`install-log` 1、`work-temp` 4。
- 停用草稿：`retiredDrafts = ["data/part35-v1"]`；`active=false` 的前缀：`data/v1`、`data/part35-v1`、`data/part3-v1`；`data/part35b-v1` 全部 `active=true`。
- 复制与校验：`copiedFiles = 4924`、`copiedBytes = 98,912,460`、`ok = true`、`sourceUnchanged = true`、`mismatches = []`；`MIG-01..MIG-05` 全 `true`；`recheck` 复核同样 `ok = true`。
- 模型登记 2 条（见 §5）。

## 3. 迁移前后摘要对照（AC-04）

迁移副本 `assets\` 与源目录逐字节一致（`MIG-03`：4924/4924 匹配）。以下为关键锚点（源 = 迁移副本）：

| 项 | SHA-256 | 结果 |
|---|---|---|
| 冻结方案 `results/part35c-v1-cpu/plan.json` | `2bd5edc29ff9570ddd2a1b24445d7f9c7934b05ae50d76007d595590c7a6a42e` | 一致 |
| 校准冻结 `.../part3.5-v1/calibration/frozen.json` | `ae1ef194d41437f1e15af411f69483e3009aa022e339cbe2fdc75d109e671300` | 一致 |
| 方案 md `Part3.5实验方案-20261217.md`（= plan.scheme） | `39aa552e16f833fd469a22ac1d2fb6d7594aa6b858b8860f5f7917aa02d64363` | 一致 |
| 数据清单 `data/part35b-v1/manifest.json`（= plan.data_manifest） | `3d2f153fa7dc290b03c0f1bd98350a87022170bf54026ace4c2e42b1f9eb6c6f` | 一致 |
| 完成清单 `.../test/completed.json` | `66dcd6fd7967b47a746eb23a677e57777b2b0dcee3ef68ade55d9b4855aa1b44` | 一致 |
| 分析 `.../test/analysis.json` | `63f06ed8dd4ac9b8035a9be66c379cda49cd1eb848f7c577162f98233fc15f3b` | 一致（CPU 复核后未变） |
| `.../test/run.json` | `b08f768736c1ab4addc247de3e7a95b4785c8de5fc55a2a4baa64bbf9df86cb5` | 一致 |
| `.../test/consistency.json` | `dd1bcd669d44771f88044912b0f03c4c40059e7e243037161fba32738d671578` | 一致 |
| `.../test/device.json` | `c64f1d35a28e1df82014b33dd8ad616f16ed2b190298e3eaea36c7e07ddd611e` | 一致 |
| `.../test/last-test.json` | `a18870491c1315334e24bc4a09184e251bedde26d92151da5c861f9d07aa1832` | 一致 |
| `.../test/natural.csv` | `e0c9b44241d8ba48c7bde4707b0c5e45c52c41d3ffd03d974f08d3dc2f13de6c` | 一致 |
| `.../test/random.csv` | `4eba1484bdec852ac411e4847e7c1d607841851864d447ab9099a76e493e2ea9` | 一致 |
| `.../test/retrieval.csv` | `566f40def02e3ddcf212e75034e8e006f2588c59a26bb340af7a8a0dd249b91c` | 一致 |
| `results/part35c-v1-cpu/checks.json` | `f54ca529d5b6b4c8287db8c5dedcb52f9564ba91040e99ec4ab6772a23422e7b` | 一致 |

- 逐项文件：`test/by_item/*.json` 32 + `test/retrieval/by_item/*.json` 32 = **64 个**，与 `completed.json` 的 64 个键一致。
- 原始记录数：自然文本 512 行（32×16）；检索 512 行（32 对×2 版×8 条件）；合计 **1024 行**。
- 汇总表摘要：`analysis.json.table_sha256` 与上面三表一致。
- 主比较：`analysis.json.primary = { claim: "S35 beats Rmean and S26 beats S35", passed: true, verdict: "joint directional support" }`；`S35_minus_Rmean` = −0.004424645206120955 [−0.008459192150690324, −0.0007787995568410444]，`S26_minus_S35` = −0.005156582734716204 [−0.009835790977703292, −0.0011115019715677256]；`S35_minus_U` 区间跨零；`D26_minus_S26` = +0.005072394693930275 [+0.0017129851607824863, +0.008410927395182247]。
- 历史 Part 3 等批次：本轮**未**接入 Part 3 专属适配器；源目录 `results/part3-v1/` 等仍保留在迁移副本中（`results` 4776 files），按任务书列为「**未适配**（既有清单可读，但 Part 3 无 Part 3.5 式适配器/校验）」。

## 4. 排除项与停用草稿（AC-05 / AC-06）

- 排除（不进迁移副本）：`.venv/`、`.runtime/`（`environment` 26396 files）、`models/**/model.safetensors`（`external-asset` 2）、`__pycache__`/`*.pyc`（`pycache` 19）、`work/pip-cache/`（`pip-cache` 180）、`work/install.log`（1）、`work/**/*.ready|.out|.err|.request|.tmp|.lock|.pid`（`work-temp` 4）。
- 停用草稿：`data/part35-v1/` 保留在副本中但 `active=false`，`retiredDrafts` 列出；正式测试集 `data/part35b-v1/` 全部 `active=true`。导入器只以 `part35b-v1` 为正式数据，未合并、未覆盖草稿。
- 源文件保持不变：`sourceUnchanged = true`，`MIG-01` 通过（31526 files 逐文件 size/sha256 与 manifest 一致）；迁移前后源目录快照相同。
- 模型权重不进 Git：`git status --short` 无权重/数据文件；`model-registry.json` 仅登记源绝对路径 + `readOnly:true`。

## 5. 模型外部资产登记（`model-registry.json`）

| 模型 | revision | 权重 SHA-256 | 大小 (B) | 路径（只读引用） | 许可 |
|---|---|---|---:|---|---|
| Qwen/Qwen3-0.6B-Base | `da87bfb608c14b7cf20ba1ce41287e8de496c0cd` | `cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba` | 1,192,135,096 | `D:\基于…研究\models\Qwen3-0.6B-Base\model.safetensors` | `...\Qwen3-0.6B-Base\LICENSE` |
| Qwen/Qwen3-1.7B-Base | `ea980cb0a6c2ae4b936e82123acc929f1cec04c1` | `6df85b39330e5a425ee36253d0f894e4387e4f0a15b9c53cb467d668e6b3a841` | 3,441,185,608 | `D:\基于…研究\models\Qwen3-1.7B-Base\model.safetensors` | `...\Qwen3-1.7B-Base\LICENSE` |

两条均 `readOnly: true`，`note` 记录「in-place read-only reference; weights are not copied into git (pinned by models/model_manifest.json)」。权重共约 4.63 GB，未复制到工作台或 Git。

## 6. 批次与判据（AC-03 / AC-12）

- 批次 ID：`p35b_2a49a28a-9da3-400b-8585-c2e417188d62`（标题「Part 3.5 冻结留出集测试（导入的外部已完成运行）」）。
- 状态：`state = completed`；`origin = imported_external_run`；`integrity = complete`；`scientific = passed`；`manualReview = not_reviewed`；`programCompletion = pass`；`researchInterpretation = not_evaluated`。
- 完成度：`verifiedItems = 64/64`，`verifiedRows = 1024/1024`；子任务 `natural` 32/32 · 512/512 · `verified`，`retrieval` 32/32 · 512/512 · `verified`；异常 0。
- 程序完成检查 `PC-01..PC-08` 全 `true`（8/8）：PC-01 指纹与身份；PC-02 completed 64 项摘要；PC-03 natural；PC-04 retrieval；PC-05 analysis 主判据 + 表摘要；PC-06 consistency；PC-07 行/条件/有限值/判重无异常；PC-08 程序完成完整性。
- `criteria`：claim「S35 beats Rmean and S26 beats S35」、passed `true`、verdict「joint directional support」、6 个 comparisons、样本 32 篇自然文本 / 32 对检索题（检索题共享 8 篇英文非虚构背景）、限制「可见性掩码模拟，非真实存储收益；S35−U 区间跨零；S17−S26 区间跨零；S08−S17 区间跨零；D26−S26 退化，区间 [+0.00171,+0.00841]」。
- `externalRun`：gpu `NVIDIA GeForce RTX 3050 Ti Laptop GPU`、cuda `13.0`、ranAt `2026-12-17T14:58:55.348749+00:00`、completedEntries 64；源路径 `D:\基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究`。
- 批次报告：`...\reports\p35b_2a49a28a-9da3-400b-8585-c2e417188d62-batch-20261217T155938201Z.md`（sha256 `59b934fd…83621`）；归档：`...\archives\p35b_2a49a28a-9da3-400b-8585-c2e417188d62-20261217-235938\`（archive-manifest 列 73 个复制文件 + manifest 自身）。
- 分层：程序完成（`programCompletion=pass`）与科研判据（`scientific=passed`）分字段记录；`researchInterpretation` 固定 `not_evaluated`。**批次完整 ≠ 方法正确 ≠ 系统收益已证实。**

## 7. CPU 复核与测试

### 7.1 最终运行（测试）

| 文件 | 结果 |
|---|---|
| `workstation/tests/research-part35-adapter.spec.ts` | 15 tests |
| `workstation/tests/research-migration.spec.ts` | 39 tests |
| `workstation/tests/research-part35-service.spec.ts` | 22 tests |
| `workstation/tests/research-part35-recovery.spec.ts` | 4 tests |
| 全量 `pnpm exec vitest run --pool=threads` | **21 files passed (21) / 276 tests passed (276)**，exit 0 |
| `pnpm exec tsc --noEmit -p tsconfig.json` / `ui/tsconfig.json` | 均 exit 0；`vite build` exit 0（JS 296.39 kB / CSS 49.48 kB） |

### 7.2 CPU 复核（AC-07，`manifests/cpu-check-log.json`）

- 在迁移副本 `assets\` 上运行（未写源目录）；解释器 `D:\基于…研究\.venv\Scripts\python.exe`，`CUDA_VISIBLE_DEVICES=-1`。
- `cpuCheck`：`CPU-01..CPU-04` 全 `true`（主判据一致；三表摘要一致；comparisons 一致；固定 CPU 分析入口 exit 0）。
- `analysis` / `natural` / `random` / `retrieval` 四个文件前后 SHA-256 未变（`hashes.unchanged = true`）：`63f06ed8…`、`e0c9b442…`、`4eba1484…`、`566f40de…`。
- `part35_fit.py` exit 0（7,717 ms）；`test_part35_cpu.py` exit 0（85,272 ms，约 85 s，`CUDA_VISIBLE_DEVICES=-1`）。
- 复核入口：`POST /workstation/api/research/part35/cpu-check {batchId}`（返回 `CPU-01..CPU-04`）；脚本 `workstation/scripts/research-part35-cpu-run.ts`。

## 8. 未迁移项目 / 未执行项

| 未迁移 / 未执行 | 原因 |
|---|---|
| 模型权重 `models/**/model.safetensors`（2 个，共 4.63 GB） | `external-asset` 排除，改为 `model-registry.json` 源路径只读引用 |
| `.venv/`、`.runtime/`、`__pycache__/`、`work/pip-cache/`、`work/install.log`、`work-temp` 标记 | 环境/缓存/临时文件，按清单排除 |
| `data/part35-v1/` 停用草稿 | 保留但 `active=false`（`retiredDrafts`），不当正式数据 |
| 历史 Part 3 等批次适配 | 本轮仅接 Part 3.5 适配器；Part 3 列为「未适配」 |
| 真实 GPU 推理 / `part35_run.py test --cuda` | 未授权、未执行；不初始化 CUDA、不探测 GPU |
| 模型下载 / 外发研究资料 | 未执行 |

## 9. AC 对照指向

| AC | 状态 | 证据类别 | 主要证据 |
|---|---|---|---|
| AC-01 | 通过 | 模拟 | 本报告 §1；`git log`（`7c8fd976`）；源目录无 `.git` |
| AC-02 | 通过 | 模拟 | `card.json`（project `kv-cache-layer-sensitivity`）；`migration-summary.json`；`research-part35-service.spec.ts`（见 §7.1） |
| AC-03 | 通过 | 既有 GPU | `card.md`「外部运行来源」；`externalRun`（gpu/cuda/ranAt/revision/源路径）；`origin=imported_external_run` |
| AC-04 | 通过 | 既有 GPU + CPU | 本报告 §3；`migration-verification-report.json`（`MIG-01..05` 全 true、`mismatches []`） |
| AC-05 | 通过 | 模拟 | manifest `retiredDrafts=["data/part35-v1"]`、`active` 标记；`MIG-05` |
| AC-06 | 通过 | 模拟 | `migration-source-manifest.json` 分类/排除；`model-registry.json`；`git status` |
| AC-07 | 通过 | CPU | `cpu-check-log.json`（`CPU-01..04`、`hashes.unchanged`）；§7.2 |
| AC-08 | 通过 | 模拟 | `research-part35-service.spec.ts`（见 §7.1）；错误码与 `start_rejected` |
| AC-09 | 通过（未启动真实推理；静态+测试断言 CUDA/GPU 边界） | 模拟 | `research-scope.spec.ts`；`CUDA_VISIBLE_DEVICES=-1`；未执行 `--cuda` |
| AC-10 | 通过 | 模拟 | `research-part35-recovery.spec.ts`（见 §7.1）；服务层恢复代码路径 |
| AC-11 | 通过 | 模拟 | `research-part35-adapter.spec.ts` 异常注入用例；异常码表 |
| AC-12 | 通过 | 既有 GPU + 模拟 | `card.md` 科研判据段；`criteria`；`analysis.json`；`Part3.5实验报告-20261217.md` |
| AC-13 | 通过 | 模拟 | `research-part35-ops.md`「隐私」「停用」；`research-scope.spec.ts` |
| AC-14 | 通过 | — | 本报告；`research-part35-ac-matrix.md`；`research-part35-ops.md`；`research-part35-cpu-evidence.md` |

（逐条原文、验证命令与完整证据位置见 `workstation/docs/research-part35-ac-matrix.md`。）

## 10. 后续由科研负责人决定的事项

1. 是否开展 **Part 4**（真实缓存打包、CPU 卸载、回传与解码延迟）；本轮**不**自动建立 Part 4 任务，也不自动派发 GPU 作业。
2. 是否追加 **Part 3.5 独立确认**；不得根据当前结果自动改参、删样、重跑或改结论。
3. 是否对真实 GPU 动作单独授权（每批次、动作、资源单独授权；此前授权不自动转用）。
4. 迁移切换确认：当前源目录与迁移副本均保留；未删除源文件、未把源目录设成不可恢复。

## 11. 声明

- 本轮所有「通过」仅覆盖：**离线模拟**（mock 夹具/临时目录）、**CPU 复核**（迁移副本上 CPU 脚本）、**既有 GPU 外部结果导入**（源目录已冻结的 Part 3.5 运行，只导入不重跑）。
- **真实 GPU 推理、CUDA 初始化、模型下载、外发研究资料均未执行**；`part35_run.py test --cuda` 未调用。
- 本报告不把「批次完整」说成「方法正确」或「系统收益已证实」；结果仍为可见性掩码模拟，不代表真实显存压缩或加速。
- 未修改科研源目录任何文件（`sourceUnchanged = true`）。

