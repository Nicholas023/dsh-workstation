# dsh-workstation 设计文档

> 状态：设计确认中
> 日期：2026-12-10
> 项目英文名：dsh-workstation
> 项目中文名：dsh超级Agent工作台
> 基线：DeepSeek Harness 源码 0.2.2-rc.5（用户引用的 `deepseek-harness-dsh-v0.2.2-rc.5.zip`，与当前运行版本一致）

本文档是用户与 AI 助手逐条确认后的设计记录。每条决策注明状态：**已确认**（用户明确选择）、**默认实现**（AI 提出、用户未反对，可改）、**待确认**。

---

## 1. 项目定位

dsh-workstation 不是挂在现有 DSH profile 上的插件，而是一套**独立的 AI 工作台**：

- 以 DSH 内核为底座，fork 0.2.2-rc.5 源码，深度裁剪默认功能；
- 工作系统本身以一个 DSH bundle（插件）形式交付，运行在我们自己的发行版里；
- 用户打开工作台只看到四个模块：**主聊天框（主会话）、任务看板、状态机、设置**；
- 没有“普通会话”入口；执行会话与验收会话由系统管理，只能从任务详情打开；
- 与当前运行的 DSH 完全隔离：独立源码、独立数据目录、独立配置、独立进程。

核心工作流：

```
用户 ⇄ 主会话（秘书） → 写任务书 → 派发 → 执行会话（worker）
                                              ↓ 提交验收
                                        验收会话（reviewer）
                                              ↓ 通过 / 驳回
                                    主会话收到结果 → 汇报用户
```

用户只给一句简短命令；主会话自己读文件、调研、写八股任务书、派发；不懂就问用户。执行会话在独立 git worktree 中干活；验收会话按任务书验收标准 + 全局规范 + 证据做 CI/代码审查；验收通过后自动合并。

---

## 2. 交付与运行形态

