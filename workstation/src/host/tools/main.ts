/**
 * Main-session tools of the workbench: read files, write task plans, dispatch a
 * task into its own worktree, watch the board, and supervise the running task.
 *
 * @module dsh-workstation/host/tools/main
 */
import { existsSync, readFileSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { resolve } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { OPEN_STATES, type TaskState } from '../../shared/types.ts'
import { createWorktree, headOf, repoRootOf } from '../git.ts'
import type { TaskRow } from '../ledger.ts'
import { sessionIdOf } from '../sessions.ts'
import { managedRole } from '../sandbox.ts'
import type { ToolKit } from './index.ts'

/** Largest file `read_file` opens; anything bigger is refused instead of loaded. */
const MAX_FILE_BYTES = 8 * 1024 * 1024
/** Largest text payload one `read_file` response may carry. */
const MAX_OUTPUT_BYTES = 200 * 1024
/** Default number of lines one `read_file` call returns. */
const DEFAULT_READ_LINES = 2000
/** Hard cap on the lines one `read_file` call returns. */
const MAX_READ_LINES = 5000
/** Largest directory listing `read_file` returns. */
const MAX_DIRECTORY_ENTRIES = 500
/** Bytes probed for NUL characters when deciding whether a file is binary. */
const BINARY_PROBE_BYTES = 4096

/** Every task state, enumerated for the `task_board` filter. */
const TASK_STATE_VALUES = [
  'draft', 'queued', 'running', 'submitted', 'reviewing', 'rejected', 'passed', 'done', 'blocked', 'escalated', 'failed', 'cancelled',
] as const satisfies readonly TaskState[]

/** States whose worker session still accepts a message. */
const MESSAGE_STATES: readonly TaskState[] = ['running', 'blocked', 'rejected']

/** States `stop_task retry` may restart from. */
const RETRY_STATES: readonly TaskState[] = ['running', 'submitted', 'reviewing', 'rejected', 'blocked', 'escalated', 'failed']

/** States the `fail` action accepts. */
const FAILABLE_STATES: readonly TaskState[] = ['running', 'reviewing']

/**
 * Build the seven main-session tools.
 * @param kit - shared tool capabilities of the workbench.
 * @returns model-facing tool definitions in disclosure order.
 */
export function mainTools(kit: ToolKit): readonly ToolDefinition[] {
  return [
    kit.define({
      name: 'read_file',
      description: '只读读取文件或目录。主会话可只读查看任意普通主机文件（凭据、工作台运行数据、应用文件、.git 与硬链接除外），包括旧 dataDir/tasks 与 worktrees；写入仍只允许 sandbox 或已配置工作区。单次最多返回 200KB，二进制文件和超大文件会被拒绝。',
      schema: z.strictObject({
        path: z.string().min(1).describe('文件或目录的路径；相对路径按当前会话的工作目录解析'),
        offset: z.number().int().min(1).optional().describe('起始行号，从 1 开始；默认 1'),
        limit: z.number().int().min(1).max(MAX_READ_LINES).optional()
          .describe(`最多读取的行数，默认 ${DEFAULT_READ_LINES}，上限 ${MAX_READ_LINES}`),
      }),
      execute: async (args, exec) => {
        const workingDirectory = (kit.ctx as any).get?.('workingDirectory')?.get?.(exec.agent?.session) as string | undefined
        const cwd = workingDirectory ?? exec.agent?.session.header.cwd ?? process.cwd()
        let target: string
        try {
          const mainRole = exec.agent === undefined || managedRole(exec.agent) === 'main'
          target = kit.boundary === undefined ? resolve(cwd, args.path) : mainRole ? kit.boundary.resolveMainRead(args.path, { cwd }).path : kit.boundary.resolvePath(args.path, { cwd, access: 'read' }).path
        } catch (error) {
          return kit.fail('sandbox_denied', kit.messageOf(error))
        }
        let stats
        try {
          stats = statSync(target)
        } catch (error) {
          return kit.fail('file_not_found', `无法读取 ${target}：${kit.messageOf(error)}`)
        }
        if (stats.isDirectory()) {
          const entries = readdirSync(target, { withFileTypes: true })
            .map(entry => ({ name: entry.name, type: entryTypeOf(entry) }))
            .sort((left, right) => left.name.localeCompare(right.name))
          const page = entries.slice(0, MAX_DIRECTORY_ENTRIES)
          return {
            ok: true,
            path: target,
            kind: 'directory',
            total: entries.length,
            entries: page,
            truncated: page.length < entries.length,
          }
        }
        if (!stats.isFile()) return kit.fail('not_a_file', `${target} 既不是普通文件也不是目录`)
        if (stats.size > MAX_FILE_BYTES) {
          return kit.fail('file_too_large', `文件 ${target} 有 ${stats.size} 字节，超过 ${MAX_FILE_BYTES} 字节的读取上限`)
        }
        const buffer = readFileSync(target)
        if (buffer.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
          return kit.fail('binary_file', `文件 ${target} 看起来是二进制文件；read_file 只读文本`)
        }
        const lines = buffer.toString('utf8').split(/\r?\n/)
        const offset = args.offset ?? 1
        const limit = Math.min(args.limit ?? DEFAULT_READ_LINES, MAX_READ_LINES)
        const slice = lines.slice(offset - 1, offset - 1 + limit)
        let content = slice.join('\n')
        let truncated = offset - 1 + slice.length < lines.length
        if (Buffer.byteLength(content, 'utf8') > MAX_OUTPUT_BYTES) {
          content = truncateUtf8(content, MAX_OUTPUT_BYTES)
          truncated = true
        }
        return {
          ok: true,
          path: target,
          kind: 'file',
          content,
          start_line: offset,
          end_line: offset + slice.length - 1,
          total_lines: lines.length,
          truncated,
        }
      },
    }),

    kit.define({
      name: 'copy_to_sandbox',
      description: '把 sandbox 或工作区之外的文件复制到 sandbox/inbox 后再处理；来源只读，受保护的工作台数据与应用文件不可复制。普通文件单次上限 32MB。',
      schema: z.strictObject({
        source: z.string().min(1).describe('来源文件的绝对路径；不能是目录、符号链接或受保护的工作台数据与应用文件'),
        destination: z.string().min(1).optional().describe('可选的 sandbox/inbox 内相对目标路径；省略时使用文件名'),
        overwrite: z.boolean().optional().describe('目标已存在时是否允许替换，默认拒绝'),
      }),
      execute: async (args, exec) => {
        if (kit.boundary === undefined) return kit.fail('sandbox_unavailable', '严格沙箱尚未初始化，不能复制文件')
        try {
          const copied = kit.boundary.copyToSandbox(args.source, args.destination, args.overwrite ?? false)
          return { ok: true, path: copied.path, bytes: copied.bytes }
        } catch (error) {
          return kit.fail('sandbox_denied', kit.messageOf(error))
        }
      },
    }),

    kit.define({
      name: 'write_plan',
      description: '写入一份任务书（draft 状态）。workdir 必须是已存在的目录；不在任何 git 仓库内时，系统会自动 git init 并创建一条基线提交，受设置的体积上限、文件数上限与 Windows 非法文件名校验，失败会返回结构化错误。正文必须依次包含“## 目标、## 范围、## 交付物、## 验收标准、## 约束”五个小节，交付物行写成“- [代码|文档|数据] 描述”；校验不过会返回 issues，任务不会落盘。',
      schema: z.strictObject({
        title: z.string().min(1).describe('任务书标题，单行，4–120 字'),
        workdir: z.string().min(1).describe('落地文件夹的绝对路径，必须已存在；不在 git 仓库内时系统会自动建库'),
        body: z.string().min(1).describe('任务书正文，依次包含目标、范围、交付物、验收标准、约束五个小节'),
        attachments: z.array(z.string().min(1)).optional().describe('可选附件绝对路径列表，每个文件都必须存在'),
      }),
      execute: async args => {
        for (const attachment of args.attachments ?? []) {
          if (!existsSync(attachment)) return kit.fail('attachment_missing', `附件不存在：${attachment}`)
        }
        // 设置里可以追加部署方禁用的词；共享校验器只管代码内置的默认列表。
        const forbidden = kit.settings?.get().planValidation.forbiddenTerms ?? []
        const hits = forbidden.filter(term => term.length > 0 && args.body.includes(term))
        if (hits.length > 0) {
          return {
            ok: false,
            issues: hits.map(term => ({
              code: 'settings_forbidden_term',
              message: `任务书包含设置里禁用的词：${term}`,
              section: null,
            })),
          }
        }
        const result = kit.tasks.createPlan({
          title: args.title,
          workdir: args.workdir,
          body: args.body,
          ...(args.attachments === undefined ? {} : { attachments: args.attachments }),
        })
        if (!result.ok) {
          return {
            ok: false,
            issues: result.issues.map(issue => ({
              code: issue.code,
              message: issue.message,
              section: issue.section ?? null,
            })),
          }
        }
        return {
          ok: true,
          task_id: result.task.id,
          plan_path: result.planPath,
          deliverables: result.plan.deliverables.map(deliverable => ({ kind: deliverable.kind, text: deliverable.text })),
          checklist: [...result.plan.checklist],
        }
      },
    }),

    kit.define({
      name: 'dispatch_task',
      description: '把一个 draft 任务派发到独立 worktree 执行：创建 task/<任务号> 分支与 worktree，启动 worker 会话并发送任务书执行要求，最后唤醒主会话汇报。worktree 创建失败时任务转为 failed。',
      schema: z.strictObject({
        task_id: z.string().min(1).describe('要派发的任务号，例如 TASK-0001'),
      }),
      execute: async args => {
        const task = kit.tasks.ledger.get(args.task_id)
        if (task === undefined) return kit.fail('task_not_found', `任务不存在：${args.task_id}`)
        if (task.state !== 'draft') {
          return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；只有 draft（待派发）可以派发`)
        }
        kit.tasks.assertTaskRepository(task)
        kit.tasks.assertPlanPath(task)
        const repoRoot = repoRootOf(task.workdir)
        if (repoRoot === undefined) {
          return kit.fail('not_git_repo', `落地文件夹不在 git 仓库内：${task.workdir}`)
        }
        const head = headOf(repoRoot)
        if (head === undefined) {
          return kit.fail('no_head', `仓库 ${repoRoot} 还没有可用提交，无法建立任务分支`)
        }
        const branch = `task/${task.id.toLowerCase()}`
        const worktree = kit.tasks.newWorktreePath(task.id)
        const created = createWorktree({ repoRoot, path: worktree, branch, baseRef: head.commit, hooksPath: kit.tasks.gitHooksDir })
        if (!created.ok) {
          kit.tasks.forceState(task.id, 'failed', `worktree create failed: ${created.stderr.slice(0, 500)}`)
          return kit.fail('worktree_failed', `创建任务 worktree 失败：${created.stderr || created.stdout}`)
        }
        kit.tasks.move(task.id, 'dispatch')
        const workerSessionId = sessionIdOf('worker', task.id)
        const started = kit.tasks.move(task.id, 'start', { branch, worktree, workerSessionId, baseRef: head.ref, baseCommit: head.commit })
        try {
          const session = await kit.sessions.ensure('worker', worktree, `${task.id} ${task.title}`, task.id)
          await kit.sessions.send(session.sessionId, dispatchBriefing(started, worktree, head.ref, head.commit))
        } catch (error) {
          kit.tasks.forceState(task.id, 'failed', `worker session failed: ${kit.messageOf(error)}`)
          return kit.fail('worker_failed', `worker 会话启动失败：${kit.messageOf(error)}`)
        }
        await kit.sessions.wakeMain(`已派发 ${task.id}：${task.title}（分支 ${branch}，worker 会话已启动）。`)
        return { ok: true, task: kit.tasks.record(started) }
      },
    }),

    kit.define({
      name: 'task_board',
      description: '读取任务板。默认只返回未结任务（待派发、排队、执行中、待验收、返工、阻塞/需决策），可按状态过滤并分页。',
      schema: z.strictObject({
        states: z.array(z.enum(TASK_STATE_VALUES)).min(1).optional()
          .describe('只看这些状态；缺省为全部未结状态'),
        limit: z.number().int().min(1).max(200).optional().describe('本页最多返回的任务数，默认 50'),
        offset: z.number().int().min(0).optional().describe('分页起点；用上一次返回的 next_offset 继续'),
      }),
      execute: async args => {
        const page = kit.tasks.board({
          states: args.states ?? OPEN_STATES,
          limit: args.limit ?? 50,
          offset: args.offset ?? 0,
        })
        return {
          ok: true,
          items: page.items,
          total: page.total,
          next_offset: page.nextOffset ?? null,
        }
      },
    }),

    kit.define({
      name: 'send_task_message',
      description: '给执行中的任务 worker 发一条消息。任务必须是 running/blocked/rejected；blocked 任务会先记为已答复（answer）再投递消息。',
      schema: z.strictObject({
        task_id: z.string().min(1).describe('目标任务号，例如 TASK-0001'),
        message: z.string().min(1).describe('要发给 worker 的消息正文'),
      }),
      execute: async args => {
        const task = kit.tasks.ledger.get(args.task_id)
        if (task === undefined) return kit.fail('task_not_found', `任务不存在：${args.task_id}`)
        if (!MESSAGE_STATES.includes(task.state)) {
          return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；只有 running/blocked/rejected 可以接收消息`)
        }
        if (task.workerSessionId === null) return kit.fail('no_worker', `任务 ${task.id} 还没有 worker 会话`)
        try {
          await kit.sessions.send(task.workerSessionId, args.message)
        } catch (error) {
          return kit.fail('worker_not_live', `worker 会话不可用：${kit.messageOf(error)}`)
        }
        // 消息投递成功后才记录“已答复”，避免把没送到的答复记成已处理。
        const row = task.state === 'blocked' ? kit.tasks.move(task.id, 'answer') : task
        return { ok: true, state: row.state }
      },
    }),

    kit.define({
      name: 'stop_task',
      description: '干预一个任务：stop 只中断 worker 当前 turn（任务保持 running）；retry 记为失败并重建 worker 重跑；cancel 取消任务并中断 worker。',
      schema: z.strictObject({
        task_id: z.string().min(1).describe('目标任务号，例如 TASK-0001'),
        action: z.enum(['stop', 'retry', 'cancel']).describe('stop=中断当前 turn；retry=重置重跑；cancel=取消任务'),
      }),
      execute: async args => {
        const task = kit.tasks.ledger.get(args.task_id)
        if (task === undefined) return kit.fail('task_not_found', `任务不存在：${args.task_id}`)

        if (args.action === 'stop') {
          if (task.state !== 'running') {
            return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；stop 只对 running 任务生效`)
          }
          const stopped = kit.cancelTurn(task.workerSessionId)
          return { ok: true, state: task.state, stopped }
        }

        if (args.action === 'cancel') {
          const row = kit.tasks.move(task.id, 'cancel')
          const stopped = kit.cancelTurn(row.workerSessionId)
          return { ok: true, state: row.state, stopped }
        }

        if (!RETRY_STATES.includes(task.state)) {
          return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}，不能重跑`)
        }
        // 先落到 failed，再重建 worker：任务书与 worktree 都沿用原来的，只有会话重新起步。
        const failed = task.state === 'failed'
          ? task
          : FAILABLE_STATES.includes(task.state)
            ? kit.tasks.move(task.id, 'fail')
            : kit.tasks.forceState(task.id, 'failed', 'retry')
        kit.cancelTurn(failed.workerSessionId)
        await kit.whenIdle(failed.workerSessionId)
        const worktree = kit.tasks.resumeWorktree(failed)
        const session = await kit.sessions.ensure('worker', worktree, `${failed.id} ${failed.title}`, failed.id)
        // 先把状态推回 running，worker 重新起步时看到的就是可汇报的状态。
        const running = kit.tasks.forceState(failed.id, 'running', 'retry')
        const notified = await sendOrWake(kit, session.sessionId,
          `任务 ${failed.id} 已由主会话重置重跑。请重新读取任务书 ${failed.planPath}，按“交付物”继续工作，完成后调用 report_task(kind=done) 汇报。`,
          `任务 ${failed.id} 的重跑指令无法送达 worker`)
        return { ok: true, state: running.state, session_id: session.sessionId, notified }
      },
    }),

    kit.define({
      name: 'decide_task',
      description: '处理 escalated（需人工决策）任务：continue 让 worker 继续；terminate 终止并取消任务；escalate 再次唤醒主会话把决策点交给用户（不改变任务状态）。',
      schema: z.strictObject({
        task_id: z.string().min(1).describe('目标任务号，例如 TASK-0001'),
        action: z.enum(['continue', 'terminate', 'escalate']).describe('continue=继续；terminate=终止；escalate=交给用户决策'),
      }),
      execute: async args => {
        const task = kit.tasks.ledger.get(args.task_id)
        if (task === undefined) return kit.fail('task_not_found', `任务不存在：${args.task_id}`)
        if (task.state !== 'escalated') {
          return kit.fail('invalid_state', `任务 ${task.id} 当前是 ${task.state}；只有 escalated 可以决策`)
        }

        if (args.action === 'escalate') {
          const record = kit.tasks.record(task)
          const detail = record.lastReport?.question ?? record.lastReport?.summary ?? '（没有可读的汇报）'
          await kit.sessions.wakeMain(`任务 ${task.id} 需要用户决策：${detail}；请选择 continue（继续）或 terminate（终止）。`)
          return { ok: true, state: task.state }
        }

        if (args.action === 'terminate') {
          const row = kit.tasks.move(task.id, 'terminate')
          const stopped = kit.cancelTurn(row.workerSessionId)
          return { ok: true, state: row.state, stopped }
        }

        const workerSessionId = task.workerSessionId
        if (workerSessionId === null) return kit.fail('no_worker', `任务 ${task.id} 没有 worker 会话可以继续`)
        const row = kit.tasks.move(task.id, 'continue')
        const notified = await sendOrWake(kit, workerSessionId,
          '用户决定继续该任务。请按任务书继续推进，不要扩大改动范围；完成后调用 report_task(kind=done) 汇报。',
          `任务 ${task.id} 的继续指令无法送达 worker`)
        return { ok: true, state: row.state, notified }
      },
    }),
  ]
}

