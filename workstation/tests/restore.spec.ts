import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent, type TurnEndReason } from '@deepseek-ai/dsh-session'
import {
  acceptanceSectionOf,
  lastTurnEndReason,
  logHasTaskBook,
  reviewerRecoveryText,
  workerRecoveryText,
} from '../src/host/runtime.ts'

// 恢复逻辑的纯函数契约：从会话日志判断“任务书是否送达”、取最后一条
// turn/end 的原因、以及可读的恢复文本。这些函数不碰会话服务，所以这里
// 只用真实的 SessionEvent 形状驱动，不 mock 整个 DSH。

const PLAN_PATH = 'D:/data/plans/TASK-0001.md'

// 任务书正文：五个固定小节，验收标准在最后一段。
const BOOK = [
  '## 目标',
  '把颜色随主题自动切换。',
  '',
  '## 范围',
  '- 做：主题监听。',
  '',
  '## 交付物',
  '- [代码] 主题监听模块',
  '',
  '## 验收标准',
  '- 切换主题后颜色在 1 帧内更新',
  '- 单测覆盖两套主题',
  '',
  '## 约束',
  '不要改动布局。',
].join('\n')

// 构造一条真实的 user/message 事件（走 createUserMessage，拿到合法 MessageId）。
// `surfaceOp: 'append'` 是存储型用户消息事件的必需字段。
function userMessage(text: string, seq: number): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    surfaceOp: 'append',
  }
}

// 构造一条 turn/end 事件。
function turnEnd(reason: TurnEndReason, seq: number): SessionEvent {
  return { type: 'turn/end', seq: SessionSeq(seq), time: 1_700_000_000_000 + seq, data: { turn: 1, reason } }
}

describe('logHasTaskBook', () => {
  it('任务书写着路径时判定为已送达', () => {
    const events = [userMessage(`任务书（唯一权威输入）：${PLAN_PATH}`, 1)]
    expect(logHasTaskBook(events, PLAN_PATH)).toBe(true)
  })

  it('只有“任务书”字样也判定为已送达', () => {
    expect(logHasTaskBook([userMessage('请重新读取任务书后继续。', 1)], PLAN_PATH)).toBe(true)
  })

  it('崩在会话已建、任务书未发的中间态时判定为未送达', () => {
    // 这就是 dispatch_task 的崩溃窗口：会话存在，但日志里没有任务书任何痕迹。
    const events = [userMessage('继续上一轮的工作。', 1), turnEnd({ kind: 'completed' }, 2)]
    expect(logHasTaskBook(events, PLAN_PATH)).toBe(false)
  })

  it('空日志判定为未送达', () => {
    expect(logHasTaskBook([], PLAN_PATH)).toBe(false)
  })
})

describe('lastTurnEndReason', () => {
  it('取最后一条 turn/end，而不是第一条', () => {
    const events = [
      userMessage('开始', 1),
      turnEnd({ kind: 'completed' }, 2),
      turnEnd({ kind: 'max-tokens' }, 3),
    ]
    expect(lastTurnEndReason(events)).toBe('max-tokens')
  })

  it('error 轮次带上失败原因', () => {
    const events = [turnEnd({ kind: 'error', error: { message: 'provider 503', code: 'UNKNOWN' } }, 1)]
    expect(lastTurnEndReason(events)).toBe('error：provider 503')
  })

  it('aborted 轮次带上取消原因', () => {
    const events = [turnEnd({ kind: 'aborted', reason: { kind: 'user' } }, 1)]
    expect(lastTurnEndReason(events)).toBe('aborted：user')
  })

  it('没有 turn/end 时返回 undefined', () => {
    expect(lastTurnEndReason([userMessage('只说了一句', 1)])).toBeUndefined()
  })
})

describe('workerRecoveryText', () => {
  it('任务书缺失时补发全文，并保留路径与 worktree', () => {
    const text = workerRecoveryText({
      taskId: 'TASK-0001',
      planPath: PLAN_PATH,
      worktree: 'D:/data/worktrees/TASK-0001',
      book: BOOK,
      lastEnd: 'completed',
    })
    expect(text).toContain('[恢复] 工作台重启')
    expect(text).toContain(`任务书：${PLAN_PATH}`)
    expect(text).toContain('D:/data/worktrees/TASK-0001')
    expect(text).toContain('任务书全文如下：')
    expect(text).toContain('## 验收标准')
    expect(text).toContain('上一轮结束原因：completed')
  })

  it('任务书已送达时只发摘要，不重复全文', () => {
    const text = workerRecoveryText({
      taskId: 'TASK-0001',
      planPath: PLAN_PATH,
      worktree: 'D:/data/worktrees/TASK-0001',
    })
    expect(text).toContain('会话历史里已经有任务书')
    expect(text).not.toContain('## 验收标准')
    // 没有 turn/end 时不编造原因。
    expect(text).not.toContain('上一轮结束原因')
  })
})

describe('reviewerRecoveryText', () => {
  it('评审会话没有任务书时补发验收原文', () => {
    const text = reviewerRecoveryText({ taskId: 'TASK-0001', planPath: PLAN_PATH, book: BOOK })
    expect(text).toContain('等待验收')
    expect(text).toContain(`任务书：${PLAN_PATH}`)
    expect(text).toContain('- 切换主题后颜色在 1 帧内更新')
    expect(text).toContain('review_decide')
  })

  it('评审会话已有任务书时只给路径与验收要求', () => {
    const text = reviewerRecoveryText({ taskId: 'TASK-0001', planPath: PLAN_PATH })
    expect(text).toContain(`任务书：${PLAN_PATH}`)
    expect(text).not.toContain('补发验收原文')
    expect(text).toContain('缺证据即驳回')
  })
})

describe('acceptanceSectionOf', () => {
  it('抽取验收标准小节，止于下一个二级标题', () => {
    const section = acceptanceSectionOf(BOOK)
    expect(section).toContain('## 验收标准')
    expect(section).toContain('单测覆盖两套主题')
    expect(section).not.toContain('## 约束')
  })

  it('没有验收标准小节时返回 undefined', () => {
    expect(acceptanceSectionOf('## 目标\n随便写写。')).toBeUndefined()
  })
})
