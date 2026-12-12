/**
 * Task lifecycle service: plan creation, the audit trail, board queries, and
 * worktree merge/archive. Session creation and message delivery live in the
 * session layer; this service owns everything that can be decided from the
 * ledger, the plan file, and git alone.
 *
 * @module dsh-workstation/host/tasks
 */
import { copyFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { Ledger, openLedger, toTaskRecord, type TaskRow } from './ledger.ts'
import { abortMerge, ensureRepository, git, mergeBranch, removeWorktree, repoRootOf, type EnsureRepositoryResult, type GitResult } from './git.ts'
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
  private readonly dataDir: string
  private readonly defaultModel: () => ModelSnapshot
  private readonly settings: () => WorkstationSettings

  constructor(options: TaskServiceOptions) {
    this.dataDir = options.dataDir
    this.defaultModel = options.defaultModel
    this.settings = options.settings ?? (() => readSettings(this.dataDir))
    mkdirSync(join(this.dataDir, 'tasks'), { recursive: true })
    mkdirSync(join(this.dataDir, 'worktrees'), { recursive: true })
    this.ledger = openLedger(join(this.dataDir, 'workstation.sqlite'))
  }

  /** Close the ledger. */
  close(): void {
    this.ledger.close()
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
    const autoInit = this.autoInitIssue(input.workdir, this.settings(), env)
    if (autoInit !== undefined) return { ok: false, issues: [autoInit] }

    const validation = validatePlan(input, env)
    if (!validation.ok) return { ok: false, issues: validation.issues }

    const id = this.nextId()
    const repoRoot = env.repoRootOf(input.workdir)
    if (repoRoot === undefined) {
      return { ok: false, issues: [{ code: 'workdir_not_git', message: `落地文件夹不在 git 仓库内：${input.workdir}` }] }
    }
    const createdAt = new Date().toISOString()
    const attachments = this.copyAttachments(id, input.attachments ?? [])
    const model = this.defaultModel()
    const body = input.body.trim()
    const text = renderPlanFile({
      id,
      title: input.title.trim(),
      status: 'draft',
      createdAt,
      workdir: input.workdir,
      repoRoot,
      model,
      body,
      attachments,
    })
    const slug = slugOf(input.title)
    const planPath = join(this.dataDir, 'tasks', `${id}-${slug}.md`)
    writeFileSync(planPath, text, 'utf8')
    const task = this.ledger.create({
      id,
      title: input.title.trim(),
      workdir: input.workdir,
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
      maxBytes: settings.autoInitMaxBytes,
      maxFiles: settings.autoInitMaxFiles,
    })
    if (result.ok) return undefined
    return { code: 'auto_init_failed', message: describeAutoInitFailure(result) }
  }

  /** Copy attachments into the task's attachment directory and return their stored paths. */
  private copyAttachments(id: string, attachments: readonly string[]): readonly { name: string; path: string }[] {
    if (attachments.length === 0) return []
    const directory = join(this.dataDir, 'tasks', 'attachments', id)
    mkdirSync(directory, { recursive: true })
    return attachments.map(source => {
      const name = basename(source)
      const target = join(directory, name)
      copyFileSync(source, target)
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
    if (archiveOnly) {
      // 纯文档/数据任务不进主分支；但派发时建好的 worktree 与分支同样要收尾。
      const archived = this.move(id, 'archive')
      this.cleanupWorktree(archived)
      return archived
    }
    if (task.branch === null) throw new Error(`task ${id} has no branch to merge`)
    const merged = mergeBranch(task.repoRoot, task.branch, `Merge ${id}: ${task.title}`)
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
      : removeWorktree(task.repoRoot, worktree, task.branch)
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
