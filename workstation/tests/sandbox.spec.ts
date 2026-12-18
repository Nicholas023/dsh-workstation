import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkstationRuntime } from '../src/host/runtime.ts'
import { SandboxBoundary, guardToolExecution, type GuardableExecution } from '../src/host/sandbox.ts'
import { mainTools } from '../src/host/tools/main.ts'

const roots: string[] = []

function fixture(): { readonly home: string; readonly sandbox: string; readonly data: string; readonly workspace: string; readonly outside: string; readonly boundary: SandboxBoundary } {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ws-strict-sandbox-')))
  roots.push(home)
  const sandbox = join(home, 'sandbox')
  const data = join(home, 'data')
  const workspace = join(home, 'workspace')
  const outside = join(home, 'outside')
  for (const dir of [sandbox, data, workspace, outside, join(home, 'app'), join(data, 'workstation')]) mkdirSync(dir, { recursive: true })
  const boundary = new SandboxBoundary({ sandboxDir: sandbox, dataDir: join(data, 'workstation'), workspaceRoots: [workspace] })
  return { home, sandbox, data, workspace, outside, boundary }
}

function agent(id: string, cwd?: string): { readonly id: string; readonly session: { readonly header: { readonly cwd?: string } } } {
  return { id, session: { header: cwd === undefined ? {} : { cwd } } }
}

function exec(name: string, args: Record<string, unknown>, actor: GuardableExecution['agent']): GuardableExecution {
  return { name, arguments: args, agent: actor }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* leave temp residue */ }
  }
})

