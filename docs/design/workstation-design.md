# dsh-workstation 设计文档

> 状态：实施中（端到端已跑通，收尾进行中）
> 最近更新：2026-12-10
> 项目英文名：dsh-workstation
> 项目中文名：dsh超级Agent工作台
> 基线：DeepSeek Harness 源码 0.2.2-rc.5（用户引用的 `deepseek-harness-dsh-v0.2.2-rc.5.zip`；历史设计文档，不代表当前运行版本）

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

### 6.3 配置项（设置页 10 组，已确认全要）

1. 模型与服务商（展示 DSH 已配置路由，选默认）
2. 会话默认（主/执行/验收：模型、思考深度、上下文预算）
3. 第三方插件授权（每角色允许加入的额外工具名，显式授权）
4. 验收规范（全局、可编辑）
5. 任务书校验规则（禁止词表、最小长度、清单格式）
6. 状态机（只读展示）
7. 任务库位置与数据维护（含“立即备份”）
8. 外观（主题/语言）
9. 通知（桌面通知开关，Windows 生效）
10. 插件管理（安装/禁用第三方插件；独立 UI 提供说明与授权入口，安装走 `dsh plugin`）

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
- 技术形态：**独立前端** `workstation/ui`（Vite + React），只通过 `/workstation/api` 与 Host 通信。
- **不基于 DSH 的客户端 UI**：不复用 `apps/web`、DSH client 插件、插槽、会话渲染或组件体系。DSH 只作为后端内核与会话执行器，避免前端被 DSH 的 UI 体系拖成屎山。
- 工作台 UI 是独立应用，后续可包 Electron；DSH 自带前端只保留作插件管理与调试入口，不作为工作台界面。
- 视觉参考 dsh-context：深色卡片、KPI/图表化信息密度、干净的面板；主聊天仍为中心。

### 10.2 任务看板

- 8 列；默认未结任务；筛选/搜索/按工作目录分组。
- 卡片字段与详情抽屉见第 4.3 节。
- 实时刷新：看板轮询 2s；主聊天使用 SSE（`/workstation/api/chat/stream`）接收消息与 turn 结束信号。
- 桌面通知：任务完成、阻塞、需决策时可发系统通知（可配置开关）。

### 10.3 状态机

- 只读可视化：节点 + 合法边 + 各状态数量 + 点击过滤。
- 不提供编辑（改动需改代码）。

### 10.4 设置

- 8 组（见 6.3）；插件管理入口暂链接到 DSH 默认 UI 的 Plugins 页面，后续再做独立管理页。
- 数据维护：任务库位置、导出/备份（待确认细节）。

### 10.5 首次启动引导

- 检查 LLM 配置；无则引导添加服务商（DSH 插件配置入口）。
- 设置主会话/执行/验收默认模型、思考深度、预算。
- 创建/恢复唯一主会话，进入主聊天。
- 支持“重置主会话上下文”（清空历史，保留账本）。

### 10.6 Host API 契约

