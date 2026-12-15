/**
 * Task lifecycle service: plan creation, the audit trail, board queries, and
 * worktree merge/archive. Session creation and message delivery live in the
 * session layer; this service owns everything that can be decided from the
 * ledger, the plan file, and git alone.
 *
 * @module dsh-workstation/host/tasks
 */
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isWithinPath, type SandboxBoundary } from './sandbox.ts'
import { Ledger, openLedger, toTaskRecord, type TaskRow } from './ledger.ts'
import { abortMerge, ensureRepository, git, mergeBranch, readTaskDiff as readGitTaskDiff, removeWorktree, repoRootOf, type EnsureRepositoryResult, type GitResult } from './git.ts'
import { readSettings } from './settings.ts'
import { renderPlanFile, validatePlan, type ParsedPlan, type PlanEnvironment, type PlanInput, type PlanIssue } from '../shared/plan.ts'
import { transition } from '../shared/state-machine.ts'
import type { BoardPage, BoardQuery, ModelSnapshot, TaskAction, TaskRecord, TaskState, WorkstationSettings } from '../shared/types.ts'

/** Filesystem-backed implementation of the plan validator's environment. */
export const nodePlanEnvironment: PlanEnvironment = {
  isAbsolute: path => isAbsolute(path),
  exists: path => existsSync(path),
  isDirectory: path => {
    try {
      return statSync(path).isDirectory()
    } catch {
      return false
    }
  },
  repoRootOf: path => repoRootOf(path),
}

/** Result of creating a plan. */
export type CreatePlanResult =
  | { readonly ok: true; readonly task: TaskRow; readonly plan: ParsedPlan; readonly planPath: string }
  | { readonly ok: false; readonly issues: readonly PlanIssue[] }

/** Construction inputs for the task service. */
export interface TaskServiceOptions {
  /** Absolute data directory: `tasks/`, `worktrees/`, ledger. */
  readonly dataDir: string
  /** Installation sandbox: task worktrees and agent-readable plans/attachments live here. */
  readonly sandboxDir?: string
  /** Strict boundary used to reject workdirs and attachments outside allowed roots. */
  readonly boundary?: SandboxBoundary
  /** Model snapshot used when a task is created (role defaults). */
  readonly defaultModel: () => ModelSnapshot
  /**
   * Settings provider deciding auto-init and its ceilings.
   *
   * Defaults to re-reading `settings.json` from {@link TaskServiceOptions.dataDir}
   * for every plan, because the runtime's settings store can change after the
   * service is constructed. Tests inject a fixed document instead.
   */
  readonly settings?: () => WorkstationSettings
}

/** One task lifecycle service per workbench. */
export class TaskService {
  readonly ledger: Ledger
  /** Root holding every task worktree (under the sandbox when configured). */
  readonly worktreesDir: string
  /** Host-owned empty hooks directory used for safe worktree operations. */
  readonly gitHooksDir: string
  private readonly dataDir: string
  private readonly metadataDir: string
  private readonly boundary: SandboxBoundary | undefined
  private readonly defaultModel: () => ModelSnapshot
  private readonly settings: () => WorkstationSettings

  constructor(options: TaskServiceOptions) {
    this.dataDir = options.dataDir
    this.boundary = options.boundary
    const sandboxDir = options.boundary?.sandboxDir ?? (options.sandboxDir === undefined ? undefined : resolve(options.sandboxDir))
    this.worktreesDir = sandboxDir === undefined ? join(this.dataDir, 'worktrees') : join(sandboxDir, 'worktrees')
    this.metadataDir = sandboxDir === undefined ? this.dataDir : join(sandboxDir, '.dsh-workstation')
    this.gitHooksDir = join(this.metadataDir, 'git-hooks-disabled')
    this.defaultModel = options.defaultModel
    this.settings = options.settings ?? (() => readSettings(this.dataDir))
    if (sandboxDir !== undefined) {
      mkdirSync(sandboxDir, { recursive: true })
      if ((this.boundary?.assertDirectory(sandboxDir) ?? resolve(sandboxDir)) !== resolve(sandboxDir)) {
        throw new Error('sandboxDir 不能通过符号链接改变实际安装位置')
      }
    }
    for (const path of [this.worktreesDir, join(this.metadataDir, 'tasks'), this.gitHooksDir]) {
      this.assertHostPath(path)
      mkdirSync(path, { recursive: true })
    }
    this.ledger = openLedger(join(this.dataDir, 'workstation.sqlite'))
  }

