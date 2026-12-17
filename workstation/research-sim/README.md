# research-sim：离线模拟科研执行器与夹具

本目录交付 **模拟数据** 的科研执行器与临时项目夹具，供 dsh-workstation 科研模式接入测试与验收使用。它只用 Python 标准库：**不 import torch、不调用模型/付费 API、不联网、不初始化 CUDA、不探测显卡、不执行真实科研脚本**。全部指标由固定种子经 SHA-256 派生，只用于契约测试，没有科研含义。生成物与自测都放在 OS 临时目录，仓库里不保留大结果。

## 文件

| 文件 | 作用 |
|---|---|
| `bootstrap.py` | 可在任意新/空 DEST 生成测试项目根；CLI + Python 函数 |
| `scripts/protocol.py` | 固定协议：条件名、派生规则、合成数值、逐项 schema 校验 |
| `scripts/run_experiment.py` | 固定执行入口；仅 cwd 为项目根、仅 `pilot|stage1|stage2 --offline-sim` |
| `RUN.md` | 被 bootstrap 复制到每个生成的临时项目根；运行约定与计分规则 |
| `selftest.py` | 端到端自测（OS temp）：停止/恢复、幂等、损坏保留、确定性 |

## bootstrap 用法

### Python 函数

```python
import sys
sys.path.insert(0, r"<repo>/workstation/research-sim")
from bootstrap import bootstrap_project, bootstrap

info = bootstrap_project(dest)   # dest: str | os.PathLike，不存在或为空目录
# bootstrap 是同一函数的别名
```

返回字典的键：`root, planPath, manifestPath, manifestSha256, planSha256, implementation, documentCount, pairCount`。

- `DEST` 不存在就创建（自动建立父目录）；若存在则必须为空目录。**非空目录拒绝且不覆盖**（抛 `FileExistsError` / CLI 退出 2）。
- 模板取自 `bootstrap.py` 同目录（`scripts/protocol.py`、`scripts/run_experiment.py`、`RUN.md`），与调用 cwd 无关。
- 生成的 `work/plan-Qwen3-0.6B-Base-explore.json` 的 `data` = 实际写出的 `data/v1/manifest.json` 文件 SHA-256；`implementation` = 实际写出的两个脚本的 SHA-256（键 `protocol.py`、`run_experiment.py`）。
- 生成 32 个 explore 文档（zh/en/fiction/code 各 8）与 32 个题对（8 篇 `en` × 4 距离 = 32 个 `<doc>-d<distance>`）。manifest 只有合成的 `id/domain/split` 元数据；**没有语料文本/权重**。
- 固定：`model=Qwen3-0.6B-Base`、`split=explore`、`protocol.seed=20261216`、`protocol.distances=[64,384,1024,2560]`、`protocol.suites` 与 `counts`（history 32×5=160，layers 32×30=960，select 32×9=288，recall 32×4=128，retrieval 32×18=576）。`revision` 是合成 40 位十六进制（不是真实提交）。
- 两次 bootstrap 的 plan/manifest 字节相同且所有数值相同。bootstrap 不创建或打包 Python 运行时。

### CLI

```powershell
python -B workstation/research-sim/bootstrap.py <DEST>
```

成功：stdout 打印返回字典的 JSON、退出 0。参数个数不对或 DEST 非空：退出 2。其它异常：退出 1。**没有其他 bootstrap 路由或参数。**

### 解释器登记

bootstrap 不创建 `.venv`。测试/宿主用下列任一种登记 interpreter（本目录不实现登记逻辑）：

1. 登记当前系统 Python 的绝对路径：`python -c "import sys; print(sys.executable)"`；
2. 自己建隔离环境再登记其中解释器，如 `python -m venv "<DEST>\.venv"`，Windows 解释器为 `<DEST>\.venv\Scripts\python.exe`（POSIX 为 `.venv/bin/python`）。

