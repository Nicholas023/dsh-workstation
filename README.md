# dsh-workstation · dsh 超级 Agent 工作台

基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的任务驱动 AI 工作台：用「任务书 → 执行 → 验收」三个受管会话来干一件活，而不是在一个会话里把所有事混着干完。

本仓库是 `Nicholas023/dsh-workstation`，一个单机自用的 fork：以 DeepSeek Harness `0.2.2-rc.5` 的源码为基座（上游 MIT；本仓库原创部分 AGPL-3.0），裁掉与工作台无关的上游表面（文档站、Python SDK、Electron 桌面端、性能基准、发布流程等），保留运行与构建必需的 `packages/`、`vendor/`、`apps/cli`、`apps/web`，并在其上加入 `workstation/` 工作系统。

---

## 它解决什么问题

DSH 原生是「一个会话 + 一堆工具」。一条长任务里，规划、动手、验收全都挤在同一个上下文里，结果是：计划被工具输出冲掉，动手改到一半没人审，验收意见又变成第三轮返工。

工作台把这三件事拆成三个**普通的 DSH 会话**（所以它们照样持久化、照样能选模型和权限预设、重启后按固定 id 恢复），再用一套任务账本把它们串起来：

| 角色 | 会话 id | 干什么 | 关键约束 |
| --- | --- | --- | --- |
| 主会话 | `dsh-workstation-main` | 和用户对话、写任务书、派发、收结论 | 不挂任何官方工具，只允许 7 个工作台工具 |
| 执行会话 | `dsh-workstation-worker-<task>` | 在任务自己的 git worktree 里干活 | 前台命令 5 秒转后台，避免会话被长命令卡死 |
| 验收会话 | `dsh-workstation-reviewer-<task>` | 只读审 diff，跑构建和测试，给证据 | 文件写入/编辑关闭，超时 10 分钟 |

几个核心机制：

- **任务书是唯一权威输入。** 没通过八股校验（字段完整、可执行、有验收标准）的任务书不允许派发；任务状态只能由合法动作推进，不允许拖拽或手工跳转。
- **git worktree 隔离。** 每张任务在自己的 worktree 里开工，验收通过前不合并回主干。
- **账本看板。** Host 侧一张 sqlite 账本 + `tasks/` + `worktrees/`，Client 侧一个八列状态机看板：任务卡片、详情、证据、阻塞原因都能点开看。
- **独立 UI。** 看板、任务详情、设置页都在 `workstation/` 里自带，作为 bundle 的 client 程序挂进 DSH 的 Web 界面，不依赖上游的桌面端。
- **桌面快捷方式。** `workstation/scripts/install.ps1` 会在 `D:\dsh-workstation\` 下装好运行时、生成 `start.ps1` / `launch.ps1` / `stop.ps1`，并画图标、建桌面与开始菜单快捷方式。双击即开一个无浏览器边框的工作台窗口。

---

## 安装与启动

前置条件：Windows + Node.js ≥ 24.9，已经有一份可用的 DSH 运行时。

```powershell
# 1. 安装依赖并构建（在源码根目录）
pnpm install
pnpm run build:lib:host          # Host 编译 + 打包（tsc + tsdown）
pnpm run build:web               # Web 前端产物

# 2. 安装工作台到 D:\dsh-workstation
cd workstation
pwsh -File scripts/install.ps1 -AppDir 'D:\dsh-workstation\app' -DataDir 'D:\dsh-workstation\data'
```

安装后的布局：

```
D:\dsh-workstation\
  app\                     运行时代码
    runtime\               pnpm deploy 的闭包：node_modules\@deepseek-ai\dsh
    workstation\           工作台 bundle：lib/、cordis.patch.yml、ui\dist
    start.ps1              命令行启动器（node <runtime bin> --profile workstation）
    launch.ps1             桌面启动器：没起就起，起来了就开窗口
    stop.ps1               按 server.pid 停掉服务及其子进程
    icon.ico               快捷方式图标
  data\                    DSH_HOME
    profiles\workstation\  私有 profile：package.json、cordis.patch.yml、node_modules\
    workstation\           bundle 的 dataDir：账本 sqlite、tasks\、worktrees\
