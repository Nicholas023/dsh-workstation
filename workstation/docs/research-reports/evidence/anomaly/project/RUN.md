# 离线模拟运行手册（模拟数据）

> **模拟数据声明。** 本目录由 `workstation/research-sim/bootstrap.py` 在临时目录生成，全部文档 ID、领域、指标和题对都是合成的。这里没有真实语料、权重、分词器，也不导入 torch、不联网、不探测显卡、不调用任何模型或付费 API。所有数字仅为契约夹具，不是研究结论。

## 固定目录

| 路径 | 含义 |
|---|---|
| `work/plan-Qwen3-0.6B-Base-explore.json` | 计划；`model`、`revision`、`split`、`data`（manifest 文件 SHA-256）、`implementation`、`protocol.suites`、`counts` |
| `data/v1/manifest.json` | 合成清单；32 个 explore 文档与 `protocol.distances` |
| `scripts/protocol.py` | 条件、派生规则、合成数值与逐项校验；只用标准库 |
| `scripts/run_experiment.py` | 固定执行入口；cwd 必须是项目根 |
| `RUN.md` | 本手册 |
| `results/Qwen3-0.6B-Base/bf16/v1/explore/` | 默认结果根（dtype=bf16、tag=v1、split=explore） |

## 执行

先进入项目根，再登记解释器（任选其一，路径由宿主登记，不由本程序选择）：

- 自建 `.venv/Scripts/python.exe`（POSIX 为 `.venv/bin/python`）；或
- 已登记的系统 Python 绝对路径。

```powershell
$env:DSH_RESEARCH_ATTEMPT_ID = "pilot-001"
.\.venv\Scripts\python.exe -B scripts\run_experiment.py pilot --offline-sim

$env:DSH_RESEARCH_ATTEMPT_ID = "stage1-001"
.\.venv\Scripts\python.exe -B scripts\run_experiment.py stage1 --offline-sim

$env:DSH_RESEARCH_ATTEMPT_ID = "stage2-001"
.\.venv\Scripts\python.exe -B scripts\run_experiment.py stage2 --offline-sim
```

- 动作只允许 `pilot`、`stage1`、`stage2`；`--offline-sim` 是必填开关。其它参数、路径参数、`--cuda` 或缺少 `--offline-sim` 一律拒绝并以非零退出（2）。
- `DSH_RESEARCH_ATTEMPT_ID` 必须非空；它写入本次 `last-<动作>.json` 的 `attemptId`。
- 只能在项目根执行；程序以 `Path.cwd()` 为唯二的项目根来源（另一次是读取脚本自身的目录以 import `protocol.py`）。不跟随任意路径或命令。

## 固定计数与条件

| 动作 | 子任务 | 条目数 | 每条目行数 | 预计行数 |
|---|---|---:|---:|---:|
| pilot | layers 首篇 `zh-01` | 1 | 30 | 30 |
| stage1 | layers 逐层截断 | 32 | 30 | 960 |
| stage1 | history 长短前文 | 32 | 5 | 160 |
| stage1 | recall 配对检索 | 32 | 4 | 128 |
| stage2 | select 选块对照 | 32 | 9 | 288 |
| stage2 | retrieval 配对选块 | 32 | 18 | 576 |

第一阶段 = layers + history + recall = 96 条目 / 1,248 行（pilot 的 30 行已包含在 layers 的 960 行内）；阶段二 = 64 条目 / 864 行；两阶段合计 = 2,112 行。

- details：`history` = [A, R128, R512, R1024, R2048]（5）；`layers` = [A, B, L01, ..., L28]（30）；`select` = [A, B, C, D17, D41, D89, E, F, G]（9）；`recall` = [A, B]（2）；`retrieval` 与 select 同为 9 条件。
- 文档：explore 有 zh、en、fiction、code 各 8 篇，共 32 个 ID（`zh-01` … `code-08`）。首篇试跑固定为 `zh-01`。
- 题对：取 8 篇 `en` 文档 × `protocol.distances`=[64, 384, 1024, 2560] 得 32 个 pair ID，规则是 `<英文非虚构文档 ID>-d<距离>`，例如 `en-01-d64`；每个 pair 有 variant 0 和 1。
- 种子 `protocol.seed` = 20261216。数值由 seed、子任务、条目、条件经 SHA-256 派生的伪随机流决定；同一计划在任意临时目录重算得到同样的数值。

## 行契约与计分

- 自然类条目（history、layers、select）的 `by_item/<doc>.json` 是数组，每条件一行，至少含：
  `doc, condition, n, full_loss, loss, delta, kl`。`n` 固定为 127；`full_loss`、`loss`、`delta`、`kl` 为有限数；`delta = loss - full_loss`。**保留负的 delta**（模拟中确有几项为负），不得因符号过滤。`A` 是同一文档的完整组，delta=kl=0。
- 检索类条目（recall、retrieval）的 `by_item/<pair>.json` 是数组，每行至少含：
  `pair, variant, condition, margin, correct, clue_visible`。`variant` 为 0 或 1；`margin` 为有限数；`correct` 只能取 0、0.5、1（`margin>0` 为 1，等于 0 的平局为 0.5，小于 0 为 0）；`clue_visible` 本模拟器输出布尔值（宿主读取端兼容 boolean 或有限数 [0,1]；本执行器只生成 bool）。`A` 代表完整组；`B` 在 recall 中代表只保留最近 `keep` 个位置。可见性只是模拟量，不表示真实注意力。
