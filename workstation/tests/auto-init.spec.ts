import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_AUTO_INIT_MAX_BYTES,
  DEFAULT_AUTO_INIT_MAX_FILES,
  ensureRepository,
  findInvalidWindowsNames,
  invalidWindowsNameOf,
  repoRootOf,
} from '../src/host/git.ts'
import { DEFAULT_SETTINGS, SettingsStore } from '../src/host/settings.ts'
import { TaskService } from '../src/host/tasks.ts'
import type { WorkstationSettings } from '../src/shared/types.ts'

/** Scratch directories removed after each test. */
const roots: string[] = []
/** Services closed before their data directories are removed. */
const services: TaskService[] = []
/** Line-feed byte used to build the expected default ignore file. */
const LINE_FEED = String.fromCharCode(10)

/** Create and register a scratch directory. */
function scratch(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** Create a scratch git repository with one commit. */
function repository(): string {
  const root = scratch('ws-auto-repo-')
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root })
  writeFileSync(join(root, 'README.md'), '# test')
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root })
  return root
}

/** Open a task service whose settings provider returns `settings` when given. */
function openTasks(dataDir: string, settings?: WorkstationSettings): TaskService {
  const service = new TaskService({
    dataDir,
    defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
    ...(settings === undefined ? {} : { settings: () => settings }),
  })
  services.push(service)
  return service
}

/** Run git in `cwd` and return trimmed stdout. */
function gitOutput(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

/** A valid task book body; the tests vary only the workdir and auto-init settings. */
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
  for (const service of services.splice(0)) {
    try {
      service.close()
    } catch {
      // A test that already closed the service must not fail cleanup.
    }
  }
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // Leave the temp directory behind rather than fail the suite.
    }
  }
})

