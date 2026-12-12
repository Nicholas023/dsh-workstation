# dsh-workstation

任务驱动的工作台 bundle：在 DeepSeek Harness（`0.2.2-rc.5` 基座）之上，用「任务书 → 执行 → 验收」三个受管会话替代「一个会话干完所有事」。

## 这是什么

`dsh-workstation` 是一个 **profile bundle**（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`），在 profile 的 bundles 列表里排在 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` 之后。它由三部分组成：

| 组成 | 位置 | 职责 |
| --- | --- | --- |
| Host 程序 | `src/host/` | 任务库（sqlite 账本 + `tasks/` + `worktrees/`）、三个受管会话（main/worker/reviewer）、工作台工具注册与按角色限制、看板 HTTP API |
| Client 程序 | `src/client/` | 看板（八列状态机）、任务详情、设置页、会话里的工作台装饰 |
| bundle 层 | `cordis.patch.yml` | 插入 `dsh-workstation` Host 行 + 三个 `@deepseek-ai/dsh-agent-preset` 预设行 |

会话侧的一切都走 DSH 自己的 `sessionController` / `agents` / `permissionPresets`，所以三个会话是**普通 DSH 会话**：能在 Web 侧边栏看到、会持久化、各自有模型与权限预设，重启后按固定 id 恢复（`dsh-workstation-main`、`dsh-workstation-worker-<task>`、`dsh-workstation-reviewer-<task>`）。

```
workstation/
  cordis.patch.yml        bundle 层：Host 行 + 三个预设
  package.json            bundle 清单（dsh.bundle / dsh.client / peerDependencies）
  src/host/               Host 程序
  src/client/             看板前端
  src/shared/             两端共用：类型、状态机、任务书解析
  lib/                    tsdown 产物（安装时整目录复制）
  deploy/package.json     deploy 根：纯依赖清单，pnpm deploy 的闭包来源
  scripts/install.ps1     Windows 安装脚本（需用户授权后自行运行）
  scripts/install.sh      POSIX 对应脚本
  scripts/check-bundle.mjs bundle 层与清单的自检（不构建、不启动）
```

## 三个 agent 预设

Web 表面的 agent-plane 行由 `dsh-web-app` 统一关掉，改由每个预设自行挂载，所以下面三个预设就是三个角色的**全部**能力。

| preset id | 显示名 | order | 挂载的官方插件 |
| --- | --- | --- | --- |
| `dsh-workstation-main` | dsh-workstation 主会话 | 92 | `persona`（秘书）、`agent-instructions`（65536 B）、`time-context`、compaction 组（`compaction-basic` + `command-compact` + `tool-result-pruner`） |
| `dsh-workstation-worker` | dsh-workstation 执行会话 | 93 | `persona`（执行）、`agent-instructions`、`time-context`、`tool-fs`（write/edit 允许，不带 `apply_patch`）、`tool-fs-search`、shell 组（`bash`/`pwsh` + `jobs`，5 s）、`skill-filesystem` + `tool-skill`、`tool-web`、`tool-todo`、`tool-subagent`、compaction 组 |
| `dsh-workstation-reviewer` | dsh-workstation 验收会话 | 94 | `persona`（验收）、`agent-instructions`、`time-context`、`tool-fs`（`write: false`、`edit: false`）、`tool-fs-search`、shell 组（`bash`/`pwsh` + `jobs`，10 min）、compaction 组 |

几个刻意的决定：

