/**
 * Workstation runtime: composes the ledger, task service, managed sessions,
 * HTTP API, tools, and the ledger reminders; restores unfinished work after a
 * restart and routes session signals back into the task state machine.
 *
 * @module dsh-workstation/host/runtime
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId, TurnEndReason } from '@deepseek-ai/dsh-session'
// Write-lease refusal is a value class: `restore()` uses it to tell "another
// instance still owns this session" apart from a genuine recovery failure.
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
// `scopeParentOf` reads the enclosing scope key of an agent, which is where a
// preset's tools live; see `allowedTools`.
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
// Declaration import: merges `ctx.tokenMeter` into the context. The workstation
// package does not depend on every harness package it only reads types from, so
// the source module is named directly instead of the published package.
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type { BoardPage, ChatStats, ModelSnapshot, ReviewRecord, TaskRecord, TaskReport, TaskState, WorkstationSettings } from '../shared/types.ts'
import { OPEN_STATES } from '../shared/types.ts'
import { BackupService, type BackupResult } from './backup.ts'
import type { StateEvent, TaskRow } from './ledger.ts'
import { TaskService } from './tasks.ts'
import { ResearchService } from './research-service.ts'
import { ResearchPart35Service } from './research-part35-service.ts'
import { summarizeResearchWithModel } from './research-summary.ts'
import { SettingsStore } from './settings.ts'
import { applyModel, SessionManager } from './sessions.ts'
import { SandboxBoundary } from './sandbox.ts'
import {
  MAX_CHAT_CHARS, chatMessageOf, registerHttp,
  type BoardAction, type ChatMessage, type ChatModelPatch, type ModelInfo, type WorkstationApi,
} from './http.ts'
import { registerUi } from './ui-static.ts'
import { registerTools, toolNamesFor, type ToolRole } from './tools/index.ts'

/** Plugin configuration. */
export interface RuntimeConfig {
  /** Absolute data directory. */
  readonly dataDir: string
  /** Installation sandbox directory; defaults to the sibling `sandbox/` of the data root. */
  readonly sandboxDir?: string
  /** Installed bundle directory; defaults to `app/` beside the sandbox. */
  readonly appDir?: string
}

/** Ownership marker written into the data directory by {@link WorkstationRuntime}. */
const LOCK_FILE = '.workstation.pid'

/**
 * Substrings that identify a workbench in a process command line.
 *
 * Windows reuses process ids, so a live PID recorded in the marker is not proof
 * that the recorded process still owns the directory: the same number can
 * belong to an unrelated program months later. The command line is the cheapest
 * identity signal, and a workbench always carries one of these strings because
 * it runs from `bin.js` inside a `dsh` / `workstation` installation.
 */
const WORKBENCH_COMMAND_MARKERS = ['bin.js', 'workstation', 'dsh']

/** Milliseconds `tasklist` may take before the existence check counts as failed. */
const TASKLIST_TIMEOUT_MS = 5_000

/** Milliseconds PowerShell may take before the command-line read counts as failed. */
const COMMAND_LINE_TIMEOUT_MS = 10_000

/** Tasks scanned per page when turning audit rows into notifications. */
const NOTIFY_SCAN_PAGE = 200

/** Tasks scanned on one notification sync, newest activity first. */
const NOTIFY_SCAN_LIMIT = 200

/**
 * Toast copy for the states a user must act on; every other state stays silent.
 *
 * `submitted` waits for a verdict, `blocked` waits for an answer, `escalated`
 * waits for a decision, and `done` is the end of the task.
 */
const NOTIFICATION_COPY: Readonly<Partial<Record<TaskState, { readonly title: string; readonly detail: string }>>> = {
  submitted: { title: '任务待验收', detail: '已提交，等待验收' },
  blocked: { title: '任务需要决策', detail: '执行会话被阻塞，等你回答' },
  escalated: { title: '任务已升级', detail: '需要人工处理' },
  done: { title: '任务已完成', detail: '已合并或归档' },
}

/** Main entry of the workbench Host plugin. */
export class WorkstationRuntime implements WorkstationApi {
  private readonly ctx: Context
  private readonly config: RuntimeConfig
  private readonly settingsStore: SettingsStore
  /** Strict path boundary shared by tools, sessions, and task worktrees. */
  private readonly boundary: SandboxBoundary
  private readonly tasks: TaskService
  /** Independent research mode (own tables, own process admission, own restore). */
  private readonly research: ResearchService
  /** Part 3.5 imported project service (own p35_* tables, same dataDir). */
  private readonly part35: ResearchPart35Service
  private readonly sessions: SessionManager
  /** Names the live main-session generation so a reset survives a restart. */
  private readonly mainIdFile: string
  /** Data-directory ownership marker; see {@link WorkstationRuntime.acquireDataDirLock}. */
  private readonly lockFile: string
  /** Writer of timestamped data-directory backups. */
  private readonly backups: BackupService
  private readonly disposers: (() => void)[] = []
  /** Live agents already confined, so a second pass cannot register twice. */
  private readonly confined = new WeakSet<Agent>()
  /** Unusable workspace root already reported, so one condition warns once. */
  private warnedWorkspaceRoot?: string
  private lastReminderAt = 0
  /** Last active stale wake-up; throttles new signatures. */
  private lastStalePokeAt = 0
  /** Task id → the state/activity signature already reminded once. */
  private readonly stalePoked = new Map<string, string>()
  private staleTimer?: NodeJS.Timeout
  private started = false
  /**
   * True once teardown ran. `TaskService.close()` closes the ledger, and
   * `node:sqlite` throws when a database is closed twice, so teardown must run
   * exactly once: a failed `start()` tears down through the plug-in disposer as
   * well, which would otherwise close the ledger a second time.
   */
  private stopped = false
  /** True while this process owns {@link WorkstationRuntime.lockFile}. */
  private lockHeld = false
  /** Canonical installation sandbox directory. */
  get sandboxDir(): string {
    return this.boundary.sandboxDir
  }
  /**
   * Highest audited event id already turned into a desktop toast.
   *
   * The audit trail is the source, not the current task state: one turn can
   * move a task `running` → `submitted` → `reviewing` before the next observer
   * runs, and only the audit rows still name the transition the user should
   * hear about. Event ids are global and monotonic, so one cursor makes every
   * toast unique across turn ends, timer ticks, and start-up recovery, and never
   * swallows a transition that happened before the task was first scanned.
   */
  private lastNotifiedEvent = 0
  /**
   * True while {@link WorkstationRuntime.restore} brings recorded work back
   * after a restart. `/health` exposes it so a caller can tell "still
   * recovering" from "no unfinished work".
   */
  private restoring = false
  /**
   * True once the main session exists: the workbench can accept prompts even
   * while task recovery is still running.
   */
  private ready = false

  constructor(ctx: Context, config: RuntimeConfig) {
    this.ctx = ctx
    this.config = config
    this.mainIdFile = join(config.dataDir, 'main-session-id')
    this.lockFile = join(config.dataDir, LOCK_FILE)
    this.settingsStore = new SettingsStore(config.dataDir)
    const dataDir = resolve(config.dataDir)
    const defaultSandbox = basename(dataDir).toLowerCase() === 'workstation'
      ? join(dirname(dirname(dataDir)), 'sandbox')
      : join(dirname(dataDir), 'sandbox')
    const sandboxDir = config.sandboxDir === undefined ? defaultSandbox : config.sandboxDir
    const appDir = config.appDir ?? join(dirname(resolve(sandboxDir)), 'app')
    const settings = this.settingsStore.get()
    this.boundary = new SandboxBoundary({
      sandboxDir,
      appDir,
      dataDir,
    })
    if (this.boundary.isWorkspaceCandidate(settings.workspaceRoot)) this.boundary.setWorkspaceRoots([settings.workspaceRoot])
    this.backups = new BackupService(config.dataDir, this.boundary.metadataDir)
    this.tasks = new TaskService({
      dataDir: config.dataDir,
      sandboxDir: this.boundary.sandboxDir,
      boundary: this.boundary,
      defaultModel: () => this.settingsStore.get().roles.worker.model,
    })
    this.research = new ResearchService({
      dataDir: config.dataDir,
      // The default is off; when the user enables research summaries, use the
      // existing main-role provider/model through ctx.llm.stream (no session).
      summaryProvider: facts => summarizeResearchWithModel(ctx.llm, this.settingsStore.get().roles.main.model, facts),
      summaryTimeoutMs: 10_000,
    })
    this.part35 = new ResearchPart35Service({ dataDir: config.dataDir })
    this.sessions = new SessionManager({
      ctx,
      // SessionManager keeps the main cwd as its declared default; every
      // `ensure('main', …)` re-resolves it through `workspaceRootOf`.
      mainCwd: this.workspaceRootOf(this.settingsStore.get()),
      modelOf: role => this.settingsStore.get().roles[role].model,
      boundary: this.boundary,
    })
  }