```

日常使用：

- **打开**：双击桌面或开始菜单的 dsh-workstation 快捷方式（等价于 `powershell -WindowStyle Hidden -File D:\dsh-workstation\app\launch.ps1`）。
- **关闭**：运行 `D:\dsh-workstation\app\stop.ps1`。它按 `server.pid` 终止整棵进程树，并核对命令行仍是安装位置的 CLI 入口，避免 PID 复用误杀。
- 服务日志在 `D:\dsh-workstation\app\server.out.log`，起不来先看这里。

---

## 开发

```sh
pnpm install                     # 依赖安装（workspace 协议）
pnpm run build:lib:host          # Host：tsc 产 lib/types + tsdown 打包
pnpm run build:lib:client        # Client：tsc 项目图 + tsdown 打客户端 bundle
pnpm run build:web               # apps/web 的 Vite 产物
pnpm run build:artifacts         # 上面三件事的依赖图编排（tsc + tsdown + Web）
pnpm run typecheck               # 全仓类型检查
pnpm run test                    # 单元测试（vitest）
pnpm run lint                    # oxlint
```

单独开发工作系统：

```sh
cd workstation
pnpm exec tsdown                              # 打包 lib/
pnpm exec tsc --noEmit -p tsconfig.json       # 类型检查
pnpm exec vitest run --config vitest.config.ts # 单元测试
```

从源码直接跑一次（需要 `DEEPSEEK_API_KEY`）：

```sh
pnpm dsh --profile workstation "把 README 的错误链接修一下"
pnpm dsh web                      # 起 Web 界面，默认 http://127.0.0.1:3080
```

---

## 目录结构

```
packages/       DSH 的插件包（@deepseek-ai/dsh-*），工作台运行与构建的基座，全部保留
vendor/         源码 vendor 进来的 Cordis 框架（@deepseek-ai/cordis 等）
apps/cli/       dsh CLI：profile 启动、插件管理、配置检查，产出 dsh bin
apps/web/       Web 界面：Vite 构建的客户端壳，由 dsh web 提供
workstation/    工作系统 bundle：Host 程序、看板前端、三个 agent 预设、安装脚本
docs/design/    设计文档（workstation-design.md）
docs/           架构说明与写文档的规则（architecture.md、AGENTS.md）
scripts/        构建、校验、代码生成的脚本
patches/        pnpm patchedDependencies 的补丁
reference/      参考项目源码，只作阅读，不参与构建
```

---

## 与上游 DSH 的关系

- 本仓库 fork 自 **DeepSeek Harness `0.2.2-rc.5`**：上游基座是 MIT 许可，本仓库原创部分以 AGPL-3.0 发布（见[许可](#许可)）。
- 上游代码的版权与许可声明保留在 [`LICENSES/MIT-DeepSeek-Harness.txt`](LICENSES/MIT-DeepSeek-Harness.txt)、[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 中；`vendor/` 下每个目录都保留自己的上游 `LICENSE`。
- 已裁掉的上游表面：`.github/`、`website/`、`python/`、`native/`、`benchmarks/`、`snapshots/`、`apps/desktop/`、`apps/desktop-host/`、`apps/plugin-market-generator/`，以及只服务这些目录的文档与脚本。
- 原本由 `native/system` 提供的 `@deepseek-ai/node-addon-system` 改为从 npm 消费同版本发布物；包名 `@deepseek-ai/*` 一律不改，以免打断 workspace 依赖与构建。
- 本仓库**不跟进上游**，不做合并比对。需要跟随时由仓库所有者明确发起。

---

## 许可

本仓库采用 **AGPL-3.0 + 商业许可** 的双授权模式：

| 范围 | 许可 |
| --- | --- |
| 本仓库原创部分（`workstation/`、`docs/`、`scripts/` 等） | **AGPL-3.0-only**，全文见 [`LICENSE`](LICENSE) |
| 上游 DeepSeek Harness 代码（`packages/`、`apps/cli`、`apps/web`） | **MIT**，全文见 [`LICENSES/MIT-DeepSeek-Harness.txt`](LICENSES/MIT-DeepSeek-Harness.txt) |

**不是禁止商用。** AGPL-3.0 允许商业使用，但要求你在分发软件、或把它作为网络服务对外提供时，按 AGPL-3.0 提供完整的对应源码。需要闭源使用、或需要免除 AGPL-3.0 义务的，可以购买商业许可——适用范围、边界与联系方式见 [`COMMERCIAL-LICENSING.md`](COMMERCIAL-LICENSING.md)（联系入口：<https://github.com/Nicholas023>，不公开邮箱）。

上游 DeepSeek Harness 的 MIT 授权不可撤回：本仓库对原创部分改用 AGPL-3.0，不改变、也不削弱任何人按 MIT 使用上游那部分代码的权利。第三方依赖的许可见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

外部贡献：本仓库默认不接受外部 PR，只接受白名单协作者，见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

```
Copyright (c) 2026 Nicholas023 — AGPL-3.0-only
Portions derived from DeepSeek Harness, Copyright (c) 2026 DeepSeek, MIT.
```

---

## dsh-workstation (English)

A task-driven AI workbench built on DeepSeek Harness, forked from `0.2.2-rc.5` (the upstream base is MIT; this fork's own work is AGPL-3.0). One long task becomes three supervised sessions — **main** (talks to you, writes the task brief), **worker** (does the work inside its own git worktree), **reviewer** (read-only, reviews the diff and must produce evidence) — coordinated by a task ledger and an eight-column kanban UI that ships as a DSH profile bundle.

Everything not needed by the workbench has been removed from this fork: the documentation site, Python SDK, native addons, Electron desktop app, benchmarks, recorded session snapshots, and the release workflows. The `packages/`, `vendor/`, `apps/cli`, and `apps/web` base is kept intact because the workbench builds and runs on it.

Install with `workstation/scripts/install.ps1`; it stages the runtime under `D:\dsh-workstation\app`, keeps state under `D:\dsh-workstation\data`, and creates desktop and Start Menu shortcuts. `stop.ps1` shuts the server down.

### License

Dual-licensed: **AGPL-3.0-only** for the work created in this repository, plus a **commercial license** for closed-source use. There is no ban on commercial use — AGPL-3.0 permits it, and requires you to provide the corresponding source when you distribute the software or offer it as a network service. The code inherited from DeepSeek Harness stays **MIT** and that grant cannot be revoked. See [`LICENSE`](LICENSE), [`LICENSES/MIT-DeepSeek-Harness.txt`](LICENSES/MIT-DeepSeek-Harness.txt), and [`COMMERCIAL-LICENSING.md`](COMMERCIAL-LICENSING.md) (licensing contact: <https://github.com/Nicholas023>). External pull requests are not accepted by default; see [`CONTRIBUTING.md`](CONTRIBUTING.md).