| 项 | 决策 | 状态 |
|---|---|---|
| 交付形态 | fork rc.5 源码，做独立发行版（非当前 profile 的插件） | 已确认 |
| 启动形态 | Web 为主：本地服务 + 浏览器/应用窗口；后期再包 Electron 壳 | 已确认 |
| 安装目录 | `D:\dsh-workstation\app\`（运行时代码/启动器） | 已确认 |
| 数据目录 | `D:\dsh-workstation\data\`（任务库/账本/会话/配置） | 已确认 |
| 开发目录 | 当前工作区（就地改造） | 已确认 |
| 参考代码 | superagent 源码移到 `reference/dsh-superagent/` 保留 | 已确认 |
| 首次启动 | 引导页：检查 LLM 配置 → 引导添加服务商 → 设置三个角色默认模型/预算 → 进入主聊天 | 已确认 |
| 主会话创建 | 按 DSH 的会话机制创建/恢复；固定唯一主会话 | 已确认 |
| 多主会话 | 不支持；支持“重置主会话上下文” | 已确认 |
| 关闭行为 | 运行中任务直接中断；重启后自动恢复并继续（恢复说明） | 已确认 |
| 插件生态 | 保留完整 DSH 插件管理器；第三方插件可安装、启用、配置 | 已确认 |
| 第三方插件边界 | 默认不进入三个角色会话，需显式授权 | 已确认 |

---

## 3. 角色与会话

### 3.1 主会话（Secretary / Orchestrator）

- 用户唯一直接对话的会话。
- 定位：秘书。用户给一句命令，主会话自己读文件、调研、写任务书、派发；遇到不确定就问用户。
- 工具面只有 7 个（见第 8 节）；不能执行命令、不能改代码、不能直接操作任务状态。
- 模型、思考深度、上下文预算由用户在设置页/聊天框选择器控制。
- 收到执行/验收信号后向用户汇报；派发时说一句，完成/异常时详细汇报。

### 3.2 执行会话（Worker）

- 每个任务一个独立的 DSH Session，cwd 指向该任务的 git worktree。
- 工具面为“工作必需子集”：文件读写/搜索、shell+jobs、web、skill、todo、一层孙代理、`report_task`、`ask_main`。
- 不允许 plan-mode / goal / workflow / office / present / ask-user / 插件管理 / schedule。
- 完成后必须调用 `report_task(done)` 提交验收；轮次结束未调用则系统兜底抓最后消息并标记“未结构化汇报”。
- 可以调用 `ask_main` 向主会话/用户提问；任务进入阻塞/待回答，答复通过 `send_task_message` 回传后继续。
- 允许一层嵌套：worker 可通过 DSH 原生 subagent 派孙代理；孙代理是内部工具，不进任务看板、不生成任务书。

### 3.3 验收会话（Reviewer）

- 每个任务一个独立验收会话，只看到该任务的任务书、worktree、汇报与证据。
- 能力：读文件、读 diff、跑构建/测试/类型检查；沙箱限制为只读，不能修改产物。
- 判定依据：任务书“验收标准”逐条 + 全局验收规范 + 自己跑出的证据；缺证据即驳回。
- 代码审查只审 diff，不审全局。
- 通过/驳回不反向影响主会话状态；验收会话通过后通知主会话归档并汇报。
- 连续 3 次驳回后停止自动打回，任务进入“需决策”，交主会话决定继续/终止/交给用户。

---

## 4. 任务状态机

### 4.1 状态（数据层 12 个）

| 状态 | 含义 |
|---|---|
| `draft` 草稿 | 任务书已生成，未派发 |
| `queued` 排队 | 已派发，等待启动 |
| `running` 执行中 | 执行会话工作中 |
| `submitted` 待验收 | worker 已提交，等待验收会话启动 |
| `reviewing` 验收中 | 验收会话审核中 |
| `rejected` 驳回返工 | 验收驳回，已发回原执行会话 |
| `passed` 验收通过 | 验收通过，等待合并/归档 |
| `done` 完成 | 已合并或已归档 |
| `blocked` 阻塞 | worker 通过 `ask_main` 等待答复 |
| `escalated` 需决策 | 连续 3 次驳回，等待主会话/用户决策 |
| `failed` 失败 | 执行会话异常终止 |
| `cancelled` 已取消 | 用户/主会话终止 |

### 4.2 合法动作与流转

动作是代码定义的，状态只能由合法动作推进，不允许拖拽。

| 动作 | 触发者 | 从 | 到 |
|---|---|---|---|
| `write_plan` | 主会话 | — | `draft` |
| `dispatch` | 主会话 | `draft` | `queued` → `running` |
| `report_progress` | worker | `running` | `running` |
| `ask_main` | worker | `running` | `blocked` |
| `answer` | 主会话 | `blocked` | `running` |
| `submit_review` | worker | `running` / `rejected` | `submitted` |
| `start_review` | 系统 | `submitted` | `reviewing` |
| `pass` | reviewer | `reviewing` | `passed` |
| `reject` | reviewer | `reviewing` | `rejected`（轮次 +1） |
| `rework` | 系统 | `rejected` | `running`（自动发回原会话） |
| `escalate` | 系统 | `rejected`（第 3 次） | `escalated` |
| `merge` | 系统 | `passed` | `done`（无冲突且含代码交付物） |
| `archive` | 系统 | `passed` | `done`（纯文档/数据任务） |
| `continue` | 主会话 | `escalated` | `running`（重置轮次） |
| `terminate` | 主会话 | `escalated` / 未结 | `cancelled` |
| `fail` | 系统 | `running` / `reviewing` | `failed` |
| `cancel` | 主会话/用户 | 任意未结 | `cancelled` |

### 4.3 看板列（展示层合并为 8 列）

`待派发`（draft）｜`排队`（queued）｜`执行中`（running）｜`待验收`（submitted/reviewing）｜`返工`（rejected）｜`阻塞/需决策`（blocked/escalated）｜`已完成`（passed/done）｜`异常`（failed/cancelled）

- 默认只显示未结任务（draft 到 escalated）；已完成/取消通过筛选查看，记录永久保留。
- 卡片字段：任务号、标题、工作目录、状态、验收轮次、最近活动时间、当前阶段耗时。
- 点击卡片打开右侧详情抽屉：任务书全文、汇报历史、验收记录、证据、产物路径、执行/验收会话入口、决策操作。
- 状态机页面：只读可视化（状态节点 + 合法流转边 + 各状态任务数）；点击节点过滤看板。
- 状态与流转只读，修改需要改代码（已确认）。

---

## 5. 任务书规范

### 5.1 生成与落点

- 强制两步：`write_plan` 生成任务书并返回 `task_id`；`dispatch_task(task_id)` 才能派发。没有任务书不能派。
- 任务书集中在任务库：`<data>/tasks/TASK-0001-<标题slug>.md`，平铺、全局单调递增、永不重用。
- 子会话的工作目录不是任务书所在目录，而是任务书 frontmatter 里记录的 `workdir`（用户填写的落地文件夹）。
- 任务书一旦派发即只读；草稿态如要修改，只能删除后重写（看板不提供草稿编辑，已确认）。

### 5.2 主会话填写项

只允许填写：

1. 任务书题目 `title`
2. 任务书落地文件夹 `workdir`
3. 任务书正文 `body`
4. （可选）附件 `attachments`（绝对路径列表，必须存在）

其余全部由工具组装：任务号、frontmatter、H1、状态、时间、模型/预算快照、附件清单、执行须知。

### 5.3 模板

```markdown
---
id: TASK-0001
title: <题目>
status: draft
created_at: 2026-12-10T16:00:00+08:00
workdir: D:\path\to\repo
repo_root: D:\path\to\repo
base_ref: <派发时记录的当前 HEAD>
base_commit: <sha>
provider: <默认或用户设置>
model: <默认或用户设置>
reasoning_effort: <默认或用户设置>
context_budget: <默认或用户设置>
deliverable_kinds: [code|doc|data]
---
# TASK-0001 <题目>