  /**
   * Mount the runtime.
   *
   * The first statement claims the data directory: two workbenches writing one
   * ledger would corrupt task state, so a live owner aborts start-up before
   * anything is registered. Every later failure releases the claim through
   * {@link WorkstationRuntime.stop}, which leaves no stale marker behind.
   */
  async start(): Promise<void> {
    if (this.started) return
    this.acquireDataDirLock()
    this.started = true
    try {
      await this.mount()
    } catch (error) {
      // 启动失败必须交还数据目录，否则失败的进程会一直占着它，
      // 直到用户手工删掉 pid 文件。
      this.stop()
      throw error
    }
  }

  /**
   * Register the HTTP API, UI, role tools, and session signals, then restore
   * unfinished work.
   *
   * Split out of {@link WorkstationRuntime.start} so the data-directory claim
   * is taken before any registration and released on every failure path.
   */
  private async mount(): Promise<void> {
    const ctx = this.ctx

    // Research recovery runs independently of development-session restore.
    // It only observes processes without a valid execution authorization.
    await this.research.start()
    await this.part35.start()

    // HTTP API for the board, task details, actions, settings, chat, and models.
    this.disposers.push(registerHttp(ctx, this, this.research, this.part35))

    // The workbench UI itself. A checkout without a UI build keeps running:
    // registerUi warns and registers nothing.
    this.disposers.push(await registerUi(ctx))

    // Role tools: register globally, then confine each managed session to its role set.
    this.disposers.push(registerTools(ctx, { tasks: this.tasks, sessions: this.sessions, dataDir: this.config.dataDir, settings: this.settingsStore, boundary: this.boundary }))
    this.disposers.push(ctx.on('agent/created', ({ agent }) => {
      this.confine(agent)
    }))
    for (const agent of ctx.agents.list()) this.confine(agent)

    // Session signals: worker and reviewer turns feed the task state machine.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return
      this.onTurnEnd(session.header.id, String(event.data.reason))
      // A turn end is where every transition the turn caused has reached the
      // ledger, so the toasts for it are raised here — including the ones a
      // main-session turn's board action produced.
      this.syncNotifications(true)
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      const taskId = taskIdOf(agent.id)
      if (taskId === undefined) return
      const task = this.tasks.ledger.get(taskId)
      if (task === undefined || task.state === 'cancelled' || task.state === 'done') return
      this.tasks.forceState(taskId, 'failed', `session error: ${String(error)}`)
      void this.sessions.wakeMain(`TASK ${taskId} 执行会话出错，任务已标记失败：${String(error)}`).catch(() => {})
    }))

    // Ledger reminders: a time-context-style pre-step injection on the main session.
    this.disposers.push(ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || signal.aborted) return decision
      if (agent.id !== this.sessions.mainSessionId) return decision
      const reminder = this.reminder()
      if (reminder === undefined) return decision
      this.lastReminderAt = Date.now()
      return { ...decision, messages: [...decision.messages, createUserMessage({ content: [{ type: 'text', text: reminder }], source: { kind: 'user' } })] }
    }, { prepend: true }))

    // Anomaly wake-ups: stale submitted/escalated tasks poke the main session.
    this.staleTimer = setInterval(() => {
      this.pokeStale()
      // A transition that arrives without a turn end (a system-forced state, a
      // late tool result) still reaches the user on the next tick.
      this.syncNotifications(true)
    }, 60_000)
    this.staleTimer.unref?.()
    this.disposers.push(() => { if (this.staleTimer !== undefined) clearInterval(this.staleTimer) })

    // Ensure the single main session and restore unfinished work. A previous
    // run may have retired an earlier generation, so the live id is read back
    // first: otherwise a restart would resume the log a reset retired.
    const storedMain = await this.readMainSessionId()
    if (storedMain !== undefined) this.sessions.restoreMain(storedMain)
    await this.sessions.ensure('main', this.workspaceRootOf(this.settingsStore.get()), 'dsh-workstation 主会话')
    // The main session is up: the workbench answers prompts from here on, so
    // `ready` is set before task recovery starts. Recovery only moves
    // `restoring`, which lets a caller wait for settled task states.
    this.ready = true
    // Seed the audit cursor over the whole ledger: every transition recorded
    // so far is history, not news, so it must not replay as a burst of toasts.
    this.syncNotifications(false)
    await this.restore()
    // Recovery itself can escalate or fail a task; those transitions happen
    // under this process, and the user must see them.
    this.syncNotifications(true)
  }

  /** Dispose timers and registrations, and give the data directory back. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.ready = false
    this.restoring = false

    for (const dispose of this.disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        // best-effort teardown
      }
    }
    try {
      this.tasks.close()
    } finally {
      // 无论关闭台账是否报错，都必须交还数据目录：留下的 pid 文件会让
      // 下一次启动误判“有人占用”。
      try {
        this.research.close()
      } finally {
        try {
          this.part35.close()
        } finally {
          this.started = false
          this.releaseDataDirLock()
        }
      }
    }
  }

  /**
   * Claim the data directory for this process.
   *
   * The marker is a file, not an OS lock, so it only answers one question: is
   * another live workbench pointed at this data directory? A PID that no longer
   * runs (a crash, a kill, a reboot between runs) is overwritten instead of
   * blocking start-up forever. The session store's own write lease still guards
   * session logs; this claim only keeps two instances from sharing one ledger.
   *
   * Liveness goes through {@link isProcessAlive}, never through a bare
   * `process.kill` answer: on Windows that call reports `EPERM` for PIDs the
   * process table no longer holds, and trusting it keeps a crashed instance
   * blocking every later start-up until the user deletes the marker by hand.
   * @throws when the recorded holder is alive and is not this process.
   */
  private acquireDataDirLock(): void {
    const holder = this.readLockHolder()
    if (holder !== undefined && holder.pid !== process.pid) {
      const warn = (message: string): void => {
        this.ctx.logger.warn('%s', message)
      }
      if (isProcessAlive(holder.pid, { warn })) {
        throw new Error(`另一个工作台正在使用该数据目录 (PID ${String(holder.pid)})：${this.config.dataDir}`)
      }
      // 持有进程已经退出（崩溃、被杀、两次运行之间重启）：留下的是陈旧标记，
      // 覆盖它并留下诊断线索，免得用户以为又需要手工删锁文件。
      this.ctx.logger.warn(
        'dsh-workstation: 数据目录锁的持有进程已不在 (PID %s, 启动于 %s)，覆盖锁文件：%s',
        String(holder.pid),
        holder.startedAt ?? '未记录',
        this.lockFile,
      )
    }
    mkdirSync(this.config.dataDir, { recursive: true })
    writeFileSync(this.lockFile, serializeLockHolder(process.pid, new Date().toISOString()), 'utf8')
    this.lockHeld = true
  }

  /**
   * Release the data-directory claim, but only when the marker is still ours.
   *
   * Another instance may legitimately own the directory by the time this one
   * stops; deleting its marker would let a third instance start.
   */
  private releaseDataDirLock(): void {
    if (!this.lockHeld) return
    this.lockHeld = false
    if (this.readLockHolder()?.pid !== process.pid) return
    try {
      rmSync(this.lockFile, { force: true })
    } catch (error) {
      // 删除失败只影响下一次启动的判断，不能阻断卸载流程。
      this.ctx.logger.warn('dsh-workstation: cannot remove the data-directory lock %s: %s', this.lockFile, String(error))
    }
  }

  /**
   * Read the owner recorded in the lock file.
   * @returns the recorded owner, or `undefined` when the file is absent,
   * unreadable, or does not start with a positive integer PID.
   */
  private readLockHolder(): LockHolder | undefined {
    try {
      return parseLockHolder(readFileSync(this.lockFile, 'utf8'))
    } catch {
      // 文件不存在或不可读：按“没有占用者”处理，由调用方写入自己的 PID。
      return undefined
    }
  }

  /** Confine one managed session to its role's tool set. */
  private confine(agent: Agent): void {
    const id = agent.id
    const role: ToolRole | undefined = id === this.sessions.mainSessionId ? 'main'
      : id.startsWith('dsh-workstation-worker-') ? 'worker'
        : id.startsWith('dsh-workstation-reviewer-') ? 'reviewer'
          : undefined
    if (role === undefined) return
    this.sessions.enforceRole(agent, role)
    // The `agent/created` listener and the start-up sweep can both reach one
    // session; a second registration would throw on the duplicate section name.
    // The effect lives in the agent's own scope, so it has to be keyed by the
    // agent object: a disposed and recreated agent is a new one and registers
    // again.
    if (this.confined.has(agent)) return
    this.confined.add(agent)
    const allow = this.allowedTools(agent, role)
    if (allow.length === 0) {
      // Fail closed: an empty allow hides every tool from this agent. The role
      // tools are registered before any agent is announced, so an empty list
      // means the composition itself is broken, and a tool-less session must be
      // reported rather than silently left unrestricted.
      this.ctx.logger.warn(
        'dsh-workstation: %s session %s sees none of its tools; it starts without tools',
        role,
        id,
      )
    }
    agent.ctx.effect(() => agent.ctx.tools.restrict({ allow }))
    if (role === 'main') this.confineWorkspace(agent)
  }

  /**
   * Names one role may call, limited to the tools this agent can actually see.
   *
   * A role list names the official DSH tools the role keeps, but which of them
   * the running composition mounts varies: the bundle's presets register the
   * shell tool as `pwsh` on Windows and `bash` elsewhere. `tools.restrict()`
   * rejects a whole call that names a tool it cannot resolve, so one absent
   * name would fail the session creation. Filtering against the registry keeps
   * the restriction exact on every platform and preset.
   *
   * The role's names are merged with the tools the user authorized for that
   * role in settings, which is how an installed plugin reaches a session: the
   * plugin registers globally, and only the authorization names its tool for
   * one role. Settings are read when a session is created, so a grant applies
   * to the next session, not to one already running.
   *
   * The preset's tools are read through the parent scope: the global view
   * misses them, while the agent's own view also holds agent-local
   * registrations such as `subagent`, which `restrict()` refuses to name.
   * @param agent - live agent being confined.
   * @param role - session role of that agent.
   * @returns the role's tool names this agent can see, in disclosure order.
   */
  private allowedTools(agent: Agent, role: ToolRole): readonly string[] {
    const parent = scopeParentOf(agent)
    return toolNamesFor(role).filter(name => agent.ctx.tools.get(name, parent) !== undefined)
  }

  /**
   * Register the main session's dynamic workspace-root prompt section.
   *
   * The text is a provider rather than a constant: the user may repoint the
   * root while the session lives, and the next request must carry the new
   * value. The section is registered in the agent's own scope, so disposing
   * the agent removes it and no worker or reviewer ever sees it.
   * @param agent - the live main-session agent.
   */
  private confineWorkspace(agent: Agent): void {
    agent.ctx.effect(() => agent.ctx.systemPrompt.section({
      name: 'workstation:workspace',
      order: 9970,
      text: () => this.workspacePromptText(),
    }))
  }

  /** Use the currently granted root only while it remains usable. */
  private isBoundaryWorkspace(root: string): boolean {
    return this.boundary.workspaceRoots.length > 0 && this.boundary.isWorkspaceCandidate(root)
  }

  /** A missing or revoked workspace leaves only the installation sandbox. */
  private workspaceRootOf(settings: WorkstationSettings): string {
    const root = settings.workspaceRoot
    if (!root) return this.boundary.sandboxDir
    if (this.isBoundaryWorkspace(root)) {
      this.warnedWorkspaceRoot = undefined
      return this.boundary.assertDirectory(root)
    }
    // One warning per distinct unusable value: start-up, a reset, and a cold
    // chat send all resolve the same root within one run.
    if (this.warnedWorkspaceRoot !== root) {
      this.warnedWorkspaceRoot = root
      this.ctx.logger.warn(
        'dsh-workstation: workspaceRoot %s is not an existing absolute directory; the main session falls back to %s',
        root,
        this.boundary.sandboxDir,
      )
    }
    return this.boundary.sandboxDir
  }

  /**
   * Text of the main session's workspace-root section.
   *
   * Two variants keep the instruction truthful: a usable root is described as
   * the browsing root the task books start from, an unusable one is described
   * as the current fallback so the model never plans work in a directory the
   * session cannot browse.
   * @returns the section text for the next prompt assembly.
   */
  private workspacePromptText(): string {
    const root = this.settingsStore.get().workspaceRoot
    if (this.isBoundaryWorkspace(root)) {
      return [
        `你的默认工作区根是 ${root}。`,
        `主会话可以用 read_file 只读查看任意普通主机文件；凭据、工作台运行数据、安装代码、.git 和硬链接不开放。写入仍只允许 sandbox（${this.boundary.sandboxDir}）或已配置工作区内的文件；worker 和 reviewer 的权限不变。`,
        '写任务书时，任务书的 workdir 优先从这个根下面选，必须是已存在的绝对目录；不在任何 git 仓库内时，系统会自动 git init 并创建基线提交（设置里可关闭），超过体积或文件数上限、存在 Windows 非法文件名、或 git 初始化失败会返回结构化错误。',
        '不要修改工作台数据目录、安装代码或系统临时目录：会话日志、任务台账与 settings.json 都由工作台自己管理。',
      ].join('\n')
    }
    return [
      `当前没有可用的默认工作区根（设置为：${root.length === 0 ? '空' : root}），主会话 cwd 暂时回退到安装沙箱 ${this.boundary.sandboxDir}。`,
      `主会话仍可用 read_file 只读查看任意普通主机文件（凭据、工作台运行数据、安装代码、.git 和硬链接不开放）；写入仍只允许 sandbox（${this.boundary.sandboxDir}）内的文件；worker 和 reviewer 的权限不变。设置页可添加一个不包含应用/数据的已存在工作区根。`,
      '不要修改工作台数据目录、安装代码或系统临时目录。',
    ].join('\n')
  }

  /** Handle a turn ending in a managed session. */
  private onTurnEnd(sessionId: string, reason: string): void {
    const taskId = taskIdOf(sessionId)
    if (taskId === undefined) return
    const task = this.tasks.ledger.get(taskId)
    if (task === undefined) return
    if (sessionId.startsWith('dsh-workstation-worker-') && task.state === 'running') {
      const reports = this.tasks.ledger.reports(taskId)
      const latest = reports.at(-1)
      if (latest === undefined || latest.kind === 'progress') {
        // The worker stopped without submitting for review: record the fallback
        // instead of silently passing the task.
        this.tasks.ledger.appendReport(taskId, {
          at: new Date().toISOString(),
          kind: 'progress',
          summary: `执行会话轮次结束（${reason}），未提交验收；请检查是否需要继续或停止。`,
          artifacts: [],
          verification: [],
          unstructured: true,
        })
        void this.sessions.wakeMain(`TASK ${taskId} 执行会话本轮结束但未提交验收（${reason}）。`).catch(() => {})
      }
    }
    if (sessionId.startsWith('dsh-workstation-reviewer-') && task.state === 'reviewing') {
      this.tasks.ledger.appendReview(taskId, {
        at: new Date().toISOString(),
        round: task.reviewRound + 1,
        verdict: 'reject',
        reason: `验收会话轮次结束但未给出结论（${reason}），按缺证据驳回。`,
        evidence: [],
        checks: [],
      })
      this.tasks.forceState(taskId, 'rejected', 'reviewer ended without a verdict')
      void this.sessions.wakeMain(`TASK ${taskId} 验收会话未给出结论，已按缺证据驳回。`).catch(() => {})
    }
  }

  /** Build the main-session ledger reminder, or `undefined` when not due. */
  private reminder(): string | undefined {
    const interval = this.settingsStore.get().ledgerReminderMinutes * 60_000
    if (Date.now() - this.lastReminderAt < interval) return undefined
    const open = this.tasks.openTasks()
    if (open.length === 0) return undefined
    const lines = open.slice(0, 20).map(task => `- ${task.id} [${task.state}] ${task.title}（最近活动 ${task.lastActivityAt}）`)
    return `[账本提醒] 当前未结任务 ${open.length} 个：\n${lines.join('\n')}\n需要详情时调用 task_board；不要凭记忆判断任务状态。`
  }

  /** Wake the main session when a task has been waiting too long. */
  private pokeStale(): void {
    const settings = this.settingsStore.get()
    const allowed = new Set<TaskState>(settings.staleReminderStates)
    // An empty whitelist of states is the explicit "do not wake me" switch.
    if (allowed.size === 0) return
    const now = Date.now()
    if (now - this.lastStalePokeAt < settings.staleReminderCooldownMinutes * 60_000) return
    const whitelist = new Set(settings.staleReminderTaskWhitelist)
    const threshold = now - settings.staleTaskMinutes * 60_000
    const open = this.tasks.openTasks()
    // Drop signatures for tasks that left the open set, so a reused id is not
    // silently considered already reminded.
    const openIds = new Set(open.map(task => task.id))
    for (const id of this.stalePoked.keys()) {
      if (!openIds.has(id)) this.stalePoked.delete(id)
    }
    const due = open.filter(task => {
      if (!allowed.has(task.state)) return false
      if (whitelist.size > 0 && !whitelist.has(task.id)) return false
      if (Date.parse(task.lastActivityAt) >= threshold) return false
      // One reminder per (task, state, activity) tuple: a task that stays in the
      // same stalled state is never repeated, while a real transition or new
      // activity can legitimately remind again.
      return this.stalePoked.get(task.id) !== `${task.state}:${task.lastActivityAt}`
    })
    if (due.length === 0) return
    for (const task of due) this.stalePoked.set(task.id, `${task.state}:${task.lastActivityAt}`)
    this.lastStalePokeAt = now
    const summary = due.map(task => `${task.id}（${task.state}）`).join('、')
    void this.sessions.wakeMain(
      `[异常提醒] 以下任务长时间未推进：${summary}。同类停滞只提醒一次；检查后继续、终止或交给用户。`,
    ).catch(() => {})
  }

  /**
   * Raise desktop toasts for audit rows this process has not seen before.
   *
   * The audit trail is the source, not the current task state: one turn can
   * move a task through `submitted` and `reviewing` before the next observer
   * runs, and only the audit rows still name the transition the user should
   * hear about. Event ids are global and monotonic, so one cursor makes each
   * toast unique no matter how often this runs — every turn end, the stale
   * timer, and start-up recovery.
   * @param toast - whether new transitions raise a notification. Start-up seeds
   * the cursor with `false`, over the whole ledger, so restarted tasks do not
   * replay their history as a burst of toasts.
   */
  private syncNotifications(toast: boolean): void {
    if (!this.started) return
    const audit = this.readAudit(toast ? NOTIFY_SCAN_LIMIT : Number.POSITIVE_INFINITY)
    let newest = this.lastNotifiedEvent
    for (const { task, events } of audit) {
      for (const event of events) {
        if (event.id > newest) newest = event.id
        if (event.id <= this.lastNotifiedEvent) continue
        // A `recover` row audits a state back to itself; that is not a change.
        if (event.from === event.to) continue
        if (toast) this.notifyState(task, event)
      }
    }
    this.lastNotifiedEvent = newest
  }

  /**
   * Read the audit trail of the scanned task window.
   *
   * Pages are ordered by newest activity, so the window holds every task that
   * can have produced a new event since the previous scan. The start-up seed
   * passes an unbounded limit so the cursor starts above every recorded row: a
   * partial window would leave older rows above the cursor and replay them once
   * their task entered the window.
   * @param limit - maximum number of tasks to read (`Infinity` for all).
   * @returns each task with its audit trail, oldest row first.
   */
  private readAudit(limit: number): { readonly task: TaskRow; readonly events: readonly StateEvent[] }[] {
    const audit: { readonly task: TaskRow; readonly events: readonly StateEvent[] }[] = []
    let offset = 0
    while (audit.length < limit) {
      const size = Math.min(NOTIFY_SCAN_PAGE, limit - audit.length)
      let rows: readonly TaskRow[]
      try {
        rows = this.tasks.ledger.list([], size, offset).rows
      } catch (error) {
        this.ctx.logger.warn('dsh-workstation: cannot read the ledger for notifications: %s', String(error))
        break
      }
      for (const task of rows) {
        try {
          audit.push({ task, events: this.tasks.ledger.events(task.id) })
        } catch (error) {
          this.ctx.logger.warn('dsh-workstation: cannot read the audit trail of %s: %s', task.id, String(error))
        }
      }
      offset += rows.length
      // A short page is the end of the ledger; a full page means more tasks.
      if (rows.length < size) break
    }
    return audit
  }

  /**
   * Raise one desktop toast for a transition the user has to act on.
   * @param row - task whose state changed; supplies the toast body.
   * @param event - the audited transition that just happened.
   */
  private notifyState(row: TaskRow, event: StateEvent): void {
    const copy = NOTIFICATION_COPY[event.to]
    if (copy === undefined) return
    this.toast(copy.title, `${row.id} ${row.title}（${copy.detail}）`)
  }

  /**
   * Raise one Windows desktop toast off the caller's critical path.
   *
   * Notification is best effort by contract: a machine without PowerShell, a
   * disabled toast subsystem, or a policy that blocks WinRT must never fail the
   * task transition that asked for it, so every failure is a log line.
   * @param title - first line of the toast.
   * @param body - second line of the toast.
   */
  private toast(title: string, body: string): void {
    if (!this.settingsStore.get().notifications) return
    if (process.platform !== 'win32') return
    try {
      const encoded = Buffer.from(toastScript(title, body), 'utf16le').toString('base64')
      const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: 'ignore',
      })
      // 通知进程与本进程生命周期无关：工作台退出不应该等一个弹窗。
      child.unref()
      child.once('error', (error) => {
        this.ctx.logger.warn('dsh-workstation: desktop notification failed: %s', String(error))
      })
    } catch (error) {
      this.ctx.logger.warn('dsh-workstation: cannot start the desktop notifier: %s', String(error))
    }
  }

  /**
   * Restore unfinished work after a restart.
   *
   * Recovery runs in two ordered passes — `running` tasks first, then the ones
   * waiting for a verdict — so an executing task gets its authority back before
   * reviewers start reading. One task's failure never stops the next: each
   * attempt records its own `recover` audit event and decides its own outcome.
   * `restoring` covers the whole pass and is cleared even when a later step
   * throws, so `/health` never reports a permanent recovery.
   */
  private async restore(): Promise<void> {
    this.restoring = true
    try {
      const open = this.tasks.openTasks()
      const running = open.filter(task => task.state === 'running')
      const reviewing = open.filter(task => task.state === 'submitted' || task.state === 'reviewing')
      for (const task of running) await this.recoverWorker(task)
      for (const task of reviewing) await this.recoverReviewer(task)
      // Read the open set again: recovery may have failed, escalated, or
      // finished some of these tasks, and the wake-up must report live states.
      const remaining = this.tasks.openTasks()
      if (remaining.length > 0) {
        await this.sessions.wakeMain(`[恢复] 工作台重启，仍有 ${remaining.length} 个未结任务：${remaining.map(task => `${task.id}[${task.state}]`).join('、')}。`)
      }
    } finally {
      this.restoring = false
    }
  }

  /**
   * Bring one executing task's worker session back and re-state its authority.
   *
   * `dispatch_task` starts the task and creates the worker before it sends the
   * task book, so a crash in that gap leaves a `running` task whose session has
   * never seen its only authoritative input. The session log decides which
   * recovery runs: a log that already carries the task book gets a summary,
   * and one that does not gets the whole task book.
   * @param task - task row read when recovery started.
   */
  private async recoverWorker(task: TaskRecord): Promise<void> {
    const at = new Date().toISOString()
    if (task.worktree === undefined || task.workerSessionId === undefined) {
      // Nothing recorded to resume: the ledger never reached the session
      // creation step, so there is no worker to bring back.
      this.recordRecover(task, 'worker', 'skipped', at)
      return
    }
    try {
      const session = await this.sessions.ensure('worker', this.tasks.resumeWorktree(task), task.title, task.id)
      const events = session.agent.session.snapshotEvents()
      const delivered = logHasTaskBook(events, task.planPath)
      const lastEnd = lastTurnEndReason(events)
      const book = delivered ? undefined : await readFile(this.tasks.assertPlanPath(task), 'utf8')
      await this.sessions.send(session.sessionId, workerRecoveryText({
        taskId: task.id,
        planPath: task.planPath,
        worktree: task.worktree,
        ...(book === undefined ? {} : { book }),
        ...(lastEnd === undefined ? {} : { lastEnd }),
      }))
      this.recordRecover(task, 'worker', 'ok', at)
    } catch (error) {
      if (isLeaseHeldError(error)) {
        // Another workbench instance still writes this session: it is alive and
        // owns the task, so this instance must not fail or steer it.
        this.ctx.logger.warn(
          'dsh-workstation: TASK %s worker session is held by another instance; recovery skipped',
          task.id,
        )
        this.recordRecover(task, 'worker', 'lease-held', at)
        return
      }
      // Record the attempt before the state change: the audit trail then reads
      // "recovery failed" followed by the transition it caused.
      this.recordRecover(task, 'worker', 'error', at)
      this.tasks.forceState(task.id, 'failed', `resume failed: ${String(error)}`)
    }
  }

  /**
   * Bring one task's reviewer session back and re-state its acceptance duty.
   *
   * A reviewer with no task book in its log is given the acceptance section so
   * it can judge without guessing; one that already read the book gets the
   * path, the last turn outcome, and the requirement to decide on evidence.
   * @param task - task row read when recovery started.
   */
  private async recoverReviewer(task: TaskRecord): Promise<void> {
    const at = new Date().toISOString()
    try {
      const reviewer = await this.sessions.ensure('reviewer', this.tasks.resumeWorktree(task), `${task.id} 验收`, task.id)
      const events = reviewer.agent.session.snapshotEvents()
      const hadBook = logHasTaskBook(events, task.planPath)
      const lastEnd = lastTurnEndReason(events)
      const book = hadBook ? undefined : this.tasks.readTaskPlan(task.id).text
      await this.sessions.send(reviewer.sessionId, reviewerRecoveryText({
        taskId: task.id,
        planPath: task.planPath,
        ...(book === undefined ? {} : { book }),
        ...(lastEnd === undefined ? {} : { lastEnd }),
      }))
      this.recordRecover(task, 'reviewer', 'ok', at)
    } catch (error) {
      if (isLeaseHeldError(error)) {
        this.ctx.logger.warn(
          'dsh-workstation: TASK %s reviewer session is held by another instance; recovery skipped',
          task.id,
        )
        this.recordRecover(task, 'reviewer', 'lease-held', at)
        return
      }
      this.recordRecover(task, 'reviewer', 'error', at)
      this.tasks.forceState(task.id, 'escalated', `reviewer resume failed: ${String(error)}`)
    }
  }

  /**
   * Audit one recovery attempt.
   *
   * The event is a `recover` event from the task's state to itself: recovery
   * never moves a task by itself, so `from`/`to` stay equal and the outcome
   * lives in `detail` as `<role>: ok | skipped | lease-held | error`.
   * @param task - task the attempt targeted.
   * @param role - session role that was being resumed.
   * @param outcome - one of `ok`, `skipped`, `lease-held`, `error`.
   * @param at - ISO 8601 instant of the attempt.
   */
  private recordRecover(task: TaskRecord, role: 'worker' | 'reviewer', outcome: string, at: string): void {
    this.tasks.ledger.appendEvent({
      taskId: task.id,
      action: 'recover',
      from: task.state,
      to: task.state,
      detail: `${role}: ${outcome}`,
    }, at)
  }

  /** Health endpoint. */
  health(): {
    readonly ok: boolean
    readonly needsSetup: boolean
    readonly version: string
    readonly restoring: boolean
    readonly ready: boolean
  } {
    const roles = this.settingsStore.get().roles
    const needsSetup = !roles.main.model.model || !roles.worker.model.model || !roles.reviewer.model.model
    return { ok: true, needsSetup, version: '0.1.0', restoring: this.restoring, ready: this.ready }
  }


  /** Board endpoint. */
  board(query: { readonly states?: readonly string[]; readonly limit?: number; readonly offset?: number }): BoardPage {
    const states = query.states?.filter(isTaskState)
    return this.tasks.board({
      states: states === undefined || states.length === 0 ? OPEN_STATES : states,
      limit: query.limit ?? 200,
      offset: query.offset ?? 0,
    })
  }

  /** Task detail endpoint. */
  detail(id: string): { readonly task: TaskRecord; readonly reports: readonly TaskReport[]; readonly reviews: readonly ReviewRecord[]; readonly events: readonly StateEvent[] } | undefined {
    const row = this.tasks.ledger.get(id)
    if (row === undefined) return undefined
    return {
      task: this.tasks.record(row),
      reports: this.tasks.ledger.reports(id),
      reviews: this.tasks.ledger.reviews(id),
      events: this.tasks.ledger.events(id),
    }
  }

  /** Lifecycle action requested from the board. */
  async act(id: string, action: BoardAction): Promise<unknown> {
    const task = this.tasks.ledger.get(id)
    if (task === undefined) throw new Error(`task not found: ${id}`)
    if (action === 'stop') {
      const agent = task.workerSessionId === undefined ? undefined : this.ctx.agents.get(task.workerSessionId as SessionId)
      agent?.cancel({ kind: 'user' }, { keepInbox: true })
      return { ok: true, stopped: task.workerSessionId ?? null }
    }
    if (action === 'cancel') {
      const agent = task.workerSessionId === undefined ? undefined : this.ctx.agents.get(task.workerSessionId as SessionId)
      agent?.cancel({ kind: 'user' }, { keepInbox: false })
      return this.tasks.move(id, 'cancel')
    }
    if (action === 'retry') {
      // Rebuild the worker first: a failed launch may have left no live
      // session, so sending to the recorded id alone would fail. The task book
      // and worktree are reused; only the session restarts.
      const worktree = this.tasks.resumeWorktree(task)
      const session = await this.sessions.ensure('worker', worktree, `${task.id} ${task.title}`, task.id)
      const running = this.tasks.forceState(id, 'running', 'retry requested from the board')
      await this.sessions.send(session.sessionId,
        `任务 ${task.id} 已重试。请重新读取任务书 ${task.planPath}，按“交付物”继续工作，完成后调用 report_task(kind=done)。`)
      return running
    }
    if (action === 'continue') {
      return this.tasks.move(id, 'continue')
    }
    if (action === 'terminate') {
      return this.tasks.move(id, 'terminate')
    }
    throw new Error(`unsupported action: ${action}`)
  }

  /** Settings endpoint. */
  settings(): WorkstationSettings {
    return this.settingsStore.get()
  }

  /** The API's settings writer. */
  async saveSettings(next: WorkstationSettings): Promise<WorkstationSettings> {
    const previous = this.settingsStore.get()
    const previousRoots = this.boundary.workspaceRoots
    const root = next.workspaceRoot.trim()
    const roots = root.length === 0 ? [] : [root]
    this.boundary.setWorkspaceRoots(roots)
    const boundaryWorkspace = this.boundary.workspaceRoots[0]
    try {
      const saved = this.settingsStore.save({ ...next, workspaceRoot: root })
      const mainId = this.sessions.mainSessionId
      const existing = this.ctx.agents.get(mainId as SessionId)
      const existingWorkingDirectory = existing === undefined ? undefined : (this.ctx as any).get?.('workingDirectory')?.get?.(existing.session) as string | undefined
      const existingCwd = existingWorkingDirectory ?? existing?.session.header.cwd
      if (existing !== undefined && existingCwd !== undefined && existingCwd !== (boundaryWorkspace ?? this.boundary.sandboxDir)) {
        const rotated = await this.resetChat()
        const current = this.ctx.agents.get(rotated as SessionId)
        if (current === undefined) throw new Error('新的主会话没有成功创建')
      }
      return saved
    } catch (error) {
      try { this.settingsStore.save(previous) } catch { /* retain original failure */ }
      this.boundary.setWorkspaceRoots(previousRoots)
      throw error
    }
  }

  /**
   * Back up the data directory into a timestamped folder.
   *
   * `tasks/`, `settings.json`, and `workstation.sqlite` are copied; the ledger
   * is snapshotted with `VACUUM INTO`, so the copy is consistent while the
   * workbench keeps serving requests.
   * @returns the backup directory and the files written into it.
   */
  backup(): Promise<BackupResult> {
    return this.backups.create()
  }

  /**
   * Main-session chat history, oldest message first.
   *
   * The log is the only source, so the page renders exactly what the model was
   * shown: direct human prompts and assistant text. Injected context and tool
   * traffic are filtered out by {@link chatMessageOf}. A deployment that has
   * not woken the main session yet has no history, which is not an error.
   */
  chatHistory(): { readonly messages: readonly ChatMessage[] } {
    const agent = this.ctx.agents.get(this.sessions.mainSessionId as SessionId)
    if (agent === undefined) return { messages: [] }
    const messages: ChatMessage[] = []
    for (const event of agent.session.snapshotEvents()) {
      const message = chatMessageOf(event)
      if (message !== undefined) messages.push(message)
    }
    return { messages }
  }

  /** Id of the main session the chat endpoints read and stream right now. */
  mainSessionId(): string {
    return this.sessions.mainSessionId
  }

  /**
   * Whole-log statistics of the live main session.
   *
   * Counts come from the session log (`turn/start`, `step/start`); token totals
   * replay the rule the token meter's `tokenUsage` projection applies, so a
   * final settlement replaces the earlier one of the same step instead of
   * double counting it. Occupancy is the meter's provider-reported pressure over
   * the latest route capacity. A session that does not exist yet answers zeros
   * instead of failing, so the composer strip renders before the first turn.
   * @returns one sample for the composer statistics strip.
   */
  chatStats(): ChatStats {
    const sampledAt = Date.now()
    const agent = this.ctx.agents.get(this.sessions.mainSessionId as SessionId)
    if (agent === undefined) {
      return {
        turns: 0,
        steps: 0,
        tokens: 0,
        cachedTokens: 0,
        cacheHitRate: 0,
        contextTokens: 0,
        contextWindow: 0,
        contextRatio: 0,
        sampledAt,
      }
    }
    const session = agent.session
    const events = session.snapshotEvents()
    const { turns, steps } = countTurnsAndSteps(events)
    const usage = readUsageTotals(events)
    // Prompt-side billing is the sum of the three disjoint buckets; the cache
    // hit rate divides the cached part by it, not by cached plus output.
    const billedInput = usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
    const pressure = this.ctx.tokenMeter.contextPressure(session)
    const contextTokens = pressure.pressureTokens ?? 0
    const contextWindow = pressure.contextWindow ?? 0
    return {
      turns,
      steps,
      tokens: billedInput + usage.outputTokens,
      cachedTokens: usage.cacheReadTokens,
      cacheHitRate: billedInput === 0 ? 0 : usage.cacheReadTokens / billedInput,
      contextTokens,
      contextWindow,
      contextRatio: contextWindow === 0 ? 0 : Math.min(1, contextTokens / contextWindow),
      sampledAt,
    }
  }

  /**
   * Reset the main session context.
   *
   * This is a context reset, not a compaction: the live main session is retired
   * and a new conversation starts under a fresh timestamped id, with no summary
   * carried over. Nothing is deleted — the old session keeps its persisted log
   * in the session store, and its live agent is told to stop only after the new
   * session exists, so a failed reset leaves the workbench on its old context.
   * @returns the id of the new main session.
   */
  async resetChat(): Promise<string> {
    const previousId = this.sessions.mainSessionId
    const sessionId = this.sessions.rotateMain()
    try {
      // `ensure` always applies the current settings main model, so the new
      // generation starts on the route the user picked instead of DSH's own
      // `agentDefaultModel`. A reset therefore never needs a second select.
      await this.sessions.ensure('main', this.workspaceRootOf(this.settingsStore.get()), '主会话')
    } catch (error) {
      // The new session never came up: keep serving the previous context.
      this.sessions.restoreMain(previousId)
      throw error
    }
    // Stop the retired agent without touching its log. A turn it still runs may
    // settle one last time; its events no longer reach the chat, which now
    // filters on the new id.
    this.ctx.agents.get(previousId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
    await this.persistMainSessionId(sessionId)
    return sessionId
  }

  /**
   * Read the persisted main-session generation, if a reset ever wrote one.
   *
   * The id is validated before use: the file is runtime state, but a corrupted
   * or hand-edited value must not become a session id the plugin then creates.
   * @returns the stored id, or `undefined` when no reset has recorded one.
   */
  private async readMainSessionId(): Promise<string | undefined> {
    try {
      const id = (await readFile(this.mainIdFile, 'utf8')).trim()
      return /^dsh-workstation-main(?:-\d{14}(?:-\d+)?)?$/.test(id) ? id : undefined
    } catch {
      // No reset has run yet, or the data directory is not readable: the
      // default generation is the correct starting point either way.
      return undefined
    }
  }

  /**
   * Record the new main-session generation. A write failure is reported but
   * does not undo the reset: the live process already serves the new context.
   * @param sessionId - id of the newly created main session.
   */
  private async persistMainSessionId(sessionId: string): Promise<void> {
    try {
      await writeFile(this.mainIdFile, `${sessionId}\n`, 'utf8')
    } catch (error) {
      this.ctx.logger.warn('dsh-workstation: cannot persist the main session id: %s', String(error))
    }
  }

  /**
   * Switch the main session's model and the workbench default together.
   *
   * The workbench settings document is the single authority over the model a
   * managed session runs, so the stored main model is written first and then
   * applied to the live main session. That order is what closes the bug the
   * chat header had: switching the provider used to save settings only, leaving
   * the running conversation — and any later reset, which rebuilds the session
   * from DSH's own default — on the previous route. A cold process whose main
   * session is not live yet resolves it through {@link SessionManager.ensure},
   * which applies the model it just stored.
   * @param patch - provider, model, and optional reasoning effort, already
   * validated by the HTTP layer.
   * @returns the model stored as the main role's model.
   */
  async chatModel(patch: ChatModelPatch): Promise<ModelSnapshot> {
    const provider = patch.provider.trim()
    const model = patch.model.trim()
    // Programmatic callers skip the HTTP validator, so the same precondition is
    // re-checked here: an empty route would be persisted and then fail the
    // model selection projection the next time a session starts.
    if (provider.length === 0 || model.length === 0) {
      throw new Error('provider and model must be non-empty')
    }
    const effort = patch.reasoningEffort?.trim()
    const next: ModelSnapshot = {
      provider,
      model,
      ...(effort === undefined || effort.length === 0 ? {} : { reasoningEffort: effort }),
    }
    // 1. Persist first: settings is authoritative, so a session rebuilt later
    // (a reset, a restart, a task launch) must already read the new route.
    const current = this.settingsStore.get()
    this.settingsStore.update({ roles: { ...current.roles, main: { model: next } } })
    // 2. Apply it to the conversation that is live now. An agent that a cold
    // start has not created yet is resolved through `ensure`, which applies the
    // stored model itself, so the explicit select below stays idempotent.
    const mainId = this.sessions.mainSessionId
    let agent = this.ctx.agents.get(mainId as SessionId)
    if (agent === undefined) {
      agent = (await this.sessions.ensure('main', this.workspaceRootOf(this.settingsStore.get()), '主会话')).agent
    }
    applyModel(agent, next)
    return next
  }

  /**
   * Deliver one user prompt to the fixed main session.
   *
   * The main session is created on demand: a cold workbench whose session was
   * disposed (or a profile reload before `start()` re-ensured it) would
   * otherwise reject the prompt with "session is not live". The bound is
   * re-checked here because programmatic callers do not pass the HTTP layer.
   * @param text - prompt text; non-empty and at most {@link MAX_CHAT_CHARS}.
   */
  async sendChat(text: string): Promise<void> {
    if (text.trim().length === 0 || text.length > MAX_CHAT_CHARS) {
      throw new Error(`chat text must be 1 to ${String(MAX_CHAT_CHARS)} characters`)
    }
    const main = this.sessions.mainSessionId
    if (this.ctx.agents.get(main as SessionId) === undefined) {
      await this.sessions.ensure('main', this.workspaceRootOf(this.settingsStore.get()), '主会话')
    }
    await this.sessions.send(main, text)
  }

  /**
   * Model catalog for the settings page: every registered provider route with
   * its exact context, output, and reasoning metadata.
   *
   * Discovery is per-provider and best-effort: one adapter that cannot be
   * listed (missing credential, offline endpoint, malformed catalog) must not
   * empty the selectors for every other provider, so it is logged and skipped.
   */
  async models(): Promise<{ readonly models: readonly ModelInfo[] }> {
    const models: ModelInfo[] = []
    for (const provider of this.ctx.llm.listProviders()) {
      try {
        const catalog = await this.ctx.llm.listModels(provider.id)
        const resolved = await Promise.all(catalog.map(async (model) => {
          return { model, info: await this.ctx.llm.resolveModelInfo(provider.id, model.id) }
        }))
        for (const { model, info } of resolved) {
          const reasoning = info.reasoning
          models.push({
            provider: provider.id,
            providerName: provider.name,
            id: model.id,
            name: info.name,
            ...(info.context === undefined ? {} : { contextWindow: info.context.contextWindow }),
            ...(info.defaultMaxTokens === undefined ? {} : { maxTokens: info.defaultMaxTokens }),
            efforts: (reasoning?.efforts ?? []).map(effort => ({
              id: String(effort.id),
              name: effort.name,
              ...(reasoning?.defaultEffort === effort.id ? { default: true } : {}),
            })),
          })
        }
      } catch (error) {
        this.ctx.logger.warn('dsh-workstation: model catalog for provider %s unavailable: %s', provider.id, String(error))
      }
    }
    return { models }
  }
}