- **主会话不挂任何官方工具。** 工作台工具由 Host 插件全局注册、再按角色 `tools.restrict`，主会话只允许它的 7 个工作台工具；在预设里再挂任何官方工具都会把这个受限目录撑大。
- **执行会话的前台命令 5 秒转后台。** shell 组是隔离的（`isolate: { shell: true }`），`bash-sandbox`/`pwsh-sandbox` 的 `timeoutMs` 与 `maxTimeoutMs` 都是 5000，`tool-bash` 的 `promoteOnTimeout` 默认为真：超时的前台命令变成后台 job，而不是被杀掉，会话因此不会被一条长命令卡住。`tool-jobs` 的 `waitTimeoutMs` 同样是 5000，等待 5 秒就交还控制权，job 结束时再唤醒会话。
- **验收会话用长超时（10 min 默认、30 min 上限），并且不隔离成 5 秒。** 验收的产物是证据：它必须自己跑完构建和测试并附上命令、退出码、关键输出，缺证据即驳回。5 秒预算会把每次构建都推成后台 job，反而拿不到完整输出。
- **孙代理用 `standard`。** 执行会话的 `tool-subagent` 固定 `provider: spawn`、`modelSelection: false`（不给孙代理选模型）、`agentPreset: standard`：孙代理走 DSH 自带完整编码预设，而不是执行器预设（后者的 5 秒 shell 会掐掉孙代理的长命令）。
- **执行会话的 `tool-web` 开着 `fetch`。** 执行任务时要能查文档、读 issue；只搜索不给抓取，模型只能拿到摘要。搜索超时 60 s，与 shipped 的 `standard` 预设一致。
- **执行会话的 `skill-filesystem` 不带 `customSkillDirs`。** 默认根已经覆盖任务 worktree（`.dsh/skills`、`.agents/skills`）、本 profile DSH home 下的用户技能目录和随安装带的技能；`standard` 预设加 `customSkillDirs` 是为了塞 `dsh-doc`，执行会话不需要。
- **预设不能从选择器里隐藏**，所以三行的 `name`/`description` 都写明「专用，不供手动选择」。

## profile 必须提供的 `dataDir`

bundle 层插入的 Host 行**故意不带 config**：

```yaml
- insert:
    - id: dsh-workstation
      name: dsh-workstation
```

`dsh-workstation` 的 `apply` 在没有 `config.dataDir` 时直接抛错（fail loud，而不是悄悄用一个默认目录）。因此 **profile 自己的 patch 层必须补上这个字段**，否则整个 Web 起不来：

```yaml
# $DSH_HOME/profiles/workstation/cordis.patch.yml
- id: dsh-workstation
  config:
    dataDir: 'D:\dsh-workstation\data\workstation'
```

`dataDir` 下会生成：`workstation.sqlite`（任务账本）、`tasks/`（任务书与附件）、`worktrees/`（每个任务的 git worktree）。主会话的工作目录就是这个目录。

安装脚本默认把它放在 `D:\dsh-workstation\data\workstation`，与 `DSH_HOME`（`profiles/`、会话存储）**分开**：DSH 自己的 home 结构和账本、任务目录混在同一层，备份与清理都会互相牵连。想改的话只改生成的 profile patch 里这一行。

## 构建

```sh
cd workstation
pnpm exec tsdown                        # 产物：lib/index.js、lib/index.d.ts
pnpm exec tsc --noEmit -p tsconfig.json # 类型检查
pnpm exec vitest run --config vitest.config.ts
```

前端单独构建（Host 插件从 `ui/dist` 托管）：

```sh
cd workstation/ui && pnpm exec vite build
```

安装脚本要求 `lib/index.js` 与已部署的 runtime 都已存在，**它自己不会构建、也不会 deploy**：缺文件会直接报错退出。

## 部署 runtime（deploy）

安装脚本**不再依赖 PATH 上的 `dsh`**：运行时代码由 `pnpm deploy` 从 `workstation/deploy`（纯依赖清单）物化到 `D:\dsh-workstation\app\runtime`，启动器直接跑 `node <runtime>\node_modules\@deepseek-ai\dsh\lib\bin.js`。机器上装没装全局 dsh、PATH 指向哪个版本，都不再影响工作台。

在仓库根目录执行（目标目录先删空，保证产物干净）：

```sh
rm -rf "D:/dsh-workstation/app/runtime"
pnpm --filter dsh-workstation-deploy-root deploy --prod \
  --config.allow-unused-patches=true \
  --config.node-linker=hoisted \
  --config.pnpmfile="<repo>/scripts/python-runtime-deploy.pnpmfile.mjs" \
  --config.link-workspace-packages=true \
  --config.hoist-workspace-packages=false \
  "D:/dsh-workstation/app/runtime"
```

`--config.pnpmfile` 必须是 Windows 路径（`D:/...`）：在 Git-Bash/MSYS 里 `$(pwd)` 给出的是 `/d/...`，pnpm 会报 `pnpmfile ... is not found`。

`pnpm deploy` 的 workspace 包是链接，必须物化成真实文件；**复用仓库已有脚本，不要另写**：

```sh
node --import tsx/esm -e "const s=await import('./scripts/build-exe-for-python-sdk-staging.ts');const e=await import('./scripts/executable-packaging.ts');const d='D:/dsh-workstation/app/runtime';await s.materializeStagedLinks(d);await s.deduplicateStagedWorkspacePackages(d,d);await e.verifyStagedDependencies(d);console.log('runtime ok')"
```