/**
 * Classify one directory entry for a listing.
 * @param entry - dirent read from the directory.
 * @returns `directory`, `file`, `symlink`, or `other`.
 */
function entryTypeOf(entry: Dirent): string {
  if (entry.isDirectory()) return 'directory'
  if (entry.isFile()) return 'file'
  if (entry.isSymbolicLink()) return 'symlink'
  return 'other'
}

/**
 * Cut a string to at most `maxBytes` UTF-8 bytes without splitting a character.
 * @param text - text to cut.
 * @param maxBytes - byte budget.
 * @returns the longest valid UTF-8 prefix within the budget.
 */
function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8')
  let end = Math.min(maxBytes, buffer.byteLength)
  // 一个 UTF-8 连续字节以 10xxxxxx 开头；回退到字符边界再截断。
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

/**
 * Deliver a message to a task session without failing an already-recorded transition.
 * @param kit - shared tool capabilities.
 * @param sessionId - target session.
 * @param text - message body.
 * @param failureNote - prefix of the wake-up sent to the main session on failure.
 * @returns whether the message was delivered.
 */
async function sendOrWake(kit: ToolKit, sessionId: string, text: string, failureNote: string): Promise<boolean> {
  try {
    await kit.sessions.send(sessionId, text)
    return true
  } catch (error) {
    // 状态已经推进，消息送不到时改为通知主会话，而不是把工具调用报成失败。
    await kit.sessions.wakeMain(`${failureNote}：${kit.messageOf(error)}`)
    return false
  }
}

