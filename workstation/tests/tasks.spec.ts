import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SandboxBoundary } from '../src/host/sandbox.ts'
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

  it('checks Host destinations again after task directories are redirected', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-host-path-'))
    roots.push(root)
    const sandboxDir = join(root, 'sandbox')
    const dataDir = join(root, 'data', 'workstation')
    const outside = join(root, 'outside')
    const project = join(sandboxDir, 'project')
    for (const path of [project, dataDir, outside]) mkdirSync(path, { recursive: true })
    const boundary = new SandboxBoundary({ sandboxDir, dataDir })
    const service = new TaskService({ dataDir, boundary, defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) })
    try {
      const tasks = join(boundary.metadataDir, 'tasks')
      const source = join(project, 'notes.txt')
      writeFileSync(source, 'notes')
      const input = { title: '自动变色功能', workdir: project, body }
      const kind = process.platform === 'win32' ? 'junction' : 'dir'
      symlinkSync(outside, join(tasks, 'attachments'), kind)
      expect(service.createPlan({ ...input, attachments: [source] })).toMatchObject({ ok: false, issues: [{ code: 'sandbox_denied' }] })
      renameSync(tasks, join(boundary.metadataDir, 'old-tasks'))
      symlinkSync(outside, tasks, kind)
      expect(service.createPlan(input)).toMatchObject({ ok: false, issues: [{ code: 'sandbox_denied' }] })
      renameSync(service.worktreesDir, join(sandboxDir, 'old-worktrees'))
      symlinkSync(outside, service.worktreesDir, kind)
      expect(() => service.newWorktreePath('TASK-0001')).toThrow(/不在允许目录/)
      expect(readdirSync(outside)).toEqual([])
      expect(service.ledger.lastTaskId()).toBeUndefined()
    } finally {
      service.close()
    }
  })

  it('keeps strict task artifacts in sandbox and commits through the Host', () => {
    const workdir = repo()
    const install = mkdtempSync(join(tmpdir(), 'ws-strict-task-'))
    roots.push(install)
    const sandboxDir = join(install, 'sandbox')
    const appDir = join(install, 'app')
    const dataDir = join(install, 'data', 'workstation')
    mkdirSync(sandboxDir, { recursive: true })
    mkdirSync(appDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true })
    const boundary = new SandboxBoundary({ sandboxDir, appDir, dataDir, workspaceRoots: [workdir] })
    const service = new TaskService({ sandboxDir, dataDir, boundary, defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) })
    try {
      const denied = service.createPlan({ title: '自动变色功能', workdir: install, body })
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.issues[0]?.code).toBe('sandbox_denied')

      const created = service.createPlan({ title: '自动变色功能', workdir, body })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      expect(created.planPath.startsWith(join(boundary.sandboxDir, '.dsh-workstation', 'tasks'))).toBe(true)
      expect(existsSync(join(dataDir, 'tasks'))).toBe(false)
      expect(existsSync(join(dataDir, 'tasks', `${created.task.id}-自动变色功能.md`))).toBe(false)
      const id = created.task.id
      const branch = `task/${id.toLowerCase()}`
      const worktree = join(boundary.sandboxDir, 'worktrees', id)
      const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workdir, encoding: 'utf8' }).trim()
      service.move(id, 'dispatch')
      execFileSync('git', ['worktree', 'add', '-q', '-b', branch, worktree, 'HEAD'], { cwd: workdir })
      service.move(id, 'start', { branch, worktree, baseCommit })
      const running = { ...created.task, worktree }
      expect(service.resumeWorktree(running)).toBe(worktree)
      expect(() => service.resumeWorktree({ ...running, planPath: join(workdir, 'README.md') })).toThrow(/当前任务的沙箱任务书/)
      expect(() => service.resumeWorktree({ ...running, worktree: workdir })).toThrow(/台账中当前任务/)
      boundary.setWorkspaceRoots([])
      expect(() => service.resumeWorktree(running)).toThrow(/不在允许目录/)
      expect(service.commitWorktree(id, 'revoked').ok).toBe(false)
      expect(() => service.assertTaskRepository(created.task)).toThrow(/不在允许目录/)
      boundary.setWorkspaceRoots([workdir])
      writeFileSync(join(worktree, 'feature.txt'), 'committed by host tool\n')
      const commit = service.commitWorktree(id, 'add feature')
      expect(commit.ok, commit.stderr).toBe(true)
      expect(execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: worktree, encoding: 'utf8' }).trim()).toBe('add feature')
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: worktree, encoding: 'utf8' }).trim()).toBe('')
      expect(existsSync(join(workdir, 'feature.txt'))).toBe(false)
      service.move(id, 'submit_review')
      const taskPlan = service.readTaskPlan(id)
      expect(taskPlan.text).toContain('## 验收标准')
      expect(taskPlan.truncated).toBe(false)
      const diff = service.readTaskDiff(id, worktree)
      expect(diff.truncated).toBe(false)
      expect(diff.text).toContain('+committed by host tool')
      expect(() => service.readTaskDiff(id, workdir)).toThrow(/台账中当前任务的目录/)
      service.move(id, 'start_review')
      service.move(id, 'pass')
      expect(() => service.readTaskPlan(id)).toThrow(/不是验收状态/)
      expect(() => service.readTaskDiff(id, worktree)).toThrow(/不是验收状态/)
      boundary.setWorkspaceRoots([])
      expect(() => service.mergeAndFinish(id, false)).toThrow(/不在允许目录/)
      expect(existsSync(join(workdir, 'feature.txt'))).toBe(false)
      expect(existsSync(worktree)).toBe(true)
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
