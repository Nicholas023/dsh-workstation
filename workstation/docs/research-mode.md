# dsh-workstation 科研模式接入说明

> 数据级别：**模拟数据**。本文出现的计数示例、测试夹具、行样例、核验记录与批次报告均为离线模拟数据。**真实 GPU 验证未执行，本次仅离线模拟**；文中所有“通过”都只指离线模拟范围。
>
> 适用基线：DSH 0.3.0-rc.3（`dsh-workstation` 0.1.0）。冻结合同是 [`workstation/src/shared/research.ts`](../src/shared/research.ts) 与 [`workstation/src/host/research-adapter.ts`](../src/host/research-adapter.ts)。本文说明当前实现、操作范围与验收方法；接口出现分歧时以冻结契约为准。

## 0. 定位、边界与共同语言

科研模式把一次科研实验登记为一张批次卡：导入已有的实验计划，只读核对结果目录，给出每个子任务的进度、缺失项、异常与可追溯证据；用户明确授权后，Host 才能以固定脚本和登记解释器启动一次动作。电脑或工作台重启后，它先核对进程和已落盘的数据，避免重复运行。

两条边界先说明清楚：

- **科研侧持有科学控制权。** 实验假设、对照、算法、指标、原始测量和结论由科研侧负责。科研程序继续持有原始结果，并可在工作台停用或模型服务不可用时独立运行。工作台不改写科研目录，不代替科研侧判断假设是否成立。
- **工作台只做接入、记录与核验。** Host 读取计划、清单与结果文件，保存索引、证据哈希、授权、尝试记录与核验结论；所有写操作只落在工作台自己的数据目录。工作台不新增通用命令、Shell、桌面控制、GPU 探测或模型推理能力，也不把模型消息拼成命令。

### 0.1 术语

| 词 | 含义 |
|---|---|
| 批次（batch） | 一张科研任务卡对应一个批次。由导入一份 plan 生成，绑定项目、模型、revision、数据清单、脚本指纹、精度、种子、切分、标签、动作、预计条目与授权状态。 |
| 动作（action） | 只有枚举 `pilot`、`stage1`、`stage2` 三种。一个动作一次尝试；授权按动作分别授予、分别消耗。 |
| 子任务（subtask） | `history`、`recall`、`layers`、`select`、`retrieval` 五个。 |
| 尝试（attempt） | 每次 `start` 产生一条新尝试，带尝试序号、PID、起止时间、退出码、异常与产物清单。 |
| 授权（authorization） | 用户对某一批次、某一动作和 Host 枚举的资源的明确批准；单次使用，用后留下 `consumedAt` 与 `consumedByAttemptId`。 |
| 标记（marker） | 科研程序落在运行目录的 `last-<action>.json`；它是科研程序自己的结束记录，不等于 Host 对本次执行的证据。 |

### 0.2 两种判断分开记录

- **程序是否按方案完成**：`ResearchBatchView.programCompletion`（`pending` / `pass` / `fail`）与 `checks`（`scope: 'program_completion'`）只回答数据、身份、证据和产物是否满足方案要求。
- **数据是否支持研究假设**：`ResearchBatchView.researchInterpretation` 恒为 `not_evaluated`。Host 不按指标方向推断科研结论。性能下降、没有显著差异或假设被否定，只要数据与证据齐全，仍可正常通过程序验收；不得因此自动重跑、调参或删样本。

指标 `delta` 为干预相对完整组的损失变化。负的 `delta` 是合法的测量值，扫描和归一化过程中原样保留：不取绝对值，不截断为 0，也不把它当作无效行。

### 0.3 执行证据的底线措辞

只导入已有结果而缺少运行方证据时，必须写明 **“数据已核对，执行状态未证实”**（视图中的 `verification: 'data_only'`）。此时不得写成“程序完成”或“本次已验证”：文件齐、行数对只证明数据已核对。要证明本次运行，还必须有对应批次的 Host 尝试记录、本次动作的授权消耗、可绑定的成功结束证据与一致的身份；旧的 `last-*` 文件、聊天中的完成声明或别次运行的标记都不能替代。

状态词沿用共享契约：任务状态 `awaiting_authorization`（等待授权）、`running`（运行中）、`interrupted`（中断）、`verifying`（核验中）、`completed`（完成）、`needs_attention`（需人工处理）；核验状态 `pending`、`data_only`、`verified`、`failed`。

## 1. 配置

### 1.1 独立开关、默认值与存储

科研模式是工作台内的独立模式，由共享契约的 `ResearchConfig` 控制，两个开关的默认值都是 `false`：

| 开关 | 默认 | 作用 |
|---|---|---|
| `enabled` | `false` | 是否启用科研模式。未启用时 `board()` 返回 `{ enabled: false, summaryEnabled: ..., batches: [] }`；`import` 与 `start` 会在服务内拒绝（403 `research_disabled`）。启用本身不导入、不启动、不探测显卡、不调用模型。 |
| `summaryEnabled` | `false` | 是否允许在**显式生成报告**时把结构化汇总交给可选摘要提供方。`tick()` 的进度/提醒检查永远不调用模型（返回 `modelCalls: 0`）。 |

设置保存在工作台数据目录的 SQLite：`<dataDir>/workstation.sqlite` 的 `research_config` 表、键 `'config'`，值是 `{enabled, summaryEnabled}`；它不写入通用 `settings.json`，独立于通用工作台开关与开发任务状态。`dataDir` 由 profile 的 `dsh-workstation` 配置提供。工作台重开后，开关、项目、批次、授权与尝试记录都保留。

Web 入口在左侧导航的「科研」。未启用时只显示启用门（「科研模式（独立开关）」），启用后才读取看板、批次卡与证据；页内另有独立的「允许模型摘要」开关。界面每 4 秒轮询看板与当前详情，只是 GET；页面不提交命令行、任意运行路径或模型凭据。

`GET` 与 `PUT /workstation/api/research/config` 是配置入口；`PUT` 只接受 `enabled`、`summaryEnabled` 两个布尔字段，返回新的 `ResearchConfig`。缺省某个字段时保留当前值（补丁式合并）；非布尔值为 400 `invalid_input`，未知字段为 400 `unknown_field`。

```powershell
$origin = 'http://127.0.0.1:18082'                 # 换成启动器打印的实际 origin（默认安装端口为 18082）
$base = "$origin/workstation/api/research"
$writeHeaders = @{ Origin = $origin }              # 所有 PUT/POST 必须带同源 Origin
Invoke-RestMethod "$base/config"                 # 初始：enabled=false, summaryEnabled=false
Invoke-RestMethod -Method Put -Uri "$base/config" -Headers $writeHeaders -ContentType 'application/json' -Body '{"enabled":true,"summaryEnabled":false}'
```

**同源限制：** 科研路由的非 GET 请求（包括 `PUT /config`、`POST /projects`、`/import`、`/authorize`、`/start`、`/report`、`/archive`、`/recover`、`/tick`）要求请求头的 `Origin` 与 `Host` 完全同源；缺失或不同→403 `forbidden`。浏览器同源 `fetch` 自动满足；用 `curl`/PowerShell 脚本时必须如上显式加 `Origin`。GET 不要求。

**摘要的当前边界：** 默认关闭且不调用。只有 `enabled && summaryEnabled` 且显式 `POST /report` 时，`ResearchService` 才把 `ResearchSummaryFacts` 交给提供方。`WorkstationRuntime` 已通过既有 `ctx.llm.stream` 注入默认提供方：使用用户在主角色配置中选定的 provider/model，不创建 Session、不传 tools、不读取原文/路径，只发送 `ResearchSummaryFacts` 这类无路径、无原文、无日志的结构化事实（批次 ID、模型身份、计数、状态、checks、异常 code/定位、耗时、内存峰值）；摘要回文最多保存 4000 字符。超时/失败只影响该报告的 `summaryStatus`（`timeout` / `failed` / `ok` / `disabled`）与 `summaryNote`，本地报告先落盘、核验状态不变。服务侧默认摘要超时 10 s（Runtime 注入时传入），模型请求传输另用 8 s `AbortSignal` 上限。未启用或定时进度检查时永不调用；测试以假的 `ctx.llm.stream` 经真实 Runtime 验证成功/失败/超时，不调用真实模型、付费 API 或网络。

### 1.2 项目登记与路径解析限制

项目先登记、再导入计划。登记请求 `POST /workstation/api/research/projects` 只接受 `name`、`root`、`simulated`、`interpreter` 四个字段，返回 `{ ok: true, result: ResearchProject }`（`id`、`name`、`root`、`simulated`、`interpreterPath`）。

| 字段 | 规则（以服务实现为准） |
|---|---|
| `name` | 必填非空字符串，最长 200 字符；用于卡片显示，不作路径。 |
| `root` | 必填**绝对路径**，且必须已存在并且是目录。Host 用 `realpath` 规范化后保存；按规范化路径（Windows 不区分大小写）去重，同一 root 再登记→409 `project_exists`。**没有项目白名单，也不禁止 root 与 dataDir 重叠**——只登记你明确授权工作台只读的研究根。 |
| `simulated` | 省略当 `false`，必须为布尔值；`true` 表示离线模拟项目（见 1.3）。没有修改已登记项目的接口。 |
| `interpreter` | 可选。给出时必须是**非空绝对路径**，登记时以 `resolve()` 保存（**不要求位于 root 内，也不在登记时检查存在/可执行**）；省略时默认 `<root>\.venv\Scripts\python.exe`（Windows 拼接）。启动时才检查它是否存在文件，否则 409 `interpreter_not_found` 并拒绝；不会从 PATH 自动找命令。系统 Python 的绝对路径可以直接登记，验收模拟就用它。 |

登记成功不读取项目内容、不运行脚本。有效路径都从**已保存的规范化 root**再解析，请求不能给 Host 任意路径：

- `planFile` 只接受 `<root>/work/` 下的安全 `.json` 文件名：`plan-...json` 或 `work/plan-...json`。绝对路径、`..`、带子目录的 basename（如 `a/b.json`）、非 `.json` 都被 400 `invalid_plan_file` 拒绝；文件会 `realpath` 复核仍留在 `<root>/work/`。文件须存在、是文件、≤8 MiB、JSON 对象；否则 404 `plan_not_found` / 422 `invalid_plan_json`。 |
- 计划里的 `model`、`revision`、`split` 必须是不含 `..` 的安全单段（字母数字开头，仅字母数字、点、下划线、连字符，≤128 字符），并用于计算 `runDir = <root>/results/<model>/<dtype>/<tag>/<split>`。 |
- `dtype`、`tag` 未给时分别默认 `bf16`、`v1`；给出时同样要求安全单段且不含 `..`，否则 400 `invalid_input`。样例可用 `dtype: 'bf16'`、`tag: 'v1'`。 |
- 计划 `data` 必须是 64 位十六进制 SHA-256，并与 Host 在 `<root>/data` 下找到的 `manifest.json` 文件哈希相同（递归最多 6 层；找不到 404 `manifest_not_found`，哈希不符 422 `manifest_hash_mismatch`）。 |
- `plan.implementation` 的每个相对文件都要在 `<root>/scripts` 下存在、`realpath` 不离开 scripts、实际 SHA-256 等于申报值；否则 422 `implementation_hash_mismatch`（这会发现脚本已变而计划未更新）。`plan.counts` 的五子任务还必须与派生结果一致；`deriveKvPlan` 失败则 422 `plan_validation_failed`。 |
- 导入**不创建运行目录、不执行任何脚本**。同一个 `projectId + model + revision + dtype + tag + split + planSha` 重复导入返回原批次且 `created: false`，不重复计数；改了 dtype/tag 或计划字节（SHA 变化）会创建新批次。 |

示例（先打开 `enabled`，并在临时目录用模拟夹具准备项目；所有数字和项目根都是**模拟数据**）：

```powershell
# 在仓库根运行：生成一个全新的临时离线模拟项目（不建 venv、不联网、不碰 GPU）
$demo = Join-Path $env:TEMP ('research-sim-' + [guid]::NewGuid().ToString('N'))
python -B workstation/research-sim/bootstrap.py $demo       # 该临时目录里得到 work/、data/v1/、scripts/、RUN.md
$python = (python -c "import sys; print(sys.executable)").Trim()
$body = @{ name = 'KV Cache 离线模拟'; root = $demo; simulated = $true; interpreter = $python } | ConvertTo-Json
$project = (Invoke-RestMethod -Method Post -Uri "$base/projects" -Headers $writeHeaders -ContentType 'application/json' -Body $body).result

$body = @{ projectId = $project.id; planFile = 'work/plan-Qwen3-0.6B-Base-explore.json'; dtype = 'bf16'; tag = 'v1' } | ConvertTo-Json
$import = (Invoke-RestMethod -Method Post -Uri "$base/import" -Headers $writeHeaders -ContentType 'application/json' -Body $body).result
$import.created                 # True
$import.batch.expectedItems     # 160（模拟数据）
$import.batch.expectedRows      # 2112（模拟数据）
```

导入后的批次 `state` 是 `awaiting_authorization`，五个子任务 `verification` 为 `pending`；必须先按 §3 授权再 `start`。计划不存在时，先像任务书规定由科研侧生成/更新；Host 不会在导入或看板操作里代跑脚本。

### 1.3 模拟数据与真实 GPU 的区别

区分只看**登记时的 `simulated`**，不由计划里的 `mode` 推断，也不能在启动时切换。`simulated: true` 的批次在 UI 中带「模拟数据」徽标，授权只能换取离线模拟；`simulated: false` 表示真实科研项目。

