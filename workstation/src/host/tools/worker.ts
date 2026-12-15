/**
 * Worker-session tools: report progress, ask the main session for a decision,
 * and hand a finished task to review.
 *
 * @module dsh-workstation/host/tools/worker
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { TaskReport, TaskState } from '../../shared/types.ts'
import type { TaskRow } from '../ledger.ts'
import type { ToolKit } from './index.ts'

/** The one state a worker may report progress or a question from. */
const RUNNING: TaskState = 'running'

/** States that may submit for review. */
const SUBMITTABLE_STATES: readonly TaskState[] = ['running', 'rejected']

/** States that may declare failure. */
const FAILABLE_STATES: readonly TaskState[] = ['running', 'reviewing']

/**
 * Whether a task state belongs to `states`.
 * @param state - current task state.
 * @param states - allowed states.
 * @returns true when the state is listed.
 */
function stateIn(state: TaskState, states: readonly TaskState[]): boolean {
  return states.includes(state)
}

/**
 * Build the two worker-session tools.
 * @param kit - shared tool capabilities of the workbench.
 * @returns model-facing tool definitions in disclosure order.
 */
export function workerTools(kit: ToolKit): readonly ToolDefinition[] {
  return [
    kit.define({
      name: 'commit_worktree',
      description: '将当前任务 worktree 中的文件改动提交到本任务分支。只能在 running 状态调用；Host 自动暂存 worktree 中的全部改动并禁用 Git 钩子。提交后再调用 report_task(kind=done)。',
      schema: z.strictObject({
        message: z.string().min(1).describe('简短的 Git 提交说明'),
      }),
      execute: async (args, exec) => {
        const task = kit.taskOfSession('worker', exec.agent?.id)
        if (task === undefined) return kit.fail('no_task', '当前会话不是任务 worker')
        const result = kit.tasks.commitWorktree(task.id, args.message)
        return result.ok
          ? { ok: true, task_id: task.id, output: result.stdout || '提交成功' }
          : kit.fail('commit_failed', result.stderr || 'Git 提交失败')
      },
    }),
    kit.define({
      name: 'report_task',
      description: '向任务台账汇报工作结果。progress 只记录进度；blocked 表示需要用户决策并唤醒主会话；done 表示完成并转入验收；failed 表示失败。完成时必须用 kind=done，否则任务不会进入验收。',
      schema: z.strictObject({
        kind: z.enum(['progress', 'blocked', 'done', 'failed'])
          .describe('汇报类型：progress=进度；blocked=需要用户决策；done=完成待验收；failed=失败'),
        summary: z.string().min(1).describe('一句话结论：已经做到什么、卡在哪里，必须具体'),
        artifacts: z.array(z.string().min(1)).optional().describe('产出物路径（文件或目录），供验收核对'),
        verification: z.array(z.string().min(1)).optional().describe('已执行的验证命令及其结果'),
        next_step: z.string().min(1).optional().describe('下一步计划；progress 与 blocked 时应填写'),
        question: z.string().min(1).optional().describe('blocked 时要问用户的问题'),
      }),
      execute: async (args, exec) => {
        const task = kit.taskOfSession('worker', exec.agent?.id)
        if (task === undefined) {
          return kit.fail('no_task', '当前会话不是任何任务的 worker 会话；report_task 只能在任务 worker 会话里调用')
        }
        const report: TaskReport = {
          at: new Date().toISOString(),
          kind: args.kind,
          summary: args.summary,
          artifacts: args.artifacts ?? [],
          verification: args.verification ?? [],
          ...(args.next_step === undefined ? {} : { nextStep: args.next_step }),
          ...(args.question === undefined ? {} : { question: args.question }),
        }

        if (args.kind === 'progress') {
          if (task.state !== RUNNING) {
            return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；只有 running 可以汇报进度`)
          }
          kit.tasks.ledger.appendReport(task.id, report)
          const row = kit.tasks.move(task.id, 'report_progress')
          return { ok: true, state: row.state }
        }

        if (args.kind === 'blocked') {
          if (task.state !== RUNNING) {
            return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；只有 running 可以提问`)
          }
          kit.tasks.ledger.appendReport(task.id, report)
          const row = kit.tasks.move(task.id, 'ask_main')
          await kit.sessions.wakeMain(`任务 ${task.id} 阻塞，需要决策：${args.question ?? args.summary}`)
          return { ok: true, state: row.state }
        }

        if (args.kind === 'failed') {
          if (!stateIn(task.state, FAILABLE_STATES)) {
            return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；只有 running/reviewing 可以汇报失败`)
          }
          kit.tasks.ledger.appendReport(task.id, report)
          const row = kit.tasks.move(task.id, 'fail')
          await kit.sessions.wakeMain(`任务 ${task.id} 执行失败：${args.summary}`)
          return { ok: true, state: row.state }
        }

        // done：先记录汇报，再启动验收会话，最后把任务推进到 submitted。
        if (!stateIn(task.state, SUBMITTABLE_STATES)) {
          return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；只有 running/rejected 可以提交验收`)
        }
        kit.tasks.ledger.appendReport(task.id, report)
        const worktree = kit.tasks.resumeWorktree(task)
        const reviewer = await kit.sessions.ensure('reviewer', worktree, `${task.id} 验收`, task.id)
        const row = kit.tasks.move(task.id, 'submit_review', { reviewerSessionId: reviewer.sessionId })
        await kit.sessions.send(reviewer.sessionId, reviewBriefing(task, args))
        return { ok: true, state: row.state, reviewer_session_id: reviewer.sessionId }
      },
    }),

    kit.define({
      name: 'ask_main',
      description: '向主会话发送消息/提问。running 任务会把任务推进到 blocked 并唤醒主会话；其他状态只投递消息，不改变任务状态。不要在能自行验证的地方提问。',
      schema: z.strictObject({
        question: z.string().min(1).describe('要问用户的具体问题，必须是可以直接回答的决策点'),
        context: z.string().min(1).optional().describe('可选背景：已经试过什么、为什么无法自行决定'),
      }),
      execute: async (args, exec) => {
        const task = kit.taskOfSession('worker', exec.agent?.id)
        if (task === undefined) {
          return kit.fail('no_task', '当前会话不是任何任务的 worker 会话；ask_main 只能在任务 worker 会话里调用')
        }
        const message = args.context === undefined ? args.question : `${args.question}\n\n上下文：${args.context}`
        if (task.state !== RUNNING) {
          // 任务不在执行中：仍然把问题送到主会话，但不改状态、不写 blocked 汇报；
          // 否则会破坏已提交/验收中的状态机。
          await kit.sessions.wakeMain(`任务 ${task.id}（${task.state}）询问：${message}`)
          return { ok: true, state: task.state, mode: 'message_only' }
        }
        const report: TaskReport = {
          at: new Date().toISOString(),
          kind: 'blocked',
          summary: message,
          artifacts: [],
          verification: [],
          question: args.question,
        }
        kit.tasks.ledger.appendReport(task.id, report)
        const row = kit.tasks.move(task.id, 'ask_main')
        await kit.sessions.wakeMain(`任务 ${task.id} 需要决策：${args.question}`)
        return { ok: true, state: row.state, mode: 'blocked' }
      },
    }),
  ]
}