执行器自身不需要第三方包；只需要该已登记 Python 能读 UTF-8 与标准库。

## 临时目录快速演练（仅使用临时目录）

```powershell
$dest = Join-Path ([System.IO.Path]::GetTempPath()) ("research-sim-demo-" + [guid]::NewGuid().ToString("N"))
python -B workstation/research-sim/bootstrap.py $dest

$env:DSH_RESEARCH_ATTEMPT_ID = "pilot-demo-1"
Push-Location -LiteralPath $dest
python -B scripts\run_experiment.py pilot --offline-sim
$env:DSH_RESEARCH_ATTEMPT_ID = "stage1-demo-1"
python -B scripts\run_experiment.py stage1 --offline-sim
$env:DSH_RESEARCH_ATTEMPT_ID = "stage2-demo-1"
python -B scripts\run_experiment.py stage2 --offline-sim
Pop-Location
```

（若登记了 `<DEST>\.venv\Scripts\python.exe`，把上面的 `python` 换成该绝对路径；cwd 必须仍是 `$dest`。所有示例命令只面对 OS 临时目录，不指向真实研究目录或部署面。）

## 执行器契约

```text
cwd = 项目根（唯一根来源：Path.cwd()）
python <root>/scripts/run_experiment.py <pilot|stage1|stage2> --offline-sim
```

- 只允许 `pilot`、`stage1`、`stage2` 三个动作；只允许一个 `--offline-sim` 开关。**缺 `--offline-sim`、多给参数、未知动作、试图传路径/`--cuda` 均拒绝并非零退出（2），不写任何结果。** 不接受 `--root`、`--tag`、`--dtype` 等（dtype/tag 固定默认）。
- 输入固定为 `<cwd>/work/plan-Qwen3-0.6B-Base-explore.json` 与 `<cwd>/data/v1/manifest.json`。程序不读取任意路径，不执行子进程/shell，不打开网络。
- 环境变量 `DSH_RESEARCH_ATTEMPT_ID` **必须非空**；写入本次 `last-<动作>.json` 的 `attemptId`。
- 默认结果根 `<cwd>/results/<model>/<dtype>/<tag>/<split>/` = `<cwd>/results/Qwen3-0.6B-Base/bf16/v1/explore/`。`dtype` 默认 `bf16`、`tag` 默认 `v1`、`split` 来自 plan（`explore`）；若 plan 顶层显式带 `dtype`/`tag`/`split` 安全标识则采用它。
- 计数从不写死为常量：读 plan 的 `counts`/`protocol.suites` 和 manifest 的 `documents`/`protocol.distances` 派生，并双向校验；不一致 exit 4。
- 校验 `plan.data == sha256(manifest 文件)`、`implementation` 每个键对应 `scripts/<key>` 的真实 SHA-256、plan 与 manifest 的 seed/distances/protocol 一致。

## 输出契约（相对结果根）

```text
run.json                      顶层 model, revision, dtype, tag, split, dataset, seed,
                              implementation, protocol, simulated:true, mode:"offline-sim"
consistency.json              {"ok": true, "simulated": true, "schemaVersion":1,
                               "checkedAt":..., "checks":{...}}
last-pilot.json               仅 pilot 成功后
last-stage1.json              仅 stage1 成功后
last-stage2.json              仅 stage2 成功后
<subtask>/by_item/<itemId>.json   正式逐条结果：JSON 数组（每条件一行）；仅此名字被扫描
<subtask>/raw.csv, summary.csv    完整子任务的原始行与汇总
layers/ranking.csv            仅 layers 完成后
recall/paired.csv             recall 也有 paired.csv（按 pair×condition 合并 variant）
select/vs_C.csv               仅 select 完成后
retrieval/paired.csv          仅 retrieval 完成后
```