| | `simulated: true`（离线模拟） | `simulated: false`（真实科研） |
|---|---|---|
| 项目根来源 | `python -B workstation/research-sim/bootstrap.py <临时目录>` 生成（模拟数据）；仅放 OS 临时目录 | 真实研究根（已有 `work/`、`data/v1/`、`scripts/`、`.venv`） |
| Host 的固定 argv | `<root>/scripts/run_experiment.py <action> --offline-sim` | `<root>/scripts/run_experiment.py <action> --cuda` |
| 资源授权 | 至少含 `offline-sim` 或 `gpu` 之一（UI 默认两个都发；只含 `offline-sim` 也足够） | 必须含 `gpu` |
| Host 子进程环境 | 传递允许的环境白名单并加 `CUDA_VISIBLE_DEVICES=-1`、`DSH_RESEARCH_ATTEMPT_ID=<本次尝试 ID>`、`PYTHONDONTWRITEBYTECODE=1`（测试可注入 `KV_SIM_DELAY_MS` / `KV_SIM_STOP_AFTER`） | 传递允许的环境白名单并加 `DSH_RESEARCH_ATTEMPT_ID=<本次尝试 ID>`、`PYTHONDONTWRITEBYTECODE=1`（不加 CUDA 屏蔽）；`--cuda` 来自授权后的 Host 组装 |
| 执行器 | `research-sim` 的固定脚本：只用 Python 标准库，不 import torch、不联网、不探测显卡、不调用真实模型 | 科研侧真实脚本与权重；**本轮明确未执行**，需要用户另外对真实 GPU 动作授权 |
| 结果证据 | 模拟器 `last-<action>.json` 写 `attemptId/status/exitCode/itemCount/rowCount`；`run.json` 带 `simulated:true` | 现有真实 `run_experiment.py` 的旧式 `last-<action>.json` 只有 `action/time_utc/peak_*`；缺 `attemptId/status/itemCount/rowCount`，不能单独证明本次成功（见 §4） |

模拟器仅用于契约/集成测试：`research-sim/selftest.py` 走 30 → 960 → 1,248 → 2,112 行、17/32 中断与恢复等场景，全部在 OS 临时目录。真实研究根只作为配置示例；**本轮没有运行真实 GPU 验证，也没有启动真实推理、探测显卡或调用付费 API**。

**首版限制（必须知道）：** `start` 组装的 argv 只有固定脚本路径、动作和一个许可开关（`--offline-sim` 或 `--cuda`）；Host 不会把导入时的 `dtype`、`tag`、`split`、`model` 作为脚本参数传入。脚本的默认值必须与导入身份一致：首版样例是 `Qwen3-0.6B-Base` / `bf16` / `v1` / `explore`（真实 `run_experiment.py` 的默认 model/精度/标签/切分也是这一组；模拟器只支持默认组）。导入其它 dtype/tag 虽然能生成批次（runDir 也会变），但执行器仍按默认值写别的目录，核验将找不到数据；不要把改动 dtype/tag 当作已支持的参数化执行。要支持更多组合需要扩展 Host 的枚举参数白名单与适配器/执行器契约，当前没有。

另：真实科研脚本的 CLI 默认动作是 `plan`（离线生成计划），但工作台的动作枚举只有 `pilot`、`stage1`、`stage2`，**不会调用 `plan`**，也不会在导入时运行脚本。Plan 文件的生成/刷新仍由科研侧控制。

## 2. 数据契约（KV Cache 首个适配器）

以下契约对应首个适配器 KV Cache 层敏感度，样例身份为 `Qwen3-0.6B-Base`、`bf16`、`v1`、`explore`。通用调度与账本不把计数写死；计数来自计划与清单的派生，见 2.3。

### 2.1 目录与只读边界

科研项目根（登记时叫 `root`）由科研侧完全所有。工作台只读其中的计划、数据清单和结果文件，绝不写入、改名、删除或归一去源文件。工作台的索引、证据哈希、授权与尝试记录在 `dataDir` 下；批次报告与归档也在工作台数据目录内。

明确的运行目录为：

```text
<项目根>/work/plan-<model>-<split>.json              # 已有计划
<项目根>/data/v1/manifest.json                        # 数据清单
<项目根>/results/<model>/<dtype>/<tag>/<split>/       # runDir（示例：results/Qwen3-0.6B-Base/bf16/v1/explore/）
  run.json
  consistency.json
  last-pilot.json   last-stage1.json   last-stage2.json
  history/  recall/  layers/  select/  retrieval/
    by_item/<条目ID>.json
    raw.csv   summary.csv
    ranking.csv                       # 仅 layers
    paired.csv                        # recall 与 retrieval
    vs_C.csv                          # 仅 select
```

`runDir` 由项目根、模型、精度、标签和切分共同确定。`model`、`split` 来自 plan；`dtype`、`tag` 由导入操作给出。同一目录只准一个写入者。

### 2.2 计划（plan）字段

导入只读取已有的 `work/plan-Qwen3-0.6B-Base-explore.json`，不会运行脚本。派生必读字段、形状与用途如下（样例来自首版 `explore` 计划）：

| 字段 | 形状与用途 |
|---|---|
| `model` | 非空字符串，例如 `Qwen3-0.6B-Base`；决定运行目录与 `run.json.model` 的身份比较。 |
| `revision` | 非空字符串；与 `run.json.revision` 核对。 |
| `split` | 非空字符串，首版验收样例为 `explore`（另有 `confirm`）；只取清单中相同 `split` 的文档。 |
| `data` | 数据清单 `manifest.json` 文件的 SHA-256；必须与导入时计算的清单 SHA-256 完全一致，否则 `invalid_plan`，批次不生成。 |
| `implementation` | 非空对象：脚本文件名 → 指纹字符串。真实样例有 `protocol.py`、`kv_engine.py`、`run_experiment.py`、`analyze.py`；与 `run.json.implementation` 全量比较。 |
| `protocol.suites` | 五个子任务（`history`、`recall`、`layers`、`select`、`retrieval`）的非空、无重复条件名数组；决定预期条件集合与每条目行数。缺一个子任务、空数组、重复条件均 `invalid_plan`。 |
| `counts` | 每个子任务的 `{ items, rows }`。必须等于清单与条件派生的结果（条目数与 `conditions × variants`）；不符即 `invalid_plan`。它是被核对的申报值，不替代派生。 |

重试身份还需要 `manifest.protocol.seed`（必需有限整数，样例 `20261216`）和 `manifest.protocol.distances`（非空、正且不重复的整数数组，样例 `[64, 384, 1024, 2560]`）。样例计划的 `protocol` 中也写了同值的 `seed`、`distances`、`layers`（`28`）、`history`、`continuation`、`keep`、`prefix`、`tail`、`block`、`top_k`、`observation`、`domains` 等科研参数——**派生以清单的 `protocol.seed` / `protocol.distances` 为准**；其余协议与 `weights_bytes`、`kv_prefill_bytes`、`kv_peak_two_caches_bytes` 等预算字段不属于工作台调度输入，原样留在科研侧。

样本计划另有 `mode`（真实为 `offline-plan`，模拟器为 `offline-sim`）；它是计划来源标记，不是执行授权。是否走模拟由**项目登记时的 `simulated`**决定，不以计划文本为准。

节选（字段示意；`…` 不是可导入的完整 JSON）：

```json
{
  "mode": "offline-plan",
  "model": "Qwen3-0.6B-Base",
  "revision": "da87bfb608c14b7cf20ba1ce41287e8de496c0cd",
  "split": "explore",
  "data": "50ecf376d1b06526fbbdf0b20881e7e196f0d29d49c69801ffe5fb4e55c587cc",
  "implementation": { "protocol.py": "<sha256>", "kv_engine.py": "<sha256>", "run_experiment.py": "<sha256>", "analyze.py": "<sha256>" },
  "protocol": {
    "layers": 28, "seed": 20261216, "distances": [64, 384, 1024, 2560],
    "suites": { "history": ["A","R128","R512","R1024","R2048"], "layers": ["A","B","L01","…","L28"], "select": ["A","B","C","D17","D41","D89","E","F","G"], "recall": ["A","B"], "retrieval": ["A","B","C","D17","D41","D89","E","F","G"] }
  },
  "counts": { "history": {"items": 32, "rows": 160}, "recall": {"items": 32, "rows": 128}, "layers": {"items": 32, "rows": 960}, "select": {"items": 32, "rows": 288}, "retrieval": {"items": 32, "rows": 576} }
}
```

### 2.3 清单（manifest）与派生计数

`data/v1/manifest.json` 的关键结构：`documents` 是文档数组，每项有 `id`、`domain`、`split`（还可能有来源、窗口、哈希等，工作台不把额外字段当门槛）；`protocol.distances` 给出检索距离。样例清单有 48 篇：`explore` 32 篇（`zh`、`en`、`fiction`、`code` 各 8 篇）与 `confirm` 16 篇（各 4 篇）。派生只取 `documents` 中 `split === plan.split` 的项：

- 自然文本子任务 `history`、`layers`、`select` 的条目是这些文档的 `id`（`explore` 共 32 个），判重键 `doc + condition`。
- 配对检索子任务 `recall`、`retrieval` 的题对来自 **`domain === 'en'` 的英文非虚构文档**：每个 `en` 文档与每个 `distances` 交叉，`pair = <doc.id> + '-d' + <distance>`（例如 `en-01-d64`）；`explore` 中为 8 篇 × 4 距离 = 32 个题对。题对 ID 必须唯一。
- 条件集合来自 `plan.protocol.suites`；配对检索每个题对有 `variant` 0 与 1 两个版本（`recall` 2 条件 × 2 版本 = 每条目 4 行；`retrieval` 9 条件 × 2 版本 = 每条目 18 行）。

`counts` 全部五子任务都必须与派生结果一致；`plan.data` 必须等于清单文件 SHA-256；`run.json` 的模型、revision、精度、切分、种子和实现指纹必须与计划/导入值一致。对 `split === 'explore'`，适配器还对首版验收期望再做一次断言（下表数字）；其他切分只按清单与条件派生，不能把下表当作通用调度器的硬编码。

**首版样例的五子任务计数（模拟数据）**

| 动作 | 子任务 | 条目数 | 每条目行数 | 预计测量行数 |
|---|---|---:|---:|---:|
| pilot | layers 首篇 `zh-01` | 1 | 30 | 30 |
| stage1 | history 长短前文 | 32 | 5 | 160 |
| stage1 | recall 配对检索 | 32 | 4 | 128 |
| stage1 | layers 逐层截断 | 32 | 30 | 960 |
| stage2 | select 选块对照 | 32 | 9 | 288 |
| stage2 | retrieval 配对选块 | 32 | 18 | 576 |

合计关系（不得重复计数）：`pilot` 的 30 行是 `stage1.layers` 的 960 行的一部分，不是额外 30 行。第一阶段 = 160 + 128 + 960 = **1,248**；第二阶段 = 288 + 576 = **864**；两阶段共 **2,112**（条目 96 + 64 = 160）。`totals` 还记录 `pilot = 1 条 / 30 行`。

### 2.4 `by_item` 行与判重

`<子任务>/by_item/<条目ID>.json` 是一个 JSON 数组，对应一个已完成条目；期望文件名恰好是 `<itemId>.json`。扫描只读这些正式文件：以 `.` 开头的隐藏文件，以及文件名任一点分段为 `tmp` / `part` / `partial` / `bak` 的文件（如 `zh-01.json.4242.tmp`）都当作草稿忽略，不计数、不算缺失；`by_item` 里不是草稿、也不是预期 ID 的正式文件报 `unexpected_file`。没有对应文件的预期条目进入 `missingIds`（缺失本身不是异常）；有文件但无效的条目不进入 `verifiedIds` 且必有 anomaly。

**自然文本（`history`、`layers`、`select`）的最小行形状（模拟数据）**：

```json
[
  {"doc":"zh-01","condition":"A","n":127,"full_loss":2.0,"loss":2.0,"delta":0.0,"kl":0.0},
  {"doc":"zh-01","condition":"L02","n":127,"full_loss":2.0,"loss":1.9989,"delta":-0.0011,"kl":0.0015}
]
```

- 判重键是 `doc + condition`。同一批次、同一子任务内重复键是异常；判重不跨子任务、不跨批次。
- `history` 的条件为 `A,R128,R512,R1024,R2048`；`layers` 为 `A,B,L01` 至 `L28`；`select` 为 `A,B,C,D17,D41,D89,E,F,G`。行 `doc` 必须等于条目 ID、`condition` 必须来自该子任务条件集合；否则 `invalid_field` / `extra_condition` / `missing_condition`。
- 每行 `n` 必须等于数字 127（否则 `wrong_n`）；`full_loss`、`loss`、`delta`、`kl` 必须是有限数值。负 `delta` 合法，原样保留。
- 一个条目必须有该子任务**全部**条件行各恰好一次，且行数等于 `rowsPerItem`；缺行、多行或重复都会定位到条目/行（`row` 为数组的 0 基下标）。
- 真实脚本还输出 `domain`、`keep`、`layer`、`max_logp_diff` 等额外字段；适配器容忍未知额外字段，它们不是最小门槛。

**配对检索（`recall`、`retrieval`）的最小行形状（模拟数据）**：

```json
[
  {"doc":"en-01","pair":"en-01-d64","distance":64,"variant":0,"condition":"A","margin":5.625,"correct":1.0,"clue_visible":1.0},
  {"doc":"en-01","pair":"en-01-d64","distance":64,"variant":1,"condition":"B","margin":0.0,"correct":0.5,"clue_visible":true}
]
```