## 目标
## 范围
## 交付物
## 验收标准
## 约束

## 附件   <!-- 工具自动生成；无附件则省略 -->
```

### 5.4 八股校验（文字狱级）

落盘前校验，任何一项不过即返回结构化错误、不落盘：

- 五段必须存在且顺序固定：目标 / 范围 / 交付物 / 验收标准 / 约束。
- 每段非空；目标、范围、交付物、验收标准 ≥ 30 字，约束 ≥ 10 字。
- 目标：一句话说清要达成什么。
- 范围：必须写边界（做什么 / 不做什么），由程序检查“不做”标识或边界描述。
- 交付物：清单格式 `- [代码] 描述` / `- [文档] 描述` / `- [数据] 描述`；至少 1 条，描述 ≥ 10 字；不要求文件路径。
- 验收标准：`- [ ] 描述` 清单，至少 3 条，每条 ≥ 10 字；写细到行为/结果级，不要求文件级。
- 约束：至少一条可执行约束。
- 禁用占位/模糊词：TBD、TODO、待定、待补充、稍后、等等、视情况、自行发挥、随便、看情况、尽量、大概、可能、或许、也许、不确定。
- 禁止占位写法：`<...>`、`xxx`、`...`。
- `title` 非空，4–120 字，不含换行。
- `workdir` 必须是绝对路径、存在、是目录、是 git 仓库或其子目录；否则拒绝。
- 附件路径必须存在，复制到 `<data>/tasks/attachments/<task_id>/`。
- 正文中出现的绝对路径不强制校验（已确认 B 档）。

### 5.5 工作目录与 worktree

- `workdir` 是目标仓库内任意目录；系统向上找到仓库根 `repo_root`。
- 派发时从 `repo_root` 的当前 HEAD 创建 worktree：`<data>/worktrees/<task_id>`，分支 `task/<task_id>`。
- 执行会话 cwd 指向 worktree 内与 `workdir` 对应的子目录。
- 验收会话在同一 worktree 上只读验证。
- 验收通过后：系统 `git merge --no-ff` 回原分支；无冲突则清理 worktree 与任务分支；冲突则任务进入需决策，交主会话。
- 纯文档/数据任务（交付物无 `[代码]`）：允许无提交，验收通过后归档、不合并。
- 同一 workdir 可并行多个任务（各自独立 worktree，已确认无上限并发）。

### 5.6 无提交判定

- 交付物含 `[代码]`：任务分支必须至少一个提交，否则验收直接不通过。
- 交付物仅 `[文档]`/`[数据]`：允许无提交；验收通过后归档不合并。
- 由程序机械判定，不靠验收会话自由裁量。

---

## 6. 上下文预算与模型

### 6.1 模型与服务商

- 沿用 DSH 的 LLM 插件配置（如 `llm-pi-ai`、官方适配器）；工作台 UI 只展示可用 provider/model 并供选择，不另造 provider 表单。
- 用户必须能自己添加服务商：通过 DSH 插件配置/设置页入口完成。
- 主会话、执行会话、验收会话的模型、思考深度、上下文预算全部由用户在设置页控制；主会话不参与选择。
- 派发时任务书 frontmatter 记录实际生效的模型/预算快照；看板展示。
- 执行会话派出的孙代理继承执行会话的模型与预算，不能自行改。

### 6.2 上下文预算

- 动机：成本阶梯控制（例如模型窗口 1M，但输入超过 100K 后单价上涨）。
- 语义：会话级 token 预算（每次请求的输入上下文上限）。
- 实现：复用 DSH 的 compaction 机制；请求前估算输入 token，逼近预算自动压缩历史，压到预算以下再发；压缩也无法压下来则报错/暂停（已确认）。
- 设置项：主会话 / 执行会话 / 验收会话各自默认预算；任务可在详情页覆盖（仅对未派发任务）。
- 看板/任务详情只展示 token 用量，不计算金额（已确认）。

### 6.3 配置项（设置页 8 组，已确认全要）

1. 模型与服务商（展示 DSH 已配置路由，选默认）
2. 会话默认（主/执行/验收：模型、思考深度、上下文预算）
3. 验收规范（全局、可编辑）
4. 任务书校验规则（禁止词表、最小长度、清单格式）
5. 状态机（只读展示）
6. 任务库位置与数据维护
7. 外观（主题/语言）
8. 插件管理（安装/禁用第三方插件）

---

## 7. 账本与防注意力漂移

- 账本是任务的持久化记录：任务、汇报、验收记录、证据、会话映射、模型/预算快照。
- 主会话平时不注入账本，避免占 token。
- **唤醒注入**：执行会话汇报、提出问题、验收通过/驳回、连续失败等事件唤醒主会话时，附带“未结任务摘要”（任务号/标题/状态/最后活动/待办动作）。
- **被动时间提醒**：抄 `dsh-time-context` 的 `agent/pre-step` 机制；主会话下一次运行时，若距上次账本注入超过阈值，先注入一份未结任务摘要（不主动唤醒、不额外花钱）。
- **异常主动唤醒**：存在待验收、阻塞、需决策、长时间无进展的任务时，主动唤醒主会话检查（可配置阈值）。
- 主会话可随时用 `task_board` 查看完整账本。

---

## 8. 工具契约

### 8.1 主会话（7 个）

| 工具 | 参数 | 说明 |
|---|---|---|
| `read_file` | `path`, `offset?`, `limit?` | 只读任意文件；不做路径限制（秘书需要理解项目） |
| `write_plan` | `title`, `workdir`, `body`, `attachments?` | 八股校验后落任务书，返回 `task_id` 与路径 |
| `dispatch_task` | `task_id` | 校验任务书、workdir、git、worktree，创建执行会话；模型/预算用用户设置 |
| `task_board` | `status?`, `limit?`, `offset?` | 读账本：未结任务、待验收、阻塞、需决策、最近汇报 |
| `send_task_message` | `task_id`, `message` | 向执行中/阻塞/返工任务追加指令或答复 |
| `stop_task` | `task_id`, `action`（stop/retry/cancel） | 停止、重试、取消 |
| `decide_task` | `task_id`, `action`（continue/terminate/escalate） | 处理三次驳回后的升级；escalate 即交给用户 |

主会话不允许：shell、写文件、编辑、搜索（除 read_file 外）、subagent、web、skill、todo、插件管理、schedule、goal、workflow、present、ask_user。

### 8.2 执行会话（worker）

- 工作工具：`read_file`/`write_file`/`edit`/`glob`/`grep`/`read_image`、`bash`/`pwsh` + jobs、`web_search`/`web_fetch`、`skill`、`todo_write`、`subagent`（一层）。
- 汇报工具：`report_task`（status: progress/blocked/done/failed；summary；artifacts；verification；next_step；question?）。
- 提问工具：`ask_main`（question；context?；options?）→ 任务进入 blocked，等待答复。
- 漏调 `report_task` 时，轮次结束由系统兜底抓最后一条 assistant 消息并标记“未结构化汇报”。

### 8.3 验收会话（reviewer）

- 只读工具：`read_file`/`glob`/`grep`/`read_image` + `git diff`（通过 bash）。
- 验证工具：`bash`（沙箱只读，允许构建/测试/类型检查；不能修改产物）。
- 判定工具：`review_decide`（verdict: pass/reject；reason；evidence[]；checklist[]）。
- 不能写文件、不能提交、不能修改产物。

---

## 9. 验收规范

- 全局验收规范（设置页可编辑）默认包含：
  - 必须实际运行仓库已有的构建/测试/类型检查命令；命令失败即驳回。
  - 必须逐条对照任务书验收标准，给出证据（命令输出、diff 位置、运行结果）。
  - 代码审查只审 diff：明显 bug、安全风险、敏感信息、与任务目标不符的改动。
  - 缺证据、含糊结论、只说“看起来没问题”均驳回。
  - 驳回必须给出具体、可执行的修改要求。
- 任务书验收标准与全局规范同时生效。
- 连续 3 次驳回：停止自动打回，进入 `escalated`，交主会话决定继续/终止/交给用户。

---

## 10. 用户界面

### 10.1 总体

- 侧边栏一级导航：**主聊天 / 任务看板 / 状态机 / 设置**；默认进入主聊天。
- 主聊天中心：模型选择器（当前主会话模型/思考深度）、消息流、输入框、重置上下文入口。
- 执行/验收会话不在侧边栏；只能从任务详情打开。
- 技术形态：fork 的 Web 前端（apps/web）+ 工作系统 Client 插件；后期包 Electron。
- 视觉参考 dsh-context：深色卡片、KPI/图表化信息密度、干净的面板；主聊天仍为中心。

### 10.2 任务看板

- 8 列；默认未结任务；筛选/搜索/按工作目录分组。
- 卡片字段与详情抽屉见第 4.3 节。
- 实时刷新：监听任务状态变化事件（AI 完成、提交审核、验收结果等）推送更新，不轮询猜测。
- 桌面通知：任务完成、阻塞、需决策时可发系统通知（可配置开关）。

### 10.3 状态机

- 只读可视化：节点 + 合法边 + 各状态数量 + 点击过滤。
- 不提供编辑（改动需改代码）。

### 10.4 设置

- 8 组（见 6.3）；插件管理保留 DSH 能力。
- 数据维护：任务库位置、导出/备份（待确认细节）。

### 10.5 首次启动引导

- 检查 LLM 配置；无则引导添加服务商（DSH 插件配置入口）。
- 设置主会话/执行/验收默认模型、思考深度、预算。
- 创建/恢复唯一主会话，进入主聊天。
- 支持“重置主会话上下文”（清空历史，保留账本）。

---

## 11. 数据与存储

| 数据 | 存储 | 说明 |
|---|---|---|
| 任务书 | Markdown 文件 `<data>/tasks/TASK-0001-<slug>.md` | 人类可读、可备份 |
| 附件 | `<data>/tasks/attachments/<task_id>/` | 复制自原路径 |
| 账本（任务、汇报、验收、证据、会话映射） | SQLite `<data>/workstation.sqlite` | 单进程写入、支持查询 |
| 会话 | DSH session persistence | 执行/验收/主会话均持久化 |
| 配置 | DSH profile/settings | 模型沿用 DSH 配置；工作台设置单独存储 |
| worktree | `<data>/worktrees/<task_id>` | 合并后清理；中断/失败保留现场 |

- 任务记录永久保留；看板默认只看未结。
- 数据库 schema 只增不减；升级需要迁移。

---

## 12. DSH fork 裁剪

### 12.1 保留

- DSH 内核：session、agent、tools、system-prompt、llm、settings、workspace、storage、permission、sandbox、subagent、compaction、token-meter、client 插件与插槽机制。
- 官方编码能力：保留 standard 大部分能力（文件、搜索、shell、jobs、web、skill、todo、subagent、compaction、plan-mode、goal、workflow、office 等），供执行会话按需与插件扩展。
- 插件管理器：完整安装/启用/禁用/配置能力；bundle 规范与 DSH 对齐。

### 12.2 去掉/隐藏

- GitHub/Feishu 等无关业务插件（若引用）。
- 普通会话入口、多会话列表、切换预设等会破坏“只见四块”的 UI。
- schedule/goal/workflow 等在主会话与验收会话的角色预设中不挂载。
- 与工作台无关的默认页面、导航、欢迎页。

### 12.3 工作系统 bundle

- 名称（暂定）：`dsh-workstation`
- 组成：Host 插件（账本、任务生命周期、会话管理、工具、worktree、合并）、Client 插件（看板/状态机/设置/主聊天增强）、三个角色预设（main/worker/reviewer）。
- 第三方插件默认不影响三个角色；显式授权后才可加入。

---

## 13. 目录结构（开发与本机）

```
<当前工作区>/
  packages/…                 # fork 的 DSH 源码（0.2.2-rc.5）
  packages/workstation/…     # 工作系统 bundle（Host + Client + presets）
  reference/dsh-superagent/  # superagent 参考源码
  docs/design/               # 本文档与后续设计记录
  apps/…                     # 前端
  构建产物 → D:\dsh-workstation\app\
  运行数据 → D:\dsh-workstation\data\