`-e` 必须写成单行：本机 node 包装器会把多行参数吞掉，失败退出码还会被管道（`| tail`）掩盖成 0。

部署清单为什么不止三个包：`@deepseek-ai/dsh` 的闭包只带**依赖**，`dsh-app-boot` 等包的 **peer**（`@deepseek-ai/cordis-plugin-group`、`dsh-error`、`dsh-fs`、`dsh-sandbox`…）不会由 deploy 自动补齐。缺一个，`bin.js` 一 import 就 `ERR_MODULE_NOT_FOUND`。`workstation/deploy/package.json` 因此显式列出这些 peer（当前 22 个直接依赖）；bundle 依赖变化后重新扫一遍缺失 peer 再补。

同一个道理适用于 bundle 自己的 external：tsdown 把 `zod` 设为 external（共享宿主实例），所以 `workstation/package.json` 必须把 `zod` 声明进 `peerDependencies`。开发态能跑只是因为仓根 `node_modules` 恰好有 zod；部署后 DSH 的 linked-importer 解析层只按声明的 peer 供给模块，漏声明就会以「failed to import: Cannot find package 'zod'」把整个工作台插件跳过（`/` 变成 404）。

## 安装（需要用户明确授权后才运行）

安装脚本只写 `-AppDir` 与 `-DataDir` 两个目录：不碰正在运行的 DSH 安装，不碰 `<AppDir>\runtime`（deploy 产物只读），不跑 pnpm/git/构建。写好之后由用户自己运行：

```powershell
# Windows（默认布局 D:\dsh-workstation\app + D:\dsh-workstation\data）
powershell -ExecutionPolicy Bypass -File workstation\scripts\install.ps1

# 换目录 / 换端口 / 覆盖旧副本
powershell -ExecutionPolicy Bypass -File workstation\scripts\install.ps1 `
  -AppDir E:\ws\app -DataDir E:\ws\data -Port 18082 -Force