- 判重键是 `pair + variant + condition`；`pair` 必须等于条目 ID（`<英文文档ID>-d<距离>`）；`variant` 必须为整数 0 或 1；`condition` 必须来自该子任务条件集合。
- `margin` 必须是有限数值；`correct` 必须恰好为 `0`、`0.5` 或 `1`（平局 0.5 合法，不得改成 0/1）；`clue_visible` 兼容两种科研输出：**boolean，或 `[0,1]` 内的有限数值**（真实 `kv_engine.py` 会给出 `1.0` 或层平均等浮点值；模拟器给 boolean）。其他类型或越界 → `invalid_field`。
- 每个 condition 的两个 variant 都必须存在；同一批次、同一子任务内跨文件重复的键也算重复。
- `doc`、`distance` 等额外字段随真实数据保留，适配器不要求它们作为门槛。

### 2.5 `run.json`、`consistency.json` 与 `last-<action>.json`

| 文件 | 核对内容 |
|---|---|
| `run.json` | 运行身份：`model`、`revision`、`dtype`、`split` 逐项相等；`dataset` 等于计划 `data`（即清单 SHA-256）；`seed` 与期望种子一致；`implementation` 必须与计划的脚本指纹对象完全相同。不符分别报 `identity_mismatch`、`dataset_mismatch`、`implementation_mismatch`；缺字段/类型错为 `invalid_field`；坏 JSON 为 `corrupt_file`。 |
| `consistency.json` | 真实性检查报告。真实脚本写出四个块 `full_vs_cached`、`step_vs_cached`、`identity`、`crop_vs_mask`：`identity.max_logp_diff` 必须是 ≤ `1e-5` 的有限值；其余三块的 `abs(delta) <= 0.05` 且 `kl <= 0.02`（`delta`/`kl` 必须有限）；四块都必须存在；块内的 `n` 若给出必须是 127。模拟器可只写 `{"ok": true, ...}`（没有检查块时按 `ok` 布尔判定）。任一失败为 `consistency_failed`，坏 JSON 为 `corrupt_file`。 |
| `last-<action>.json` | 动作标记，按动作分别是 `last-pilot.json`、`last-stage1.json`、`last-stage2.json`。真实脚本的标记有 `action`、`time_utc`、`peak_allocated`、`peak_reserved`、`total_bytes`、`free_at_start`（旧式格式没有 `attemptId`/`status`/`finishedAt`）；模拟器的标记有 `action`、`attemptId`、`status: "ok"`、`finishedAt`、`exitCode: 0`、`itemCount`、`rowCount`。适配器读出 `action`/`attemptId`/`status`/`finishedAt`/`exitCode`/`itemCount`/`rowCount` 并哈希整个文件；`action` 与文件名不符、`status` 不在成功词集或 `exitCode` 非 0 会报异常。**适配器不判断“旧”**。`attemptId` 是否等于本次尝试由服务层比较；只有**本批次有该动作的登记 attempt** 时，矛盾或旧 attemptId 的标记才记 `marker_invalid`。若只是导入已有完整结果且 `attempts=[]`，旧 marker 不会自动成为异常，五个子任务一律 `data_only`（见 §4.2）。旧标记、旧汇总或聊天中的完成声明都不能单独证明本次成功。 |

缺失的 `run.json` / `consistency.json` / 标记或必需产物只以 `present: false` 表达，不是 `corrupt_file`，也不会伪造身份；但它们不构成成功证据。损坏或不可读的文件才会产生异常。`preserved: true` 表示现场原文件仍保留，工作台不修复它。

### 2.6 必需产物与 pilot 的特殊范围

完整子任务所需的产物（除所有预期 `by_item/*.json` 外）为：

| 子任务 | 必需产物 |
|---|---|
| `history` | `raw.csv`、`summary.csv` |
| `recall` | `raw.csv`、`summary.csv`、`paired.csv` |
| `layers` | `raw.csv`、`summary.csv`、`ranking.csv` |
| `select` | `raw.csv`、`summary.csv`、`vs_C.csv` |
| `retrieval` | `raw.csv`、`summary.csv`、`paired.csv` |

适配器返回每个产物的 `{ path, present, sha256?, size? }`；存在即给大小与哈希，缺失时报 `present: false`。产物名称与子任务对应关系不得互换：例如 `recall` 也需要 `paired.csv`，`layers` 需要 `ranking.csv`，`select` 需要 `vs_C.csv`。完整产物与行级计数一起构成程序验收证据；缺少必需产物会使命中“程序完成”的验收检查失败，但不会把已通过行级核对的 `verifiedRows` 改小。

**pilot 的 30 行就是 `layers` 首篇 `zh-01` 的 30 行**，只写 `layers/by_item/zh-01.json` 及 `run.json`、`consistency.json`、`last-pilot.json`，不写全量 `raw.csv`、`summary.csv`、`ranking.csv`，也不写其余 31 篇。因此 pilot 不能因这些全量产物不在就误报缺失，验收范围只要求这 1 条 / 30 行；但 `layers` 子任务视图仍会显示 `verifiedItems: 1`、`verifiedRows: 30`、`missingItems: 31`（缺的是全量范围里的剩余条目，不是 pilot 的异常），整批 `programCompletion` 仍为 `pending`。`stage1` 再运行时，这 30 行已被 `layers/by_item/zh-01.json` 覆盖，程序复用既定文件（字节与 mtime 不变），不再新增第二份；第一阶段最终仍正好是 960 行 `layers` 数据。

### 2.7 异常代码、核验状态与证据

每条 `ResearchAnomaly` 都有 `code`、`message`、`preserved: true`，并尽量带 `subtask`、`itemId`、`path`、`row`（0 基数组下标）定位。稳定代码包括：

| 代码 | 含义（定位依据） |
|---|---|
| `identity_mismatch` / `dataset_mismatch` / `implementation_mismatch` | `run.json` 的模型/revision/dtype/split/seed、dataset、脚本指纹与期望不符（`path`）。 |
| `invalid_field` / `invalid_correct` / `extra_condition` | 字段缺失或类型不对、检索 `correct` 不在 `{0,0.5,1}`、行条件不属于套件（itemId + row）。 |
| `wrong_n` / `non_finite_metric` | 自然行 `n != 127`、指标不是有限数（含裸 `NaN`/`Infinity` 写法）；保留原文件。 |
| `missing_condition` / `incomplete_item` | 条目缺少套件条件、检索缺 condition×variant，或行数不等于 `rowsPerItem`（itemId；缺失项同时进 `missingIds`）。 |
| `duplicate_key` | 同一条目内重复行键，或同子任务跨条目文件重复（双方都不得计入已验证；cross 异常带第二处位置）。 |
| `corrupt_file` | 非法 JSON、不是数组/对象、不可读等；文件存在但解析失败（itemId + path）。 |
| `unexpected_file` | `by_item` 中非草稿、非预期 `<itemId>.json` 的正式文件（path）。 |
| `consistency_failed` | `consistency.json` 的检查缺失、阈值失守或 `ok:false`（path）。 |
| `marker_status` / `marker_exit_nonzero` | 标记状态不是已识别成功词，或退出码非 0（path）。 |
| `invalid_plan` | 派生计划失败时抛出，消息以 `invalid_plan: ` 开头，不生成/不更新批次。 |

除适配器输出的上述代码外，服务层在组合证据时还会补充这些异常（同样 `preserved:true`）：`run_missing` / `consistency_missing`（有完整数据却没有身份/一致性证据）、`artifact_missing` / `artifact_empty`（必需产物缺失或为空）、`marker_invalid` / `marker_missing`（动作标记不能绑定本次尝试）、`missing_item` / `verification_regressed`（先前已核验的条目或子任务回归缺失）、`duplicate_verified_item` / `evidence_missing` / `scan_failed`。它们进入对应的 `subtask.anomalies`（无 `subtask` 的跨任务异常并入受影响子任务视图）并让子任务 `failed`、批次 `needs_attention`。

**程序完成核验的固定编号（`scope: 'program_completion'`）** 是 `PC-01` 到 `PC-09`，每次核验都重算并按编号返回：

| 编号 | 核验内容 |
|---|---|
| `PC-01` | `pilot` 首篇 `layers/zh-01` 的 30 行齐全、唯一、有本次成功执行证据 |
| `PC-02` | `history` 完整且唯一的预期条目、必需产物与本次成功证据 |
| `PC-03` | `recall`（含 `paired.csv`） |
| `PC-04` | `layers`（含 `ranking.csv`；第一阶段） |
| `PC-05` | `select`（含 `vs_C.csv`） |
| `PC-06` | `retrieval`（含 `paired.csv`） |
| `PC-07` | `run.json` 与计划的 model/revision/dtype/split/seed/数据集/实现指纹一致 |
| `PC-08` | `consistency.json` 缺失、损坏或检查未通过则失败 |
| `PC-09` | 程序完成完整性：五子任务全部 `verified`、无未处理异常、全部检查通过 |

`validateResearchChecks` 还要求九个固定编号无缺失、无重复、`scope` 正确且每个检查至少有非空证据路径；缺项、重复编号或无证据不能通过。`programCompletion='pass'` 只有在九个检查都 `ok`、检查列表校验通过、没有 `unknown` 尝试与记录矛盾时才可能成立；出现任何异常或子任务 `failed` → `fail`，其余（包括只完成 pilot 或 stage1）→ `pending`。批次 `state='completed'` 只在 `programCompletion='pass'` 时出现；正在运行是 `running`，退出后核验阶段是 `verifying`，有异常/矛盾为 `needs_attention`。

核验状态：`verified` 要求该动作范围的预期条目与行完整且唯一、条件与身份一致、`n`/有限值正确、所需产物齐全、一致性通过，并且有**本次动作**的成功执行证据；`data_only` 表示文件与行已核对，但没有足以证明本次运行的执行证据，界面与报告固定写 **“数据已核对，执行状态未证实”**；`failed` / `needs_attention` 表示发现缺项、重复、身份不符、非有限值、损坏文件、旧标记等异常。异常不计入已核验条目/行。工作台报告的 `evidencePaths` 指向可复查的原始证据文件；`anomalies`、`attempts`、`authorizations`、`checks` 组成可核查链路。`researchInterpretation` 始终是 `not_evaluated`。每次尝试核验时，服务还对尝试的 `evidencePaths` 逐项计算 SHA-256 并写入尝试记录的 `evidenceChecksums`（`path → lowercase sha256`）与账本 `research_attempt.evidence_checksums_json`；`ResearchAttemptView.evidenceChecksums` 可读取该持久化映射。这是“每次启动另记产物清单及校验值”的落盘位置；文件缺失/读取失败的路径不会得到伪造校验值。`ResearchAttemptView.processIdentity` 另暴露启动时持久化的 OS 进程身份（`pid`、`creationDate`、`commandLine`，可选可执行路径），用于重启时拒绝 PID 复用。

### 2.8 已核验数据的完整性口径

- 重复导入同一计划或重新打开看板不重复计数：批次按身份去重，同一份数据的行只算一次。导入幂等，不会触发执行。
- 原始结果不被修改、重命名或覆盖；扫描器不规范化源文件。工作台导出的报告与归档各自带哈希，可回查。
- `verifiedItems` / `verifiedRows` 是相对于动作范围的已验证数；只有通过上述核对的行才计入。
- 任何异常都留在 `anomalies` 与保留文件中。不能为了让验收通过而删掉异常或用另一份文件补齐。

## 3. 权限范围

### 3.1 只允许 Host 枚举的动作、固定脚本和登记解释器

Host 只接受三个动作 `pilot`、`stage1`、`stage2`。`POST /workstation/api/research/start` 的请求体**只接受** `batchId` 与 `action`；HTTP 层与 service 都会拒绝其它字段（400 `unknown_field`），不接受命令、argv、工作目录、相对路径、模型名或凭据。Host 自己从导入的计划和当前尝试组装参数并启动进程。

- 固定脚本始终是 `<project.root>/scripts/run_experiment.py`；它必须在规范化 root 内（`realpath` 复核），否则 `script_not_found` / `script_outside_root`。
- 解释器是登记项目时保存的 `interpreterPath`（显式绝对路径，或默认 `<root>\.venv\Scripts\python.exe`）；启动时须是存在的文件，否则 409 `interpreter_not_found`。它是一个登记的可执行目标（可位于 root 外，如系统 Python），不是任意命令字符串；`spawn` 用 `shell:false`、`cwd:<root>`、`stdio:'ignore'`、`windowsHide:true`。
- 固定 argv 只有三种之一：模拟 `[<scriptPath>, 'pilot'|'stage1'|'stage2', '--offline-sim']`，真实 `[<scriptPath>, 'pilot'|'stage1'|'stage2', '--cuda']`。没有自由文本参数、任意路径参数或通用 Shell。
- 子进程环境只保留一份安全环境白名单（系统目录、临时目录、语言等），加 `PYTHONDONTWRITEBYTECODE=1` 和 `DSH_RESEARCH_ATTEMPT_ID=<本次 attempt id>`；模拟项目固定加 `CUDA_VISIBLE_DEVICES=-1`。测试用 `ResearchServiceOptions.env` 注入的 `KV_SIM_*` 是测试钩子，不在公开配置或 HTTP 请求体里。
- 真实 GPU 执行只在 `simulated:false` 项目的 `start`、且授权资源含 `gpu` 时带 `--cuda`；Host 不查询 GPU、不初始化 CUDA、不调用真实模型或 API。等待授权时也不做这些事。`--cuda` 是许可断言，不是自由参数。
- 禁止：通用 Shell、任意子进程、用模型消息拼命令、任意路径读写、桌面控制或杀其他进程、GPU 探测、调用模型/付费 API。
- 本轮**没有新增任何 agent 工具、通用命令或电脑控制**。改动只接入 Host HTTP 路由、`WorkstationRuntime` 与看板页面；`cordis.patch.yml`、`workstation/src/host/tools/*` 与三个 agent preset 未改。科研页面只调用同源科研路由，不向模型会话注入工具。

