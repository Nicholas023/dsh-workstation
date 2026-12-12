# 工作区约定

本文件是给在本工作区工作的 AI 助手（DSH）的规则，优先级高于助手的通用习惯。

## 项目位置

- 本工作区是 **dsh-workstation / dsh超级Agent工作台** 的源码根目录。
- 它以 DeepSeek Harness `0.2.2-rc.5` 源码为基座，深度裁剪并加入任务驱动的工作系统。
- 参考项目 dsh-superagent 的源码在 `reference/dsh-superagent/`，只作参考，不参与构建。
- 设计文档在 `docs/design/workstation-design.md`；工作系统 bundle 在 `workstation/`。
- **修改 `packages/` 之前，必须先读 `docs/architecture.md` 与 `docs/AGENTS.md`。** 上游那份独立的开发规则文件已随裁剪删除，其仍然有效的规则保留在这两个文件里。

## 仓库边界

本仓库只保留工作台运行与构建需要的表面。下列上游目录已删除，**不要重新引入**：

`.github/`、`website/`、`python/`、`native/`、`benchmarks/`、`snapshots/`、`apps/desktop/`、`apps/desktop-host/`、`apps/plugin-market-generator/`，以及只服务这些目录的文档与脚本。

删除后仍然成立的两条约束：

- 包名 `@deepseek-ai/*` 一律不改，`packages/` 是工作台运行与构建的基座，不删不减。
- `native/system` 原本提供 `@deepseek-ai/node-addon-system`；该源码已删，四个消费方（`sandbox-local`、`session-persistence-jsonl`、`bash-sandbox`、`ssh-helper-runtime`）改为从 npm 消费 `~0.1.2` 同版本发布物。

## 会话开始时：代码索引的用法

DSH 源码有极多小文件，**整仓挂载 codeidx 会超时，这是已知且正常的情况**，不要反复重试或把它当成故障报告。

规则：

1. 定位与理解代码，优先用 `ops_grep` / `ops_inspect_local_file`，范围尽量窄（指定目录或文件）。
2. 需要符号级检索（outline / symbol / call trace）时，只挂载工作系统子目录：
   `D:\DSH-Files-v2\02-DSH开发\dsh-superagent-prototype\.agents\worktrees\dsh-b9047b5a-fc7f\workstation`
   参数 `auto_sync: true`。不要挂载整个仓库根目录：包数量太大，索引会超时。
3. codeidx 失败时不要静默降级；说明失败原因后继续用文本检索推进，不要阻塞在索引上。

## 代码检索的分工

- **定位与理解代码**：用 codeidx，顺序 `search_code` → `get_file_outline` → `read_symbol` → `trace_calls`。
  改一个底层函数前，先用 `trace_calls` 看清它波及哪些上层调用方。
- **查配置、文档、非代码文本**：用 `ops_grep` / `ops_inspect_local_file`。
  codeidx 会跳过 `.md`、`.yml` 等非代码文件，两者是互补关系，不是重复。

## 生产隔离

- 正在运行的部署面（`D:\deepseek_harness` 下的安装目录、`app.asar`、profile 实际加载的产物）**只读**：
  不写入、不构建、不跑会写文件的命令。
- 所有构建、测试、验证只在本工作区（隔离副本）内进行。
- 交付物安装到 `D:\dsh-workstation\`（`app/` 运行时代码、`data/` 运行数据），安装动作需要用户明确授权。
- 派发子代理时，任务书必须写明工作目录；子代理禁止在部署面写入、构建或测试。

## 构建与验证

```sh
pnpm install                       # 首次或依赖变更后
pnpm run build:artifacts           # 全量产物（tsc + tsdown + Web）
pnpm run build:lib:host            # 只重建 Host：tsc 产 lib/types + tsdown 打包
cd workstation && pnpm exec tsdown # 工作系统 bundle
cd workstation && pnpm exec tsc --noEmit -p tsconfig.json
cd workstation && pnpm exec vitest run --config vitest.config.ts
```

`pnpm run test` 不再有 native addon 的前置构建步骤；`@deepseek-ai/node-addon-system` 从 npm 安装。

改完任何代码，至少跑对应范围的类型检查和测试；不要用“跑不起来再修”的方式交付。

## 版本管理

- 本仓库是**独立的 dsh-workstation 仓库**，远端为 `https://github.com/Nicholas023/dsh-workstation`（分支 `main`）。
- 当前目录是该仓库的 git worktree；主检出在同一仓库的其他路径，分支不同但共享对象库。
- 改动前先确认工作区状态，避免把无关修改混进同一个提交；提交只推 `origin`，不推任何其它远端。
- 本仓库是单机自用的 fork，不主动提议与上游 DSH 比对或合并；需要跟进上游时由用户明确要求。

## 工作系统约定

- 任务书是任务的唯一权威输入；没有通过八股校验的任务书，不得派发。
- 任务状态只能由合法动作推进，不允许拖拽或手工跳转状态。
- 执行会话只在任务自己的 git worktree 内工作；验收通过前不得合并。
- 验收会话只读，只审 diff，必须给出证据；缺证据即驳回。
- 任何校验失败都要返回结构化错误并停止，不允许“先跑起来再说”的绕过。
