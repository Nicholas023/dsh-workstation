# Part 3.5 CPU 校验/分析入口只读调研（证据附录）

> 任务 ID：`p35-cpu-scout` · 2026-12-17 · 只读调研
> 源目录（只读）：`D:\基于注意力层敏感度的自适应 KV Cache 分级存储与按需检索研究`
> 工作根：`D:\DSH-Files-v2\02-DSH开发\dsh-superagent-prototype\.agents\worktrees\dsh-b9047b5a-fc7f`
> 独占写范围：本文件 `workstation/docs/research-part35-cpu-evidence.md`
>
> 定位：只读证据附录。本文件不改任何研究文件；未运行 `--cuda` 路径；未联网、未加载权重、未初始化 CUDA、未占用 GPU。

## 0. 结论摘要（给 lead）

1. 三个「工作台 CPU 复核」固定入口都能在本机 CPU 上无 GPU 跑通：
   - `scripts/part35_fit.py`：exit 0，约 10.5 s，默认**不写文件**。
   - `scripts/part35_plan.py`、`scripts/part35_run.py`（默认 action=plan）：exit 0，约 7–8 s；因 plan 已存在只校验相等、不写。
   - `scripts/run_part35_analysis.py`：exit 0，约 10.5 s，**会重写 4 个文件**（`test/analysis.json`、`test/natural.csv`、`test/random.csv`、`test/retrieval.csv`）。
2. **关键风险：`run_part35_analysis.py` 与 `test_part35_cpu.py` 会就地写文件。**
   - `run_part35_analysis.py` 在 `results/Qwen3-0.6B-Base/bf16/part3.5-v1/test/` 下重写 `analysis.json` 和 3 个 csv（原子替换）。
   - `test_part35_cpu.py` 在 `results/part35c-v1-cpu/` 下重写 `checks.json`。
   - 因此**不得在源目录直接跑**；必须在迁移副本（或 Workstation 管理的副本）里跑。即使内容字节相同，原地原子替换也会改 mtime，违反「源目录只读」。
3. 在 OS 临时副本上实跑 `run_part35_analysis.py` **完整复现**源结果：exit 0；`analysis.json` 与源**逐字节相同**（sha256 `63f06ed8…`），`primary` / `comparisons` / `table_sha256` 一致，3 个 csv 的 sha 也与源一致。
4. `test_part35_cpu.py` 需要 torch+transformers。本机首次尝试 60 s 内未跑完，已按约定中止并记录（见 §5）。源码在 `import torch` 前设置 `CUDA_VISIBLE_DEVICES=-1`，并两处断言 `not torch.cuda.is_available()` / `not torch.cuda.is_initialized()`，可确认 CPU-only；但超过 60 s 预算，本轮未完成验收。
5. **最少输入集比「方案+校准+结果」更大**：`run_part35_analysis.py` 还隐含需要 `models/model_manifest.json`、两套 `tokenizer.json`、`results/.../stage2-v1/explore/`（Part 3 legacy 归档）。缺任一会运行时报 FileNotFoundError（见 §6.1）。

## 1. ROOT 如何确定（可迁移性关键）

`scripts/protocol.py:8`：

```python
ROOT = Path(__file__).resolve().parents[1]
```

即 **ROOT = `scripts/` 的父目录**（脚本相对，不是 cwd）。所有模块都从 `protocol.ROOT` 派生路径（如 `part35_data.NEW = ROOT/"data/part35b-v1"`、`part35_records.BASE = ROOT/"results"/MODEL/"bf16/part3.5-v1"`）。所以只要把最小目录树按原相对结构复制到任意目录，整套脚本就在副本里自洽运行，**不会碰源目录**。

`protocol.cpu_env()` 默认 `mask_cuda=True`：设置 `CUDA_VISIBLE_DEVICES=-1`、`OMP_NUM_THREADS=MKL_NUM_THREADS=OPENBLAS_NUM_THREADS=1`、`HF_HUB_OFFLINE=1`、`TRANSFORMERS_OFFLINE=1`、`TOKENIZERS_PARALLELISM=false`、`HF_HOME=ROOT/work/hf`。