### 3.2 授权：批次 + 动作 + 资源，一次消耗

`POST /workstation/api/research/authorize` 的请求体只接受 `{ batchId, action, resources }`。`action` 只能是三个枚举之一（否则 400 `invalid_action`）；`resources` 必须是非空、无重复且**只含** `gpu`、`offline-sim` 的字符串数组（否则 400 `invalid_resources`）。成功只追加一条授权记录（`id`、`action`、`resources`、`grantedAt`），返回它，**不会自动启动**。

启动时 Host 选择该批次、该动作的最早一张未消费授权并校验资源：

- `simulated:true`：授权资源含 `gpu` **或** `offline-sim` 任一即可（只含 `offline-sim` 也足够；UI 默认两个都发）。
- `simulated:false`：授权必须含 `gpu`（仅 `offline-sim` 会被 403 `authorization_resource_mismatch` 拒绝）。
- 没有未消费的授权：403 `authorization_required`；只剩其他动作的未消费授权：403 `authorization_action_mismatch`。这两种拒绝都不消耗原授权。
- 授权在插入尝试的同一事务里被消耗：写入 `consumedAt` 与 `consumedByAttemptId`。一张授权只对应一个批次、一个动作、一次尝试；**成功后不能重复使用；失败、异常或中断后同样不能继承**，重试必须重新授权。`pilot` 的授权不覆盖 `stage1`/`stage2`。授权记录只追加，不删除。

`start` 的拒绝会尽量写到该批次的 `blockedReason` 并追加 `start_rejected` 事件（`unknown_field` 若带已知 `batchId` 也一样）。主要错误码：

| 错误码 | HTTP | 触发 |
|---|---:|---|
| `unknown_field` / `invalid_input` / `invalid_action` | 400 | 请求体含命令/argv 等字段、类型/动作非法 |
| `authorization_required` / `authorization_action_mismatch` / `authorization_resource_mismatch` | 403 | 未授权、动作不符、资源不足（均不消耗授权） |
| `research_disabled` | 403 | `enabled:false` 时导入或启动 |
| `already_completed` | 409 | 该动作已有 verified 尝试，或批次已经 `programCompletion=pass`；已完成动作不能重复启动 |
| `attempt_active` | 409 | 同一批次已有运行中尝试（重复启动） |
| `run_dir_busy` | 409 | 另一个批次在同一 `runDir` 有活跃写入者 |
| `gpu_busy` | 409 | 全局还有别的活跃科研尝试（保持串行，不排队） |
| `invalid_state` | 409 | 批次 `running`/`verifying` 却没有可跟踪的运行中尝试 |
| `interpreter_not_found` / `script_not_found` / `script_outside_root` | 409 / 409 / 400 | 解释器不是存在的文件、固定脚本缺失或逃出 root |
| `batch_not_found` | 404 | 批次 ID 不存在 |

### 3.3 串行互斥、冲突与不自动重试

互斥由 Host 服务在每次 `start` 时遍历账本里的 `running` 尝试决定，顺序是：同批次活跃→`attempt_active`，别批次同期写同一 runDir→`run_dir_busy`，任何其他活跃科研尝试→`gpu_busy`。因此同一时刻最多只有一个受管科研尝试在运行；不同批次、同一目录、重复启动都无法绕过。单实例工作台的数据目录锁还阻止访问同一账本的第二个 Workstation 进程。

冲突只阻塞并记录 `blockedReason` / `start_rejected`，不会杀死、挂起或接管任何进程，也不自动排队。一个已完成（`verified`）的动作不能再次启动（`already_completed`）；要重跑必须由科研侧使用新标签/新计划生成新批次，不能靠改账本。失败与异常同样不自动重试、不清理、不覆盖现场；是否重跑由用户/科研侧决定。

### 3.4 权限的其他边界

- 授权资源只描述“这一次动作可以走哪种执行路径”（`gpu` / `offline-sim`），不是任意权限令牌：请求不能借此读任意文件、改脚本、启动别的程序或略过动作枚举。
- 科研模式没有独立 agent 会话、没有通用命令、没有桌面控制；一个实验不为每个条件创建模型会话。所有变更只能来自已定义的同源 Host 路由。
- `enabled:false` 不是安全隔离：见 §5 的停用边界。
- 本轮未对任何真实 GPU 动作授权或执行；§7 中列为“未执行”的项目不因本说明而获授权。

## 4. 恢复步骤

恢复由工作台启动路径在 HTTP 注册前执行：`WorkstationRuntime.mount()` 调用 `await research.start()`（无参重载），随后才向 HTTP 暴露路由；`POST /workstation/api/research/recover` 也可显式触发同样的只读核对。恢复只观察和核验，**不会自动启动任何动作，也不需要或授予新授权**。

`start()` 先 `recover()`：先对所有账本里 `running` 的尝试做存活核对，再对没有活跃尝试的批次从磁盘重新核验。之后默认每 500 ms 的定时器只做 `pollActiveAttempts` 与提醒检查；失败不会让工作台进程崩溃。`tick()` 同样只核对，`modelCalls` 恒 0。

1. **进程仍存活且身份一致 → 重新跟踪。** 重启后没有原来的 ChildProcess 句柄时，先用账本尝试的 PID 与启动时持久化的 OS 进程身份核对：`creationDate`（进程创建时间）与 `commandLine` 必须同时存在并与当前该 PID 的 OS 记录一致，批次状态为 `running`/`verifying` 时才保持原尝试编号/ID，不改写退出信息，只记一次 `recovered_running`，然后继续等它退出。每次显式 `recover()` 强制重查身份，后台轮询也至少每 1 s 重查；`close()` 只解除本服务的事件监听与定时器，不杀死子进程，所以同一进程内关闭再打开时也按同样身份门槛重连。
2. **进程已退出 → 只读核验。** 尝试转为结束态并进入 `verifying`，Host 调 `scanKvResults(runDir, derived, identity)`（只读，不改写/重命名/删除科研文件）核对已有条目和产物：已退出 exitCode=0（或退出码未记录但本次标记/数据/授权链齐全）且真实成功证据齐全才 `verified`，否则记为 `interrupted` 并保留原因。没有退出码时可用与本次 attempt 绑定的 marker 的 `exitCode=0` 等证据。
3. **身份不明 / 记录矛盾 → 暂停。** 运行中尝试缺有效 PID、PID 仍存活但缺少持久化的 OS 身份（启动时 `process_identity_unavailable`，或老库无该列）、身份读取失败、当前 PID 的 `creationDate`/`commandLine` 与启动记录不一致（PID 被无关进程复用）、PID 存活但批次不是 `running`/`verifying`、批次处于运行态却没有可跟踪尝试等，Host 将尝试标 `unknown`、批次 `needs_attention`、写 `blockedReason`/`needs_attention` 事件，不自动重跑也不继续当作原尝试。启动后 OS 默认探针在 Windows 用固定参数的 `wmic.exe process where ProcessId=<pid> get ProcessId,CreationDate,CommandLine,ExecutablePath /format:list`（只读），其他平台用 `ps -p <pid> -o lstart=,command=`；`process.kill(pid,0)` / `tasklist` 仍是便宜的 liveness 初筛。测试可注入 `readProcessIdentity` 模拟 PID 复用并验证 `unknown`/`needs_attention`；探针命令不是通用命令输入入口。
4. **同目录唯一写者。** 恢复不启动新动作；再次 `start` 仍要过 §3 的互斥检查。中断后重试若同批次无活跃尝试、其他批次没有占用且授权重新给出，可用原程序的断点能力续跑，不要求逐 token 暂停。
5. **仅观察，重新授权。** 恢复本身只观察；被中断/未成功的尝试消耗掉的授权不回来。以 §3 的 `start` 重新发起时，没有新授权会 403 `authorization_required`；用户必须对该批次、该动作、资源重新 `authorize`，再由 `start` 产生新尝试编号（`attemptNo` 自增），旧尝试保留在账本。
6. **归档后校验。** `POST /archive`（`{batchId}`）把 `runDir` 复制到 `<dataDir>/research/archives/<batchId>-<时间戳>/`（冲突时加后缀），先写隐藏 staging 并逐文件比较哈希，再原子改名；返回 `{ archiveDir, manifestPath, files }`。`archive-manifest.json` 记录批次身份、计划/清单哈希、尝试与授权关联，以及每个被归档文件的相对路径、大小和 SHA-256；`files` 是复制的原始结果文件数（不含 manifest 自身）。归档不会删除/移动/改写源结果；归档后可拿这份 manifest 的 `files[].sha256` 对照原 `runDir` 文件的 `Get-FileHash`（或重新扫描）复核。归档不要求批次完成，也没有删除 API；清理开发工作树时仍要保留科研目录。

### 4.1 模拟的“17/32 → 重启 → 重新授权”证据（模拟数据）

离线模拟测试的 AC-05 路径如下（全部是临时项目、**模拟数据**）：设 `KV_SIM_STOP_AFTER=17` 启动 `stage1`，模拟器写满 17 个合法 layers 条目后第 18 个之前退出 3，不写 `last-stage1.json`、不写未完成的 CSV；Host 记尝试 `interrupted`，界面显示 `layers 17/32`、`verifiedRows=510`、`missingItems` 15，批次 `interrupted`。关闭并重开 service（或重启工作台）仍得到 17/32、`verifying`/`interrupted` 记录和原 PID/退出码，不改写任何文件；此时不发新授权再 `start` 会被 403 `authorization_required`。重新 `authorize` 后再 `start`，产生 `attemptNo=2`，模拟器只补写缺的 15 篇（原 17 篇文件哈希与 mtime 不变），最后达到 32/32、1,248 行。另一条测试让执行器在 `KV_SIM_DELAY_MS` 下继续存活，关闭并重开 service 后只出现 `recovered_running`，原 PID 继续被跟踪，不产生第二个 attempt。

### 4.2 证据为什么必须绑定本次尝试

一个 `last-<action>.json` 要成为**本次尝试**的成功证据，Host 在退出核验时要求同时满足：`attemptId` 存在、`action` 与文件名一致、`status` 是成功词（大小写不敏感：`success/successful/succeeded/ok/pass/passed/completed/complete/done/verified`）、`exitCode === 0`、`itemCount`/`rowCount` 分别等于该动作范围派生的条目数/行数，且这个 `attemptId` 是本批次本动作的已登记尝试。**本批次存在该动作的登记 attempt** 时，任何一条不满足就产生 `marker_invalid`（`preserved:true`），该动作的 subtask 核验失败、批次 `needs_attention`、`programCompletion=fail`。这会抓住复用的旧 attemptId、被改过的标记、缺字段或数量不符；旧标记、旧汇总或聊天中的完成声明不能单独证明本次成功。

**只导入已有完整结果、本批次没有任何登记尝试（`attempts=[]`）是例外语义。** 此时旧 `last-*.json`（即使 `attemptId` 属于另一个服务/批次，或缺字段）不再被自动累计为 `marker_invalid` 异常：Host 只把它当作“不是本次证据”。五个子任务都应是 `verification: 'data_only'`、`anomalies: []`、`blockedReason` 含 **“数据已核对，执行状态未证实”**，`verifiedItems=160` / `verifiedRows=2112` 仍按只读数据核对，但 `programCompletion` 不是 `pass`、`state` 不是 `completed`、`attempts: []`；导入不修改源目录任何文件（字节/mtime 不变）。这一语义由 `tests/research-data-only.spec.ts`（该文件 2 条用例：一条从 `research-reports/evidence/complete` 复制到一个临时项目后仅 `importPlan` 验证 data_only；另一条验证成功尝试的逐路径 `evidenceChecksums` 持久化）实测；只有之后本批次真的登记了该动作的 attempt、而 marker 仍与它矛盾，才按上一段的 `marker_invalid` 规则阻塞。

**现有真实程序的兼容限制：** 真实 `run_experiment.py` 的旧式 `last-<action>.json` 只有 `action/time_utc/peak_allocated/peak_reserved/total_bytes/free_at_start`，没有 `attemptId`、`status`、`exitCode`、`itemCount`、`rowCount`；Host 已经为每次子进程注入 `DSH_RESEARCH_ATTEMPT_ID=<attempt id>`，但现有脚本没有读取并写入 marker。真实动作退出后若本批次有该动作的登记 attempt 而该旧式 marker 字段不足，Host 判 `marker_invalid`→对应子任务 `failed`、批次 `needs_attention`、`programCompletion=fail`；如果完全没有 marker 且没有其它异常，才最多是 `data_only`（“数据已核对，执行状态未证实”）、attempt `interrupted`、`programCompletion=pending`。要让真实动作形成 `verified`，科研侧需按新契约在 marker 中写这些字段（或另行扩展真实执行器/适配器契约）；本轮不修改科研脚本、不执行真实 GPU，不能宣称真实路径已验证。

## 5. 停用方式