```

```sh
# POSIX（默认 $HOME/dsh-workstation/{app,data}）
workstation/scripts/install.sh -a "$HOME/dsh-workstation/app" -d "$HOME/dsh-workstation/data"
```

`install.sh` 在 Windows 的 Git-Bash / MSYS 下会直接拒绝并提示改用 `install.ps1`：那里文件操作要 `/d/...` 而 `DSH_HOME` 必须是 `D:\...`，混着写只会装出半个坏的布局。

参数（`install.ps1`）：`-AppDir`（默认 `D:\dsh-workstation\app`）、`-DataDir`（默认 `D:\dsh-workstation\data`）、`-Port`（默认 18082）、`-Force`（替换已有副本）、`-NoShortcut`（跳过快捷方式，自动化用）。node 从 `DSH_NODE_EXECUTABLE` 或 PATH 探测后**固化绝对路径**到启动器；值不是 node 启动器（例如 `DeepSeek Harness.exe`）时会被明确忽略并提示。`install.sh` 用 `-a/-d/-p/-n/-f`，其中 `-n` 指定 node。

脚本按顺序做七件事：

1. 检查 `<AppDir>\runtime\node_modules\@deepseek-ai\dsh\lib\bin.js` 是否存在（不存在就报错并提示先 deploy），并解析 node；
2. 建目录：`<AppDir>`、`<DataDir>`、`<DataDir>\profiles\workstation`、`<DataDir>\workstation\{tasks,worktrees}`，并把本 bundle 的 `lib\`、`package.json`、`cordis.patch.yml`、`locale\`（有才复制）、`ui\dist\`（有才复制）复制到 `<AppDir>\workstation\`；
3. 生成独立 profile 的 `package.json`：`name: dsh-workstation-profile`，`dependencies.dsh-workstation` 用 `link:` 指回 `<AppDir>\workstation`，`dsh.profile.bundles` 为 `@deepseek-ai/dsh-base` → `@deepseek-ai/dsh-web-app` → `dsh-workstation`（顺序即层叠顺序）；
4. 生成 profile 自己的 `cordis.patch.yml`：**首次安装**才写基础层，只含 `dsh-workstation` 的 `config.dataDir`（见上节）。重装（含 `-Force`）不再整体重写这份文件：已有内容原样保留，只有缺少 `dataDir` 时才把该字段补进现有的 `dsh-workstation` 行。使用级配置（例如 cucc provider）就写在这一层，源码模板里不含任何具体 provider；`web-runtime` 与 `modules` 由 `dsh-base` 启用，DSH 自带前端在根路径 `/` 渲染插件与模型服务商管理界面，工作台的 `/manage` 负责带启动 token 跳过去（见下文）；
5. 在 `<DataDir>\profiles\workstation\node_modules\dsh-workstation` 建 junction（`install.sh` 用符号链接）指向已安装的 bundle。DSH 解析 profile bundle 时先看 dsh 安装、再看 profile 目录，这条链接就是第二锚点；没有它，`dsh-workstation` 会以「cannot resolve profile bundle」被跳过；
6. 生成 `<AppDir>\start.ps1`（`install.sh` 生成 `start.sh`），内容固定为 `node <runtime bin> --profile workstation --port <port> --no-open`（`--no-open` 默认开启，前台启动也不会弹出 DSH 自己的窗口）；
7. 装桌面壳：把 `launch.ps1`（模板，替换 node 路径、`DSH_HOME`、默认端口）和 `stop.ps1` 复制进 `<AppDir>`，用 System.Drawing 现画 `<AppDir>\icon.ico`，再建桌面与开始菜单快捷方式（见下节）。`install.sh` 没有这一步，POSIX 下仍用 `start.sh`。

关于第 3 步的路径：profile 固定在 `$DSH_HOME/profiles/<name>`，所以从 profile 目录到 `<AppDir>\workstation` 是**跨目录**的。脚本不写死深度，而是算出真实相对路径（`install.ps1` 用自己的 `Get-RelativePath`，因为 Windows PowerShell 5.1 的 .NET Framework 没有 `Path.GetRelativePath`；`install.sh` 用 `realpath --relative-to`），当前默认布局下结果是 `link:../../../app/workstation`。写死 `link:../workstation` 会指回 profile 自己。

脚本对环境的前提只检查、不代做：runtime 已 deploy（第 1 步）、`lib/index.js` 已构建、node 可达。三者缺一个都会**报错退出**，不会带着半可用的布局继续装。

## 启动

```powershell
# 用的是脚本里生成的启动器，默认端口 18082；默认不弹 DSH 窗口
powershell -ExecutionPolicy Bypass -File D:\dsh-workstation\app\start.ps1
# 换端口；-NoOpen:$false 才会让 DSH 自己再开一个浏览器窗口
powershell -ExecutionPolicy Bypass -File D:\dsh-workstation\app\start.ps1 -Port 18082 -NoOpen:$false
```

启动器做的事只有两件：

```powershell
$env:DSH_HOME = 'D:\dsh-workstation\data'
& 'D:\nodejs\node-v24.22.1-win-x64\node.exe' 'D:\dsh-workstation\app\runtime\node_modules\@deepseek-ai\dsh\lib\bin.js' --profile workstation --port 18082 --no-open
```

`--no-open` 只关掉「DSH 自己打开浏览器」这一步，`dsh web: http://...?token=...` 那行照旧打印——`/manage` 的跳转就是读这一行。

node 与 runtime bin 的绝对路径在安装时固化，换 PATH、换当前目录都不影响启动。要换 node，重新跑一次 `install.ps1 -Force`（或直接改生成的 `start.ps1`）。

注意写法：`--profile <名字>` 决定加载哪个 profile；CLI **没有** `web` 子命令。面由 profile 的 bundle 层决定，`--port`/`--host`/`--no-open`/`--public-url` 是 Web app 自己的参数。写成 `... --profile workstation web` 时，多出来的 `web` 会被当成 app 参数并报错。

模型凭据存放在 `<DataDir>\.credentials.yaml` 的 `refs` 段（由安装流程或 Web 管理界面写入），provider 的 `apiKeyEnv` 由 DSH 的 credentials 服务解析；也可以在设置页填 API key 后刷新页面。

## DSH 管理界面（插件 / 模型服务商）

管理界面由 profile 里的 DSH 自带前端渲染，但它的浏览器登录只认一个入口：根路径 `/` 上一次带 `?token=` 的 GET。token 每个进程随机生成、只打印在启动输出里，所以设置页的「打开 DSH 管理界面（插件 / 模型服务商）」指向工作台同源的 `/manage`：