## 2. 入口表（固定命令 / 是否写 / GPU / torch / 实测耗时）

耗时为本机本会话在 OS 临时副本上实测（含 numpy/tokenizers 导入，单次波动约 ±1–2 s）。命令的 cwd = 项目（副本）根。

| 入口 | 固定命令 | 是否写文件（写哪些） | GPU? | torch? | 实测耗时 | 备注 |
|---|---|---|---|---|---|---|
| `scripts/part35_plan.py` | `.venv\Scripts\python.exe -B scripts\part35_plan.py` | 仅当 `results/part35c-v1-cpu/plan.json` 不存在时写；已存在则要求内容相等 | 否 | 否（numpy） | 7.4 s | 打印 plan sha + `32 calibration / 32 test / 32 pairs` |
| `scripts/part35_fit.py` | `.venv\Scripts\python.exe -B scripts\part35_fit.py`（可选 `--freeze`） | 默认**不写**；`--freeze` 时 `freeze_once(calibration/frozen.json)`，已存在则只校验相等 | 否 | 否（numpy） | 10.5 s | 打印 s35/s26/s17/s08 + M0/M1/M2 + frozen sha |
| `scripts/run_part35_analysis.py` | `.venv\Scripts\python.exe -B scripts\run_part35_analysis.py` | **写 4 个**：`test/analysis.json`、`test/natural.csv`、`test/random.csv`、`test/retrieval.csv` | 否 | 否（numpy） | 10.5 s | 必须用这个包装器，见 §4 |
| `scripts/part35_analyze.py` | **不要直接跑** | — | 否 | 否 | — | 直接跑会在解包处失败（`part35_data.load` 只返回 2 元组，main 期望 3 元组） |
| `scripts/part35_run.py`（默认 plan） | `.venv\Scripts\python.exe -B scripts\part35_run.py` | 仅当 plan 缺失时写 `results/part35c-v1-cpu/plan.json`；已存在则校验 | 否 | 否 | 8.3 s | 打印 `CPU plan <sha> {...}` |
| `scripts/part35_run.py test --cuda` | `.venv\Scripts\python.exe scripts\part35_run.py test --cuda` | 写 `results/Qwen3-0.6B-Base/bf16/part3.5-v1/test/`（见 §3） | **是** | **是** | 未执行（禁止） | 固定参数，仅授权后调用 |
| `scripts/part35_data.py`（默认） | `.venv\Scripts\python.exe -B scripts\part35_data.py` | 默认不写；`--build` 会写 `data/part35b-v1/` 且要求目录不存在（已存在会失败） | 否 | 否（tokenizers） | 5.5 s | 打印 `Part3.5 materials 32 32 manifest 3d2f153f…` |
| `scripts/test_part35_cpu.py` | `.venv\Scripts\python.exe -B scripts\test_part35_cpu.py` | **写** `results/part35c-v1-cpu/checks.json` | 否（源码强制 mask） | **是**（torch+transformers） | **>60 s，已中止** | 见 §5 |
| `scripts/part35_records.py` / `part35_policy.py` | 无 CLI（库） | 无 | 否 | 否（numpy） | — | 被上面入口导入 |
| `scripts/part35_engine.py` | 无 CLI（库） | 无 | 是（仅被 GPU 路径用） | **是**（顶层 `import torch`） | — | 只在 `part35_run.py … --cuda` 里被调用 |

## 3. `part35_run.py test --cuda` 的固定参数与输出目录

- 固定命令：`.venv\Scripts\python.exe scripts\part35_run.py test --cuda`
  - argparse：位置参数 `action ∈ {plan,pilot,calibrate,test}`（默认 `plan`）+ 布尔 `--cuda`。没有其它可选参数。
  - `action != "plan"` 且无 `--cuda` → `parser.error("No inference started without --cuda")`（exit 2）。
  - 迁移登记的动作名是 `test`（对应 `ResearchPart35ActionName = 'test'`）。