在科研页面把「科研模式（独立开关）」关掉，或调用 `PUT /workstation/api/research/config` 并传 `{ "enabled": false }`（同时保留 `summaryEnabled` 或设为 false 均可）。返回值是保存后的 `{enabled, summaryEnabled}`。

停用的语义与边界（以 `ResearchService` 当前实现为准）：

- `service.board()` 的 `enabled` 为 false，且 `batches` 返回空数组；页面显示“科研模式未启用”的门，不展示批次、证据或授权控件。重新启用后从同一 SQLite 读取原批次，不重新计数、不重新启动。
- `importPlan` 与 `start` 在 `enabled=false` 时 403 `research_disabled`。已有项目、授权、批次、尝试、报告、归档都不会被删除；`research_*` 表与数据仍保留在 `dataDir`，研究目录与原始结果不改动。
- **停用不是终止开关。** 它不会停止 Host 的定时轮询，不会终止已运行的科研进程，也不会删除在途尝试。服务仍在后台检查存活/核验，显式 `tick`/`recover`/`report`/`archive` 以及按 ID 的 `detail` 可能在停用状态下继续工作（`enabled` 只显式检查 `importPlan` 与 `start`）；`authorize` 也可继续写账本。要避免在途运行被继续观察，请在启用前决定授权，不要依赖关闭开关来中止。科研侧独立使用自己的 Python 环境运行仍完全不受影响。
- `summaryEnabled` 是第二个独立开关，默认 false。关掉它只会让后续报告不调用摘要；已生成本地报告和证据不变。开启后，Runtime 默认提供方经 `ctx.llm.stream` 使用主角色模型，只发结构化 `ResearchSummaryFacts`、无 Session/tools/路径/原文；成功写 `summaryStatus: ok`，模型超时/抛错只写 `timeout`/`failed` 与 `summaryNote`，本地报告与核验不受影响；未配置可用模型路由时同样是非阻断 `failed`。
- 没有删除 API，也没有“清空科研数据”的入口；如要保留查询，用 `POST /archive` 复制并记录校验值。非销毁性的清理不在本轮授权内。

## 6. 新增实验适配器的最小 TypeScript 示例

### 6.1 现状与设计边界（先读这一节，避免误用）

当前只有**编译期边界**，没有运行时插件注册。`workstation/src/host/research-adapter.ts` 只有与首个实验 KV Cache 绑定的类型：`KvExpectedSubtask`、`KvDerived`、`KvExpectedIdentity`、`KvScan`、`DeriveKvPlan`、`ScanKvResults`；实现是 `workstation/src/host/research-kv.ts` 导出的两个函数 `deriveKvPlan` 与 `scanKvResults`。`research-service.ts` 直接 `import { deriveKvPlan, scanKvResults } from './research-kv.ts'`，在 `importPlan` 里调用 derive、在 `evaluateBatch` 里调用 scan；账本里没有 `adapter` / `experiment` 列或选择字段。仓库里不存在 `registerAdapter`、适配器注册表、动态加载或第三方插件接口——`research-adapter.ts` 注释里“可以注册另一个适配器”是**设计意图**，不是已实现的运行时能力。

因此分三种情况：

- 如果仍是同一套 KV 契约、只是换计划/标签/切分：不需要写代码，按 §1 导入另一个计划即可（新身份会产生新批次）。
- 如果新实验能复用同五个子任务名、三个动作和 `KvDerived` / `KvScan` 的结构：可以新增一个模块导出同名形状的函数，但 `research-service.ts` 仍写死 import 了 `research-kv.ts`，必须做下面的 service 接线改动；没有“放一个文件就生效”。
- 如果新实验有不同子任务/动作/产物：还要扩展共享类型的联合（`ResearchSubtaskName`、必要时 `ResearchActionName`）、账本列的批次实验标识与 UI；这是跨模块改动，不只是适配器文件。

可复用的通用部分：SQLite 账本与追加式事件、`ResearchService` 的 `authorize` / 单次消耗 / `attempt_active` / `run_dir_busy` / `gpu_busy` / 恢复 / `report` / `archive` 骨架、同源 HTTP 与原有看板卡样式。KV 专属且散落在 service 常量里的部分：`ACTION_SUBTASKS`、`REQUIRED_ARTIFACTS`、`ACTION_TOTAL_KEY`、`PC-01`…`PC-09` 的标签与规则、`pilotItem`/`zh-01`、`ActionDataComplete` / `pilotDataComplete` 的判定，以及 `batchView` 对 `RESEARCH_SUBTASKS` 的遍历。

### 6.2 一个纯适配器的 TypeScript 示意（新实验 demo；不是现有导出）

下面参照现有 `DeriveKvPlan` / `ScanKvResults` 的边界形状，示意一个新实验的最小 plan 派生与只读扫描。它是**设计示意**：`workstation/src/host/research-demo.ts` 尚不存在，类型名、路径和数据都是示例；不要把这段当作已经可 import 的 API。

```ts
// workstation/src/host/research-demo.ts（设计示意，当前不存在）
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ResearchAnomaly } from '../shared/research.ts'

export interface DemoDerived {
  readonly schemaVersion: 1
  readonly itemIds: readonly string[]
  readonly conditions: readonly string[]
  readonly expectedRows: number
}
export interface DemoIdentity {
  readonly model: string
  readonly revision: string
  readonly datasetSha256: string
}
export interface DemoScan {
  readonly verifiedItems: number
  readonly verifiedRows: number
  readonly missingIds: readonly string[]
  readonly anomalies: readonly ResearchAnomaly[]
  readonly runPresent: boolean
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('invalid_demo_plan: ' + label + ' must be an object')
  }
  return value as Record<string, unknown>
}

/** 与 DeriveKvPlan 同形：只做校验、派生，绝不执行脚本。 */
export const deriveDemoPlan = (plan: unknown, manifest: unknown, manifestSha256: string): DemoDerived => {
  const p = record(plan, 'plan')
  const m = record(manifest, 'manifest')
  if (p.data !== manifestSha256) throw new Error('invalid_demo_plan: plan.data does not equal manifest SHA-256')
  if (typeof p.model !== 'string' || typeof p.revision !== 'string' || typeof p.split !== 'string') {
    throw new Error('invalid_demo_plan: model/revision/split must be strings')
  }
  const protocol = record(m.protocol, 'manifest.protocol')
  const conditions = protocol.conditions
  if (!Array.isArray(conditions) || conditions.length === 0 || conditions.some(value => typeof value !== 'string')) {
    throw new Error('invalid_demo_plan: conditions')
  }
  if (!Array.isArray(m.documents)) throw new Error('invalid_demo_plan: documents')
  const itemIds = m.documents
    .map(value => record(value, 'document'))
    .filter(doc => doc.split === p.split && typeof doc.id === 'string')
    .map(doc => doc.id as string)
  const expectedRows = itemIds.length * conditions.length
  const counts = record(p.counts, 'plan.counts')
  if (counts.items !== itemIds.length || counts.rows !== expectedRows) {
    throw new Error('invalid_demo_plan: plan.counts disagrees with the manifest')
  }
  return { schemaVersion: 1, itemIds, conditions: conditions as string[], expectedRows }
}

/** 与 ScanKvResults 同形：只 readFileSync/JSON.parse；绝不写 runDir。 */
export const scanDemoResults = (runDir: string, derived: DemoDerived, expected: DemoIdentity): DemoScan => {
  const anomalies: ResearchAnomaly[] = []
  const missingIds: string[] = []
  let verifiedItems = 0
  let verifiedRows = 0
  for (const itemId of derived.itemIds) {
    const path = join(runDir, 'demo', 'by_item', itemId + '.json')
    let text: string
    try { text = readFileSync(path, 'utf8') } catch { missingIds.push(itemId); continue }
    let rows: unknown
    try { rows = JSON.parse(text) } catch {
      anomalies.push({ code: 'corrupt_file', message: 'item is not valid JSON', itemId, path, preserved: true })
      continue
    }
    if (!Array.isArray(rows) || rows.length !== derived.conditions.length) {
      anomalies.push({ code: 'incomplete_item', message: 'row count does not equal conditions', itemId, path, preserved: true })
      continue
    }
    verifiedItems += 1
    verifiedRows += rows.length
  }
  let runPresent = false
  try {
    const run = record(JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')), 'run.json')
    runPresent = run.model === expected.model && run.revision === expected.revision && run.dataset === expected.datasetSha256
  } catch {
    // 缺失/损坏的 run.json 由 Host 判为证据不足；这里绝不写任何文件。
  }
  return { verifiedItems, verifiedRows, missingIds, anomalies, runPresent }
}
```

这个示意的关键点与已有适配器相同：输入是**不可信 JSON**，校验失败抛带稳定前缀的 `Error`（现有 KV 适配器用 `invalid_plan:`）；扫描只读文件系统，输出条目/行计数、缺失 ID、带定位且 `preserved:true` 的 `ResearchAnomaly`；不在适配器里写文件、改 mtime、归一化源数据。真正的 KV 适配器还有去重、非有限值定位、一致性检查与产物存在性等更完整规则，参见 §2 与 [`research-kv.ts`](../src/host/research-kv.ts)。

### 6.3 接入 `ResearchService` 必须改的最小点（按当前代码）

当前代码的实际接入点是：`research-service.ts` 第 28 行 import `deriveKvPlan, scanKvResults`；`importPlan` 调用 `deriveKvPlan(planValue, manifestValue, manifestSha)`；`evaluateBatch` 把 `batch.derived as KvDerived` 后调用 `scanKvResults(runDir, derived, identity)`；`emptyScan` 也返回 `KvScan` 形状。要让第二个适配器工作，最小改动不是“注册一下”，而是：

1. **新增纯适配器模块**（如 `research-demo.ts`），导出与现有边界同形的 derive/scan；保持 `invalid_*` 稳定错误、`ResearchAnomaly.preserved=true`、扫描只读。
2. **给批次一个实验/适配器标识**。当前 `research-ledger.ts` 的 `research_batch`、`ResearchBatchRow`、`NewResearchBatch` 与 `ResearchBatchView` 都没有 `adapter` / `experiment` 字段，service 也没有判断逻辑。必须加列（并做 schema 迁移；`RESEARCH_SCHEMA_VERSION` 当前为 1）或在项目登记层固定实验类型，并在导入时写它；否则重启后无法知道该用哪套 derive/scan。
3. **在 `ResearchService.importPlan` 分派 derive**：目前无条件 `deriveKvPlan`，之后的 `counts`/`totals`/`subtasks` 校验也按 KV 的 `KvDerived` 形状读取。要按实验标识选择 `deriveDemoPlan`，并把其派生结果（schemaVersion 1、每个子任务的 itemIds/conditions/expectedRows 等）以同一 `derived_json` 列保存；否则只换文件不生效。
4. **在 `ResearchService.evaluateBatch` 分派 scan 与身份类型**：当前 `const identity: KvExpectedIdentity = {...}` 后固定 `scanKvResults`，并硬编码 `ACTION_SUBTASKS`、`REQUIRED_ARTIFACTS`、`ACTION_TOTAL_KEY`、`PC-01`…`PC-09` 标签和 `pilotDataComplete` / `actionDataComplete` 规则。新实验需在同一个 batch 标识下选择 `scanDemoResults`，提供自己的预期身份、必需产物、子任务→动作映射与检查编号/标签；若新实验没有 pilot 或五种产物，这些常量也要按适配器配置。
5. **扩展共享联合与视图**（仅当新实验有不同子任务/动作时）：`src/shared/research.ts` 的 `ResearchSubtaskName` / `ResearchActionName` / `RESEARCH_SUBTASKS` / 标签，`ResearchSubtaskView.action` 的 `'stage1' | 'stage2'` 限制，以及 `batchView`/`ResearchPage.tsx` 中镜像的列表。**这些是冻结共享契约**；修改它们要由负责人重新裁定，不是适配器能自行扩展的。若新实验恰好复用同样五个名字与三个动作，可暂不改 union，但必须接受那些 KV 专属标签与规则仍适用——不推荐靠改名伪装。
6. **补 UI 与测试**：`workstation/ui/src/pages/ResearchPage.tsx` 顶部镜像了动作/子任务数组与标签，需同步；为新适配器补 derive/scan 单测与一个临时模拟项目集成测试。`research-sim` 只是 KV 的固定模拟执行器（`protocol.py`/`run_experiment.py`），不是通用插件；新实验要自己提供固定脚本与离线夹具（不调用真实模型、不探测 GPU）。

**不需要改的部分**（如果通用化做到位）：授权记录/单次消耗、尝试编号与互斥恢复、事件账本、`report`/`archive` 的通用外壳、同源 HTTP 路由。它们当前已经与 `KvDerived` 的具体数值分离得较好，但 `evaluateBatch` 和 `batchView` 仍依赖 KV 形状——上面的 2/3/4 点不完成，就不能声称新增适配器已接入。

一句话边界：**今天能直接复用的改动只有“新增纯函数文件 + 手工改 service 接线”；没有动态插件注册，也没有“注册后自动发现新实验”的机制。**

## 7. AC-01 至 AC-10 的验证方法与证据

### 7.1 这次实际运行了什么

基线：DSH `0.3.0-rc.3`（`dsh-workstation` 0.1.0），worktree `dsh-b9047b5a-fc7f`，起始 HEAD `92ed8495d10b1bd797abecfff306395239166d6f`（开工时 git clean）。以下结果都是主会话/实现方在**本 worktree、临时离线模拟项目**上的实际运行；测试与证据中没有真实模型、GPU、付费 API 或真实科研目录。