1. `ui-static` 以 exact 路由注册 `/manage`（先于 DSH 前端的 fallback 命中），读出本次启动 `dsh web: http://...?token=...` 那一行并 302 过去；
2. DSH 根路径校验 token、种下会话 cookie，再 303 回到 `/`；
3. 这之后该浏览器对 DSH 根路径就是已登录状态，插件安装/启用/禁用、模型服务商都在那里配置。

根路径 `/` 归 DSH：没有 token、也没有 cookie 时直接打开 `http://127.0.0.1:<port>/` 会得到 401，这是预期行为；工作台 UI 自己固定在 `/workstation/ui/`，不会被这条规则影响。

读不到 token 时 `/manage` 返回 503，正文列出实际读取的日志路径（默认 `<AppDir>\server.out.log`，由 `launch.ps1` 重定向 DSH 的 stdout 得到）。用 `start.ps1` 前台启动时 stdout 只进控制台、没有这份日志，直接从控制台复制 `dsh web:` 那一行的地址即可。

如果 `/manage` 打开的是 llama.cpp 等其他服务，说明端口被别的程序占用；换成工作台自己的地址（启动器打印的端口）重试。

## 桌面启动（双击即用）

安装时还会装一个轻量桌面壳：桌面和开始菜单里各有一个 `DSH 超级 Agent 工作台.lnk`，双击就走完整条链路，不用再开 PowerShell、不用手设环境变量、不用自己开浏览器。

双击实际执行的是 `powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File <AppDir>\launch.ps1`，它按顺序做四件事：

1. 设 `DSH_HOME=<DataDir>`；
2. 探 `http://127.0.0.1:<Port>/workstation/api/health`：**已经起来就直接开窗口**，不重复起进程；
3. 没起来才后台起 `node <runtime bin> --profile workstation --port <Port> --no-open`，把 PID 写进 `<AppDir>\server.pid`，然后轮询 health 最多 60 秒（进程中途退出会立刻报错，不空等到超时）；
4. 用 Edge 应用模式打开 `/workstation/ui/`（`--app=... --window-size=1440,900`，没有地址栏、标签栏和浏览器菜单）。找不到 Edge 就交给默认浏览器。

`--no-open` 让双击只出一个窗口：DSH 不会自动打开自己那扇管理窗口，需要时从工作台设置页点「打开 DSH 管理界面」走 `/manage`。

失败不会静默：快捷方式是隐藏窗口跑的，所以 runtime 缺失、60 秒超时、进程刚起就退出，都会弹 MessageBox；node 自己的输出留在 `<AppDir>\server.out.log` 和 `server.err.log`。

### 模型凭据（DSH credentials，不再依赖桌面文件）

模型 key 存在 DSH 自己的凭据文件 `<DataDir>\.credentials.yaml` 的 `refs` 段：

```yaml
version: 1
refs:
  CUCC_API_KEY: '<key>'
  DEEPSEEK_API_KEY: '<key>'
records:
  # 已有的浏览器会话记录保持原样
```

`llm-deepseek` 与 `llm-pi-ai` 的 `apiKeyEnv` 都是**凭据引用**，DSH 的 credentials 服务按「文件 `refs` → 进程环境变量」的顺序解析。启动器只设 `DSH_HOME` 然后起 node，**不读取、不打印、不落盘任何 key 文件**；桌面上的 `cucc.txt` / `deepseek-key.txt` 不再是启动依赖，删掉也不影响。

首次配置由安装流程或 Web 管理界面写入；也可以手工编辑上面的 `refs` 段后重启工作台。`refs` 里的值**优先于**环境变量，只有文件没有对应条目时才回退到环境变量；需要临时换 key 时，改 `refs` 或临时移除该条目后重启，只导出环境变量不会覆盖文件值。

### CUCC 服务商（复用 Desktop 的 mac-tunnel）

工作台**不装自己的 mac-tunnel**。CUCC 的内网端点由 Desktop 的 `mac-tunnel` 插件转发到本机 `127.0.0.1:20010`，工作台直接把这个端口当成一个普通的 OpenAI 兼容端点用。所以前提只有一条：**Desktop 在跑，且 `netstat -ano | findstr :20010` 能看到 `127.0.0.1:20010 ... LISTENING`**——那个 PID 是 ssh 进程，不是工作台，重启工作台不会动它。

provider 定义在 `$DSH_HOME\profiles\workstation\cordis.patch.yml` 的 `- id: llm-pi-ai` 行。`dsh-base` 只负责挂载这个插件、故意零 provider（于是模型选择器里只剩 deepseek-official，任何角色写 `cucc` 都没有路由可解析），provider 列表由这一层提供：