describe('strict sandbox boundary', () => {
  it('switches explicit workspaces, rejects invalid updates and persists revocation', async () => {
    const { home, data, sandbox, workspace, outside } = fixture()
    const dataDir = join(data, 'workstation')
    const context = { agents: new Map() } as unknown as ConstructorParameters<typeof WorkstationRuntime>[0]
    const open = () => new WorkstationRuntime(context, { dataDir, sandboxDir: sandbox, appDir: join(home, 'app') })
    const runtime = open()
    try {
      const save = (workspaceRoot: string) => runtime.saveSettings({ ...runtime.settings(), workspaceRoot })
      const boundary = runtime['boundary']
      expect(runtime.settings().workspaceRoot).toBe('')
      expect(boundary.workspaceRoots).toEqual([])
      await save(workspace)
      expect(boundary.assertDirectory(workspace)).toBe(workspace)
      await save(outside)
      expect(() => boundary.assertDirectory(workspace)).toThrow(/不在允许目录/)
      expect(boundary.assertDirectory(outside)).toBe(outside)
      await expect(save(data)).rejects.toThrow(/受保护/)
      await expect(runtime.saveSettings({ ...runtime.settings(), workspaceRoot: workspace, autoInitMaxFiles: 0 })).rejects.toThrow()
      expect(runtime.settings().workspaceRoot).toBe(outside)
      expect(boundary.workspaceRoots).toEqual([outside])
      await save('')
      expect(boundary.workspaceRoots).toEqual([])
      expect(boundary.assertDirectory(sandbox)).toBe(sandbox)
    } finally {
      runtime.stop()
    }
    const reopened = open()
    try {
      expect(reopened.settings().workspaceRoot).toBe('')
      expect(reopened['boundary'].workspaceRoots).toEqual([])
    } finally {
      reopened.stop()
    }
  })

  it('allows read/write inside the sandbox and configured workspace only', () => {
    const { sandbox, workspace, outside, boundary } = fixture()
    expect(boundary.resolvePath('notes/todo.md', { cwd: sandbox, access: 'write' }).path).toBe(join(sandbox, 'notes', 'todo.md'))
    expect(boundary.resolvePath(join(sandbox, 'existing.txt'), { access: 'read' }).path).toBe(join(sandbox, 'existing.txt'))
    expect(boundary.resolvePath(join(workspace, 'project', 'src.ts'), { access: 'write' }).root).toBe(workspace)
    expect(() => boundary.resolvePath(join(outside, 'secret.txt'), { access: 'read' })).toThrow(/严格沙箱拒绝/)
    expect(() => boundary.resolvePath(join(outside, 'new.txt'), { access: 'write' })).toThrow(/只能修改 sandbox/)
    expect(() => boundary.resolvePath('../../outside/secret.txt', { cwd: sandbox, access: 'read' })).toThrow(/严格沙箱拒绝/)
    expect(() => boundary.resolvePath('notes/todo.md', { access: 'write' })).toThrow(/相对路径/)
  })

  it('protects runtime data, application code and agent-managed task metadata', () => {
    const { home, sandbox, data, boundary } = fixture()
    writeFileSync(join(data, 'workstation', 'settings.json'), '{}')
    mkdirSync(boundary.metadataDir, { recursive: true })
    writeFileSync(join(boundary.metadataDir, 'plan.md'), '# plan')
    for (const target of [join(data, 'workstation', 'settings.json'), join(home, 'app', 'index.js'), join(home, 'data', 'profile.yml')]) {
      expect(() => boundary.resolvePath(target, { access: 'read' })).toThrow(/严格沙箱拒绝/)
      expect(() => boundary.resolvePath(target, { access: 'write' })).toThrow(/严格沙箱拒绝/)
    }
    expect(boundary.resolvePath(join(boundary.metadataDir, 'plan.md'), { access: 'read' }).path).toBe(join(sandbox, '.dsh-workstation', 'plan.md'))
    expect(() => boundary.resolvePath(join(boundary.metadataDir, 'plan.md'), { access: 'write' })).toThrow(/只读/)
    expect(boundary.isWorkspaceCandidate(data)).toBe(false)
    expect(boundary.isWorkspaceCandidate(home)).toBe(false)
    expect(boundary.isWorkspaceCandidate(sandbox)).toBe(false)
    expect(() => boundary.assertTaskWorkdir(sandbox)).toThrow(/不能是 sandbox 根/)
    expect(() => boundary.assertTaskWorkdir(join(sandbox, 'inbox'))).toThrow(/不能是 sandbox 根/)
    expect(() => boundary.assertTaskWorkdir(join(sandbox, 'worktrees'))).toThrow(/不能是 sandbox 根/)
    expect(() => boundary.setWorkspaceRoots([data])).toThrow(/受保护目录/)
    expect(boundary.workspaceRoots).toContain(join(home, 'workspace'))
  })

  it('rejects symlinks and junctions that escape an allowed root', () => {
    const { sandbox, outside, boundary } = fixture()
    writeFileSync(join(outside, 'secret.txt'), 'outside')
    mkdirSync(join(sandbox, 'real'), { recursive: true })
    symlinkSync(outside, join(sandbox, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(join(outside, 'secret.txt'), join(sandbox, 'real', 'secret-link'))
    expect(() => boundary.resolvePath(join(sandbox, 'escape', 'secret.txt'), { access: 'read' })).toThrow(/严格沙箱拒绝/)
    expect(() => boundary.resolvePath(join(sandbox, 'escape', 'new.txt'), { access: 'write' })).toThrow(/严格沙箱拒绝/)
    expect(() => boundary.resolvePath(join(sandbox, 'real', 'secret-link'), { access: 'read' })).toThrow(/严格沙箱拒绝/)
    expect(() => boundary.resolvePath(join(sandbox, 'real', 'secret-link'), { access: 'write' })).toThrow(/严格沙箱拒绝/)
    symlinkSync(join(outside, 'new.txt'), join(sandbox, 'dangling'))
    expect(() => boundary.resolvePath(join(sandbox, 'dangling'), { access: 'write' })).toThrow(/严格沙箱拒绝/)
  })

  it('copies outside files only into the sandbox inbox', () => {
    const { sandbox, data, outside, boundary } = fixture()
    writeFileSync(join(data, 'workstation', 'settings.json'), '{}')
    const source = join(outside, 'report.txt')
    writeFileSync(source, 'hello strict sandbox')
    const copied = boundary.copyToSandbox(source)
    expect(copied.path).toBe(join(sandbox, 'inbox', 'report.txt'))
    expect(readFileSync(copied.path, 'utf8')).toBe('hello strict sandbox')
    expect(boundary.resolvePath('inbox/report.txt', { cwd: sandbox, access: 'read' }).path).toBe(copied.path)
    expect(() => boundary.copyToSandbox(source)).toThrow(/已存在/)
    expect(boundary.copyToSandbox(source, 'nested/copy.txt').bytes).toBe(20)
    expect(boundary.copyToSandbox(source, undefined, true).bytes).toBe(20)
    expect(() => boundary.copyToSandbox(source, '../escape.txt')).toThrow(/sandbox\/inbox/)
    if (process.platform === 'win32') {
      expect(() => boundary.copyToSandbox(source, 'C:escape.txt')).toThrow(/驱动器相对路径/)
    } else {
      const copy = boundary.copyToSandbox(source, 'C:escape.txt')
      expect(copy.path).toBe(join(sandbox, 'inbox', 'C:escape.txt'))
      expect(readFileSync(copy.path, 'utf8')).toBe('hello strict sandbox')
    }
    expect(() => boundary.copyToSandbox(join(data, 'workstation', 'settings.json'))).toThrow(/不能复制工作台数据/)
    expect(() => boundary.copyToSandbox(outside)).toThrow(/普通文件/)
    symlinkSync(source, join(outside, 'report-link.txt'))
    expect(() => boundary.copyToSandbox(join(outside, 'report-link.txt'))).toThrow(/不能是符号链接/)
    expect(() => boundary.setWorkspaceRoots([sandbox])).toThrow(/sandbox 重叠/)
    expect(boundary.workspaceRoots).toContain(join(realpathSync.native(outside), '..', 'workspace'))
  })

  it('refuses hard links and Git metadata during import, including overwrite', () => {
    const { sandbox, workspace, outside, boundary } = fixture()
    const original = join(outside, 'original.txt')
    const incoming = join(outside, 'incoming.txt')
    writeFileSync(original, 'unchanged')
    writeFileSync(incoming, 'new')
    mkdirSync(join(sandbox, 'inbox'))
    const target = join(sandbox, 'inbox', 'alias.txt')
    linkSync(original, target)
    expect(() => boundary.copyToSandbox(incoming, 'alias.txt', true)).toThrow(/硬链接/)
    expect(() => boundary.resolvePath(target)).toThrow(/硬链接/)
    expect(readFileSync(original, 'utf8')).toBe('unchanged')
    mkdirSync(join(workspace, '.git'))
    const metadata = join(workspace, '.git', 'config')
    writeFileSync(metadata, 'internal')
    expect(() => boundary.copyToSandbox(metadata)).toThrow(/Git 元数据/)
  })

  it('lets only main read host files and keeps protected access denied', () => {
    const { home, sandbox, workspace, outside, boundary } = fixture()
    const main = agent('dsh-workstation-main', workspace)
    const worker = agent('dsh-workstation-worker-task-0001', sandbox)
    const hostFile = join(outside, 'secret.txt')
    writeFileSync(hostFile, 'secret')
    expect(guardToolExecution(boundary, exec('read_file', { path: hostFile }, main))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('read_file', { path: hostFile }, worker))).toBeDefined()
    expect(boundary.resolveMainRead(hostFile, { cwd: sandbox })).toEqual({ path: hostFile })
    const settingsFile = join(home, 'data', 'workstation', 'settings.json')
    writeFileSync(settingsFile, '{}')
    expect(() => boundary.resolveMainRead(settingsFile)).toThrow(/cannot access/)
    const tasksDir = join(home, 'data', 'workstation', 'tasks')
    mkdirSync(tasksDir, { recursive: true })
    const legacy = join(tasksDir, 'TASK-0099-old.md')
    writeFileSync(legacy, '# legacy')
    expect(boundary.resolveMainRead(legacy)).toEqual({ path: legacy })
    expect(() => boundary.resolvePath(legacy)).toThrow()
  })

  it('uses the workingDirectory service for main relative reads without relaxing protected paths', async () => {
    const { home, outside, boundary } = fixture()
    const main = agent('dsh-workstation-main', join(home, 'workspace'))
    writeFileSync(join(outside, 'probe.txt'), 'probe')
    expect(guardToolExecution(boundary, exec('read_file', { path: 'probe.txt' }, main), outside)).toBeUndefined()
    expect(guardToolExecution(boundary, exec('read_file', { path: '../data/workstation/settings.json' }, main), outside)).toMatch(/cannot access/)
    const kit = {
      ctx: { get: () => ({ get: () => outside }) },
      boundary,
      define: (spec: unknown) => spec,
      fail: (code: string, message: string) => ({ ok: false, error: { code, message } }),
      messageOf: (error: unknown) => error instanceof Error ? error.message : String(error),
    } as unknown as Parameters<typeof mainTools>[0]
    const readFileTool = mainTools(kit).find(tool => tool.name === 'read_file') as any
    await expect(readFileTool.execute({ path: 'probe.txt' }, { agent: main })).resolves.toMatchObject({
      ok: true,
      path: join(outside, 'probe.txt'),
      content: 'probe',
    })
  })

  it('guards every managed tool and blocks process/subagent escape tools', () => {
    const { sandbox, workspace, outside, boundary } = fixture()
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    const workerRoot = join(sandbox, 'worktrees', 'task')
    mkdirSync(workerRoot, { recursive: true })
    const worker = agent('dsh-workstation-worker-task-0001', workerRoot)
    const main = agent('dsh-workstation-main', sandbox)
    const reviewer = agent('dsh-workstation-reviewer-task-0001', sandbox)
    const child = agent('some-other-agent', sandbox)
    const outsideChild = agent('unmanaged', outside)

    expect(guardToolExecution(boundary, exec('read', { file_path: join(sandbox, 'ok.txt') }, worker))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('write', { file_path: join(sandbox, 'new.txt') }, worker))).toMatch(/自己的任务 worktree/)
    expect(guardToolExecution(boundary, exec('write', { file_path: join(workerRoot, 'new.ts') }, worker))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('write', { file_path: join(workspace, 'src.ts') }, worker))).toMatch(/自己的任务 worktree/)
    expect(guardToolExecution(boundary, exec('read_file', { path: join(outside, 'secret.txt') }, main))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('read_file', { path: join(outside, 'secret.txt') }, worker))).toMatch(/不在允许目录/)
    expect(guardToolExecution(boundary, exec('read', { file_path: join(outside, 'secret.txt') }, child))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('write_plan', {}, child))).toMatch(/不是工作台受管角色/)
    expect(guardToolExecution(boundary, exec('write_plan', {}, child))).toMatch(/不是工作台受管角色/)
    expect(guardToolExecution(boundary, exec('write', { file_path: join(outside, 'new.txt') }, worker))).toMatch(/只能修改/)
    expect(guardToolExecution(boundary, exec('edit', { file_path: join(outside, 'secret.txt') }, worker))).toMatch(/只能修改/)
    expect(guardToolExecution(boundary, exec('glob', { pattern: '*.txt', path: outside }, worker))).toMatch(/未信任工具/)
    expect(guardToolExecution(boundary, exec('glob', { pattern: '*.txt', path: workspace }, worker))).toMatch(/未信任工具/)
    expect(guardToolExecution(boundary, exec('grep', { pattern: 'x', path: outside }, reviewer))).toMatch(/未信任工具/)
    expect(guardToolExecution(boundary, exec('read_task_plan', {}, reviewer))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('read_task_diff', {}, reviewer))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('read_file', { path: workspace }, reviewer))).toMatch(/没有此工具权限/)
    expect(guardToolExecution(boundary, exec('read', { file_path: workspace }, reviewer))).toMatch(/未信任工具/)
    expect(guardToolExecution(boundary, exec('glob', { pattern: '*', path: workspace }, child))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('write', { file_path: join(sandbox, 'x') }, reviewer))).toMatch(/只读/)
    expect(guardToolExecution(boundary, exec('write', { file_path: join(sandbox, 'x') }, main))).toMatch(/只读/)
    for (const name of ['bash', 'pwsh', 'subagent', 'job_output', 'send_message', 'unknown_plugin_tool', 'skill']) {
      expect(guardToolExecution(boundary, exec(name, {}, worker))).toBeTruthy()
      expect(guardToolExecution(boundary, exec(name, {}, child))).toBeUndefined()
    }
    expect(guardToolExecution(boundary, exec('read', { file_path: join(sandbox, 'ok.txt'), sandbox_permissions: 'danger-full-access' }, worker))).toMatch(/sandbox_permissions/)
    expect(guardToolExecution(boundary, exec('copy_to_sandbox', { source: join(outside, 'secret.txt') }, worker))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('copy_to_sandbox', { source: join(outside, 'secret.txt') }, reviewer))).toMatch(/只读/)
    expect(guardToolExecution(boundary, exec('write_plan', { title: 't', workdir: outside, body: 'b' }, main))).toMatch(/只能修改/)
    expect(guardToolExecution(boundary, exec('write_plan', { title: 't', workdir: workspace, body: 'b', attachments: [join(outside, 'secret.txt')] }, main))).toMatch(/不在允许目录/)
    expect(guardToolExecution(boundary, exec('write_plan', { title: 't', workdir: workspace, body: 'b' }, main))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('read', { file_path: join(outside, 'secret.txt') }, outsideChild))).toBeUndefined()
    // The Host registry is shared with other plugins; only the workbench's
    // explicit main/worker/reviewer roles are scoped by this guard.
    expect(guardToolExecution(boundary, exec('read', { file_path: join(outside, 'secret.txt') }, agent('some-other-agent')))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('write_plan', {}, agent('some-other-agent')))).toMatch(/不是工作台受管角色/)
    expect(guardToolExecution(boundary, { name: 'write_plan', arguments: {} })).toMatch(/只能由工作台受管会话/)
    expect(guardToolExecution(boundary, exec('report_task', {}, main))).toMatch(/当前工作台角色没有此工具权限/)
    expect(guardToolExecution(boundary, exec('dispatch_task', {}, worker))).toMatch(/当前工作台角色没有此工具权限/)
    expect(guardToolExecution(boundary, exec('web_search', {}, worker))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('web_search', {}, child))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('write_plan', {}, agent('some-other-agent')))).toMatch(/不是工作台受管角色/)
    expect(guardToolExecution(boundary, { name: 'write_plan', arguments: {} })).toMatch(/只能由工作台受管会话/)
    expect(guardToolExecution(boundary, exec('report_task', {}, main))).toMatch(/当前工作台角色没有此工具权限/)
    expect(guardToolExecution(boundary, exec('dispatch_task', {}, worker))).toMatch(/当前工作台角色没有此工具权限/)
    expect(guardToolExecution(boundary, exec('web_search', {}, worker))).toBeUndefined()
    expect(guardToolExecution(boundary, exec('web_search', {}, child))).toBeUndefined()
    expect(() => boundary.resolvePath(join(workspace, '.git', 'hooks', 'pre-commit'), { access: 'write' })).toThrow(/\.git/)
  })

  it('normalizes Windows path tricks and rejects overlapping roots', () => {
    const f = fixture()
    expect(() => f.boundary.resolvePath(join(f.outside, 'secret.txt:ads'), { access: 'read' })).toThrow(/严格沙箱拒绝/)
    expect(() => f.boundary.resolvePath('\\\\server\\share\\secret.txt', { access: 'read' })).toThrow(/严格沙箱拒绝|相对路径/)
    expect(() => new SandboxBoundary({ sandboxDir: f.data, dataDir: join(f.data, 'workstation') })).toThrow(/严格沙箱拒绝/)
    expect(existsSync(join(f.home, 'sandbox', '.dsh-workstation'))).toBe(false)
  })
})