/**
 * Compose the reviewer briefing sent when a worker submits its result.
 * @param task - submitted task row.
 * @param report - the worker's done report.
 * @returns the first user message of the reviewer session.
 */
function reviewBriefing(task: TaskRow, report: { readonly summary: string; readonly verification?: readonly string[] | undefined }): string {
  const verification = report.verification ?? []
  return [
    `你是任务 ${task.id} 的验收会话（reviewer）。`,
    '',
    `任务书（唯一权威输入）：${task.planPath}`,
    `工作目录（任务 worktree）：${task.worktree ?? task.workdir}`,
    `基线提交：${task.baseCommit ?? '（按分支 merge-base 计算）'}`,
    '',
    'worker 汇报（done）：',
    report.summary,
    ...(verification.length === 0 ? [] : ['', 'worker 声称的验证：', ...verification.map(item => `- ${item}`)]),
    '',
    '验收要求：',
    '1. 调用 read_task_plan 读取任务书，再按“验收标准”逐条核对。',
    '2. 调用 read_task_diff 查看当前任务的已提交变更；reviewer 没有通用文件浏览能力，不能运行命令，只能引用可信运行方提供的构建/测试结果。',
    '3. 调用 review_decide 给出 verdict、reason、evidence（必须非空）与 checks（逐条判定）。',
    '4. 只要有任何一条验收项不通过就 reject，并给出 worker 能直接执行的返工理由。',
  ].join('\n')
}