```yaml
- id: llm-pi-ai
  config:
    providers:
      cucc:
        apiKeyEnv: CUCC_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:20010/CUCCAI-llm-hub
        models:
          - id: DeepSeek-V4-Flash
          # ...
```

`apiKeyEnv` 是**凭据引用**（引用名），不是 key 本身。DSH 的 credentials 服务从 `<DataDir>\.credentials.yaml` 的 `refs` 解析 `CUCC_API_KEY`，进程环境里的同名变量作为兜底；`launch.ps1` 与生成的 `start.ps1` 都不再读取 `cucc.txt`。

模型列表（与 Desktop 同款；`DeepSeek-V4.1-Flash` 在端点上确实存在，是多模态模型）：

| 模型 id | contextWindow | maxTokens | reasoningEfforts |
| --- | --- | --- | --- |
| `DeepSeek-V4-Flash` | 200000 | 8000 | off / high / max |
| `DeepSeek-V4.1-Flash` | 256000 | 32000 | off / low / medium / high / max |
| `GLM-5.1` | 200000 | 8000 | off / low / high |
| `Qwen3-VL-30B-A3B-Instruct` | 目录默认 | 目录默认 | 无 |
| `Qwen3.6-35B-A3B` | 256000 | 16000 | off / low / medium / high |

验证「真的用上了」要看 token，不要只看 HTTP 200：

```sh
curl -s http://127.0.0.1:18082/workstation/api/models          # 应出现 cucc 的几行
curl -s -X POST http://127.0.0.1:18082/workstation/api/chat/model \
  -H 'Content-Type: application/json' \
  -d '{"provider":"cucc","model":"DeepSeek-V4.1-Flash","reasoningEffort":"off"}'
curl -s http://127.0.0.1:18082/workstation/api/chat/stats       # tokens 必须 > 0
```

`tokens` 停在 0 且 `history` 里没有 assistant 消息时，按「隧道没通 → 凭据没解析 → provider/baseURL 没配」这个顺序查；先别怀疑模型 id。

> `install.ps1 -Force` **不再重写**这份 `cordis.patch.yml`：已有内容原样保留，只在缺少 `dataDir` 时补该字段。使用级配置（cucc provider 等）就写在 profile 这一层，源码模板不会覆盖它。

### 停止

```powershell
powershell -ExecutionPolicy Bypass -File D:\dsh-workstation\app\stop.ps1
```

读 `server.pid`，用 `taskkill /T` 连子进程一起停（只 `Stop-Process` 父进程会留下工具子进程），再删 pid 文件。没有 pid 文件、或 pid 指向的进程已经消失时是**幂等**的：只报告，不报错。PID 会被系统复用，所以动手前会核对该进程的命令行是否仍指向本安装的 `runtime\...\lib\bin.js`，不匹配就拒绝（确实要强杀加 `-Force`）。

### 换端口 / 换浏览器

```powershell
# 换端口：launch.ps1 的默认端口由安装时的 -Port 写入，两边不会再对不上
powershell -ExecutionPolicy Bypass -File workstation\scripts\install.ps1 -Port 18090 -Force

# 临时换端口 / 换浏览器（auto = 有 Edge 用应用窗口，没有就用默认浏览器）
powershell -ExecutionPolicy Bypass -File D:\dsh-workstation\app\launch.ps1 -Port 18090
powershell -ExecutionPolicy Bypass -File D:\dsh-workstation\app\launch.ps1 -Browser default
powershell -ExecutionPolicy Bypass -File D:\dsh-workstation\app\launch.ps1 -Browser 'C:\Program Files\Google\Chrome\Application\chrome.exe'

# 只起服务、不开窗口（自动化验证用）
powershell -ExecutionPolicy Bypass -File D:\dsh-workstation\app\launch.ps1 -NoBrowser
```

快捷方式写死的是不带参数的 `launch.ps1`；要改双击行为就改快捷方式的参数，或直接改 `<AppDir>\launch.ps1`。`-Browser <exe>` 传任何可执行文件都按 `--app=` 打开，只有传 `default` 才走默认浏览器（不带 `--app`）。

### 图标

`workstation/scripts/new-icon.ps1` 用 System.Drawing 现画：圆角方块 + 蓝绿渐变 + 白色字标，16/32/48/256 四个尺寸打进同一个 `.ico`。没有从 `D:\deepseek_harness` 复制任何官方图标。画不出来时安装照常完成，快捷方式回退系统默认图标并在输出里说明。