独立前端只调用以下端点（全部在 `/workstation/api` 下，same-origin）：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/health` | 健康检查与是否需要引导 |
| GET | `/board?states=&limit=` | 看板分页 |
| GET | `/task/:id` | 任务详情（任务书、汇报、验收、审计） |
| POST | `/task/:id/action` | 停止/重试/取消/继续/终止 |
| GET/PUT | `/settings` | 工作台设置 |
| GET | `/models` | DSH 已配置的 provider/model/effort 列表 |
| GET | `/chat/history` | 主会话消息历史 |
| POST | `/chat/message` | 向主会话发送用户消息 |
| GET | `/chat/stream` | SSE：`message` / `turn-end` / `board` |
| GET | `/workstation/ui/*` | Host 托管的独立前端静态文件（index.html 回退） |

前端不直接依赖 DSH 的 Remote WebSocket 或 client 包；Host 负责把会话事件转成上述形状。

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
- 组成：Host 插件（账本、任务生命周期、会话管理、工具、worktree、合并、HTTP API）、独立前端 `workstation/ui`、三个角色预设（main/worker/reviewer）。
- 工作系统不以 DSH client 插件交付：不声明 `dsh.client`、不注册 DSH 插槽；UI 是独立 Vite 应用，由 Host 在 `/workstation/ui` 托管。
- 第三方插件默认不影响三个角色；显式授权后才可加入。

---

## 13. 目录结构（开发与本机）

```
<当前工作区>/
  packages/…                 # fork 的 DSH 源码（0.2.2-rc.5）
  apps/…                     # DSH 自带前端，仅作插件管理/调试，不作为工作台 UI
  workstation/
    src/host/                # 账本、任务、会话、工具、HTTP/SSE
    src/shared/              # 任务书/状态机等共享契约
    ui/                      # 独立工作台前端（Vite + React）
    cordis.patch.yml         # Host 插件 + 三个角色预设
  reference/dsh-superagent/  # superagent 参考源码
  docs/design/               # 设计记录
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

## 14. 里程碑

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| M0 设计 | 本文档确认，按“独立前端”“默认总工作区”修正 | 用户确认 | ✅ 完成 |
| M1 基座 | 导入 rc.5 fork，移走参考代码，构建并启动 | 本地启动 | ✅ 完成（全量构建 8 gate 通过） |
| M2 工作系统内核 | 账本、任务书八股、worktree、状态机、会话、恢复、清理 | 用测试与真实任务跑通全流程 | 🟢 约 90%（端到端已跑通；恢复硬化与 reviewer 证据顺序在收尾） |
| M3 三个角色 | 主会话 7 工具、worker 汇报/提问、reviewer 验收、三套预设 | 一句命令 → 派发 → 执行 → 验收 → 合并 | 🟢 约 85%（TASK-0001 真实跑通，含驳回一次后返工通过；三次驳回升级未测） |
| M4 独立前端 | `workstation/ui` 四页 + 引导 + SSE 流式 + 统计条 + 思维链 | 构建后在 Host 托管下可操作 | 🟢 约 90%（四页可用；Markdown 渲染与视觉细节待补） |
| M5 产品化 | 裁剪 DSH 前端、根重定向、启动器、安装到 D:\dsh-workstation、桌面壳、通知/备份 | 双击启动、全新数据目录可用 | 🟢 约 95%（安装、桌面壳、备份、通知、单实例锁与 Windows 误判修复完成；恢复/轮转未做） |
| M6 插件生态 | 验证第三方 bundle 安装与显式授权 | 装一个示例插件并授权生效 | 🟢 约 85%（示例插件安装、默认隔离、按角色授权已验证；worker/reviewer 端到端未跑） |

### 14.1 实施快照（2026-12-10）

**已验证**

- 端到端任务 `TASK-0001`：写任务书 → 自动建库（baseline `d5f82cf`）→ 派发 → worker 执行（3.7 GB worktree）→ 验收 **4 轮**（3 次驳回 → 第 3 次 `escalated` → 主会话 `continue` → 第 4 轮通过）→ 合并 `ad043d3` → `done`；产物回到活目录（整理报告、前/后文件清单 CSV、搬迁清单、工具脚本、分析图）。
- 自动建库：workdir 不是 git 仓库时自动 `git init` + `.gitignore` + baseline 提交；Windows `safe.directory` 按命令处理 dubious ownership；空仓库（只有 `.git` 没有 commit）会补 baseline；非法文件名（`nul` 等）拒绝并列路径；默认阈值 5 GiB / 50000 文件，可配置。
- 工具白名单跨平台 bug：Windows 只注册 `pwsh`，allow 名单硬编码 `bash` 导致 worker 会话创建失败；已修复为按平台选择 + `confine()` 过滤实际可见工具。
- 自动恢复：进程重启后 `restore()` 把 `running` 任务重新拉起，worker 收到 `[恢复]` 并继续执行（有会话日志与 turn 编号证据）；但存在“会话已建、任务书未送达”的崩溃窗口，正在硬化。
- 独立前端：聊天（流式正文 + 可折叠思维链 + 统计条）、看板 8 列、只读状态机、设置、首次引导、根路径 302；DSH 自带 `web-runtime`/`modules` 已禁用。
- 合并收尾：`mergeCommit` 回读 `HEAD`、worktree/分支清理、失败只审计不改终态；17 个测试通过。

**收尾中**

- `reviewer.ts` 在合并后取 diff，worktree 已删导致证据为空；需把 diff 计算挪到合并前。
- `restore()` 补发任务书、`recover` 审计事件、lease 冲突不误判、`/health` 恢复状态。
- TASK-0001 的历史残留 worktree/分支需手动清理一次（新代码只对之后的合并生效）。

**已完成（M5 安装）**

- 安装到 `D:\dsh-workstation`：`app\runtime`（755 MB，零链接）、`app\workstation`（bundle + ui/dist）、`app\start.ps1`、`data\`（DSH_HOME）。
- 独立启动验证：`node runtime\...\bin.js --version` = `0.2.2-rc.5`；`start.ps1 -Port 18082` 后 health 200 `ready:true`、`/` 302、UI 200、`workstation.sqlite` 生成。
- `data\workstation\settings.json` 预置三角色模型（deepseek-official / deepseek-flash / high）与默认总工作区 `D:\DSH-Files-v2`。
- 桌面壳：桌面/开始菜单快捷方式「DSH 超级 Agent 工作台」；`launch.ps1` 自动带 key、起服务、等 health、用 Edge 应用窗口打开；`stop.ps1` 一键停止；图标现画。
- 聊天 Markdown：标题、粗体、行内代码、代码块、列表、引用、http/https 链接；React 节点输出、HTML 转义，历史与流式都生效。
- 备份与运维：`POST /workstation/api/backup`（SQLite `VACUUM INTO` + tasks + settings）；`<dataDir>/.workstation.pid` 单实例锁；任务进入待验收/阻塞/需决策/完成时的 Windows 桌面通知（审计游标去重，可开关）。
- 插件生态：安装示例插件后默认不进角色会话；`extraTools.main/worker/reviewer` 显式授权后按角色加入；设置页已提供通知开关、立即备份、三角色授权输入。
- 单实例锁修复：Windows 不再用 `process.kill` 判断存活，改为 `tasklist` + 命令行标记校验；锁文件记录 `PID + startedAt`，旧格式兼容；46 个测试通过。
- 服务商与凭据：CUCC 复用 Desktop 的 mac-tunnel 20010 隧道；`CUCC_API_KEY`/`DEEPSEEK_API_KEY` 存入工作台 DSH 的 `.credentials.yaml` refs，启动不再读桌面 txt；cucc provider 配置留在安装目录 profile patch，重装保留用户层；切换服务商即时作用于当前主会话，重置后保持。
- 管理界面：根 `/` 归 DSH（token→cookie），工作台固定 `/workstation/ui/`；启动只开工作台窗口，设置页 `/manage` 按需打开 DSH 管理界面（插件/模型服务商）。

**未完成（已知限制）**

- M6 的 worker/reviewer 端到端授权验证与示例工具真实调用（当前用主会话/worker-only 对照证明隔离与授权）。
- 备份的恢复流程与保留轮转；通知在真实任务事件上的触发验证（Host 已单测触发逻辑）。
- 会话级预算精确守卫（仍复用 DSH 全局 compaction 策略）。
- Electron 升级（当前桌面壳是 Edge 应用窗口，零额外依赖）。
- 安全重启固化流程（排空 → flush → 验尸）。

---

## 15. 待确认 / 风险

### 15.1 待确认

- 数据备份/导出的具体形态（导出任务库为 zip？SQLite 备份？）。
- 桌面通知的实现方式（Windows 原生 toast / 工作台内通知）。
- 任务书附件的展示方式（详情页缩略图/下载）。
- 三次驳回升级后，主会话“继续/终止/交给用户”的界面呈现方式。
- 安装后的启动器形态（快捷方式 / 开机自启 / 托盘）。
- 主题与品牌（图标、配色、窗口标题）。

### 15.2 风险

- **DSH fork 升级成本**：独立发行版后，跟进 DSH 官方升级需要合并上游；需保留 patch 边界。
- **恢复的崩溃窗口**：`dispatch` 在“会话已建、任务书未送达”时被杀，会留下 running 但无任务书的中间态；`restore()` 正在补“检测并补发任务书”。
- **恢复期并发**：恢复尚未完成时前端仍可点 retry；`/health` 正在加 `restoring/ready`，前端随后禁用动作。
- **单实例与租约**：同一 `dataDir` 起两个工作台会在会话租约上冲突；需要单实例锁，且 lease 冲突不能误判为任务失败。
- **合并后的证据顺序**：`reviewer.ts` 先合并、后取 diff，worktree 已删导致证据为空；需把 diff 计算挪到合并前。
- **验收会话只读**：为能跑构建/测试，reviewer 目前是 `danger-full-access` + 无写工具 + 系统提示约束，不是硬只读。
- **预算压缩的精确性**：DSH compaction 按模型窗口比例触发；会话级预算仍靠全局策略，未做到每任务精确守卫。
- **前端 Markdown 渲染**：当前聊天正文按纯文本渲染，`**bold**`、代码块、列表尚未排版。
- **安全重启流程**：目前靠手动 kill；“排空 → flush → 验尸 → 启动”的流程尚未固化成脚本。

---

## 16. 设计原则

1. **机械优先**：凡是程序能校验的，不靠模型自觉；校验失败返回结构化错误，不静默通过。
2. **主会话极简**：只派、只收、只读、只写任务书；其他能力交给专用的执行/验收会话。
3. **留痕可追溯**：任务书、汇报、验收证据、会话、worktree、合并记录全保留。
4. **不封锁生态**：保留 DSH 插件规范与管理器；第三方能力必须显式授权进入角色会话。
5. **成本可控**：会话级预算、只显示用量、验收证据驱动，避免无意义的长上下文。
6. **不绕过**：任何校验失败都报错，不允许“先跑起来再说”的临时绕过。
7. **前后端解耦**：UI 只通过 `/workstation/api` 与 Host 通信，不 import DSH 前端包、不注册 DSH 插槽；DSH 的 UI 体系不进入工作台。