/**
 * Compose the worker briefing sent when a task is dispatched.
 * @param task - freshly started task row.
 * @param worktree - absolute worktree path the worker owns.
 * @param baseRef - branch or ref the task branch was cut from.
 * @param baseCommit - commit the task branch was cut from.
 * @returns the first user message of the worker session.
 */
function dispatchBriefing(task: TaskRow, worktree: string, baseRef: string, baseCommit: string): string {
  return [
    `你是任务 ${task.id} 的执行会话（worker）。`,
    '',
    `工作目录（任务 worktree）：${worktree}`,
    `任务书（唯一权威输入）：${task.planPath}`,
    `基线：${baseRef} @ ${baseCommit}`,
    '',
    '执行要求：',
    '1. 先用 read_file 读完任务书全文，再开始工作；任务书是本次任务的唯一权威输入。',
    '2. 只按任务书“交付物”行事，不要修改任务书文件本身。',
    '3. 所有改动都在当前 worktree 内完成；完成后调用 commit_worktree 提交，不能运行 shell 或直接操作 Git。',
    '4. 需要用户决策时调用 ask_main 提问，不要自行猜测或替用户做决定。',
    '5. 进度、阻塞、完成、失败都必须调用 report_task 汇报；完成时用 kind=done。',
    '6. 不要越过任务书范围改动其他目录，也不要自行合并分支。',
  ].join('\n')
}