/** Owner recorded in the data-directory marker. */
export interface LockHolder {
  /** Process id of the owner. */
  readonly pid: number
  /**
   * ISO start time of the owner's run, absent from markers written before the
   * start time was recorded. It is diagnostic only: a marker whose holder is
   * gone is overwritten whatever this line says.
   */
  readonly startedAt?: string
}

/**
 * Parse the data-directory marker.
 *
 * The first line is the owning PID and the second, when present, the ISO start
 * time of that run. A marker holding only the PID is the older format and still
 * names a valid owner.
 * @param text - raw marker content.
 * @returns the recorded owner, or `undefined` when the first line is not a
 * positive integer PID.
 */
export function parseLockHolder(text: string): LockHolder | undefined {
  const lines = text.split(/\r?\n/)
  const first = lines[0]?.trim() ?? ''
  if (!/^\d+$/.test(first)) return undefined
  const pid = Number(first)
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  const startedAt = lines[1]?.trim() ?? ''
  return startedAt === '' ? { pid } : { pid, startedAt }
}

/**
 * Render the data-directory marker for one owner.
 * @param pid - process id of this instance.
 * @param startedAt - ISO start time of this run, recorded for diagnosis.
 * @returns the marker content, newline-terminated.
 */
export function serializeLockHolder(pid: number, startedAt: string): string {
  return `${String(pid)}\n${startedAt}\n`
}