两个格式细节值得记下来：System.Drawing **没有** ICO 编码器（`Icon.FromHandle(bitmap.GetHicon())` 会丢 alpha，出来一圈黑边），所以 ICO 容器是手写的；每个尺寸存的是 32 位 DIB 而不是 PNG——PNG 帧资源管理器显示没问题，但 `System.Drawing.Icon` 解码会抛 `requested range extends past the end of the array`，等于交付方自己没法验证。

## 自检（不启动、不构建）

```sh
# bundle 层 + 清单 + 预设的交叉自检（YAML 语法、行/预设结构、被引用包在仓库里存在、
# peerDependencies 覆盖每个预设挂载的官方包）
node workstation/scripts/check-bundle.mjs
# 输出：check-bundle: ok — 4 rows, 3 presets, 19 official packages, all resolved and declared

# 清单是合法 JSON
node -e "JSON.parse(require('fs').readFileSync('workstation/package.json','utf8'));console.log('ok')"
```

`check-bundle.mjs` 用 js-yaml 解析，并把 `!!js` 当标量文本保留（不执行任何组合表达式）。安装脚本另有各自的语法自检：`bash -n workstation/scripts/install.sh`、`powershell -NoProfile -Command "[System.Management.Automation.Language.Parser]::ParseFile(...)"`。

`workstation/scripts/` 下的 PowerShell 文件（`install.ps1`、`launch.ps1`、`stop.ps1`、`new-icon.ps1`）一律是**纯 ASCII**，因为 Windows PowerShell 5.1 会用 ANSI 代码页解码无 BOM 脚本，任何非 ASCII 字符都可能破坏解析。用户能看到的中文（MessageBox 文案、快捷方式名）以 Base64(UTF-8) 存在源码里，运行时解码；改文案时用 `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('...'))` 重新生成。同理，参数默认值里**不能**用 `$PSScriptRoot`——5.1 在参数绑定阶段它还是空的（脚本体内才有值），`stop.ps1` 和 `new-icon.ps1` 因此把默认路径的解析放在函数体里。

## 桌面壳的下一步：Electron（评估，未实现）

现在的壳是「PowerShell 启动器 + Edge 应用模式」：零额外运行时依赖、装完即用。它的边界也很清楚——窗口是浏览器给的，任务栏固定图标、开机自启、单实例、托盘、原生菜单、多窗口这些都要靠用户自己操作；Edge 被卸载或被组策略禁用时只能退化成默认浏览器，而默认浏览器不会带 `--app`，看起来还是网页。

要变成「真正的桌面应用」，Electron 是最短的一条路。

**需要什么**

```jsonc
// 新增的 devDependencies（当前未安装）
"electron": "^3x",            // 主进程 + 渲染进程运行时
"electron-builder": "^2x"     // 打包成 NSIS 安装包 / portable exe
```

主进程要做的事，几乎就是把 `launch.ps1` 翻译一遍：设 `DSH_HOME`、`child_process.spawn(node, [bin.js, '--profile', 'workstation', '--port', port])`、轮询 `/workstation/api/health`、`new BrowserWindow({ width: 1440, height: 900 })` + `loadURL('http://127.0.0.1:<port>/workstation/ui/')`，退出时 `kill` 子进程树。health 探测和端口占用的逻辑可以直接从脚本搬过来。

**打包命令**

```sh
cd workstation && pnpm add -D electron electron-builder
pnpm exec electron-builder --win nsis --x64      # -> dist/DSH 超级 Agent 工作台 Setup 0.1.0.exe
pnpm exec electron-builder --win dir --x64       # -> dist/win-unpacked/ 免安装目录
```

**体积**

Electron 本体解包后约 150–200 MB（win-x64，随版本浮动），NSIS 安装包通常 70–90 MB。对比现在的壳：两个脚本约 22 KB + 一个 279 KB 的图标，其余复用已有的 `app\runtime`。也就是说体积增加的是**壳自己的运行时**，`runtime` 那棵树并不会变小。

**优点**

- 不依赖 Edge/默认浏览器，窗口、图标、任务栏分组都是自己的；
- 单实例锁（`app.requestSingleInstanceLock()`）、开机自启、托盘、原生菜单、全局快捷键，这些都不需要用户手动配；
- `webContents` 能直达 `/workstation/ui`，也能注入 preload 做原生能力（文件对话框、通知）；
- 可以签名发布、做自动更新，也方便抓渲染进程崩溃日志。