describe('automatic repository initialization', () => {
  it('initializes a small non-git workdir and writes the plan', () => {
    const workdir = scratch('ws-auto-work-')
    mkdirSync(join(workdir, 'notes'))
    writeFileSync(join(workdir, 'notes', 'README.md'), '# notes')
    writeFileSync(join(workdir, '数据.txt'), '基线')
    const dataDir = scratch('ws-auto-data-')
    const tasks = openTasks(dataDir)

    const created = tasks.createPlan({ title: '自动建库任务', workdir, body })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    // The plan records the repository root resolved after initialization.
    const root = repoRootOf(workdir)
    expect(root).toBeDefined()
    expect(created.task.repoRoot).toBe(root)
    expect(existsSync(created.planPath)).toBe(true)
    expect(readFileSync(created.planPath, 'utf8')).toContain(`repo_root: ${JSON.stringify(root)}`)

    // Initialization writes the baseline commit and the repository settings.
    const expectedGitignore = ['__pycache__/', '*.pyc', '.dsh-ops/'].join(LINE_FEED) + LINE_FEED
    expect(readFileSync(join(workdir, '.gitignore'), 'utf8')).toBe(expectedGitignore)
    expect(gitOutput(workdir, ['config', 'core.longpaths'])).toBe('true')
    expect(gitOutput(workdir, ['config', 'core.autocrlf'])).toBe('false')
    expect(gitOutput(workdir, ['branch', '--show-current'])).toBe('main')
    expect(gitOutput(workdir, ['rev-list', '--count', 'HEAD'])).toBe('1')
    expect(gitOutput(workdir, ['log', '-1', '--pretty=%s'])).toBe(`init: ${basename(workdir)} baseline before organize`)
    expect(gitOutput(workdir, ['status', '--porcelain'])).toBe('')
    expect(tasks.board({}).total).toBe(1)
  })

  it('keeps an existing .gitignore instead of overwriting it', () => {
    const workdir = scratch('ws-auto-ignore-')
    writeFileSync(join(workdir, '.gitignore'), 'custom-ignore')
    writeFileSync(join(workdir, 'notes.txt'), 'notes')
    const tasks = openTasks(scratch('ws-auto-data-'))

    const created = tasks.createPlan({ title: '保留忽略文件', workdir, body })
    expect(created.ok).toBe(true)
    expect(readFileSync(join(workdir, '.gitignore'), 'utf8')).toBe('custom-ignore')
  })

  it('initializes a workdir whose path contains CJK characters and spaces', () => {
    const parent = scratch('ws-auto-cjk-')
    const workdir = join(parent, '设计 图纸')
    mkdirSync(workdir)
    writeFileSync(join(workdir, '说明.txt'), '内容')
    const tasks = openTasks(scratch('ws-auto-data-'))

    const created = tasks.createPlan({ title: '中文路径建库', workdir, body })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.task.repoRoot).toBe(repoRootOf(workdir))
    expect(gitOutput(workdir, ['log', '-1', '--pretty=%s'])).toBe(`init: ${basename(workdir)} baseline before organize`)
  })

  it('abandons the scan when the time budget is already spent', () => {
    const workdir = scratch('ws-auto-timeout-')
    writeFileSync(join(workdir, 'notes.txt'), 'notes')

    const result = ensureRepository(workdir, { scanTimeoutMs: -1 })
    expect(result).toMatchObject({ ok: false, code: 'scan_failed' })
    expect(existsSync(join(workdir, '.git'))).toBe(false)
  })

  it('leaves an existing repository untouched', () => {
    const workdir = repository()
    const before = gitOutput(workdir, ['rev-parse', 'HEAD'])

    // The first check is the service's own decision point: already a repository.
    expect(ensureRepository(workdir)).toEqual({ ok: true, created: false })

    const tasks = openTasks(scratch('ws-auto-data-'))
    const created = tasks.createPlan({ title: '已有仓库任务', workdir, body })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.task.repoRoot).toBe(repoRootOf(workdir))
    // No second baseline commit and no rewritten history.
    expect(gitOutput(workdir, ['rev-parse', 'HEAD'])).toBe(before)
    expect(gitOutput(workdir, ['rev-list', '--count', 'HEAD'])).toBe('1')
  })

  it('refuses a directory above the byte ceiling without writing anything', () => {
    const workdir = scratch('ws-auto-large-')
    writeFileSync(join(workdir, 'payload.bin'), 'x'.repeat(64))
    const dataDir = scratch('ws-auto-data-')
    const tasks = openTasks(dataDir, { ...DEFAULT_SETTINGS, autoInitMaxBytes: 16 })

    const created = tasks.createPlan({ title: '超限目录任务', workdir, body })
    expect(created.ok).toBe(false)
    if (created.ok) return
    expect(created.issues).toHaveLength(1)
    expect(created.issues[0]?.code).toBe('auto_init_failed')
    expect(created.issues[0]?.message).toContain('too_large')
    expect(created.issues[0]?.message).toContain('64')

    // Nothing was written: no repository, no ignore file, no task record.
    expect(existsSync(join(workdir, '.git'))).toBe(false)
    expect(existsSync(join(workdir, '.gitignore'))).toBe(false)
    expect(tasks.board({}).total).toBe(0)
    expect(readdirSync(join(dataDir, 'tasks'))).toEqual([])
  })

  it('refuses a directory above the file-count ceiling', () => {
    const workdir = scratch('ws-auto-many-')
    writeFileSync(join(workdir, 'a.txt'), 'a')
    writeFileSync(join(workdir, 'b.txt'), 'b')
    const tasks = openTasks(scratch('ws-auto-data-'), { ...DEFAULT_SETTINGS, autoInitMaxFiles: 1 })

    const created = tasks.createPlan({ title: '多文件超限任务', workdir, body })
    expect(created.ok).toBe(false)
    if (created.ok) return
    expect(created.issues[0]?.code).toBe('auto_init_failed')
    expect(created.issues[0]?.message).toContain('too_large')
    expect(created.issues[0]?.message).toContain('2 个文件')
    expect(existsSync(join(workdir, '.git'))).toBe(false)
    expect(tasks.board({}).total).toBe(0)
  })

  it('leaves the directory alone when auto-init is disabled', () => {
    const workdir = scratch('ws-auto-off-')
    writeFileSync(join(workdir, 'notes.txt'), 'notes')
    const tasks = openTasks(scratch('ws-auto-data-'), { ...DEFAULT_SETTINGS, autoInitRepo: false })

    const created = tasks.createPlan({ title: '关闭自动建库', workdir, body })
    expect(created.ok).toBe(false)
    if (created.ok) return
    expect(created.issues.some(issue => issue.code === 'workdir_not_git')).toBe(true)
    expect(existsSync(join(workdir, '.git'))).toBe(false)
    expect(tasks.board({}).total).toBe(0)
  })

  it('reports a missing or non-directory workdir as not_a_directory', () => {
    const root = scratch('ws-auto-missing-')
    expect(ensureRepository(join(root, 'missing'))).toMatchObject({ ok: false, code: 'not_a_directory' })

    const file = join(root, 'file.txt')
    writeFileSync(file, 'x')
    expect(ensureRepository(file)).toMatchObject({ ok: false, code: 'not_a_directory' })
  })
})