| # | 命令（工作目录） | 实际结果 |
|---:|---|---|
| 1 | `cd workstation; pnpm exec tsc --noEmit -p tsconfig.json` | exit 0，无输出 |
| 2 | `cd workstation; pnpm exec vitest run --pool=threads` | exit 0：**17 个测试文件通过、196 个测试通过**；其中 `research-kv.spec.ts` 65、`research-service.spec.ts` 27、`research-http.spec.ts` 8、`research-scope.spec.ts` 16、`research-data-only.spec.ts` 2、`research-process-identity.spec.ts` 2、`research-summary-runtime.spec.ts` 1；既有 10 个测试文件（75 条）也全部通过 |
| 3 | `cd workstation; pnpm exec tsc --noEmit -p ui/tsconfig.json` | exit 0 |
| 4 | `cd workstation/ui; pnpm exec vite build` | exit 0；`ui/dist` 更新：JS 255,806 B、CSS 47,611 B |
| 5 | `cd workstation; pnpm exec tsx research-sim/generate-evidence.ts` | exit 0；生成 `docs/research-reports/`：complete 2112 行 / 160 条目 / 9 个 PC 全通过 / state=completed；anomaly 删除 `retrieval/paired.csv` 后 state=needs_attention、programCompletion=fail、异常码 `artifact_missing` + `verification_regressed` |
| 6 | `python -B workstation/research-sim/selftest.py` | 实现方实际运行：exit 0，`SELFTEST OK`，**248 项 PASS**；30→960→1,248→2,112；stop17 后 17 条目恢复只补 15；损坏 JSON / n=126 / NaN 均 exit 4 保留原文件 |

第 5 条与第 2 条的完整证据在 `workstation/docs/research-reports/verification-record.json`（`recordVersion: 2`，`generatedAt` 2026-12-17T13:19:36.376Z，晚于最后一版研究 service/ledger 的修改时间）及 `evidence/{complete,anomaly}/`。其 `environment` 记为 `modelService: not called`、`gpu: not queried`、`python: system python (offline simulator only)`，所有记录带 `simulated: true` / “模拟数据 / offline-only”。两份 evidence SQLite 各有 3 条已验证 attempt，每条都有 `evidence_checksums_json`（分别为 4/99/67 个 path→SHA-256，重算 bad=0/missing=0）与非空 `process_identity_json`（创建时间+命令行含 `run_experiment.py`）；`verification-record.json` 的 `attempts[]` 也包含逐路径 `evidenceChecksums` 与 `processIdentity`。两次报告文件的 SHA-256 在 `verification-record.json.reports` 中：complete `009efe066235ced0e8a6dbb739f0e289dac2e188de8ed88e365f895d376dcd0d`，anomaly `c0c7e0e0f6a3cdb31de5ae6e84326f9f66ddb456ed106edf2e81db7713485d00`（由记录写出；可用 SHA-256 工具复核）。复现第 5 条可在 `workstation/` 再运行同一命令；它会重写该证据目录（其中 `docs/research-reports` 是保留的模拟证据，不是生产数据）。

新增的五个测试文件覆盖：`research-http.spec.ts`（8）——科研路由同源 Origin 强制、GET 免 Origin、未知字段在触达 service 前被拒、真实 service 端到端、停用状态不展示且拒绝 import/start；`research-scope.spec.ts`（16）——AC-09 的 8/10/3 工具序列、拒绝 `EXECUTION_TOOLS`/电脑控制名、research 模块无工具/Cordis/Session/直接网络/GPU 探测（`research-summary.ts` 只 type-import `@deepseek-ai/dsh-llm`，实际走 Runtime 注入的 `ctx.llm.stream`）、preset 不变、无 Cordis 也可用 ResearchService；`research-data-only.spec.ts`（2）——无 attempt 导入完整旧结果的 `data_only` 语义，以及每次成功尝试的全部 `evidencePaths` 都持久化有 SHA-256 `evidenceChecksums`；`research-process-identity.spec.ts`（2）——启动保存 OS 创建时间+命令行并仅在身份一致时重连、PID 存活但身份不符→`unknown`/`needs_attention`；`research-summary-runtime.spec.ts`（1）——真实 WorkstationRuntime+假 `ctx.llm.stream` 的主模型路由，只发结构化 facts，成功/抛错/超时均不阻断本地报告与核验。五者合计 29 条，加 `research-kv` 65 + `research-service` 27 = 121，其余 75 条为既有 10 个文件；总 196。

### 7.2 逐条对照

| AC | 验证方法（实际命令下的用例） | 证据位置 | 本次结果 |
|---|---|---|---|
| **AC-01** 无权重/无 API/无 GPU 临时环境导入模拟 plan，建一个批次、显示五子任务及正确计数 | `research-service.spec.ts` 的 AC-01 两条：`bootstrap` 临时项目→`setConfig({enabled:true})`→`registerProject`（系统 Python，`simulated:true`）→`importPlan`；另一条验默认关闭→启用，重启后持久化。`research-kv.spec.ts` 的 derive 用例核对条件/条目派生。 | [研究服务测试](../tests/research-service.spec.ts)、[KV 适配器测试](../tests/research-kv.spec.ts)；`research-reports/evidence/complete/project/work/plan-Qwen3-0.6B-Base-explore.json`。 | **通过**（含在最终 17 files / 196 tests 中）。导入后 `awaiting_authorization`，五子任务 `[history,recall,layers,select,retrieval]`，每项 expectedItems 32（总 160），expectedRows 160/128/960/288/576（总 2112）与实际相符，runDir 正确，导入时 `runDir` 无任何文件；重复导入 `created:false`，`plan_imported` 事件只 1 次；初始开关 false/false。 |
| **AC-02** 未授权、动作不符、重复启动、任意命令输入→拒绝并记录；不碰 CUDA/GPU/真实模型 | `research-service.spec.ts` AC-02 的 6 条用例：未授权 `start`、错误动作授权、非法/重复资源、只 `offline-sim` 授权的模拟可启动、带 `command`/`args` 的启动、活跃时重复启动；另 `research-http.spec.ts` 8 条：缺/异源/字面 `null` Origin 的写请求 403、同源只传允许字段、`command/args/shell` 在 import/authorize/start 被 400 `unknown_field` 且不触达 service、真实 service 端到端、停用时 board=false 且 import/start 拒绝不 spawn。 | 同上 AC-02 `describe` 内各用例；[research-http.spec.ts](../tests/research-http.spec.ts)。 | **通过**。未授权 `start`→403 `authorization_required` 且无 attempt、`blockedReason`/`start_rejected` 事件；动作不符→`authorization_action_mismatch` 且不消耗授权；`cuda`/重复/空资源→400 `invalid_resources`；`command`/`args`→400 `unknown_field`；首个模拟运行中再次启动→409 `attempt_active` 且只有 1 个 attempt。模拟器只用标准库且 Host 设 `CUDA_VISIBLE_DEVICES=-1`；全程没有 CUDA 初始化、GPU 探测或真实模型服务。 |
| **AC-03** pilot 只产生 30 行也通过；stage1 复用 zh-01 到 1,248 行 | `research-service.spec.ts` AC-03 用例：真正经 `ResearchService.authorize` → `start` → 等待 `verified` 跑模拟 `pilot` 再 `stage1`；断言 30→1,248、zh-01 复用不重写、全量产物按子任务齐全；`research-kv.spec.ts` 的 pilot / stage1 扫描用例。 | [research-service.spec.ts](../tests/research-service.spec.ts) AC-03；`verification-record.json.complete`；`research-reports/evidence/complete/project/results/Qwen3-0.6B-Base/bf16/v1/explore/last-stage1.json`。 | **通过**（1 条集成用例 + KV 用例；`selftest` 248 PASS 也覆盖 30→960→1,248）。pilot 后 `verifiedItems=1`、`verifiedRows=30`、`missingItems=31`、`anomalies=0`、`programCompletion=pending`，且未要求全量 CSV；stage1 后 history 160 / recall 128 / layers 960，总计 96 条目 / **1,248 行**，三子任务 `verified`；zh-01 与全部 pilot 前文件的 SHA-256+mtime 不变；`last-stage1.json.attemptId` 指向本次 stage1 尝试。 |
| **AC-04** 两阶段共 2,112 行；重复导入/重开不重复计数、不重复进程、不改原始结果 | `research-service.spec.ts` AC-04 用例：pilot→stage1→stage2（3 个 attempt）→重复 `importPlan`→关闭重开 `ResearchService.start()` / `recover()` 再扫。 | 同上 AC-04；[complete-batch-report.md](research-reports/complete-batch-report.md) 与 `verification-record.json.complete`（`verifiedRows:2112`、`checks` 9/9、`state:completed`）。 | **通过**。最终 `verifiedItems=160`、`verifiedRows=2112`、`state=completed`、`programCompletion=pass`、`anomalies=0`、9 个检查全 ok。重复导入 `created:false`、只有 1 个批次；阶段 1 之后的所有文件 hash+mtime 不变，重复导入/重开/`recover` 也不增 attempt、不重复计数。 |
| **AC-05** 模拟到 17 篇后中断：重启 17/32、重新授权只补 15；仍存活则重连 | `research-service.spec.ts` AC-05 两条：`KV_SIM_STOP_AFTER=17` 的 stage1 中断后关闭重开；`KV_SIM_DELAY_MS` 存活时关闭重开。`research-sim/selftest.py` 的 stop17 场景。 | 同上 AC-05；[../research-sim/selftest.py](../research-sim/selftest.py)。 | **通过**（2 条服务集成用例；`selftest.py` exit 0/248 PASS）。中断后 exitCode=3、attempt `interrupted`、批次 `interrupted`；layers **17/32**、510 行、missing 15，无 `last-stage1.json`、无未完成 CSV。重启不重新计数；无新授权 `start`→403 `authorization_required`；重新 `authorize` 后 `attemptNo=2`，只新增 15 个 layers 文件，原 17 个 hash+mtime 不变，最终 1,248 行。存活用例中关闭再开后事件 `recovered_running`，仍原 PID/同一 attempt，不产生第二个，等原进程退出后 verified。 此外 `research-process-identity.spec.ts` 2 条：启动后 attempt 视图保存 `processIdentity`（OS creationDate+commandLine）；身份一致才重连；PID 存活但身份不符/缺失→attempt `unknown`、批次 `needs_attention`、无 `recovered_running`、不新建尝试。 |
| **AC-06** 逐例注入漏项、重复抵漏、错版本、非有限、错 n、损坏、旧结束标记；定位并保留原文件；临时文件不计数 | `research-service.spec.ts` AC-06 一组注入用例 + `research-kv.spec.ts` AC-06 全组（含跨文件重复、错 pair/condition、NaN/Infinity、缺文件/缺产物/删产物、负 delta、`correct=0.5`、`clue_visible` 两类）+ 新增 `research-data-only.spec.ts` 2 条。 | 同上；每条 `ResearchAnomaly` 的 `subtask/itemId/path/row` 与 `preserved:true`；`research-reports/anomaly-batch-report.md` 仅为删产物异常；[research-data-only.spec.ts](../tests/research-data-only.spec.ts)。 | **通过**（所有用例含在最终 17/196 中）。例：缺 `zh-02`→31 项/930 行、`missing_item`、原文件仍不存在；复制文件抵漏→`duplicate_key`，双方 invalid、history 30 项/150 行；variant=2→`invalid_field`（row=0）；`delta:1e999`→`non_finite_metric`（row=0）；`n=126`→`wrong_n`；截断 JSON→`corrupt_file`；改 revision→`identity_mismatch`；已有登记 attempt 的批次中改 `last-stage1.json.attemptId`→`marker_invalid`。所有注入前后 runDir 的字节快照相同，临时文件不计数也不删除。**data-only 例外已实测**：只导入已有完整结果（无登记 attempt）时，旧 `last-*.json` 的 foreign/missing attemptId 不计异常：verified 160/2112、anomalies=0、attempts=[]、五个子任务全 `data_only`、blockedReason 含“数据已核对，执行状态未证实”、PC-09=false、programCompletion 非 pass、state 非 completed，源快照不变；只有本批次有该动作登记 attempt 时旧/矛盾 marker 才 `marker_invalid`。 |
| **AC-07** 指标变差但证据完整仍通过；删一项验收证据后不能通过；区分数据异常与负面科研结果 | `research-service.spec.ts` AC-07 两条：把 960 条 layers 行的 delta 改为 2.25、kl 改为 1.5 后 `recover()`；以及删除全量完成后 `retrieval/paired.csv` 后 `recover()`。 | 同上 AC-07；[anomaly-batch-report.md](research-reports/anomaly-batch-report.md)；[verification-record.json](research-reports/verification-record.json) 的 `complete` / `anomaly`。 | **通过**。改差后仍 160 项 / 2,112 行、9/9 checks ok、`programCompletion=pass`、`state=completed`、`researchInterpretation=not_evaluated`，未新增 attempt、未改任何结果文件→不自动返工/调参。删 `paired.csv` 后：2 个异常（`artifact_missing`、`verification_regressed`），retrieval→`failed`，PC-06/PC-09→false，2,112 行仍已核对但 `programCompletion=fail`、`state=needs_attention`；两份中文报告都写 `not_evaluated` 并区分两类。 |
| **AC-08** 禁模型/摘要超时均出本地报告；tick 调模型 0；归档后还能核对原件与校验值 | `research-service.spec.ts` AC-08 4 条：summary 关闭时 provider 调用 0 且本地报告落盘；桩 provider 永不返回的超时；抛错的摘要失败；`archive` 后 manifest 记录原件 SHA-256、原件 hash+mtime 不变，重开仍 pass。 | 同上 AC-08；`research-sim/generate-evidence.ts` 的 `reports.complete.summaryStatus='disabled'`；`docs/research-reports/complete-batch-report.md`、`anomaly-batch-report.md`；[verification-record.json](research-reports/verification-record.json)。 | **通过**。`tick()` 返回 `modelCalls:0`（启用摘要后也一样）且不会调用 provider；禁用摘要时报告 `summaryStatus='disabled'`；超时→`timeout`、异常→`failed`，本地 Markdown 先落盘且 sha256 一致、证据状态不变。归档 manifest 逐文件含 `path,size,sha256`（`files` 覆盖原 runDir 全部文件），返回路径在 `dataDir/research/archives/<batchId>-<stamp>/archive-manifest.json`；源文件未改、未删，重开仍为 pass。 Runtime 的真实摘要接线另由 `research-summary-runtime.spec.ts` 验证：主角色模型路由传给 `ctx.llm.stream`、只发 `ResearchSummaryFacts`（无 Session/tools/项目路径）、成功 `ok`、抛错 `failed`、挂起 40 ms 后 `timeout`，三种情况下本地报告都存在、核验计数 2112 不变；未调用真实模型/API。 |
| **AC-09** 在升级后的基线复查开发任务派发/验收/恢复；三个会话没有新增通用命令或电脑控制 | 全量回归 `pnpm exec vitest run --pool=threads`；`research-scope.spec.ts` 16 条：main/worker/reviewer 精确工具序列 8/10/3、三轮角色拒绝全部 `EXECUTION_TOOLS` 与 computer-use 名称、research 模块无 Cordis context/tool registration/agent/session/GPU/model/network、preset 三行原插件列表不变；`research-http.spec.ts` 8 条 HTTP 边界；静态核对 diff/status。 | 最终 **17 个测试文件 / 196 个测试全绿**（含 10 个旧文件）；[research-scope.spec.ts](../tests/research-scope.spec.ts)（16）、[research-http.spec.ts](../tests/research-http.spec.ts)（8）；`git diff --name-only -- workstation/cordis.patch.yml workstation/src/host/tools workstation/src/host/sandbox.ts workstation/src/host/sessions.ts` 返回空，`git status --short --` 同样无这些路径新增/修改。 | **通过（全量既有测试 + 新增 AC-09 工具面测试 + 无新增 tools 的静态核对）**。本次源码改动只有 `http.ts` / `runtime.ts` / `App.tsx`（加科研路由、启动时恢复、导航）和新增 research-* / UI research 文件、测试、文档与模拟器；没有改 `cordis.patch.yml` 或任何 agent preset/tool 定义；科研能力仅从同源 Host HTTP 路由暴露，不向模型会话加工具。 当日新增的 `research-summary.ts` 只 type-import 官方 `@deepseek-ai/dsh-llm` 类型并接收 Runtime 注入端口；静态扫描已同步覆盖它但工具面保持不变。 |
| **AC-10** 交接逐项列命令、真实结果、证据位置；未执行写明原因；模拟与真实 GPU 分列 | 即本节 7.1 + 7.2 + 7.3；复现命令见 7.1；证据文件见 7.4 与 `research-reports/verification-record.json`。 | 本文件 §7、`workstation/docs/research-reports/*`、`workstation/tests/research-*.spec.ts`、`workstation/research-sim/selftest.py`。 | **交付已完成**。清楚声明：真实 GPU 验证**未执行**（原因见 7.3）；所有通过项只对应离线模拟数据。 |