**代价与风险**

- 多一条构建链：Electron 二进制下载（国内要代理）、签名证书、自动更新服务器，任何一个缺失都会让「双击安装」这个体验打折；
- 内存比浏览器标签页高：每个窗口一整套 Chromium 进程树，本机 16 GB 内存要留心；
- 打包产物本身是部署物，改动它就要走「用户明确授权 → 用户自己重装」的流程，跟现在的生产隔离纪律一致，不会更省事；
- DSH runtime 升级后壳不一定要重打（`app\runtime` 仍是外部目录），但窗口内的 URL、health 探测、端口约定要和 bundle 一起演进。

**建议的迁移形态**（如果要做）

壳只负责窗口与进程生命周期，不复制业务：`launch.ps1` 保留为命令行/开发者入口，Electron 主进程直接 `spawn` 现成的 `runtime\...\bin.js`，health 探测抽成一个共享函数。这样换壳不动运行时，回退也只是删掉 Electron 那个目录。

**什么时候不值得**：只是想让工作台看起来像个 App、能固定到任务栏——现在的 Edge 应用模式已经够用（Edge 还能「安装此站点为应用」）。只有当需要托盘常驻、开机自启、离线分发给别人、或者完全没有 Edge 的环境时，Electron 的 80 MB 才划算。Tauri 也能做到，但要引入 Rust 工具链和 WebView2 依赖，对这个项目不划算。

## 已知未决

- **验收会话的只读 confinement 与「必须跑构建」冲突。** `src/host/sessions.ts` 对 main/reviewer 调 `setSandboxMode(agent.session, 'read-only')`，而 `pnpm exec tsdown` 要写 `lib/`。要么把 reviewer 设成 `workspace-write`，要么让验收只在任务 worktree 的隔离副本里构建。
- **执行会话没有 `subagent_control`（`send_message`）。** 预设只挂了 `tool-subagent`（`dsh-web-app` 在 host 面关掉了 `tool-subagent-control`），执行会话可以派孙代理，但无法在派发后继续对孙代理说话；需要的话在 worker 预设里补一行 `@deepseek-ai/dsh-tool-subagent-control`（`interrupt: false`）并把包加进 `peerDependencies`。
- **7 个工作台工具尚未落地。** 预设假定 Host 插件全局注册并按角色限制工具集；`src/host/tools/` 还没有实现，主会话当前没有工具可用。
- **bundle 层主会话默认不吃官方工具，意味着「主会话能不能干活」完全取决于 Host 插件的工具注册。** 如果以后决定给主会话补官方工具，只改 `dsh-workstation-main-preset` 的 plugins，不要改其它两个预设。
- `locale/` 目录尚不存在，`package.json` 的 `exports["./locale/*.json"]` 与 `files` 里已预留；安装脚本对缺失的 `locale/` 是跳过而不是报错。
- **桌面壳只有 Windows 版。** `install.sh` 没有等价产物，POSIX 下仍要自己开终端跑 `start.sh`；要补齐得另写 `.desktop` + systemd user unit，和现在的 `.lnk` 不是一回事。
- **快捷方式用 `-ExecutionPolicy Bypass` 隐藏窗口拉起 PowerShell。** 这是让脚本免签名就能跑的最简办法，但部分 EDR/杀软会对「隐藏窗口 + Bypass」这个组合告警。真要长期用，考虑把启动逻辑编进一个签名过的 exe（也就是上面那节 Electron 的路）。
- **启动器的失败提示依赖 WinForms MessageBox。** 在完全无桌面会话（服务、计划任务）下 MessageBox 拿不到，此时只有控制台输出；`launch.ps1 -NoBrowser` 正是给这种场景准备的。
- **`/manage` 的 token 来自启动日志。** 工作台读 `<AppDir>\server.out.log` 里最后一条 `dsh web:` 行；日志被清空、stdout 被重定向到别处、或用 `start.ps1` 前台启动时，`/manage` 返回 503 并列出读过的路径，而不是把可能过期的 token 硬塞给浏览器。更稳的做法是向同进程的 `connection` 服务要 token（`authenticatedUrl`），代价是给 bundle 增加一条 `@deepseek-ai/dsh-client-connection` 的 peerDependency，暂未采用。