/** Answer of one read-only process query. */
export type ProcessQueryAnswer =
  | {
    /** The OS lists a process with the queried PID. */
    readonly status: 'alive'
    /** Command line of that process; `undefined` on platforms that cannot report one. */
    readonly commandLine: string | undefined
  }
  | {
    /** The OS holds no process with the queried PID. */
    readonly status: 'gone'
  }
  | {
    /** The query could not answer whether the PID exists. */
    readonly status: 'unknown'
    /** Human-readable cause, reported through {@link ProcessProbeOptions.warn}. */
    readonly reason: string
  }

/** Read-only primitives {@link isProcessAlive} consults; injectable for tests. */
export interface ProcessProbeOptions {
  /** Platform whose rules apply; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform
  /** Windows existence and command-line query; defaults to {@link windowsProcessQuery}. */
  readonly query?: (pid: number) => ProcessQueryAnswer
  /** Non-Windows existence check; defaults to {@link signalProcessQuery}. */
  readonly signal?: (pid: number) => ProcessQueryAnswer
  /** Receives every reason a liveness answer was distrusted. */
  readonly warn?: (message: string) => void
}

/**
 * Whether `pid` is a live workbench owning the data directory.
 *
 * On Windows `process.kill(pid, 0)` is not an existence check: it answers
 * `EPERM` for PIDs the process table does not hold, so reading `EPERM` as
 * "alive" keeps a crashed instance's marker blocking every later start-up until
 * the user deletes it by hand. Windows instead lists the PID with `tasklist`
 * and then reads its command line, because a reused PID may belong to an
 * unrelated program.
 *
 * A liveness answer that cannot be established (missing command, timeout,
 * unreadable command line) counts as not alive: overwriting a stale marker is
 * recoverable, while a workbench locked out of its own data directory is not.
 * The caller supplies `warn` to log; the reason is never dropped silently.
 * @param pid - process id read from the marker.
 * @param options - platform override and injectable read-only primitives.
 * @returns true when the process exists and, on Windows, is still a workbench.
 */