  /** Host artifacts must stay at their assigned location, even inside an allowed workspace. */
  private assertHostPath(path: string): void {
    if (!this.boundary) return
    const target = this.boundary.resolvePath(path, { access: 'read' }).path
    if (target !== resolve(path) || !isWithinPath(this.boundary.sandboxDir, target)) {
      throw new Error('任务文件不能通过符号链接或目录联接改变存放位置')
    }
  }

  /** Check the new worktree before Git creates any files there. */
  newWorktreePath(id: string): string {
    if (!/^TASK-[0-9]+$/.test(id)) throw new Error('无效的任务编号')
    const path = join(this.worktreesDir, id)
    this.assertHostPath(path)
    return path
  }

  /** Close the ledger. */
  close(): void {
    this.ledger.close()
  }

  /** Recheck the recorded repository against the current workspace grant before Git runs. */
  assertTaskRepository(task: Pick<TaskRow, 'workdir' | 'repoRoot'>): void {
    if (!this.boundary) return
    const workdir = this.boundary.assertTaskWorkdir(task.workdir)
    const root = this.boundary.assertTaskWorkdir(task.repoRoot)
    if (root !== resolve(task.repoRoot) || !isWithinPath(root, workdir)) {
      throw new Error('任务仓库已变更，请重新创建任务书')
    }
    const current = repoRootOf(workdir)
    if (!current || resolve(current) !== root) throw new Error('任务工作目录不属于登记的仓库')
  }

  /** Resolve only the canonical worktree assigned to this ledger task. */
  assertTaskWorktree(id: string, input: string): string {
    const root = this.boundary?.assertDirectory(input) ?? resolve(input)
    if (!/^TASK-[0-9]+$/.test(id) || root !== join(this.worktreesDir, id)) {
      throw new Error('任务 worktree 必须是 sandbox/worktrees 下台账中当前任务的目录')
    }
    return root
  }

  /** Validate the recorded paths before resolving any saved session or reading its book. */
  resumeWorktree(task: Pick<TaskRow, 'id' | 'workdir' | 'repoRoot' | 'planPath'> & { readonly worktree?: string | null }): string {
    this.assertTaskRepository(task)
    this.assertPlanPath(task)
    if (!task.worktree) throw new Error(`任务 ${task.id} 没有已登记的工作树`)
    return this.assertTaskWorktree(task.id, task.worktree)
  }

  assertPlanPath(task: Pick<TaskRow, 'id' | 'planPath'>): string {
    const resolved = this.boundary?.resolvePath(task.planPath, { access: 'read' }).path ?? resolve(task.planPath)
    if (dirname(resolved) !== join(this.metadataDir, 'tasks') || !basename(resolved).startsWith(`${task.id}-`) || resolved !== resolve(task.planPath)) {
      throw new Error('只能读取当前任务的沙箱任务书')
    }
    const stats = statSync(resolved)
    if (!stats.isFile() || stats.nlink > 1 || stats.size > 128 * 1024) throw new Error('任务书必须是单一普通文件，大小不能超过 128 KiB')
    return resolved
  }

  /** Read the current reviewable task's own plan through a bounded Host API. */
  readTaskPlan(id: string): { readonly text: string; readonly truncated: boolean } {
    const task = this.ledger.get(id)
    if (task === undefined) throw new Error(`task not found: ${id}`)
    if (task.state !== 'submitted' && task.state !== 'reviewing') throw new Error(`任务 ${id} 当前不是验收状态`)
    return { text: readFileSync(this.assertPlanPath(task), 'utf8'), truncated: false }
  }

