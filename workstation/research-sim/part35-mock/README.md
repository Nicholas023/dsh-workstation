# Part 3.5 mock runner（AC-10 崩溃恢复夹具）

纯 Python 标准库，不导入 torch、不访问 GPU、不运行真实的 `part35_run.py --cuda`。

- `part35_run.py`：固定 mock runner，被 service 以 `python scripts/part35_run.py test --cuda` 启动。
  逐条原子写 `by_item/*.json`（tmp + rename）并逐条更新 `completed.json`；
  全量运行时补写 `consistency.json`、`natural.csv/random.csv/retrieval.csv`、`analysis.json`。
  环境开关：`KV_SIM_DELAY_MS`（启动前睡眠，存活窗口）、`KV_SIM_STOP_AFTER`（写 N 条后非零退出，默认 3）、
  `KV_SIM_NATURAL_ONLY=1`（只写 natural 子任务）、`KV_SIM_EXIT_CODE`（停止码覆盖）。
- `make_fixture.py`：把迁移资产的最小只读子集复制到临时 managedDir，替换 `scripts/part35_run.py` 为 mock runner，
  同步改写 `plan.scripts["part35_run.py"]` 与 `frozen.plan_sha256`，生成 `mock/config.json` 与 `mock/templates/`，
  stdout 输出一行 JSON 摘要（路径 + 指纹 + identity）。

用法：`python make_fixture.py --assets <assets> --dest <temp managedDir>`
（Node 侧调用时设 `PYTHONIOENCODING=utf-8`，否则 Windows 控制台会把中文路径编码坏）。