export function isProcessAlive(pid: number, options: ProcessProbeOptions = {}): boolean {
  const platform = options.platform ?? process.platform
  const warn = options.warn ?? ((message: string): void => {
    // 没有注入日志时也要留下线索，否则“按已退出处理”会变成静默的判断。
    console.warn(message)
  })
  const query = platform === 'win32'
    ? options.query ?? windowsProcessQuery
    : options.signal ?? signalProcessQuery
  const answer = querySafely(pid, query)
  if (answer.status === 'gone') return false
  if (answer.status === 'unknown') {
    warn(`dsh-workstation: 无法确认数据目录锁的持有进程 PID ${String(pid)} 是否存活（${answer.reason}），按已退出处理`)
    return false
  }
  if (platform !== 'win32') return true
  const commandLine = answer.commandLine?.trim() ?? ''
  if (commandLine === '') {
    warn(`dsh-workstation: 数据目录锁的持有进程 PID ${String(pid)} 的命令行不可读，按已退出处理`)
    return false
  }
  const lowered = commandLine.toLowerCase()
  if (!WORKBENCH_COMMAND_MARKERS.some(marker => lowered.includes(marker))) {
    warn(`dsh-workstation: 数据目录锁的持有进程 PID ${String(pid)} 不是工作台（命令行：${commandLine}），按 PID 复用处理`)
    return false
  }
  return true
}