describe('Windows-illegal name check', () => {
  it('rejects reserved device names, trailing dots, and trailing spaces', () => {
    const paths = [
      'safe.txt',
      'console.txt',
      'nullable.txt',
      'com0.txt',
      'foo.con.txt',
      'con.txt',
      'notes/NUL.log',
      'aux',
      'COM1.md',
      'lpt9',
      'trailing.',
      'trailing ',
    ]
    expect(findInvalidWindowsNames(paths)).toEqual([
      'con.txt',
      'notes/NUL.log',
      'aux',
      'COM1.md',
      'lpt9',
      'trailing.',
      'trailing ',
    ])
    expect(invalidWindowsNameOf('nul.txt')).toBe('reserved')
    expect(invalidWindowsNameOf('nul.tar.gz')).toBe('reserved')
    expect(invalidWindowsNameOf('a/b/con')).toBe('reserved')
    expect(invalidWindowsNameOf('trailing ')).toBe('trailing_space')
    expect(invalidWindowsNameOf('trailing.')).toBe('trailing_dot')
    expect(invalidWindowsNameOf('com0.txt')).toBeUndefined()
    expect(invalidWindowsNameOf('foo.con.txt')).toBeUndefined()
    expect(invalidWindowsNameOf('.gitignore')).toBeUndefined()
  })

  it('reports at most 20 offending paths', () => {
    const paths = Array.from({ length: 25 }, (_, index) => `dir${index}/nul`)
    const invalid = findInvalidWindowsNames(paths)
    expect(invalid).toHaveLength(20)
    expect(invalid[0]).toBe('dir0/nul')
    expect(invalid[19]).toBe('dir19/nul')
  })
})

describe('auto-init settings', () => {
  it('fills the auto-init defaults for an older document', () => {
    const dataDir = scratch('ws-auto-settings-')
    // An older settings document: no auto-init fields at all.
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      workspaceRoot: dataDir,
      roles: {
        main: { model: { provider: '', model: '' } },
        worker: { model: { provider: '', model: '' } },
        reviewer: { model: { provider: '', model: '' } },
      },
      reviewRules: '',
      planValidation: { minSectionChars: 30, minConstraintsChars: 10, minChecklistItems: 3, forbiddenTerms: [] },
      ledgerReminderMinutes: 10,
      staleTaskMinutes: 30,
      notifications: false,
      extraTools: { main: [], worker: [], reviewer: [] },
    }))
    const settings = new SettingsStore(dataDir).get()
    expect(settings.autoInitRepo).toBe(true)
    expect(settings.autoInitMaxFiles).toBe(DEFAULT_AUTO_INIT_MAX_FILES)
    expect(settings.autoInitMaxBytes).toBe(DEFAULT_AUTO_INIT_MAX_BYTES)
    // The unrelated stored switch is still respected.
    expect(settings.notifications).toBe(false)
  })

  it('refuses non-positive auto-init ceilings when saving', () => {
    const store = new SettingsStore(scratch('ws-auto-settings-'))
    expect(() => store.save({ ...store.get(), autoInitMaxBytes: 0 })).toThrow('autoInitMaxBytes')
    expect(() => store.save({ ...store.get(), autoInitMaxFiles: -1 })).toThrow('autoInitMaxFiles')
    expect(() => store.save({ ...store.get(), autoInitMaxFiles: 1.5 })).toThrow('autoInitMaxFiles')
  })

  it('keeps stored auto-init values when a save omits them', () => {
    const store = new SettingsStore(scratch('ws-auto-settings-'))
    store.update({ autoInitRepo: false, autoInitMaxFiles: 1234 })
    // An older Client posts the object it knows; the new fields are absent at runtime.
    const legacy: { -readonly [K in keyof WorkstationSettings]?: WorkstationSettings[K] } = { ...store.get() }
    delete legacy.autoInitMaxFiles
    delete legacy.autoInitMaxBytes
    delete legacy.autoInitRepo
    const saved = store.save(legacy as WorkstationSettings)
    expect(saved.autoInitRepo).toBe(false)
    expect(saved.autoInitMaxFiles).toBe(1234)
    expect(saved.autoInitMaxBytes).toBe(DEFAULT_AUTO_INIT_MAX_BYTES)
  })
})