- 判重以条目键 + 条件（自然类 `doc+condition`；检索类 `pair+variant+condition`）为准。未知的额外字段可被容忍，但本模拟只承诺生成上述最小字段集。
- 每个正式条目的所有条件必须齐全、唯一、可解析；任何缺失、重复、非有限值、错误 `n` 或错误类型都由宿主另行判为异常。

## 产物

所有路径相对 `results/<model>/<dtype>/<tag>/<split>/`；默认即 `results/Qwen3-0.6B-Base/bf16/v1/explore/`。

- `run.json`：顶层 `model, revision, dtype, tag, split, dataset, seed, implementation, protocol, simulated:true, mode:"offline-sim"`。`dataset` 等于 plan.`data`（manifest 文件 SHA-256）；`implementation` 与计划及实际脚本 SHA-256 一致。首次成功动作创建，之后只读校验，不重写。
- `consistency.json`：`{"ok": true, "simulated": true, ...}`；首次动作完成时创建，之后保持。`ok` 不为 true 时执行器报错且不改写。
- `last-pilot.json` / `last-stage1.json` / `last-stage2.json`：仅对应动作在全部条目与所需产物完成后**最后**原子写入，字段为 `action, attemptId, status:"ok", finishedAt, exitCode:0, itemCount, rowCount`。计数分别为 1/30、96/1248、64/864。不会写别的动作的 marker。
- **pilot** 只写 `layers/by_item/zh-01.json`（30 行）以及 `run.json`、`consistency.json`、`last-pilot.json`；不写 raw/summary/ranking，也不写全量条目。
- **stage1** 完成后写：
  - `layers/raw.csv, summary.csv, ranking.csv`；`history/raw.csv, summary.csv`；`recall/raw.csv, summary.csv, paired.csv`。
  - `raw.csv` 列：自然类 `doc,condition,n,full_loss,loss,delta,kl`；检索类 `pair,variant,condition,margin,correct,clue_visible`。`summary.csv` 按条件汇总；`ranking.csv` 仅对 L 层按平均 delta 从大到小排名；`paired.csv` 按 pair×condition 合并两个 variant。
- **stage2** 完成后写 `select/raw.csv, summary.csv, vs_C.csv` 与 `retrieval/raw.csv, summary.csv, paired.csv`。`vs_C.csv` 给出相对固定首尾组 C 的逐篇配对差值（`loss_minus_C` 为负表示比 C 好）。
- 正式 `by_item/*.json` 是数组且只通过同目录临时文件原子落盘（`.tmp` → `os.replace`）。中途退出不会留下半截正式 JSON；遗留临时文件（以点开头，或以 tmp 结尾，或名称分段含 tmp/part/partial/bak）扫描时忽略，不计数。

## 直接复用、停止与恢复

- 重复执行同一动作：已有且合法的正式 item 文件直接跳过，**不重写**（mtime 与哈希保持）。只补缺失条目；所有条目合法后重建/核对汇总并在内容一致时跳过重写，最后刷新 `last-<动作>.json` 的 `attemptId` 与 `finishedAt`。
- 已有同名正式 item 文件损坏（非 JSON、缺字段、非有限数、错误 n、重复键等）或出现非预期正式文件：**保留原文件并以 4 退出**，绝不静默覆盖。已有 `run.json` 与计划身份不符也以 4 退出。已有汇总 CSV 与按合法条目重算的结果不同也同样保留并报错。
- `KV_SIM_STOP_AFTER=N`（仅测试）：按磁盘上**合法 layers item 总数**（含此前 pilot 的 `zh-01`）判断；达到 N 即立刻以 **3** 退出。已开始前已达 N 也会直接退出 3。不写 `last-<动作>.json`，不写未完成子任务的 CSV。恢复前请 unset 此环境变量。driver 只对 pilot 与 stage1 生效（只有这两者写 layers）。
- `KV_SIM_DELAY_MS=m`（仅测试）：每个**新** item 原子写前先 `time.sleep(m/1000)` 秒，便于执行中重连测试；跳过的已有条目不会 sleep。
- 恢复示例（先在项目根 unset `KV_SIM_STOP_AFTER`）：把 `DSH_RESEARCH_ATTEMPT_ID` 换成一个新尝试编号，再执行原 `stage1 --offline-sim` 命令即可只补缺失条目；不要并发写同一结果目录。

## 环境与退出码

| 名称 | 说明 |
|---|---|
| `DSH_RESEARCH_ATTEMPT_ID` | 必填，非空；写入本次 last marker 的 attemptId |
| `KV_SIM_STOP_AFTER` | 可选测试钩子：正整数 N；达到 N 个合法 layers item 后退出 3 |
| `KV_SIM_DELAY_MS` | 可选测试钩子：非负整数毫秒，写每个新 item 前 sleep |

| 退出码 | 含义 |
|---:|---|
| 0 | 本次动作成功（含全部条目本就合法的复用） |
| 1 | 未预期的内部错误（不会写成功 marker） |
| 2 | CLI/环境契约拒绝：缺 `--offline-sim`、未知动作或额外参数、缺 attempt id、非法 KV_SIM_* |
| 3 | `KV_SIM_STOP_AFTER` 触发的模拟中断（不写 last marker） |
| 4 | 完整性/冲突：输入计划与 manifest/实现指纹不符、已有正式 item 损坏或非预期、run/consistency/汇总冲突 |

程序不提供其它 CLI 开关，不执行子进程或 shell，不访问网络，不申请 GPU，不查询系统显卡信息。