/**
 * Run one read-only query, turning a thrown failure into an `unknown` answer.
 * @param pid - process id to ask about.
 * @param query - platform query in use.
 * @returns the query's answer, or `unknown` when the query threw.
 */
function querySafely(pid: number, query: (pid: number) => ProcessQueryAnswer): ProcessQueryAnswer {
  try {
    return query(pid)
  } catch (error) {
    return { status: 'unknown', reason: `查询抛出异常：${String(error)}` }
  }
}

/**
 * Existence check for platforms where `process.kill(pid, 0)` reports it.
 *
 * `ESRCH` means no such process. `EPERM` means the process exists but this user
 * may not signal it, which still makes it a live holder. Any other code leaves
 * liveness unknown rather than guessing.
 * @param pid - process id read from the marker.
 * @returns the query answer.
 */
function signalProcessQuery(pid: number): ProcessQueryAnswer {
  try {
    process.kill(pid, 0)
    return { status: 'alive', commandLine: undefined }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return { status: 'gone' }
    if (code === 'EPERM') return { status: 'alive', commandLine: undefined }
    return { status: 'unknown', reason: `process.kill(${String(pid)}, 0) 失败：${String(error)}` }
  }
}

/**
 * Whether a `tasklist` listing holds a row for `pid`.
 *
 * CSV rows read `"Image Name","PID",…`, so the PID column is compared as a
 * string between quotes. The localized "no tasks" notice has no CSV row and
 * therefore never matches, whatever language it is printed in.
 * @param listing - stdout of `tasklist /FO CSV /NH`.
 * @param pid - process id to find.
 * @returns true when the listing holds a row for that PID.
 */