- 自然类（history、layers、select）每行最少：`doc, condition, n, full_loss, loss, delta, kl`；`n=127`，四指标是有限数（可含负 delta，模拟中确含），`delta = loss - full_loss`；`A` 完整组为 identity（delta=kl=0）。
- 检索类（recall、retrieval）每行最少：`pair, variant, condition, margin, correct, clue_visible`；`variant ∈ {0,1}`，`margin` 有限；`correct ∈ {0,0.5,1}`（margin>0→1，=0 平局→0.5，<0→0）；**`clue_visible` 本模拟器输出 JSON boolean**（宿主读取端可兼容 boolean 或有限数 [0,1]，但本执行器只生成 bool）。额外未知字段可被容忍。
- item 派生：自然类 = manifest 中 split=explore 的文档 ID（`zh-01`…``code-08`，32 个）；检索类 pair = `<英文非虚构文档 ID>-d<distance>`（8 篇 en × 4 距离 = 32 个，如 `en-01-d64`）。pilot 固定 `layers/by_item/zh-01.json`。
- 计数（每条目行数 × 条目数）：history 5×32=160；layers 30×32=960；select 9×32=288；recall 4×32=128；retrieval 18×32=576。**pilot = 1 条目 / 30 行（不写任何 CSV、不写全量汇总）。** stage1 完成 = 96 条目 / 1,248 行（含 pilot 的 30 行）；stage2 完成 = 64 条目 / 864 行；两阶段合计 2,112 行。
- `last-<动作>.json` 字段：`action, attemptId, status:"ok", finishedAt, exitCode:0, itemCount, rowCount`。三个动作的 `itemCount/rowCount` 分别 1/30、96/1248、64/864。**只在全部条目与所需产物都完成后最后原子写该动作的 last；绝不写别的动作的 last。**
- `run.json` 的 `dataset` 等于 plan.`data`；首次成功动作前创建，此后只读校验、不重写。`consistency.json` 首次动作完成时创建；已有且 `ok` 不是 true 则 exit 4 保留原件。
- 所有 JSON/CSV 均原子写：同目录 `.<name>.<random>.tmp` → flush/fsync → `os.replace`。临时文件（以 `.` 开头、以 tmp 结尾、或名称分段含 tmp/part/partial/bak；与宿主扫描规则一致）会被执行器忽略，不计数。正常运行后不会留下这些文件。
- `raw.csv` 列为自然类 `doc,condition,n,full_loss,loss,delta,kl`；检索类 `pair,variant,condition,margin,correct,clue_visible`。`summary.csv` 按条件汇总（自然类含负 delta 计数；检索类含 accuracy/both_correct_rate/...）。`layers/ranking.csv` 对 L01..L28 按平均 delta 排名。`paired.csv` 为 pair×condition 的两 variant 合并（含 accuracy、drop_pp vs A、both_correct、margin、visible）。`vs_C.csv` 为相对 C 的逐篇配对差值。

## 复用、停止与恢复

- **合法正式 item 直接跳过**：`<subtask>/by_item/<expectedId>.json` 若为合法数组且满足条件/字段契约，则不重写（mtime 与哈希保持）。已有汇总 CSV 若字节与按当前合法条目重算的结果不同，则不覆盖并 exit 4。
- **损坏/冲突保留**：非法 JSON、非有限值（解析器拒绝 NaN/Infinity）、错误 n、类型错误、缺/重条件、非预期正式文件、run.json 身份不匹配等 → **exit 4，原文件不动**，不写 last。重跑不会静默修好或覆盖它们。
- `KV_SIM_STOP_AFTER=N`（仅测试，正整数）：按**磁盘上合法 layers item 总数**（含 pilot 的 zh-01 及此前写入）判断；达到 N 立即 **exit 3**，不写 `last-<动作>.json`、不写未完成子任务的 CSV。pilot 与 stage1 生效（写 layers 的动作）；stage2 不适用。恢复前 unset；若启动时磁盘计数已 ≥N 也直接 exit 3。一般测试用 17：pilot 后 stage1 写 16 个新 layer 达到 17；再启动（unset 后）只补 15 个。
- `KV_SIM_DELAY_MS=m`（仅测试，非负整数）：每个**新** item 原子写前 `time.sleep(m/1000)` 秒；跳过/复用条目不 sleep。供存活重连测试（例如在 stop=17 的存活窗口内重新连接并继续观察）。
- 恢复时用新 `DSH_RESEARCH_ATTEMPT_ID` 再执行相同命令；结果文件按条目复用，成功后才更新该动作 last 的 attemptId/finishedAt。同一结果目录只应有一个写入者（宿主保证互斥）；本脚本不加锁。
- 本目录测试生成物都在 OS temp；不要把结果复制进 repo。若要保留供查，用 `selftest.py --keep`（打印 temp 路径）。

## 环境变量与退出码

| 环境变量 | 说明 |
|---|---|
| `DSH_RESEARCH_ATTEMPT_ID` | 必填且非空；当前尝试 ID，写入 last marker |
| `KV_SIM_STOP_AFTER` | 可选测试钩子，正整数 N；达到 N 个合法 layers item 后 exit 3 |
| `KV_SIM_DELAY_MS` | 可选测试钩子，非负整数毫秒；新 item 写前 sleep |

| 退出码 | 含义 |
|---:|---|
| 0 | 成功（含全量合法复用；无新写入） |
| 1 | 未预期内部错误（不写成功 marker） |
| 2 | CLI/环境契约拒绝：缺/重复 `--offline-sim`、未知动作、额外参数、缺 attempt id、非法 KV_SIM_* |
| 3 | `KV_SIM_STOP_AFTER` 模拟中断（不写 last marker、不写半成品汇总） |
| 4 | 完整性/冲突：plan↔manifest 或读取计数不符、实现指纹不符、已有 item 损坏/非预期、run/consistency/汇总冲突 |

## 自测

```powershell
python -B workstation/research-sim/selftest.py
# 需要保留 OS temp 现场： python -B workstation/research-sim/selftest.py --keep
```

自测只写 OS temp（不碰任何真实研究目录）。它创建并清理多个临时项目根，验证：

1. bootstrap（函数 + CLI）的 plan.data、implementation 哈希、32 docs / 32 pairs、suites 与 counts 都正确；
2. 无 `--offline-sim`、额外 `--cuda`、未知动作、缺 attempt id 都 exit 2 且不产生结果；
3. pilot → stage1 → stage2：30 → 960 → 1248 → 2112 行；各子任务 32 条目；raw/summary/ranking/paired/vs_C 齐全；
4. pilot 的 `zh-01` 在 stage1 与各次 rerun 后 mtime/哈希不变；stage1 rerun 不改任何已落盘条目/CSV，只刷新 last 的 attemptId；
5. 新临时项目重放：所有 by_item JSON 与 raw/summary/extra CSV 字节完全相同（数值确定性）；`KV_SIM_DELAY_MS` 确实在写前 sleep；
6. `KV_SIM_STOP_AFTER=17` 后只有 17 个合法 layers item（含 zh-01）、无 `last-stage1.json`、无未完成 CSV、注入的临时文件被忽略且保留；unset 后再启动只新增 15 个 layer item，旧 17 个 mtime/哈希不变，最后补全 32/160/128 并写 last；
7. 损坏既有 `zh-01`（截断 JSON、错误 n=126、NaN 指标）均 exit 4 且原位保留、不写新 item 或 last。 

本机最近一次完整运行：`python -B workstation/research-sim/selftest.py` → exit 0，**SELFTEST OK、248 项 PASS**；checkpoint `30→960→1248→2112`；合法负 delta 行 45 个；最终 retrieval/recall 704 行 correct 分布 `{0:257, 0.5:8, 1:439}`（8 个平局）；停止测试 17→补齐 15；确定性 item digest `63c8296fb05d19a186c77d5f64bce9c077fe4d559d5cd0b1d9e240818616532c`。
