import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TaskService } from '../src/host/tasks.ts'

const roots: string[] = []

/** Create a scratch git repository with one commit. */
function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-task-'))
  roots.push(root)
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root })
  writeFileSync(join(root, 'README.md'), '# test\n')
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root })
  return root
}

const body = `## 目标
实现一个自动变色功能，让界面颜色随当前主题自动切换，并保持可配置。

## 范围
- 做：新增主题监听与颜色切换逻辑，覆盖主要界面区域。
- 不做：不改动现有布局、路由和既有主题配置。

## 交付物
- [代码] 新增功能-自动变色

## 验收标准
- [ ] 切换主题后界面颜色自动变化
- [ ] 原有布局与路由不受影响
- [ ] 构建与类型检查全部通过

## 约束
不得引入新的第三方依赖。`

afterEach(() => {
  for (const root of roots.splice(0)) {
    // Test-only cleanup; Windows may keep SQLite WAL files locked until GC.
    try {
      execFileSync('node', ['-e', `require('node:fs').rmSync(${JSON.stringify(root)}, { recursive: true, force: true })`])
    } catch {
      // leave the temp directory behind rather than fail the suite
    }
  }
})

describe('TaskService', () => {
  it('creates a plan, records the audit trail, and pages the board', () => {
    const workdir = repo()
    const dataDir = mkdtempSync(join(tmpdir(), 'ws-data-'))
    roots.push(dataDir)
    const service = new TaskService({ dataDir, defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) })
    try {
      const created = service.createPlan({ title: '自动变色功能', workdir, body })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      expect(created.task.state).toBe('draft')
      expect(created.task.id).toBe('TASK-0001')
      expect(existsSync(created.planPath)).toBe(true)
      expect(created.plan.deliverables[0]?.kind).toBe('code')

      const dispatched = service.move(created.task.id, 'dispatch')
      expect(dispatched.state).toBe('queued')
      const started = service.move(created.task.id, 'start')
      expect(started.state).toBe('running')

      const page = service.board({})
      expect(page.total).toBe(1)
      expect(page.items[0]?.state).toBe('running')
      expect(service.ledger.events(created.task.id).map(event => event.action)).toEqual(['write_plan', 'dispatch', 'start'])
    } finally {
      service.close()
    }
  })

  it('refuses an invalid plan without writing a task', () => {
    const workdir = repo()
    const dataDir = mkdtempSync(join(tmpdir(), 'ws-data-'))
    roots.push(dataDir)
    const service = new TaskService({ dataDir, defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) })
    try {
      const created = service.createPlan({ title: '自动变色功能', workdir, body: body.replace('## 约束', '## 其他') })
      expect(created.ok).toBe(false)
      if (!created.ok) expect(created.issues.some(issue => issue.code === 'missing_section')).toBe(true)
      expect(service.board({}).total).toBe(0)
    } finally {
      service.close()
    }
  })

  it('archives a passed document-only task without merging', () => {
    const workdir = repo()
    const dataDir = mkdtempSync(join(tmpdir(), 'ws-data-'))
    roots.push(dataDir)
    const service = new TaskService({ dataDir, defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) })
    try {
      const docBody = body.replace('- [代码] 新增功能-自动变色', '- [文档] 新增一份使用说明')
      const created = service.createPlan({ title: '编写使用说明', workdir, body: docBody })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      service.move(created.task.id, 'dispatch')
      service.move(created.task.id, 'start')
      service.move(created.task.id, 'submit_review')
      service.move(created.task.id, 'start_review')
      service.move(created.task.id, 'pass')
      const done = service.mergeAndFinish(created.task.id, true)
      expect(done.state).toBe('done')
    } finally {
      service.close()
    }
  })

  it('merges a passed code task, records the merge commit, and cleans up its worktree', () => {
    const workdir = repo()
    const dataDir = mkdtempSync(join(tmpdir(), 'ws-data-'))
    roots.push(dataDir)
    const service = new TaskService({ dataDir, defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) })
    try {
      const created = service.createPlan({ title: '自动变色功能', workdir, body })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const id = created.task.id
      const branch = `task/${id.toLowerCase()}`
      const worktree = join(dataDir, 'worktrees', id)

      // 模拟派发：建立任务分支与 worktree，worker 在里面提交一个改动。
      service.move(id, 'dispatch')
      execFileSync('git', ['worktree', 'add', '-q', '-b', branch, worktree, 'HEAD'], { cwd: workdir })
      service.move(id, 'start', { branch, worktree })
      writeFileSync(join(worktree, 'feature.txt'), 'auto theme\n')
      execFileSync('git', ['add', '.'], { cwd: worktree })
      execFileSync('git', ['commit', '-qm', 'add feature'], { cwd: worktree })

      service.move(id, 'submit_review')
      service.move(id, 'start_review')
      service.move(id, 'pass')
      expect(existsSync(worktree)).toBe(true)

      const done = service.mergeAndFinish(id, false)
      // 合并提交必须写进账本，且就是主仓库当前的 HEAD。
      expect(done.state).toBe('done')
      expect(done.mergeCommit).toMatch(/^[0-9a-f]{40}$/)
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workdir, encoding: 'utf8' }).trim()
      expect(head).toBe(done.mergeCommit)
      // 产物确实合进了主仓库。
      expect(existsSync(join(workdir, 'feature.txt'))).toBe(true)
      // 收尾：worktree 目录与任务分支都已清理，历史字段保留。
      expect(existsSync(worktree)).toBe(false)
      expect(branchExists(workdir, branch)).toBe(false)
      expect(done.worktree).toBe(worktree)
      expect(done.branch).toBe(branch)
      // 清理结果写进了审计流水，不是静默丢弃。
      expect(service.ledger.events(id).some(event => event.detail?.startsWith('worktree cleaned'))).toBe(true)
    } finally {
      service.close()
    }
  })
})

/** Whether `repo` still has a local branch `branch`. */
function branchExists(repo: string, branch: string): boolean {
  try {
    execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo })
    return true
  } catch {
    return false
  }
}