  /** Commit only the task's own worktree changes with Host-controlled Git. */
  commitWorktree(id: string, message: string): GitResult {
    const task = this.ledger.get(id)
    if (task === undefined) throw new Error(`task not found: ${id}`)
    if (task.state !== 'running' || task.worktree === null || task.branch === null) {
      return { ok: false, stdout: '', stderr: '任务没有可提交的运行中 worktree' }
    }
    let worktree: string
    try {
      this.assertTaskRepository(task)
      worktree = this.assertTaskWorktree(id, task.worktree)
    } catch (error) {
      return { ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) }
    }
    const actualRoot = repoRootOf(worktree)
    if (!actualRoot || resolve(actualRoot) !== worktree) {
      return { ok: false, stdout: '', stderr: '任务 worktree 不在 sandbox/worktrees 内或不是 Git worktree' }
    }
    const options = { hooksPath: this.gitHooksDir, isolateEnvironment: true }
    const staged = git(worktree, ['add', '--all'], options)
    if (!staged.ok) return staged
    const unchanged = git(worktree, ['diff', '--cached', '--quiet'], options)
    if (unchanged.ok) return { ok: true, stdout: '没有待提交的改动', stderr: '' }
    return git(worktree, [
      '-c', 'user.name=DSH Workstation',
      '-c', 'user.email=dsh-workstation@localhost',
      '-c', 'commit.gpgSign=false',
      'commit', '--no-gpg-sign', '-m', message,
    ], options)
  }

  /** Read bounded committed changes for the assigned read-only reviewer. */
  readTaskDiff(id: string, worktreeInput: string): { readonly text: string; readonly truncated: boolean } {
    const task = this.ledger.get(id)
    if (task === undefined) throw new Error(`task not found: ${id}`)
    if (task.state !== 'submitted' && task.state !== 'reviewing') {
      throw new Error(`任务 ${id} 当前不是验收状态`)
    }
    if (task.worktree === null || task.branch === null || task.baseCommit === null) {
      throw new Error(`任务 ${id} 缺少已提交 worktree 或基线提交`)
    }
    const root = this.assertTaskWorktree(id, worktreeInput)
    this.assertTaskWorktree(id, task.worktree)
    this.assertTaskRepository(task)
    return readGitTaskDiff(root, task.baseCommit)
  }

  /** The next monotonic task id (`TASK-0001`). */
  private nextId(): string {
    const last = this.ledger.lastTaskId()
    const current = last === undefined ? 0 : Number.parseInt(last.replace(/^TASK-/, ''), 10)
    return `TASK-${String((Number.isFinite(current) ? current : 0) + 1).padStart(4, '0')}`
  }

  /**
   * Create a task plan after validating every mechanically checkable rule.
   *
   * When auto-init is enabled and `workdir` is an existing directory outside
   * git, the repository is created before `validatePlan` runs so its
   * `workdir_not_git` rule sees the new repository. Any refusal or failure is
   * returned as one `auto_init_failed` issue and no task is written.
   */
  createPlan(input: PlanInput, env: PlanEnvironment = nodePlanEnvironment): CreatePlanResult {
    const id = this.nextId()
    let checkedInput: PlanInput = input
    if (this.boundary !== undefined) {
      try {
        this.assertHostPath(join(this.metadataDir, 'tasks'))
        if (input.attachments?.length) this.assertHostPath(join(this.metadataDir, 'tasks', 'attachments', id))
        const workdir = this.boundary.assertTaskWorkdir(input.workdir)
        const enclosing = env.repoRootOf(workdir)
        if (enclosing !== undefined) this.boundary.assertTaskWorkdir(enclosing)
        const checkedAttachments: string[] = []
        for (const attachment of input.attachments ?? []) {
          checkedAttachments.push(this.boundary.resolvePath(attachment, { access: 'read' }).path)
        }
        checkedInput = { ...input, workdir, ...(input.attachments === undefined ? {} : { attachments: checkedAttachments }) }
      } catch (error) {
        return { ok: false, issues: [{ code: 'sandbox_denied', message: error instanceof Error ? error.message : String(error) }] }
      }
    }
    const autoInit = this.autoInitIssue(checkedInput.workdir, this.settings(), env)
    if (autoInit !== undefined) return { ok: false, issues: [autoInit] }

    const validation = validatePlan(checkedInput, env)
    if (!validation.ok) return { ok: false, issues: validation.issues }

    const repoRoot = env.repoRootOf(checkedInput.workdir)
    if (repoRoot === undefined) {
      return { ok: false, issues: [{ code: 'workdir_not_git', message: `落地文件夹不在 git 仓库内：${checkedInput.workdir}` }] }
    }
    const createdAt = new Date().toISOString()
    const attachments = this.copyAttachments(id, checkedInput.attachments ?? [])
    const model = this.defaultModel()
    const body = checkedInput.body.trim()
    const text = renderPlanFile({
      id,
      title: checkedInput.title.trim(),
      status: 'draft',
      createdAt,
      workdir: checkedInput.workdir,
      repoRoot,
      model,
      body,
      attachments,
    })
    const slug = slugOf(checkedInput.title)
    const planPath = join(this.metadataDir, 'tasks', `${id}-${slug}.md`)
    this.assertHostPath(planPath)
    writeFileSync(planPath, text, { encoding: 'utf8', flag: 'wx' })
    const task = this.ledger.create({
      id,
      title: checkedInput.title.trim(),
      workdir: checkedInput.workdir,
      repoRoot,
      planPath,
      model,
    }, createdAt)
    this.ledger.appendEvent({ taskId: id, action: 'write_plan', from: null, to: 'draft' }, createdAt)
    return { ok: true, task, plan: validation.plan, planPath }
  }

  /**
   * Create the workdir's repository when settings allow it and one is needed.
   *
   * Only an existing absolute directory is considered: a missing, relative, or
   * non-directory workdir stays with `validatePlan`, which reports the specific
   * reason instead of auto-init claiming the path. A successful creation (or a
   * repository that already encloses the directory) leaves nothing to report;
   * a refusal becomes one `auto_init_failed` issue with the mechanical evidence.
   * @param workdir - task book's landing directory.
   * @param settings - current settings deciding the switch and ceilings.
   * @param env - filesystem and git access used to detect an existing repository.
   * @returns the issue blocking plan creation, or `undefined` when none applies.
   */
  private autoInitIssue(workdir: string, settings: WorkstationSettings, env: PlanEnvironment): PlanIssue | undefined {
    if (!settings.autoInitRepo) return undefined
    if (!env.isAbsolute(workdir) || !env.exists(workdir) || !env.isDirectory(workdir)) return undefined
    if (env.repoRootOf(workdir) !== undefined) return undefined
    const result = ensureRepository(workdir, {
      hooksPath: this.gitHooksDir,
      maxBytes: settings.autoInitMaxBytes,
      maxFiles: settings.autoInitMaxFiles,
    })
    if (result.ok) return undefined
    return { code: 'auto_init_failed', message: describeAutoInitFailure(result) }
  }

  /** Copy attachments into the task's attachment directory and return their stored paths. */
  private copyAttachments(id: string, attachments: readonly string[]): readonly { name: string; path: string }[] {
    if (attachments.length === 0) return []
    const directory = join(this.metadataDir, 'tasks', 'attachments', id)
    this.assertHostPath(directory)
    mkdirSync(directory, { recursive: true })
    return attachments.map(source => {
      const name = basename(source)
      const target = join(directory, name)
      this.assertHostPath(target)
      copyFileSync(source, target, constants.COPYFILE_EXCL)
      return { name, path: target }
    })
  }

  /** Move a task through one legal action, recording the audit event. */
  move(id: string, action: TaskAction, patch: { readonly baseRef?: string; readonly baseCommit?: string; readonly branch?: string; readonly worktree?: string; readonly workerSessionId?: string; readonly reviewerSessionId?: string; readonly reviewRound?: number; readonly mergeCommit?: string } = {}): TaskRow {
    const task = this.ledger.get(id)
    if (task === undefined) throw new Error(`task not found: ${id}`)
    const result = transition(task.state, action)
    if (!result.ok) throw new Error(result.reason)
    const at = new Date().toISOString()
    const updated = this.ledger.patch(id, { ...patch, state: result.to }, at)
    this.ledger.appendEvent({ taskId: id, action, from: task.state, to: result.to }, at)
    return updated
  }

  /** Move a task to a state without an action, for system-driven retries and recovery. */
  forceState(id: string, to: TaskState, detail: string): TaskRow {
    const task = this.ledger.get(id)
    if (task === undefined) throw new Error(`task not found: ${id}`)
    const at = new Date().toISOString()
    const updated = this.ledger.patch(id, { state: to }, at)
    this.ledger.appendEvent({ taskId: id, action: 'system', from: task.state, to, detail }, at)
    return updated
  }

  /** Board page over the ledger. */
  board(query: BoardQuery): BoardPage {
    const result = this.ledger.list(query.states ?? [], query.limit ?? 50, query.offset ?? 0)
    const items = result.rows.map(row => this.record(row))
    const nextOffset = (query.offset ?? 0) + items.length < result.total ? (query.offset ?? 0) + items.length : undefined
    return nextOffset === undefined ? { items, total: result.total } : { items, total: result.total, nextOffset }
  }

  /** Compose a board record with its latest report and reviews. */
  record(row: TaskRow): TaskRecord {
    const base = toTaskRecord(row)
    const reports = this.ledger.reports(row.id)
    const reviews = this.ledger.reviews(row.id)
    const lastReport = reports.at(-1)
    return {
      ...base,
      ...(lastReport === undefined ? {} : { lastReport }),
      reviews,
    }
  }

  /** Unfinished tasks, oldest activity first, for ledger reminders. */
  openTasks(): readonly TaskRecord[] {
    return this.ledger.openTasks().map(task => this.record(this.ledger.get(task.id) as TaskRow))
  }

  /**
   * Merge a passed task into its base branch, finish it, and clean up its
   * worktree and task branch.
   *
   * 合并成功后回读 `HEAD` 作为合并提交再写账本；冲突时中止合并、把任务转为
   * escalated，并保留 worktree 现场供人工排查。清理属于收尾动作：失败只写
   * 审计事件，不会把已经 done 的任务改成 failed。
   *
   * @param id - 任务号。
   * @param archiveOnly - 纯文档/数据任务：只归档，不合并分支，但仍清理 worktree。
   * @returns 进入 done 之后的任务行；`worktree`/`branch` 保留为历史记录。
   */
  mergeAndFinish(id: string, archiveOnly: boolean): TaskRow {
    const task = this.ledger.get(id)
    if (task === undefined) throw new Error(`task not found: ${id}`)
    if (task.state !== 'passed') throw new Error(`task ${id} is not passed; current state ${task.state}`)
    this.assertTaskRepository(task)
    if (this.boundary && task.worktree !== null) this.assertTaskWorktree(id, task.worktree)
    if (archiveOnly) {
      // 纯文档/数据任务不进主分支；但派发时建好的 worktree 与分支同样要收尾。
      const archived = this.move(id, 'archive')
      this.cleanupWorktree(archived)
      return archived
    }
    if (task.branch === null) throw new Error(`task ${id} has no branch to merge`)
    const merged = mergeBranch(task.repoRoot, task.branch, `Merge ${id}: ${task.title}`, this.gitHooksDir)
    if (!merged.ok) {
      abortMerge(task.repoRoot)
      this.forceState(id, 'escalated', `merge conflict: ${merged.stderr.slice(0, 500)}`)
      // 冲突现场必须留给人工：abort 之后不删 worktree、不删分支。
      throw new Error(`merge conflict for ${id}: ${merged.stderr}`)
    }
    // 合并提交只能从 HEAD 回读：merge 的 stdout 只是给人看的提示，格式不稳定。
    const head = git(task.repoRoot, ['rev-parse', 'HEAD'])
    const mergeCommit = head.ok ? head.stdout.trim() : ''
    const finished = this.move(id, 'merge', mergeCommit === '' ? {} : { mergeCommit })
    if (mergeCommit === '') this.audit(id, `merge commit unreadable: ${head.stderr.slice(0, 500)}`)
    this.cleanupWorktree(finished)
    return finished
  }

  /**
   * 清理任务收尾后残留的 worktree 与任务分支。
   *
   * 只在任务进入 done 之后调用。`worktree`/`branch` 字段保留为历史记录，清理结果
   * 写进审计事件，避免账本里"清理成功"和"垃圾残留"两种结局无法区分。
   *
   * @param task - 已完成的任务行，提供 id、repoRoot、worktree 与 branch。
   */
  private cleanupWorktree(task: Pick<TaskRow, 'id' | 'repoRoot' | 'worktree' | 'branch'>): void {
    if (task.worktree === null) return
    const worktree = task.worktree
    // 分支名缺失时无法执行 `git branch -D`，只能摘掉 worktree 目录本身。
    const cleaned = task.branch === null
      ? this.removeWorktreeOnly(task.repoRoot, worktree)
      : removeWorktree(task.repoRoot, worktree, task.branch, this.gitHooksDir)
    this.audit(task.id, cleaned.ok
      ? `worktree cleaned: ${worktree}${task.branch === null ? '' : ` (${task.branch})`}`
      : `cleanup failed: ${(cleaned.stderr || cleaned.stdout).slice(0, 500)}`)
  }

  /** 摘掉 worktree 目录并清理 git 的 worktree 元数据，不触碰任何分支。 */
  private removeWorktreeOnly(repoRoot: string, worktree: string): GitResult {
    const removed = git(repoRoot, ['worktree', 'remove', '--force', worktree])
    if (!removed.ok) return removed
    return git(repoRoot, ['worktree', 'prune'])
  }

  /** 在任务的审计流水里追加一条不改变状态的系统记录。 */
  private audit(id: string, detail: string): void {
    const task = this.ledger.get(id)
    const state = task?.state ?? 'done'
    this.ledger.appendEvent({ taskId: id, action: 'system', from: state, to: state, detail }, new Date().toISOString())
  }
}

/**
 * Render a structured auto-init failure as the main session's plan issue text.
 *
 * The message keeps the machine code and the evidence (counts, offending paths,
 * git stderr) so the user can act without reading the Host log.
 * @param result - failed outcome of `ensureRepository`.
 * @returns one actionable, single-line message.
 */
function describeAutoInitFailure(result: Extract<EnsureRepositoryResult, { ok: false }>): string {
  const base = `自动创建 git 仓库失败（${result.code}）：${result.message}`
  if (result.code === 'too_large') {
    return `${base}。可在设置里调大 autoInitMaxFiles / autoInitMaxBytes，或先手动 git init 后重试。`
  }
  if (result.code === 'invalid_names') return `${base}。请重命名这些文件或目录后重试。`
  if (result.code === 'scan_failed') return `${base}。可先手动 git init 后重试。`
  if (result.code === 'git_failed') return `${base}。已创建的 .git 目录保留在原地，请检查后手动处理。`
  return base
}

/** Convert a title to a filesystem-safe slug, keeping CJK and ASCII word characters. */
export function slugOf(title: string): string {
  const slug = title
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/[^\p{Letter}\p{Number}-]+/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return slug.slice(0, 40) || 'task'
}