function listsProcess(listing: string, pid: number): boolean {
  const expected = String(pid)
  for (const line of listing.split(/\r?\n/)) {
    const row = /^"[^"]*","([^"]*)"/.exec(line.trim())
    if (row !== null && row[1]?.trim() === expected) return true
  }
  return false
}

/**
 * Windows existence and identity query.
 *
 * `tasklist` answers "does this PID exist" without relying on `process.kill`
 * and its misleading `EPERM`. A matching PID then has its command line read
 * through `Win32_Process`, because the `wmic` interface that used to answer this
 * is no longer installed on current Windows builds.
 * @param pid - process id read from the marker.
 * @returns `alive` with the command line when the PID still runs; `unknown`
 * when either read-only command fails, so the caller overwrites the marker.
 */
function windowsProcessQuery(pid: number): ProcessQueryAnswer {
  let listing: string
  try {
    listing = execFileSync('tasklist', ['/FI', `PID eq ${String(pid)}`, '/NH', '/FO', 'CSV'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: TASKLIST_TIMEOUT_MS,
    })
  } catch (error) {
    return { status: 'unknown', reason: `tasklist 查询失败：${String(error)}` }
  }
  if (!listsProcess(listing, pid)) return { status: 'gone' }
  try {
    const commandLine = execFileSync('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "ProcessId=${String(pid)}" | Select-Object -ExpandProperty CommandLine`,
    ], { encoding: 'utf8', windowsHide: true, timeout: COMMAND_LINE_TIMEOUT_MS })
    return { status: 'alive', commandLine }
  } catch (error) {
    return { status: 'unknown', reason: `命令行查询失败：${String(error)}` }
  }
}

/**
 * Compose the PowerShell program behind one toast.
 *
 * `Windows.UI.Notifications` is the native toast; a host without a registered
 * AppUserModelID throws from it, and the `NotifyIcon` balloon in the `catch`
 * block still reaches the user. Both values are single-quoted for PowerShell,
 * so a task title can never break out of its string and become script.
 * @param title - toast title.
 * @param body - toast body.
 * @returns a script for `powershell -EncodedCommand`.
 */
function toastScript(title: string, body: string): string {
  const head = powershellLiteral(title)
  const text = powershellLiteral(body)
  return [
    '$ErrorActionPreference = "Stop"',
    'try {',
    // 复用 PowerShell 自己的 AppUserModelID，免去向系统注册新的通知来源。
    '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '  $template = [Windows.UI.Notifications.ToastTemplateType]::ToastText02',
    '  $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($template)',
    '  $nodes = $xml.GetElementsByTagName("text")',
    `  $nodes.Item(0).AppendChild($xml.CreateTextNode(${head})) | Out-Null`,
    `  $nodes.Item(1).AppendChild($xml.CreateTextNode(${text})) | Out-Null`,
    '  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
    String.raw`  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'`,
    '  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
    '} catch {',
    '  Add-Type -AssemblyName System.Windows.Forms',
    '  Add-Type -AssemblyName System.Drawing',
    '  $icon = New-Object System.Windows.Forms.NotifyIcon',
    '  $icon.Icon = [System.Drawing.SystemIcons]::Information',
    '  $icon.Visible = $true',
    `  $icon.ShowBalloonTip(6000, ${head}, ${text}, [System.Windows.Forms.ToolTipIcon]::Info)`,
    '  Start-Sleep -Seconds 4',
    '  $icon.Dispose()',
    '}',
  ].join('\n')
}

/**
 * Quote one value as a PowerShell single-quoted literal.
 * @param value - text to embed.
 * @returns the literal, with embedded single quotes doubled.
 */
function powershellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * Count the turns and steps of one durable log.
 *
 * `turn/start` opens every turn and `step/start` opens every step (one model
 * call plus its tools), so counting them is exact. `turn/end` is not used for
 * the turn count because a rejected turn closes with no step and would still
 * have been a turn the user waited on.
 * @param events - the session's frozen event snapshot, in log order.
 * @returns the number of opened turns and steps.
 */
function countTurnsAndSteps(events: readonly SessionEvent[]): { readonly turns: number; readonly steps: number } {
  let turns = 0
  let steps = 0
  for (const event of events) {
    if (event.type === 'turn/start') turns += 1
    else if (event.type === 'step/start') steps += 1
  }
  return { turns, steps }
}

/** Provider-reported usage buckets of one whole log. */
interface UsageTotals {
  /** Prompt tokens the provider billed without a cache hit. */
  readonly uncachedInputTokens: number
  /** Completion tokens. */
  readonly outputTokens: number
  /** Prompt tokens served from the provider's cache. */
  readonly cacheReadTokens: number
  /** Prompt tokens written into the provider's cache. */
  readonly cacheWriteTokens: number
}

