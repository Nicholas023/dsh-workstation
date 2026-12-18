import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { commitCount, createWorktree, headOf, mergeBranch, removeWorktree, repoRootOf } from '../src/host/git.ts'

const roots: string[] = []

/** Create a scratch git repository with one commit. */
function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-git-'))
  roots.push(root)
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root })
  writeFileSync(join(root, 'README.md'), '# test\n')
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root })
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      execFileSync('node', ['-e', `require('node:fs').rmSync(${JSON.stringify(root)}, { recursive: true, force: true })`])
    } catch {
      // leave the temp directory behind rather than fail the suite
    }
  }
})

describe('git worktree lifecycle', () => {
  it('creates a worktree, commits on the task branch, merges it, and removes it', () => {
    const root = repo()
    const head = headOf(root)
    expect(head).toBeDefined()
    if (head === undefined) return
    expect(repoRootOf(root)).toBeDefined()

    const worktree = join(root, '..', `ws-wt-${Date.now()}`)
    const created = createWorktree({ repoRoot: root, path: worktree, branch: 'task/task-0001', baseRef: head.commit })
    expect(created.ok).toBe(true)

    writeFileSync(join(worktree, 'FEATURE.md'), '# feature\n')
    execFileSync('git', ['add', '.'], { cwd: worktree })
    execFileSync('git', ['commit', '-qm', 'feature'], { cwd: worktree })
    expect(commitCount(worktree, head.commit)).toBe(1)

    const merged = mergeBranch(root, 'task/task-0001', 'Merge TASK-0001')
    expect(merged.ok).toBe(true)
    expect(readFileSync(join(root, 'FEATURE.md'), 'utf8')).toContain('feature')

    const removed = removeWorktree(root, worktree, 'task/task-0001')
    expect(removed.ok).toBe(true)
  })
})