### 7.3 未执行的项目（不得据本说明声称已做）

| 未执行 | 原因 / 说明 |
|---|---|
| 真实 Qwen3 权重上的 `pilot` / `stage1` / `stage2` 真 GPU 运行 | 任务书规定“本次交付用离线模拟数据验收”，禁止启动真实推理、探测显卡或干预训练；本轮没有用户对真实 GPU 的单独授权，也没有执行。 |
| CUDA 初始化、`--cuda` 运行、GPU 显存/设备探测 | 未执行；模拟器的所有行是标准库伪随机夹具，没有科学含义；Host 等待/运行模拟时固定 `CUDA_VISIBLE_DEVICES=-1`。 |
| 真实模型服务 / 付费 API / 在线 DeepSeek 摘要 | 未调用真实模型/付费 API/网络：测试用假的 `ctx.llm.stream` 经真实 WorkstationRuntime 验证结构化摘要成功、抛错与超时三态（`research-summary-runtime.spec.ts`；服务层另有桩 provider 的 AC-08 4 条），验证默认关闭、只发结构化 facts、失败不阻断本地报告。真实外部模型与网络未被验证。 |
| 真实科研目录 `D:\基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究` 上的读写、运行科研脚本、访问 Nik-60M 或模型权重 | 文档只引用其计划和结构作示例；本轮证据与测试只在临时生成的模拟项目（`docs/research-reports/evidence` 下的模拟副本）进行。 |
| 桌面控制、杀其他进程、通用 Shell / 模型消息拼命令、新增 agent 工具 | 未实现，也不部署到生产（`D:\dsh-workstation` 未动）。 |
| 逐 token 暂停 | 不支持；复用科研程序按完整条目/题对保存进度的断点能力。 |

**模拟验证与真实 GPU 验证分列**：上表 7.1 的 6 条命令/记录全部是模拟范围；真正 GPU 路径（`simulated:false`、授权含 `gpu`、Host 加 `--cuda`）只是实现了代码和测试中的授权/argv约束单元，没有实机跑过。要执行需用户另行明确的授权；当前不声称该路径已验证。

### 7.4 证据文件索引

- 契约与实现：[`research.ts`](../src/shared/research.ts)、[`research-adapter.ts`](../src/host/research-adapter.ts)、[`research-kv.ts`](../src/host/research-kv.ts)、[`research-ledger.ts`](../src/host/research-ledger.ts)、[`research-service.ts`](../src/host/research-service.ts)、[`research-http.ts`](../src/host/research-http.ts)、[`research-summary.ts`](../src/host/research-summary.ts)。
- 测试（最终 17 files / 196 tests）：[`research-kv.spec.ts`](../tests/research-kv.spec.ts)（65）、[`research-service.spec.ts`](../tests/research-service.spec.ts)（27）、[`research-http.spec.ts`](../tests/research-http.spec.ts)（8）、[`research-scope.spec.ts`](../tests/research-scope.spec.ts)（16）、[`research-data-only.spec.ts`](../tests/research-data-only.spec.ts)（2）、[`research-process-identity.spec.ts`](../tests/research-process-identity.spec.ts)（2）、[`research-summary-runtime.spec.ts`](../tests/research-summary-runtime.spec.ts)（1）；[`research-sim/selftest.py`](../research-sim/selftest.py)（248 PASS）。
- 模拟器与夹具：[`research-sim/README.md`](../research-sim/README.md)、[`RUN.md`](../research-sim/RUN.md)、[`bootstrap.py`](../research-sim/bootstrap.py)、[`generate-evidence.ts`](../research-sim/generate-evidence.ts)。
- 两份中文报告与可复查核验记录：[`complete-batch-report.md`](research-reports/complete-batch-report.md)、[`anomaly-batch-report.md`](research-reports/anomaly-batch-report.md)、[`verification-record.json`](research-reports/verification-record.json)；原始模拟证据副本在 `research-reports/evidence/{complete,anomaly}/{project,data}/`。两份报告都含“数据性质：模拟数据”的说明、版本、完成度、异常、耗时、内存峰值、证据路径与 SHA-256、程序完成 vs 科研假设；`verification-record.json` 的 `attempts[]` 还含每条 `evidenceChecksums`（路径→SHA-256）与 `processIdentity`（OS 创建时间/命令行），`recordVersion: 2`。
- 复现证据生成（从 `workstation/`）：`pnpm exec tsx research-sim/generate-evidence.ts`；复核报告哈希可直接读 `verification-record.json.reports.{complete,anomaly}.sha256`。


## 8. 需要科研侧配合的接口清单

这一节写给科研侧：工作台已经定好只读解析和核验规则，不需要科研侧改变假设、算法、指标或结论；只需要在固定程序、计划/清单与产物里提供下面这些最小事实。**每项写明触发时机、最小字段/示例和缺失后果**——缺了就按后果如实显示（data_only / failed / 未记录），不能用猜测补值。

### 8.0 一页速览

| # | 科研侧提供或约定的事 | 触发时机 | 缺失 / 不满足的后果 |
|---:|---|---|---|
| 1 | 在已登记 root 提供固定 `scripts/run_experiment.py`；真实模式接受 `<action> --cuda`，模拟模式接受 `<action> --offline-sim` | 登记/导入前约定，`start` 时 Host 才调用 | 缺脚本→409 `script_not_found`；模拟必须 `--offline-sim`；真实必须用户先授权资源 `gpu`，Host 绝不探测 GPU |
| 2 | 正确匹配的计划与清单：`model/revision/split/data/implementation/protocol.suites/counts` 与 `documents/protocol.seed/distances` | `importPlan` 时读，不运行脚本 | 422 `plan_validation_failed` / `manifest_hash_mismatch` / `implementation_hash_mismatch`，不生成批次 |
| 3 | `consistency.json` 成功证据；全部必需 CSV 非空齐全 | 首次动作完成时写；每次核验重读 | 缺失→`consistency_missing`，失败→`consistency_failed`、PC-08 失败；缺产物→`artifact_missing`、子任务 failed |
| 4 | 每个条目的 `by_item` 行字段与计数、检索指标口径 | 每完成一个条目落盘；每次扫描重算 | 缺/重/错值→对应异常；该条目不进入 `verifiedItems/verifiedRows`；原文件保留 |
| 5 | 成功 `last-<action>.json`：`attemptId/status/exitCode/itemCount/rowCount` | 全部条目与产物完成后、最后一步；由 `DSH_RESEARCH_ATTEMPT_ID` 写 attemptId | 本批次有该动作登记 attempt 且 marker 旧/错→`marker_invalid`、子任务 failed；无 attempt 的导入（含旧 marker）→`data_only`；完全没有 marker→只到 `data_only`（执行状态未证实） |
| 6 | 内存峰值字段：`peak_allocated`/`peak_reserved`/`total_bytes` | 写 `last-<action>.json` 时（每个动作可选） | 报告显示“内存峰值：未记录”，不猜测 |
| 7 | 多 `dtype/tag/model/split` 的脚本参数支持，或接受首版固定 `Qwen3-0.6B-Base` / `bf16` / `v1` / `explore` | 导入前约定 | 当前 Host 只传 action+许可开关；改 import 的 dtype/tag 不会传给脚本，非默认组合不可用 |
| 8 | 可选的新实验适配器接口（计划派生+只读扫描）需改源码，不是动态插件 | 实施前与维护方约定；不在运行时注册 | 没有注册 API；不改 service 的接线就无法接入 |

### 8.1 固定入口与许可开关

科研侧需要提供（或由 `research-sim/bootstrap.py` 生成的模拟项目提供）：

- 固定脚本 `<root>/scripts/run_experiment.py`。Host 只调用这个脚本，`cwd=<root>`，`shell:false`，没有额外自由参数。**真实**模式（`simulated:false`）的固定 argv 是 `script action --cuda`；**模拟**模式（`simulated:true`）是 `script action --offline-sim`。
- 真实模式的 `--cuda` 只有在用户明确对「该批次 + 该动作 + `gpu` 资源」授权之后才由 Host 加上；Host 不在导入、授权等待或恢复中查询 GPU、初始化 CUDA 或轮询空闲状态。科研脚本若用 GPU，应自己处理不可用/显存不足并在失败时不写成功 marker；不要把“用户授权”理解成 Host 已验证硬件。
- 模拟模式必须有一条**不 import torch、不联网、不调用模型/API、不探测 GPU**的执行路径，接受 `--offline-sim`。可用仓库的 `research-sim` 固定标准库执行器作为夹具；真实脚本若不支持 `--offline-sim`，请先加明确的模拟分支或单独登记模拟项目根，不能伪装真实数据。
- `research-sim` 的接口约定见 [`research-sim/README.md`](../research-sim/README.md)。 `bootstrap.py <空或不存在目录>`/`bootstrap_project(dest)` 生成 `work/`、`data/v1/`、`scripts/{protocol.py,run_experiment.py}` 与 `RUN.md`；`pilot/stage1/stage2 --offline-sim` 的退出码 `0` 成功、`1` 内部错、`2` 用法/环境契约、`3` 测试中断、`4` 完整性冲突（保留原文件）。`KV_SIM_STOP_AFTER` / `KV_SIM_DELAY_MS` 只是测试钩子。
- 真实脚本默认动作 `plan` 不是 Host 的动作枚举（Host 只有 `pilot`、`stage1`、`stage2`），工作台不会调用 `plan`；把计划生成/更新留在科研侧。

触发时机：导入时**不运行**；用户 `authorize` 只写授权；`start` 时 Host 才做固定 argv 的直接 `spawn`。触发前检查：脚本存在且 `realpath` 在 root 内、登记解释器是存在的文件；否则 409 `script_not_found` / `script_outside_root` / `interpreter_not_found`。

### 8.2 计划与清单的最小字段

触发时机：`importPlan` / 之后的每次只读核验；导入不运行脚本，但会读文件、算哈希、派生计数并校验。