/**
 * Sum provider-reported usage over the whole log.
 *
 * This mirrors the token meter's `tokenUsage` projection, which the workbench
 * cannot read directly (the projection handle is private to `ctx.tokenMeter`):
 * a settlement's usage is `assistant/message.usage`, or the last `usage` chunk
 * embedded in its stream, and both `assistant/message` and `assistant/attempt`
 * contribute. A second settlement for the same turn and step replaces the
 * first instead of double counting it. `llm/retry-started` is not replayed, so
 * a step that a retry split into several billed attempts counts the last one.
 * @param events - the session's frozen event snapshot, in log order.
 * @returns summed buckets; all zero when no settlement reported usage.
 */
function readUsageTotals(events: readonly SessionEvent[]): UsageTotals {
  let uncachedInputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let last: { readonly turn: number; readonly step: number; readonly buckets: UsageTotals } | undefined
  for (const event of events) {
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue
    const usage = usageOf(event)
    if (usage === undefined) continue
    const buckets: UsageTotals = {
      uncachedInputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    }
    const { turn, step } = event.data
    const previous = last !== undefined && last.turn === turn && last.step === step ? last.buckets : undefined
    uncachedInputTokens += buckets.uncachedInputTokens - (previous?.uncachedInputTokens ?? 0)
    outputTokens += buckets.outputTokens - (previous?.outputTokens ?? 0)
    cacheReadTokens += buckets.cacheReadTokens - (previous?.cacheReadTokens ?? 0)
    cacheWriteTokens += buckets.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0)
    last = { turn, step, buckets }
  }
  return { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

/**
 * Read the usage one assistant settlement reports.
 * @param event - an `assistant/message` or `assistant/attempt` event.
 * @returns the provider usage, or `undefined` when the adapter reported none.
 */
function usageOf(event: SessionEvent): TokenUsage | undefined {
  if (event.type === 'assistant/message') {
    return event.data.usage ?? lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
  }
  if (event.type !== 'assistant/attempt') return undefined
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}


/**
 * Whether a session log already carries the task book.
 *
 * `dispatch_task` puts the plan path into the worker's first prompt, and every
 * recovery message names the book too, so a plan path or the words "任务书"
 * mark a log that has seen it. A log with neither is the crash window: the
 * worker session was created but the briefing never reached it.
 * @param events - the session's frozen event snapshot, in log order.
 * @param planPath - absolute path of the task book.
 * @returns true when some user message already names the book.
 */
export function logHasTaskBook(events: readonly SessionEvent[], planPath: string): boolean {
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const text = chatMessageOf(event)?.text
    if (text === undefined) continue
    if (text.includes(planPath) || text.includes('任务书')) return true
  }
  return false
}

/**
 * Describe the most recent `turn/end` of a session log.
 *
 * A resumed worker needs to know how its previous turn stopped before it
 * decides whether retrying is safe, and a reviewer needs the same fact to judge
 * whether a missing verdict was a failure or an interruption.
 * @param events - the session's frozen event snapshot, in log order.
 * @returns a one-line cause, or `undefined` when the log holds no turn end.
 */
export function lastTurnEndReason(events: readonly SessionEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'turn/end') continue
    return describeTurnEnd(event.data.reason)
  }
  return undefined
}

/**
 * Render one turn-end reason for a recovery message.
 *
 * The kind is the stable fact. An `error` turn also carries the failure the
 * session saw, which is the part that decides whether a retry can succeed.
 * @param reason - the reason recorded by `turn/end`.
 * @returns a one-line description.
 */
function describeTurnEnd(reason: TurnEndReason): string {
  if (reason.kind === 'error') return `error：${reason.error.message}`
  if (reason.kind === 'aborted') return `aborted：${reason.reason.kind}`
  return reason.kind
}

/** Inputs of the worker recovery message. */
export interface WorkerRecoveryInput {
  /** Task the worker executes. */
  readonly taskId: string
  /** Absolute path of the task book. */
  readonly planPath: string
  /** Worktree the worker owns. */
  readonly worktree: string
  /** Task book text, only when the session log has never seen it. */
  readonly book?: string
  /** Last `turn/end` outcome, when the log has one. */
  readonly lastEnd?: string
}

/**
 * Compose the message that resumes one worker.
 *
 * The log decides the variant. A worker that already received the task book
 * only needs the restart, its worktree, and how its last turn ended; a worker
 * that never received it gets the whole book, because the book is the task's
 * only authoritative input and nothing else in the log can stand in for it.
 * @param input - task identity, worktree, and the facts read from the log.
 * @returns the user message to deliver to the worker session.
 */
export function workerRecoveryText(input: WorkerRecoveryInput): string {
  const lines = [
    `[恢复] 工作台重启，任务 ${input.taskId} 仍在执行。`,
    `工作目录（任务 worktree）：${input.worktree}`,
    `任务书：${input.planPath}`,
  ]
  if (input.lastEnd !== undefined) lines.push(`上一轮结束原因：${input.lastEnd}`)
  if (input.book === undefined) {
    lines.push('会话历史里已经有任务书，本次不重复发送全文。')
    lines.push('请检查 worktree、git 历史与产物，确认没有重复动作后继续；完成后用 report_task(kind=done) 提交验收。')
    return lines.join('\n')
  }
  lines.push('会话历史里没有找到任务书（派发可能停在发送任务书之前），补发全文：')
  lines.push('', '任务书全文如下：', input.book.trim(), '', '任务书全文结束。')
  lines.push('请按任务书的「交付物」继续工作；完成后用 report_task(kind=done) 提交验收。')
  return lines.join('\n')
}

/** Inputs of the reviewer recovery message. */
export interface ReviewerRecoveryInput {
  /** Task waiting for a verdict. */
  readonly taskId: string
  /** Absolute path of the task book. */
  readonly planPath: string
  /** Task book text, only when the reviewer log has never seen it. */
  readonly book?: string
  /** Last `turn/end` outcome, when the log has one. */
  readonly lastEnd?: string
}

/**
 * Compose the message that resumes one reviewer.
 *
 * The reviewer always gets the task book path and the duty to decide on
 * evidence. When its log never saw the book, the acceptance section is quoted
 * so it can judge without reconstructing the book from memory; a reviewer that
 * already read the book gets the path and the last turn outcome only.
 * @param input - task identity and the facts read from the log.
 * @returns the user message to deliver to the reviewer session.
 */
export function reviewerRecoveryText(input: ReviewerRecoveryInput): string {
  const lines = [
    `[恢复] 工作台重启，任务 ${input.taskId} 等待验收。`,
    `任务书：${input.planPath}`,
  ]
  if (input.lastEnd !== undefined) lines.push(`上一轮结束原因：${input.lastEnd}`)
  if (input.book !== undefined) {
    lines.push('评审会话历史里没有任务书，补发验收原文：')
    lines.push('', acceptanceSectionOf(input.book) ?? input.book.trim(), '')
  }
  lines.push('验收要求：用 read_task_plan 和 read_task_diff 核对当前任务，按「验收标准」逐条判定并调用 review_decide。缺证据即驳回。')
  return lines.join('\n')
}

/**
 * Extract the acceptance section of a task book.
 *
 * Task books carry `## 验收标准` as one of their five fixed sections, so the
 * text between that heading and the next level-two heading is the reviewer's
 * checklist.
 * @param book - full task book text.
 * @returns the section including its heading, or `undefined` when absent.
 */
export function acceptanceSectionOf(book: string): string | undefined {
  const lines = book.split('\n')
  const start = lines.findIndex(line => /^##\s*验收标准/.test(line.trim()))
  if (start === -1) return undefined
  const section: string[] = []
  for (const line of lines.slice(start)) {
    if (section.length > 0 && /^##\s/.test(line.trim())) break
    section.push(line)
  }
  const text = section.join('\n').trim()
  return text.length === 0 ? undefined : text
}

/**
 * Whether a recovery failure means another instance still holds the session.
 *
 * The persistence backend raises `SessionAlreadyOwnedError`, and the session
 * controller re-encodes it as `RemoteError` with code `session/writer-held` on
 * the way out of `resolveAgent`. Both mean a live workbench owns this session,
 * so the task must be left untouched: the other instance is the one working it.
 * @param error - a caught value from session creation or resume.
 * @returns true when the failure is a held write lease.
 */
function isLeaseHeldError(error: unknown): boolean {
  if (error instanceof SessionAlreadyOwnedError) return true
  if (typeof error !== 'object' || error === null) return false
  const code: unknown = (error as { readonly code?: unknown }).code
  return code === 'session/writer-held'
}

/** Extract the task id from a managed worker/reviewer session id. */
function taskIdOf(sessionId: string): string | undefined {
  const match = /^dsh-workstation-(?:worker|reviewer)-(task-\d{4,})$/.exec(sessionId)
  return match?.[1]?.toUpperCase()
}

/** Narrow a string to a task state. */
function isTaskState(value: string): value is TaskRecord['state'] {
  return ['draft', 'queued', 'running', 'submitted', 'reviewing', 'rejected', 'passed', 'done', 'blocked', 'escalated', 'failed', 'cancelled'].includes(value)
}