- 执行前守卫（都在 `run()` 内）：`torch.cuda.is_available()` 且 `torch.cuda.is_bf16_supported(including_emulation=False)`；显存 `free >= weight.size + (2*H+N-1)*112*1024 + 720*2**20`；`models/Qwen3-0.6B-Base/model.safetensors` 的 sha 校验；与 Part 3 的环境字段（revision / weights_sha256 / software / dtype / attention / python）一致。
- 若 `test/completed.json` 已存在 → `verify_run("test", batch)` 并打印 `Already verified test` 后直接 return（不重写）。
- **输出目录（stage=`test`）**：`ROOT/results/Qwen3-0.6B-Base/bf16/part3.5-v1/test/`
  - `part35_run.py` 会写：`run.json`、`device.json`（`freeze_once`）、`consistency.json`、`by_item/p35-*.json`（32 篇自然文本）、`retrieval/by_item/p35-en-*.json`（32 对）、`last-test.json`、`completed.json`（64 个逐项文件哈希）。
  - 同目录的 `analysis.json`、`natural.csv`、`random.csv`、`retrieval.csv` 由 `run_part35_analysis.py` 生成，不是 `part35_run.py` 生成。
- `calibrate` / `pilot` 对应 `.../part3.5-v1/calibration/`（同样写 run.json/device.json/consistency.json/by_item/*/last-*.json/completed.json）。本轮均未执行。
- 我们**没有执行**该路径（任务与用户约束禁止 GPU；本机 `torch.cuda.is_available()` 默认为 True，必须靠 `--cuda` 才进入该分支）。

## 4. `run_part35_analysis.py` 写什么 & 是否依赖 `part35_plan.inputs()`

- 写文件（实测确认，`test/` 下只有这 4 个文件 mtime 更新）：
  1. `test/natural.csv`（`analyze.table()` 原子写，UTF-8-BOM）
  2. `test/random.csv`
  3. `test/retrieval.csv`
  4. `test/analysis.json`（`dump()`，并追加 `analysis_entry` 字段）
- **依赖 `part35_plan.inputs()`**：文件开头 `from part35_plan import inputs`，`main()` 里 `part35_analyze.load = inputs` 再 `part35_analyze.main()`。
  - 原因：冻结的 `part35_analyze.py` 导入 `part35_data.load`（只返回 `(docs, pairs)` 2 元组），但 `main()` 需要 `(calibration, testdocs, pairs)` 3 元组。`part35_plan.inputs()` 用 `protocol.load_data()` 取 `data/v1` 的 32 篇 explore 作 calibration，再拼 `part35_data.load()`，返回 3 元组。
  - 因此 `part35_analyze.py` **不能**独立跑，必须走 `run_part35_analysis.py`。
  - `analysis_entry.sha256` 写入的是 `run_part35_analysis.py` 自身 sha（`0bb3d96e…`），不是 `part35_analyze.py`。
- 读但不写（会校验）：`results/part35c-v1-cpu/plan.json`（`build_plan(data)` 相等）、`part3-v1/test/run.json`、`part3-v1/calibration/frozen.json` + `by_item`、`part3.5-v1/calibration/{frozen.json,completed.json,run.json,consistency.json}`、`part3.5-v1/test/{completed.json,run.json}` 及 64 个 `by_item`、`data/{v1,part3-v1,part35b-v1}`、两套 tokenizer、`models/model_manifest.json`、`results/.../stage2-v1/explore/{audit.json,select/by_item}`（legacy 归档）。
- 幂等：重复跑结果字节相同（同 sha）。

## 5. `test_part35_cpu.py` 的 CUDA 守卫与写文件

- **设置 `CUDA_VISIBLE_DEVICES=-1`**：是。`test_part35_cpu.py:3` 在 `import torch` 之前 `os.environ["CUDA_VISIBLE_DEVICES"]="-1"`。
- **检查 CUDA 未初始化**：是。第 16 行 `require(not torch.cuda.is_initialized() and not torch.cuda.is_available(),"CUDA on")`；第 46、63 行再次 `require(not torch.cuda.is_initialized(),"CUDA initialized")`。
- 写文件：`results/part35c-v1-cpu/checks.json`，内容 `{status:"PASS", cuda_initialized:false, plan:<build_plan(...)>, tests:[…8 项…]}`（`dump(PLAN_PATH.parent/"checks.json", …)`）。
- 依赖：torch、transformers（经 `check_pipeline.tiny()` 构造 28 层 hidden=16 的随机 Qwen3，**不加载真实权重**），以及 `data/v1`、`data/part3-v1`、`data/part35b-v1`、tokenizers。
- 实跑：在副本上以 `CUDA_VISIBLE_DEVICES=-1`、`PYTHONDONTWRITEBYTECODE=1` 启动，**60 s 内未结束**，按任务约定中止（kill）。中止时副本的 `checks.json` mtime 未变 → 未走到写入那一步；未获得 exit code。
- 说明：源码静态上确实是 CPU-only；超时原因推测为 torch/transformers 首次导入 + tiny 模型多次前向，本轮不强行重跑。
- 既有源产物供对照：`results/part35c-v1-cpu/checks.json` sha256 = `f54ca529d5b6b4c8287db8c5dedcb52f9564ba91040e99ec4ab6772a23422e7b`。

## 6. 在 OS 临时副本上的实跑复现

### 6.1 副本最小输入集（保留相对结构）

```
<tmp>/
  scripts/*.py                                   # 约 40 个 .py（不含 __pycache__）
  data/v1/                                       # 校准数据（data/v1）
  data/part3-v1/
  data/part35b-v1/                               # 正式测试集
  models/model_manifest.json
  models/Qwen3-0.6B-Base/tokenizer.json
  models/Qwen3-1.7B-Base/tokenizer.json
  results/part35c-v1-cpu/{plan.json,checks.json}
  results/part3-v1-cpu/plan.json
  results/Qwen3-0.6B-Base/bf16/part3-v1/{calibration/, test/run.json}
  results/Qwen3-0.6B-Base/bf16/part3.5-v1/{calibration/, test/}
  results/Qwen3-0.6B-Base/bf16/stage2-v1/explore/  # Part 3 legacy 归档（audit.json + select/by_item/*）
  Part3.5实验方案-20261217.md
```

规模：215 文件 / 24,956,376 字节（约 23.8 MiB）。未复制模型权重（1.19 GiB）、未复制 `.venv` / `.runtime` / `__pycache__`。

踩坑记录（均为只读阶段失败，未产生任何写入）：
- 缺 `models/model_manifest.json` → `part35_run.metadata()` FileNotFoundError（`part35_fit.fit → verify_run` 会调用 metadata）。
- 缺 `results/.../stage2-v1/explore/` → `part3_records.archive()` FileNotFoundError（`part35_records.collect → part3_records.collect` 对 calibration 走 legacy 归档）。

### 6.2 环境与命令

```powershell
cd <tmp>
$env:CUDA_VISIBLE_DEVICES = '-1'
$env:PYTHONDONTWRITEBYTECODE = '1'
$env:PYTHONIOENCODING = 'utf-8'
& '<源目录>\.venv\Scripts\python.exe' scripts\run_part35_analysis.py
```

- 解释器：源 `.venv` 的 python（**只读使用**，未安装、未联网）：Python 3.12.14，numpy 2.3.5，tokenizers 0.22.2，torch 2.11.0+cu130（分析路径未 import torch）。
- `run_part35_analysis.py` 内部 `part35_analyze.main()` → `cpu_env()` 会再次强制 `CUDA_VISIBLE_DEVICES=-1`。

### 6.3 结果

- exit code = **0**；耗时约 **10.5 s**（含导入）。
- stdout（关键）：

```json
{
  "claim": "S35 beats Rmean and S26 beats S35",
  "passed": true,
  "verdict": "joint directional support",
  "comparisons": { … 6 个比较 … }
}
```

- 复现对比（运行后副本 vs 源）：

| 文件 | 源 sha256 | 副本运行后 sha256 | 一致 |
|---|---|---|---|
| `test/analysis.json` | `63f06ed8dd4ac9b8035a9be66c379cda49cd1eb848f7c577162f98233fc15f3b` | `63f06ed8…`（相同） | 是 |
| `test/natural.csv` | `e0c9b44241d8ba48c7bde4707b0c5e45c52c41d3ffd03d974f08d3dc2f13de6c` | `e0c9b442…`（相同） | 是 |
| `test/random.csv` | `4eba1484bdec852ac411e4847e7c1d607841851864d447ab9099a76e493e2ea9` | `4eba1484…`（相同） | 是 |
| `test/retrieval.csv` | `566f40def02e3ddcf212e75034e8e006f2588c59a26bb340af7a8a0dd249b91c` | `566f40de…`（相同） | 是 |
| `test/completed.json` | `66dcd6fd7967b47a746eb23a677e57777b2b0dcee3ef68ade55d9b4855aa1b44` | 未改 | 是 |
| `test/run.json` | `b08f768736c1ab4addc247de3e7a95b4785c8de5fc55a2a4baa64bbf9df86cb5` | 未改 | 是 |

→ **逐字节复现**：`primary`、`comparisons`、`table_sha256` 与源一致。

- 其它只读入口在同一副本上的实测（都 exit 0、都不写结果文件）：
  - `part35_fit.py`：10.5 s；`frozen.json` sha 保持 `ae1ef194…`；打印 s35/s26/s17/s08 与 M0/M1/M2。
  - `part35_run.py`（plan）：8.3 s；`CPU plan 2bd5edc2… {'calibration_rows': 5504, 'test_natural_rows': 512, 'retrieval_variant_rows': 512}`。
  - `part35_plan.py`：7.4 s；`…plan.json 2bd5edc2… 32 calibration / 32 test / 32 pairs`。
  - `part35_data.py`：5.5 s；`Part3.5 materials 32 32 manifest 3d2f153f…`。
  - 运行后除我们自己写的 stdout 捕获文件外，副本中无结果文件 mtime 变化（说明默认路径不写）。
- `test_part35_cpu.py`：>60 s 中止（见 §5），未写入 `checks.json`。
- 清理：临时副本（`%TEMP%\p35-cpu-scout-*`）已删除；源目录未写入（运行前后源 `analysis.json` sha 保持 `63f06ed8…`，源 `scripts/__pycache__` 为既有目录、未新增）。

## 7. 关键锚点（源目录只读复算）

| 项 | 值 |
|---|---|
| 冻结方案 `results/part35c-v1-cpu/plan.json` | `2bd5edc29ff9570ddd2a1b24445d7f9c7934b05ae50d76007d595590c7a6a42e` |
| 校准冻结 `part3.5-v1/calibration/frozen.json` | `ae1ef194d41437f1e15af411f69483e3009aa022e339cbe2fdc75d109e671300` |
| `part35c-v1-cpu/checks.json` | `f54ca529d5b6b4c8287db8c5dedcb52f9564ba91040e99ec4ab6772a23422e7b` |
| 测试完整性 `part3.5-v1/test/completed.json` | `66dcd6fd7967b47a746eb23a677e57777b2b0dcee3ef68ade55d9b4855aa1b44` |
| `part3.5-v1/test/analysis.json` | `63f06ed8dd4ac9b8035a9be66c379cda49cd1eb848f7c577162f98233fc15f3b` |
| `part3.5-v1/test/run.json` | `b08f768736c1ab4addc247de3e7a95b4785c8de5fc55a2a4baa64bbf9df86cb5` |
| `part3-v1-cpu/plan.json` | `74163a839567d7d5109ef254fd92d7d1de52420f6760994c079dc112be66262d` |
| `data/part35b-v1/manifest.json` | `3d2f153fa7dc290b03c0f1bd98350a87022170bf54026ace4c2e42b1f9eb6c6f` |
| `data/part3-v1/manifest.json` | `1a88add64c64e023e80a53de25d947e6fc394e3048cac7623b747fa0248130a6` |
| `data/v1/manifest.json` | `50ecf376d1b06526fbbdf0b20881e7e193f0d29d49c69801ffe5fb4e55c587cc` |
| `analysis.json.primary` | `{claim: "S35 beats Rmean and S26 beats S35", passed: true, verdict: "joint directional support"}` |
| `S35_minus_Rmean` | mean −0.004424645206120955，95% [−0.008459192150690324, −0.0007787995568410444] |
| `S26_minus_S35` | mean −0.005156582734716204，95% [−0.009835790977703292, −0.0011115019715677256] |
| `D26_minus_S26` | mean +0.005072394693930275，95% [+0.0017129851607824863, +0.008410927395182247] |
| `table_sha256.natural.csv` | `e0c9b44241d8ba48c7bde4707b0c5e45c52c41d3ffd03d974f08d3dc2f13de6c` |
| `table_sha256.random.csv` | `4eba1484bdec852ac411e4847e7c1d607841851864d447ab9099a76e493e2ea9` |
| `table_sha256.retrieval.csv` | `566f40def02e3ddcf212e75034e8e006f2588c59a26bb340af7a8a0dd249b91c` |
| `analysis_entry.sha256`（= `run_part35_analysis.py`） | `0bb3d96efa7ce22323865db09e824380b96af3b2c2e77b40f60704929099b63c` |

脚本 sha256（源只读复算，供白名单/指纹对照）：

| 脚本 | sha256 |
|---|---|
| `protocol.py` | `fa6d49fe9662897b6efe7d22547c3b83e798bbbb17151aaa9b3ec68ace450b26` |
| `part35_plan.py` | `88ba79eb70455366d540646e73d54b7262310f2c69d83a43879bb1080956ef4d` |
| `part35_fit.py` | `f140492207e143bcc04cfcad29df4963e65f3011859359357d5b40d4ef4ae7e1` |
| `part35_analyze.py` | `db6ee3dcd6f077634ab7f61c7d6877175edf32b02ab1234a1ea155e6f902da42` |
| `run_part35_analysis.py` | `0bb3d96efa7ce22323865db09e824380b96af3b2c2e77b40f60704929099b63c` |
| `part35_run.py` | `0ebc53090e3389f847d3e8353f6254cb830ac94e8c42cbb6d4506971d1c1f235` |
| `test_part35_cpu.py` | `d4750700d1d16e17bb45be80d3a746b614b23b442dd03d568d43a046e17685b6` |
| `part35_data.py` | `0abc1c6a145f115cdc7e74ea7fa016476f9af06523bb63d64f474d69592c5f20` |
| `part35_records.py` | `94a151c87666067c808508ad0eee1823c3f72fb7201fecf68d13641edcad29da` |
| `part35_policy.py` | `616c2ba20ade0b950142954932ff1a2d7fa91d3b93acec457735ea3b6b77dcc9` |
| `part35_engine.py` | `def3f8485056a6e3c503bedaa992be120be5a5bcbc60cd7d979f9b59587eefc4` |

## 8. 注意事项 / 风险

1. **不要在源目录运行 `run_part35_analysis.py` / `test_part35_cpu.py`**：会就地重写源文件（原子 replace，内容虽同但 mtime 变，违反「源目录只读」）。统一在迁移副本 / Workstation 管理副本里跑。
2. **`run_part35_analysis.py` 必须用包装器**，不要直接跑 `part35_analyze.py`（loader 2/3 元组不匹配）。
3. **最小输入集要齐**（§6.1），特别是 `models/model_manifest.json` 与 `results/.../stage2-v1/explore/`（legacy 归档），最容易漏。
4. `part35_plan.py` / `part35_fit.py` / `part35_run.py plan` 在 plan/frozen 已存在时只校验不写；一旦缺失会写（`freeze_once`）。若工作台要求严格只读，需保证副本里这些文件存在且内容正确。
5. `test_part35_cpu.py` 在本机 >60 s，本轮未完成；工作台若把它设为验收项，需放宽超时或先测耗时。
6. 这些脚本依赖 `models/.../tokenizer.json`、`data/*`、`results/*` 的**相对结构**（ROOT=脚本父目录），不要只拷 `scripts/`。
7. 复现建议 `PYTHONDONTWRITEBYTECODE=1`（否则会在副本 `scripts/__pycache__` 写字节码）；不影响源。
8. 用 `CUDA_VISIBLE_DEVICES=-1` 跑所有 CPU 入口；`part35_analyze.main()` 与 `protocol.cpu_env()` 自己也会设。
9. `part35_run.py test --cuda` 的 `--cuda` 是唯一开关；没有它不会启动推理（parser.error 退出）。自动化不要拼接额外参数（argparse 只接受位置 action 与 `--cuda`）。
10. 迁移副本目录不要用 junction/symlink 指回源目录。

## 9. 工作台 CPU 复核应如何调用（建议）

- 复核对象：**Workstation 管理的迁移副本**（`managedDir`），不是源目录；调用前对目标目录做哈希快照，跑完对比「只允许 §4 的 4 个派生文件变化」。
- 固定命令白名单（cwd=副本根，解释器=登记的解释器绝对路径，env 注入 `CUDA_VISIBLE_DEVICES=-1`、`PYTHONDONTWRITEBYTECODE=1`）：
  1. `part35_plan.py`（只读校验 plan 相等）
  2. `part35_fit.py`（只读校验 frozen 相等）
  3. `run_part35_analysis.py`（派生汇总；写 4 个文件）
  4. 可选 `test_part35_cpu.py`（写 checks.json；需放宽超时）
  5. 可选 `part35_run.py`（action=plan，只读校验）
- 建议顺序：`part35_plan.py` → `part35_fit.py` → `run_part35_analysis.py`；每步后校验 §7 关键 sha。
- 判定：`analysis.json.primary.passed == true` 且 `comparisons` 与 §7 一致；若启用 `test_part35_cpu.py`，则 `checks.json.status == "PASS"` 且 `cuda_initialized == false`。
- 写后校验：比对 `analysis.json` / `natural.csv` / `random.csv` / `retrieval.csv` 的 sha；确认 `completed.json`、`run.json`、`frozen.json`、`plan.json` 未被改动。
- 并发：同一结果目录加互斥锁（避免两个分析进程同时原子替换）。
- 若只做「纯只读校验」不允许写派生文件：跳过 `run_part35_analysis.py`，改为「现有 `analysis.json` 哈希与字段比对 + `part35_fit.py` + `part35_plan.py`」。

## 10. 需 lead 接线 / 确认事项

1. `research-part35-ac-matrix.md` AC-07 建议「按手册在源目录跑 test_part35_cpu / fit / run_part35_analysis」——与「源目录只读」冲突；建议改为「在迁移副本 / 管理副本跑」。
2. 迁移副本必须包含 §6.1 的最小输入集（含 `models/model_manifest.json` 与 `stage2-v1/explore` legacy 归档）；导入器/manifest 生成时请把这两类纳入「必要输入」。
3. `test_part35_cpu.py` 超时：本机 >60 s，请决定验收超时或是否纳入 CPU 复核。
4. 解释器：登记源 `.venv\Scripts\python.exe` 绝对路径（只读使用）；若要工作台自建环境，需 `requirements.txt`（本轮未安装、未联网）。
5. 复核后允许变化的派生文件清单固定为 4 个（§4）；其余一律应不变，可作为异常判据。