```

安装后：

```
D:\dsh-workstation\
  app\          # 运行时代码、启动器
  data\         # tasks/、worktrees/、workstation.sqlite、DSH_HOME/profile、配置
```

---

## 14. 里程碑（草案）

| 阶段 | 内容 | 验收 |
|---|---|---|
| M0 设计 | 本文档确认 | 用户确认 |
| M1 基座 | 导入 rc.5 fork，移走参考代码，能构建并启动一个最小 DSH Web | 本地启动、打开空 UI |
| M2 工作系统内核 | 账本 SQLite、任务书八股、worktree、状态机、会话管理 | 不接 UI，用测试跑通任务全流程 |
| M3 三个角色 | 主会话预设与 7 工具、worker/reviewer 预设与工具、信号唤醒 | 端到端：一句命令 → 派发 → 执行 → 验收 → 合并 |
| M4 界面 | 侧边栏四页、看板 8 列、状态机、设置、引导 | 可操作、实时刷新 |
| M5 产品化 | 裁剪默认功能、启动器、安装到 D:\dsh-workstation\、桌面通知、备份 | 双击启动、全新数据目录可用 |
| M6 插件生态 | 验证第三方 bundle 安装与显式授权 | 装一个示例插件并通过设置授权生效 |

---

## 15. 待确认 / 风险

### 15.1 待确认

- 数据备份/导出的具体形态（导出任务库为 zip？SQLite 备份？）。
- 桌面通知的实现方式（Windows 原生 toast / 工作台内通知）。
- 主会话“重置上下文”的具体语义（清空历史 vs 归档旧历史到新会话）。
- 任务书附件的展示方式（详情页缩略图/下载）。
- 全局验收规范的编辑形态（Markdown 编辑器 / 表单）。
- 主题与品牌（图标、配色、窗口标题）。

### 15.2 风险

- **DSH fork 升级成本**：独立发行版后，跟进 DSH 官方升级需要合并上游；需保留 patch 边界。
- **自管会话的稳定性**：自管 worker/reviewer 会话、重启恢复、消息去重比原生 subagent 复杂；优先复用 superagent 已验证的 Executor/Effects 机制。
- **预算压缩的精确性**：DSH compaction 按模型窗口比例触发；实现会话级预算需要动态注入策略，需在 M2 做技术验证。
- **验收会话只读**：需要验证 DSH 沙箱/权限能否真正阻止写入，同时允许跑测试。
- **前端工作量**：fork apps/web 做四页工作台，比 client 插件更重；M1/M4 需控制范围。
- **“文字狱”校验的误伤**：主会话可能反复写不达标；需要清晰的结构化错误提示，让模型一次改对。

---

## 16. 设计原则

1. **机械优先**：凡是程序能校验的，不靠模型自觉；校验失败返回结构化错误，不静默通过。
2. **主会话极简**：只派、只收、只读、只写任务书；其他能力交给专用的执行/验收会话。
3. **留痕可追溯**：任务书、汇报、验收证据、会话、worktree、合并记录全保留。
4. **不封锁生态**：保留 DSH 插件规范与管理器；第三方能力必须显式授权进入角色会话。
5. **成本可控**：会话级预算、只显示用量、验收证据驱动，避免无意义的长上下文。
6. **不绕过**：任何校验失败都报错，不允许“先跑起来再说”的临时绕过。
