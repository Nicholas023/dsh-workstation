/**
 * Reviewer-session tools: decide one verdict from evidence and drive the
 * pass/merge or reject/rework path of the task.
 *
 * @module dsh-workstation/host/tools/reviewer
 */
import { readFileSync } from 'node:fs'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { mustEscalate } from '../../shared/state-machine.ts'
import type { Deliverable, DeliverableKind, ReviewCheck, ReviewRecord } from '../../shared/types.ts'
import { changedFiles, commitCount, diffAgainstBase, git } from '../git.ts'
import type { TaskRow } from '../ledger.ts'
import type { ToolKit } from './index.ts'

/** Plan deliverable labels mapped to their mechanical kind. */
const KIND_BY_LABEL: Readonly<Record<string, DeliverableKind>> = { 代码: 'code', 文档: 'doc', 数据: 'data' }

/** States the reviewer may act from. */
const REVIEWABLE_STATES: readonly string[] = ['submitted', 'reviewing']

/**
 * Build the reviewer-session tool.
 * @param kit - shared tool capabilities of the workbench.
 * @returns the model-facing tool definition.
 */
export function reviewerTools(kit: ToolKit): readonly ToolDefinition[] {
  return [
    kit.define({
      name: 'read_task_plan',
      description: '只读获取台账中当前验收任务的任务书，Host 最多返回 128 KiB；不可选择其他任务或路径。',
      schema: z.strictObject({}),
      execute: async (_args, exec) => {
        const task = kit.taskOfSession('reviewer', exec.agent?.id)
        if (task === undefined) return kit.fail('no_task', '当前会话不是任何任务的 reviewer')
        try {
          const plan = kit.tasks.readTaskPlan(task.id)
          return { ok: true, task_id: task.id, plan: plan.text, truncated: plan.truncated }
        } catch (error) {
          return kit.fail('plan_unavailable', kit.messageOf(error))
        }
      },
    }),
    kit.define({
      name: 'read_task_diff',
      description: '只读获取当前验收任务从基线到已提交 HEAD 的文本 diff。Host 最多返回 512 KiB；不可选择其他任务、路径或提交区间。',
      schema: z.strictObject({}),
      execute: async (_args, exec) => {
        const task = kit.taskOfSession('reviewer', exec.agent?.id)
        if (task === undefined) return kit.fail('no_task', '当前会话不是任何任务的 reviewer')
        try {
          const diff = kit.tasks.readTaskDiff(task.id, task.worktree ?? '')
          return { ok: true, task_id: task.id, diff: diff.text, truncated: diff.truncated }
        } catch (error) {
          return kit.fail('diff_unavailable', kit.messageOf(error))
        }
      },
    }),
    kit.define({
      name: 'review_decide',
      description: '给出本轮验收结论。pass 会合并任务分支（无提交的文档/数据任务只归档）并唤醒主会话；reject 会把理由发回 worker 要求返工，连续第 3 次驳回将升级为人工决策。evidence 必须给出可核对的文件或命令证据。',
      schema: z.strictObject({
        verdict: z.enum(['pass', 'reject']).describe('结论：pass=验收通过；reject=驳回返工'),
        reason: z.string().min(1).describe('结论依据，必须指向具体证据，不能只写“没问题”'),
        evidence: z.array(z.string().min(1)).min(1).describe('证据列表：文件路径与行号、命令输出、diff 片段等'),
        checks: z.array(z.strictObject({
          text: z.string().min(1).describe('任务书验收标准中的一条'),
          ok: z.boolean().describe('该条是否通过'),
          evidence: z.string().min(1).optional().describe('该条的核对证据'),
        })).min(1).describe('按任务书逐条判定；pass 要求每一条都为 true'),
      }),
      execute: async (args, exec) => {
        const task = kit.taskOfSession('reviewer', exec.agent?.id)
        if (task === undefined) {
          return kit.fail('no_task', '当前会话不是任何任务的 reviewer 会话；review_decide 只能在任务 reviewer 会话里调用')
        }
        if (!REVIEWABLE_STATES.includes(task.state)) {
          return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；只有 submitted/reviewing 可以验收`)
        }
        if (args.verdict === 'pass') {
          kit.tasks.resumeWorktree(task)
          const failed = args.checks.filter(check => !check.ok)
          if (failed.length > 0) {
            return kit.fail('checks_failed',
              `还有 ${failed.length} 条验收项未通过，不能 pass：${failed.map(check => check.text).join('；')}`)
          }
        }

        // 进入验收时任务可能还停在 submitted；先记录 start_review 再判定。
        const reviewing = task.state === 'submitted' ? kit.tasks.move(task.id, 'start_review') : task
        const round = reviewing.reviewRound + 1
        const checks: readonly ReviewCheck[] = args.checks.map(check => ({
          text: check.text,
          ok: check.ok,
          ...(check.evidence === undefined ? {} : { evidence: check.evidence }),
        }))
        const review: ReviewRecord = {
          at: new Date().toISOString(),
          round,
          verdict: args.verdict,
          reason: args.reason,
          evidence: args.evidence,
          checks,
        }
        kit.tasks.ledger.appendReview(task.id, review)

        if (args.verdict === 'reject') {
          const rejected = kit.tasks.move(task.id, 'reject', { reviewRound: round })
          if (mustEscalate(round)) {
            kit.tasks.forceState(task.id, 'escalated', `rejected ${round} times`)
            await kit.sessions.wakeMain(`任务 ${task.id} 已被连续驳回 ${round} 次，停止自动返工并转人工决策：${args.reason}。可用 decide_task 选择 continue 或 terminate。`)
            return { ok: true, state: 'escalated', round, escalated: true }
          }
          const notified = await notifyWorker(kit, rejected.workerSessionId, rejectBriefing(task, args, round))
          return { ok: true, state: rejected.state, round, escalated: false, notified }
        }

        const passed = kit.tasks.move(task.id, 'pass', { reviewRound: round })
        const baseCommit = baseCommitOf(passed)
        const archiveOnly = archiveOnlyOf(passed, baseCommit)
        // 证据必须在 mergeAndFinish 之前采集：合并与归档都会删除 worktree，
        // 收尾之后再跑 git diff 只能拿到空输出，唤醒消息里的改动统计会丢证据。
        const evidence = archiveOnly || baseCommit === undefined
          ? undefined
          : collectDiffEvidence(passed, baseCommit)
        try {
          const finished = kit.tasks.mergeAndFinish(task.id, archiveOnly)
          const handling = archiveOnly ? '归档（没有提交的文档/数据任务，不合并分支）' : `已合并到 ${finished.repoRoot}`
          const changeSummary = changeSummaryOf(archiveOnly, evidence)
          await kit.sessions.wakeMain(`任务 ${task.id} 验收通过（第 ${round} 轮）：${args.reason}\n处理方式：${handling}\n合并提交：${finished.mergeCommit ?? '（无）'}\n${changeSummary}`)
          return {
            ok: true,
            state: finished.state,
            round,
            escalated: false,
            handling: archiveOnly ? 'archive' : 'merge',
            commit: finished.mergeCommit ?? null,
          }
        } catch (error) {
          // mergeAndFinish 已在冲突时把任务置为 escalated 并中止合并；这里只负责通知人。
          await kit.sessions.wakeMain(`任务 ${task.id} 验收通过但合并失败，已转为人工决策：${kit.messageOf(error)}`)
          return kit.fail('merge_failed', `任务 ${task.id} 合并失败：${kit.messageOf(error)}`)
        }
      },
    }),
  ]
}

/**
 * Resolve the commit a task branch was cut from.
 * @param task - task row carrying the recorded base and the branch name.
 * @returns the recorded base commit, the merge-base of branch and repository HEAD, or undefined.
 */
function baseCommitOf(task: TaskRow): string | undefined {
  if (task.baseCommit !== null) return task.baseCommit
  if (task.branch === null) return undefined
  const result = git(task.repoRoot, ['merge-base', task.branch, 'HEAD'])
  const commit = result.ok ? result.stdout.trim() : ''
  return commit.length === 0 ? undefined : commit
}

/**
 * Decide whether a passed task is finished without merging its branch.
 *
 * A task that delivers code must be merged; a document/data task is archived
 * only when its branch carries no commit at all (nothing to merge).
 * @param task - passed task row.
 * @param baseCommit - base the branch was cut from, when known.
 * @returns true when the task should be archived instead of merged.
 */
function archiveOnlyOf(task: TaskRow, baseCommit: string | undefined): boolean {
  const deliversCode = planDeliverables(task.planPath).some(deliverable => deliverable.kind === 'code')
  if (deliversCode) return false
  if (baseCommit === undefined) return true
  return commitCount(task.worktree ?? task.workdir, baseCommit) === 0
}

/** Paths listed in the wake-up message before the rest are summarized. */
const MAX_LISTED_FILES = 50

/** Diff evidence captured before task cleanup deletes the worktree. */
interface DiffEvidence {
  /** `git diff --stat` text; empty when git printed no stat. */
  readonly stat: string
  /** Changed paths; empty when git listed no path. */
  readonly files: readonly string[]
  /** Origin of the evidence: the task worktree, or the repository HEAD fallback. */
  readonly source: 'worktree' | 'repo'
}

/**
 * Capture the branch diff of a passed task before its worktree is cleaned up.
 *
 * `mergeAndFinish` removes the worktree on both the merge and the archive path,
 * so every diff read happens here. The worktree view is preferred because it is
 * scoped to the task branch; when the worktree is missing or git returns no
 * path, the repository root stands in for the commit range.
 * @param task - passed task row owning the worktree and repository.
 * @param baseCommit - commit the task branch was cut from.
 * @returns the captured evidence, or undefined when git reported no diff at all.
 */
function collectDiffEvidence(task: TaskRow, baseCommit: string): DiffEvidence | undefined {
  const worktree = task.worktree ?? ''
  if (worktree.length > 0) {
    const files = changedFiles(worktree, baseCommit)
    // 文件列表是采集成功的判据：worktree 已被删除时 git 只会返回空输出。
    // 同一个 worktree 与同一对提交，能列出文件就说明 diff --stat 也能成立。
    if (files.length > 0) return { stat: diffAgainstBase(worktree, baseCommit).trim(), files, source: 'worktree' }
  }
  // 回退：worktree 不可用或取不到文件列表时，改从仓库根读取提交区间。
  // 验收发生在合并之前，repoRoot 的 HEAD 还不是任务提交；必须对任务分支
  // 取区间，否则会得到 0 行或混入无关的主分支改动。
  const branch = task.branch
  const range = branch === null || branch.length === 0 ? `${baseCommit}..HEAD` : `${baseCommit}..${branch}`
  const stat = git(task.repoRoot, ['diff', '--stat', range]).stdout.trim()
  const listed = git(task.repoRoot, ['diff', '--name-only', range]).stdout
  const files = listed.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return stat.length === 0 && files.length === 0 ? undefined : { stat, files, source: 'repo' }
}

/**
 * Render the change-summary block of the pass wake-up message.
 *
 * Only the evidence captured before cleanup is read here; the worktree may
 * already be gone when the message is composed.
 * @param archiveOnly - whether the task was archived instead of merged.
 * @param evidence - diff evidence captured before cleanup, when any existed.
 * @returns the block appended to the wake-up message.
 */
function changeSummaryOf(archiveOnly: boolean, evidence: DiffEvidence | undefined): string {
  if (archiveOnly) return '改动统计：已归档（无代码改动）'
  if (evidence === undefined) return '改动统计：（未取到 diff：任务分支与基线之间没有可读取的差异）'
  const origin = evidence.source === 'worktree' ? '' : '（worktree 已不可用，取自任务分支区间）'
  const stat = evidence.stat.length === 0 ? '（git 未输出统计）' : evidence.stat
  const listed = evidence.files.slice(0, MAX_LISTED_FILES)
  const omitted = evidence.files.length - listed.length
  const more = omitted === 0 ? '' : `\n…另有 ${omitted} 个文件未列出`
  const files = listed.length === 0 ? '' : `\n改动文件：\n${listed.join('\n')}${more}`
  return `改动统计${origin}：\n${stat}${files}`
}

/**
 * Parse the `## 交付物` lines of a stored plan file.
 * @param planPath - absolute path of the Markdown plan.
 * @returns the parsed deliverables; empty when the plan cannot be read.
 */
function planDeliverables(planPath: string): readonly Deliverable[] {
  let text: string
  try {
    text = readFileSync(planPath, 'utf8')
  } catch {
    // 读不到任务书时按“没有代码交付物”处理；合并决策还有提交数兜底。
    return []
  }
  const deliverables: Deliverable[] = []
  let inDeliverables = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading !== null) {
      inDeliverables = heading[1] === '交付物'
      continue
    }
    if (!inDeliverables) continue
    const match = /^[-*]\s*\[(代码|文档|数据)\]\s*(.+)$/.exec(line)
    if (match === null) continue
    const label = match[1]
    const kind = label === undefined ? undefined : KIND_BY_LABEL[label]
    if (kind === undefined) continue
    deliverables.push({ kind, text: (match[2] ?? '').trim() })
  }
  return deliverables
}

/**
 * Send the rejection reason to the worker session.
 * @param kit - shared tool capabilities.
 * @param sessionId - worker session of the task, or null when the task has none.
 * @param text - rejection briefing.
 * @returns whether the message was delivered.
 */
async function notifyWorker(kit: ToolKit, sessionId: string | null, text: string): Promise<boolean> {
  if (sessionId === null) return false
  try {
    await kit.sessions.send(sessionId, text)
    return true
  } catch (error) {
    // 消息送不到时升级给主会话；任务状态保持 rejected，等人工处理。
    await kit.sessions.wakeMain(`任务打回消息无法送达 worker（${kit.messageOf(error)}），请人工跟进。`)
    return false
  }
}

/**
 * Compose the rejection briefing sent to the worker.
 * @param task - rejected task row.
 * @param args - the reviewer's verdict payload.
 * @param round - review round that rejected the task.
 * @returns the message text delivered to the worker session.
 */
function rejectBriefing(
  task: TaskRow,
  args: { readonly reason: string; readonly evidence: readonly string[]; readonly checks: readonly { readonly text: string; readonly ok: boolean; readonly evidence?: string | undefined }[] },
  round: number,
): string {
  const failed = args.checks.filter(check => !check.ok)
  return [
    `任务 ${task.id} 第 ${round} 轮验收未通过，已打回返工。`,
    `结论：${args.reason}`,
    '',
    '证据：',
    ...args.evidence.map(item => `- ${item}`),
    ...(failed.length === 0 ? [] : ['', '未通过项：', ...failed.map(check => `- ${check.text}${check.evidence === undefined ? '' : `（${check.evidence}）`}`)]),
    '',
    `请针对上述问题修改，完成后重新调用 report_task(kind=done) 提交验收；不要扩大改动范围。任务书：${task.planPath}`,
  ].join('\n')
}