- `<root>/work/<安全 *.json>` 计划（可用 `work/plan-Qwen3-0.6B-Base-explore.json` 或裸 basename）。必需：`model`、`revision`、`split`、`data`、`implementation`（非空映射，键相对 `<root>/scripts`）、`protocol.suites`（五个子任务 `history/recall/layers/select/retrieval` 各自的非空唯一条件数组）、`counts`（每个子任务 `{items, rows}`）。`model/revision/split` 必须是不含 `..` 的安全段名（避免路径穿越）。
- 计划 `data` 必须等于 `<root>/data/**/manifest.json` 文件的 SHA-256（Host 从 `<root>/data` 下递归找并比对）；`implementation` 的每个实际文件 SHA-256 必须等于申报值。`plan.protocol.seed` 若写了，必须与 `manifest.protocol.seed` 相同。完整节选见 §2.2。
- `manifest.json` 的最小字段：`documents: [{id, domain, split}]`（`id` 唯一、安全文件名；最多 6 层搜索 `data/`），`protocol.seed`（整数）、`protocol.distances`（正、唯一整数数组，样例 `[64,384,1024,2560]`）。真实科研目录的 `manifest` 样例有 4 领域各 8 篇 explore（zh/en/fiction/code）+ 各 4 篇 confirm；派生永远按当前 `split` 过滤。

```json
{"documents":[{"id":"zh-01","domain":"zh","split":"explore"}],"protocol":{"seed":20261216,"distances":[64,384,1024,2560]}}
```

`counts` 必须等于派生结果（例如 history 32×5=160；retrieval 32×18=576）；`plan.data` SHA 不一致、`implementation` 实际哈希不一致、缺字段或非法 JSON 都让导入 422 失败，不生成批次。科研侧只需按真实脚本/计划生成过程产出这些；工作台不会替科研侧改计划或“修好”缺失字段。

### 8.3 `consistency.json` 与必需 CSV

触发时机：科研程序完成首个动作后写 `consistency.json`（同一结果目录保留）；完整子任务完成后写相应汇总 CSV。Host 只读，每次 `recover`/`tick`/退出核验都会重新读；缺失或失败不能通过。

`consistency.json` 接受两种形状（与 `research-kv.ts` 一致）：

1. **真实脚本四检查块**——`full_vs_cached`、`step_vs_cached`、`identity`、`crop_vs_mask` 都要有；`identity.max_logp_diff` 有限且 ≤1e-5；另外三块 `delta` 有限且 `abs(delta) <= 0.05`、`kl` 有限且 ≤0.02；块里的 `n` 若给出须为 127。示例：

```json
{"full_vs_cached":{"n":127,"delta":0.001,"kl":0.0005},"step_vs_cached":{"n":127,"delta":0.002,"kl":0.0008},"crop_vs_mask":{"n":127,"delta":0.003,"kl":0.001},"identity":{"n":127,"max_logp_diff":0}}
```

2. **只写汇总布尔**（模拟器用）——没有检查块时接受 `{"ok": true}`；`ok:false` 或没有可识别检查→`consistency_failed`。真实脚本若要保留原字段（`full_loss/loss` 等）可以，未知额外字段容忍。

**必需 CSV（每个都是子任务完成后的硬要求；存在但 0 字节也会 `artifact_empty`）**：

| 子任务 | 必需 CSV（`raw.csv`、`summary.csv` 两者总是必需） |
|---|---|
| history | `raw.csv`、`summary.csv` |
| recall | 另需 `paired.csv` |
| layers | 另需 `ranking.csv` |
| select | 另需 `vs_C.csv` |
| retrieval | 另需 `paired.csv` |

科研侧要保证的**字段口径**（Host 当前只检查文件存在且非空，不解析 CSV 每一列；字段正确性仍由科研侧/报告自证）：`raw.csv` 使用与 `by_item` 相同的行字段（自然：`doc,condition,n,full_loss,loss,delta,kl`；检索：`pair,variant,condition,margin,correct,clue_visible`）；`summary.csv` 按 `domain/condition`（history/layers/select）或 `distance/condition`（recall/retrieval）汇总；`layers/ranking.csv` 按 `layer` 记录 `mean_doc_rank`、`doc_rank_sd`、`top5_fraction` 等；`select/vs_C.csv` 含相对 C 的 `loss_minus_C`、`kl_minus_C` 等配对差值；`paired.csv` 含 `doc,condition,distance,accuracy,drop_pp,both_correct,margin,visible`。真实文件中的完整表头可对照 `research-reports/evidence/complete/.../select/raw.csv` 等。不得把上述文件名互换或省掉。

### 8.4 `by_item` 最小行字段与科研计分口径

触发时机：每完成一个条目就原子写 `by_item/<条目ID>.json`（数组）；扫描时不写它、不修它。一个条目的所有条件/版本必须齐全且唯一才计入 `verifiedItems`。

- 自然文本（`history`、`layers`、`select`）：至少 `doc, condition, n, full_loss, loss, delta, kl`。`doc === 条目 ID`；`condition` 必须在计划 `protocol.suites.<子任务>` 中；`n === 127`；四指标有限；**保留负的 delta**（是合法测量值，不取绝对值、不归零）。真实脚本还输出 `domain,keep,layer,max_logp_diff`，可保留（额外字段容忍）。
- 配对检索（`recall`、`retrieval`）：至少 `pair, variant, condition, margin, correct, clue_visible`。`pair === 条目 ID`（`<英文文档 ID>-d<距离>`）；`variant` 是整数 0 或 1 两个版本都要；`condition` 在 suites 中；`margin` 有限；`correct` 只能取 0、0.5 或 1（**平局 0.5 合法**，不要改成 0/1）；`clue_visible` 接受 **boolean 或 `[0,1]` 有限数值**——真实 `kv_engine.py` 给 `1.0` 或层均值等浮点（当前约定兼容），模拟器给 boolean。`doc`、`distance` 等额外字段可保留。
- 同批次、同子任务内 `doc+condition`（自然）或 `pair+variant+condition`（检索）必须唯一；跨文件重复也会判 `duplicate_key` 并把双方排除。临时文件（隐藏、`*.tmp` 或点段含 tmp/part/partial/bak）不算、不删。

最小示例（**模拟数据**；数组可含多个条件行，这里是节选）：

```json
[{"doc":"zh-01","condition":"L02","n":127,"full_loss":2.0,"loss":1.9989,"delta":-0.0011,"kl":0.0015}]
[{"doc":"en-01","pair":"en-01-d64","distance":64,"variant":1,"condition":"B","margin":0.0,"correct":0.5,"clue_visible":1.0}]
```

### 8.5 成功 marker 与 attempt 绑定（最重要）

触发时机：只在**全部条目与全部必需产物完成后**写对应动作的 `last-<action>.json`（`last-pilot.json` / `last-stage1.json` / `last-stage2.json`），且只写当前动作的文件；中途失败/中断不得写成功 marker。Host 在进程退出后做只读核验时用它证明“本次尝试成功”。

Host 为每次 `start` 的子进程注入 **`DSH_RESEARCH_ATTEMPT_ID=<本次 attempt id>`**（真实和模拟都有）。科研脚本应在成功时把它原样写入 marker 的 `attemptId`。最小成功字段：

| 字段 | 要求 |
|---|---|
| `action` | 必须等于 `pilot` / `stage1` / `stage2`，且与文件名动作一致 |
| `attemptId` | 非空，必须等于环境变量 `DSH_RESEARCH_ATTEMPT_ID` 的值（也是 Host 账本里该批次该动作的登记 attempt.id） |
| `status` | 成功词之一，大小写不敏感：`success`、`successful`、`succeeded`、`ok`、`pass`、`passed`、`completed`、`complete`、`done`、`verified` |
| `exitCode` | 0 |
| `itemCount` / `rowCount` | 必须等于本动作派生的条目数/行数（首版：pilot 1/30、stage1 96/1248、stage2 64/864） |
| `finishedAt` | 可选字符串（例：UTC ISO 时间）；可留，不强制 |

`last-stage1.json` 最小示例（**模拟数据**；`attemptId` 必须是本次环境变量的实际值，不能照抄占位）：

```json
{
  "action": "stage1",
  "attemptId": "att_<env DSH_RESEARCH_ATTEMPT_ID>",
  "status": "ok",
  "finishedAt": "2026-12-17T13:18:25.049Z",
  "exitCode": 0,
  "itemCount": 96,
  "rowCount": 1248,
  "finishedAt": "2026-12-17T13:18:25.049Z",
}
```

**现有真实程序的兼容限制：** 真实 `run_experiment.py` 的旧式 `last-<action>.json` 只有 `action/time_utc/peak_allocated/peak_reserved/total_bytes/free_at_start`，没有 `attemptId`、`status`、`exitCode`、`itemCount`、`rowCount`；Host 已经为每次子进程注入 `DSH_RESEARCH_ATTEMPT_ID=<attempt id>`，但现有脚本没有读取并写入 marker。**本批次有该动作的登记 attempt 时**，该旧式 marker 会判 `marker_invalid`→子任务 `failed`、批次 `needs_attention`、`programCompletion=fail`；若完全没有 marker 且没有其它异常，才只到 `data_only`（“数据已核对，执行状态未证实”）、attempt `interrupted`、`programCompletion=pending`。**本批次没有该动作的任何登记 attempt（只导入已有完整结果，`attempts=[]`）时**，旧式 marker 即使缺字段或 attemptId 属于别的批次，也不记异常：五个子任务 `data_only`、`anomalies: []`、`blockedReason` 含“数据已核对，执行状态未证实”，`programCompletion` 非 `pass`、`state` 非 `completed`；源文件不改（见 §4.2 与 `tests/research-data-only.spec.ts`）。若不修改真实脚本，就不能取得 `verified`，不能声称本次执行通过。要提供可追溯成功证据：读 `os.environ['DSH_RESEARCH_ATTEMPT_ID']` 写入 `attemptId`，并在成功时写 `status/exitCode/itemCount/rowCount`；失败或中断时不要写成功 marker。Host 的 `start` 每次生成新尝试 ID，不能复用旧 attemptId 或旧 marker。要提供可追溯成功证据：读 `os.environ['DSH_RESEARCH_ATTEMPT_ID']` 写入 `attemptId`，并在成功时写 `status/exitCode/itemCount/rowCount`；失败或中断时不要写成功 marker。Host 的 `start` 每次生成新尝试 ID，不能复用旧 attemptId 或旧 marker。

### 8.6 多 dtype / tag / model 的约定

首版验收固定使用 `Qwen3-0.6B-Base`、`bf16`、`v1`、`explore`：真实脚本默认值正好是这组（dtype 默认 `bf16`、tag 默认 `v1`、split `explore`），模拟器 bootstrap 样例也固定这组。**当前 Host 的 start 固定 argv 只有 action 与 `--cuda` / `--offline-sim`，不把导入的 `dtype/tag/split/model` 传给脚本**；所以只请科研侧按这组默认跑，或在本轮明确接受“只支持这组”。

若以后要支持多 dtype/tag/model：需要**双方一起改**——Host 需把经过校验的枚举参数加入固定 argv（当前没有），真实脚本需支持并校验相应参数，模拟器/夹具与适配器也要匹配、并补测试；`import` 现在虽接受安全段名的任意 dtype/tag（只决定 batch 身份与 `runDir`），但改了它并不会让当前脚本去别的目录或换精度。触发时机：在导入/授权之前先约定，不要等已经导入后再改；否则脚本按默认写、核验会找不到导入的 runDir。

### 8.7 内存峰值（若希望报告不是“未记录”）

触发时机：写 `last-<action>.json` 时一并写（每个动作可选）；Host 核验/报告时会读这三个动作的 marker。只有以下有限数值字段会被报告采用：`peak_allocated`、`peak_reserved`、`total_bytes`（单位 bytes）；旧真实 marker 已有这些字段的样例值，见 §2.5 与真实 `last-pilot.json`。缺省/非数值时报告写 **“内存峰值：未记录（未发现可用的内存峰值字段，不作猜测）”**；`free_at_start` 是原 marker 的额外信息，不会替代上述字段。Host 不自行测显存、不探测 GPU。

```json
{"peak_allocated":2045017600,"peak_reserved":2172649472,"total_bytes":4294443008}
```

耗时由 Host 记账的 attempt `startedAt`/`endedAt` 求和，不需要科研侧提供字段；没有已结束尝试时报告也写“未记录”。

### 8.8 可选实验适配器：要改源码，不是动态注册

如果科研侧还要接第二个实验：需要提供该实验的计划/清单契约、可能的派生计数、逐条产物格式、必需产物与成功 marker 约定，并与维护方一起实现纯 `derive` + 只读 `scan`（实际边界形状见 §6.2）。**当前只有编译期边界**：`research-service.ts` 固定 import `research-kv.ts`，`research_batch` 没有 adapter 列，`ResearchSubtaskName` 等共享联合也固定为 KV 的五个；不存在 `registerAdapter()` 或运行时热加载。接入必须修改共享类型/账本 schema（加实验标识）、`importPlan` 与 `evaluateBatch` 的分派、PC 检查/必需产物/子任务映射以及 UI 与测试；不是科研侧在配置里“注册一个插件”就能生效。触发时机：在编写/导入该实验之前与维护方约定；不要在现有 KV 批次的字段里硬塞另一个实验的名字。

完整 TypeScript 示例和逐点最小改动见 §6。若新实验仍沿用同一套 KV 契约（同一五个子任务/动作/行字段），可只导入另一个计划而无需改代码。

