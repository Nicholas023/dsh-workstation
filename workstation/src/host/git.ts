/**
 * Git and worktree operations used by task dispatch, review, merge, and the
 * automatic repository initialization that lets a task book target a directory
 * that is not under git yet.
 *
 * Every call shells out to `git` with an argument array (never a shell
 * string), so paths containing spaces and CJK characters are safe. Failures
 * are returned as structured results; callers decide whether to refuse a plan
 * or move the task to `escalated`.
 *
 * @module dsh-workstation/host/git
 */
import { execFileSync } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'

/** Result of one git invocation. */
export interface GitResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

/** Options for Host-owned Git operations that must not run repository hooks. */
export interface GitOptions {
  /** Empty, Host-owned directory used as `core.hooksPath`. */
  readonly hooksPath?: string
  /** Remove inherited Git redirection variables before invoking Git. */
  readonly isolateEnvironment?: boolean
}

/** Git configuration keys whose command values must never run from a workspace. */
function disabledDriverOptions(cwd: string, env: NodeJS.ProcessEnv, hooksPath?: string): string[] {
  const argv = ['-c', `safe.directory=${cwd}`, '-C', cwd, 'config', '--local', '--name-only', '--get-regexp', '^(filter\..*\.(clean|smudge|process|required)|merge\..*\.driver|diff\..*\.command)$']
  let keys: string[] = []
  try {
    const output = execFileSync('git', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env })
    keys = output.split(/\r?\n/).filter(Boolean)
  } catch {
    // No local filters or custom drivers is the ordinary case.
  }
  const options = new Set<string>()
  const filters = new Set<string>()
  for (const key of keys) {
    const filter = /^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(key)
    if (filter?.[1] !== undefined) filters.add(filter[1])
    else if (/^(?:merge\..*\.driver|diff\..*\.command)$/i.test(key)) options.add(key)
  }
  for (const driver of filters) {
    for (const action of ['clean', 'smudge', 'process']) options.add(`filter.${driver}.${action}`)
    options.add(`filter.${driver}.required`)
  }
  if (hooksPath !== undefined) options.add('core.hooksPath')
  return [...options].flatMap(key => {
    if (key.toLowerCase() === 'core.hookspath') return ['-c', `${key}=${hooksPath}`]
    const value = /\.required$/i.test(key) ? 'false' : ''
    return ['-c', `${key}=${value}`]
  })
}

/** Default file-count ceiling for automatic repository creation. */
export const DEFAULT_AUTO_INIT_MAX_FILES = 50_000

/** Default total-size ceiling for automatic repository creation (5 GiB). */
export const DEFAULT_AUTO_INIT_MAX_BYTES = 5_368_709_120

/** Wall-clock budget for the pre-init directory scan. */
export const AUTO_INIT_SCAN_TIMEOUT_MS = 30_000

/** Number of offending paths reported by the invalid-name check. */
export const AUTO_INIT_INVALID_NAME_SAMPLE = 20

/** Run git in `cwd`; returns stdout/stderr and never throws for a non-zero exit. */
export function git(cwd: string, args: readonly string[], options: GitOptions = {}): GitResult {
  try {
    // A copied or migrated directory can be owned by another Windows SID;
    // git then refuses every command with "dubious ownership". Trust exactly
    // the directory being operated on, per command, without touching the
    // user's global git configuration.
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key]
    env['GIT_CONFIG_NOSYSTEM'] = '1'
    env['GIT_CONFIG_GLOBAL'] = process.platform === 'win32' ? 'NUL' : '/dev/null'
    const config = ['-c', `safe.directory=${cwd}`]
    config.push('-c', 'core.fsmonitor=false', '-c', `core.attributesFile=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'diff.external=', '-c', 'diff.trustExitCode=false')
    config.push(...disabledDriverOptions(cwd, env, options.hooksPath))
    const stdout = execFileSync('git', [...config, '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env })
    return { ok: true, stdout: stdout.trimEnd(), stderr: '' }
  } catch (error) {
    const failure = error as { stdout?: string | Buffer; stderr?: string | Buffer }
    return {
      ok: false,
      stdout: String(failure.stdout ?? '').trimEnd(),
      stderr: String(failure.stderr ?? '').trimEnd(),
    }
  }
}

/** Resolve the enclosing git work-tree root of `directory`, or `undefined`. */
export function repoRootOf(directory: string): string | undefined {
  const result = git(directory, ['rev-parse', '--show-toplevel'])
  if (!result.ok) return undefined
  const root = result.stdout.trim()
  return root.length === 0 ? undefined : root
}

/** Current branch name (or a detached HEAD description) and commit of `repoRoot`. */
export function headOf(repoRoot: string): { readonly ref: string; readonly commit: string } | undefined {
  const ref = git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const commit = git(repoRoot, ['rev-parse', 'HEAD'])
  if (!ref.ok || !commit.ok) return undefined
  return { ref: ref.stdout.trim(), commit: commit.stdout.trim() }
}

/** The branch checked out in `repoRoot`, or `undefined` for a detached HEAD. */
export function branchOf(repoRoot: string): string | undefined {
  const result = git(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  return result.ok ? result.stdout.trim() : undefined
}

/** Whether the working tree of `directory` has uncommitted changes. */
export function isDirty(directory: string): boolean {
  const result = git(directory, ['status', '--porcelain'])
  return !result.ok || result.stdout.trim().length > 0
}

/** Create `branch` from `baseRef` in a new worktree at `path`. */
export function createWorktree(input: {
  readonly repoRoot: string
  readonly path: string
  readonly branch: string
  readonly baseRef: string
  readonly hooksPath?: string
}): GitResult {
  return git(input.repoRoot, ['worktree', 'add', '-b', input.branch, input.path, input.baseRef], { hooksPath: input.hooksPath, isolateEnvironment: true })
}

/** Remove a worktree and its task branch; best effort, returns the first failure. */
export function removeWorktree(repoRoot: string, path: string, branch: string, hooksPath?: string): GitResult {
  const options = { hooksPath, isolateEnvironment: true }
  const removed = git(repoRoot, ['worktree', 'remove', '--force', path], options)
  const pruned = git(repoRoot, ['worktree', 'prune'], options)
  const deleted = git(repoRoot, ['branch', '-D', branch], options)
  if (!removed.ok) return removed
  if (!pruned.ok) return pruned
  return deleted
}

/** Number of commits on `branch` since `baseCommit`. */
export function commitCount(worktree: string, baseCommit: string): number {
  const result = git(worktree, ['rev-list', '--count', `${baseCommit}..HEAD`])
  if (!result.ok) return 0
  const value = Number.parseInt(result.stdout.trim(), 10)
  return Number.isFinite(value) ? value : 0
}

/** Merge `branch` into the branch checked out in `repoRoot` with a merge commit. */
export function mergeBranch(repoRoot: string, branch: string, message: string, hooksPath?: string): GitResult {
  return git(repoRoot, ['-c', 'merge.gpgSign=false', 'merge', '--no-ff', '--no-edit', '--no-gpg-sign', '-m', message, branch], { hooksPath, isolateEnvironment: true })
}

/** Abort an in-progress merge after a conflict. */
export function abortMerge(repoRoot: string): GitResult {
  return git(repoRoot, ['merge', '--abort'])
}

/** Diff of the task branch against its base, for reviewer evidence. */
export function diffAgainstBase(worktree: string, baseCommit: string): string {
  const result = git(worktree, ['diff', '--stat', baseCommit, 'HEAD'])
  return result.ok ? result.stdout : result.stderr
}

/** Read a bounded text-only diff between two task commits without using filters. */
export function readTaskDiff(worktree: string, baseCommit: string, maxBytes = 512 * 1024): { readonly text: string; readonly truncated: boolean } {
  const args = ['-c', `safe.directory=${worktree}`, '-c', 'core.fsmonitor=false', '-c', `core.attributesFile=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'diff.external=', '-c', 'diff.trustExitCode=false', '-C', worktree, 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--no-prefix', baseCommit, 'HEAD', '--', '.', ':(exclude)**/.git/**']
  try {
    const child = execFileSync('git', args, {
      encoding: 'buffer',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
      maxBuffer: maxBytes + 1024 * 1024,
    })
    const bytes = Buffer.isBuffer(child) ? child : Buffer.from(child)
    const truncated = bytes.byteLength > maxBytes
    const decoder = new StringDecoder('utf8')
    return { text: decoder.write(bytes.subarray(0, maxBytes)) + decoder.end(), truncated }
  } catch (error) {
    const failure = error as { stdout?: Buffer | string; stderr?: Buffer | string }
    const outputValue = failure.stdout ?? failure.stderr ?? ''
    const output = Buffer.isBuffer(outputValue) ? outputValue : Buffer.from(outputValue, 'utf8')
    const truncated = output.byteLength > maxBytes
    const decoder = new StringDecoder('utf8')
    const text = decoder.write(output.subarray(0, maxBytes)) + decoder.end()
    return { text: `${text}\n[diff 读取失败或超过输出上限]`, truncated: truncated || output.byteLength > 0 }
  }
}

/** Files changed by the task branch, one per line. */
export function changedFiles(worktree: string, baseCommit: string): readonly string[] {
  const result = git(worktree, ['diff', '--name-only', baseCommit, 'HEAD'])
  return result.ok ? result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : []
}

/** Options controlling automatic repository creation. */
export interface EnsureRepositoryOptions {
  /** Refuse to initialize above this many regular files. */
  readonly maxFiles?: number
  /** Refuse to initialize above this many total bytes. */
  readonly maxBytes?: number
  /** Wall-clock budget for the directory scan; defaults to 30 seconds. */
  readonly scanTimeoutMs?: number
  /** Host-owned empty hooks directory. */
  readonly hooksPath?: string
}

/**
 * Structured outcome of {@link ensureRepository}.
 *
 * Every failure names its cause and carries the evidence the caller turns into
 * a plan issue; none of them throws.
 */
export type EnsureRepositoryResult =
  | { readonly ok: true; readonly created: false }
  | {
    readonly ok: true
    readonly created: true
    readonly repoRoot: string
    readonly files: number
    readonly bytes: number
  }
  | { readonly ok: false; readonly code: 'not_a_directory'; readonly message: string }
  | {
    readonly ok: false
    readonly code: 'too_large'
    readonly files: number
    readonly bytes: number
    readonly message: string
  }
  | {
    readonly ok: false
    readonly code: 'invalid_names'
    readonly paths: readonly string[]
    readonly message: string
  }
  | { readonly ok: false; readonly code: 'scan_failed'; readonly message: string }
  | {
    readonly ok: false
    readonly code: 'git_failed'
    readonly stderr: string
    readonly message: string
  }

/** Reason a path's final segment is not a legal Windows file name. */
export type InvalidWindowsNameReason = 'reserved' | 'trailing_space' | 'trailing_dot'

/** Windows device names that may not be used as a path segment, without extension. */
const WINDOWS_RESERVED_NAMES: ReadonlySet<string> = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
])

/** Final path segment, accepting both Windows and POSIX separators. */
function finalSegment(path: string): string {
  const segments = path.split(/[\\/]/)
  return segments[segments.length - 1] ?? ''
}

/**
 * Classify one path's final segment against the Windows naming rules.
 *
 * A device name counts when the segment before its first dot is reserved
 * (case-insensitive). Windows treats `NUL.txt` and `NUL.tar.gz` as the device
 * itself, so `con.tar.gz` is rejected while `console.txt` is not. Segments
 * ending in a space or a dot are rejected as well: Windows strips them, so git
 * could check out a different name than the one validated.
 * @param path - absolute or relative path; only the final segment is checked.
 * @returns the reason the segment is illegal, or `undefined` when it is legal.
 */
export function invalidWindowsNameOf(path: string): InvalidWindowsNameReason | undefined {
  const name = finalSegment(path)
  if (name.endsWith(' ')) return 'trailing_space'
  if (name.endsWith('.')) return 'trailing_dot'
  // Every dot starts an extension for the device-name rule; a leading dot is a
  // hidden file such as `.gitignore`, whose empty stem is not reserved.
  const extension = name.indexOf('.')
  const stem = extension > 0 ? name.slice(0, extension) : name
  return WINDOWS_RESERVED_NAMES.has(stem.toLowerCase()) ? 'reserved' : undefined
}

/**
 * Keep the first `limit` paths with an illegal Windows final segment.
 *
 * Pure function over a caller-supplied list, so the rule is testable without
 * creating names Windows itself refuses to create.
 * @param paths - paths to inspect, in reporting order.
 * @param limit - maximum number of offending paths to return; defaults to 20.
 * @returns offending paths, first occurrence order preserved.
 */
export function findInvalidWindowsNames(paths: readonly string[], limit: number = AUTO_INIT_INVALID_NAME_SAMPLE): readonly string[] {
  const invalid: string[] = []
  for (const path of paths) {
    if (invalidWindowsNameOf(path) === undefined) continue
    invalid.push(path)
    if (invalid.length >= limit) break
  }
  return invalid
}

/** Outcome of the pre-init directory scan. */
type WorkdirScan =
  | {
    readonly ok: true
    readonly files: number
    readonly bytes: number
    readonly invalidPaths: readonly string[]
  }
  | { readonly ok: false; readonly reason: 'too_large'; readonly files: number; readonly bytes: number }
  | { readonly ok: false; readonly reason: 'scan_failed'; readonly message: string }

/** Read a Node.js filesystem error code without assuming the error's type. */
function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** Render an unknown thrown value for a diagnostic message. */
function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Count regular files and bytes below `root` and collect illegal path names.
 *
 * `.git` and symbolic links are skipped: the repository metadata must not count
 * against the ceiling, and a link could leave the workdir or cycle. Both
 * ceilings stop the walk immediately, and `deadline` bounds a scan on a slow
 * filesystem, so an oversized or remote directory cannot hang plan creation.
 * File contents are never read.
 * @param root - absolute directory being considered for initialization.
 * @param maxFiles - file-count ceiling.
 * @param maxBytes - total-byte ceiling.
 * @param deadline - epoch milliseconds after which the scan is abandoned.
 * @returns counts and offending paths, or the reason the scan stopped early.
 */
function scanWorkdir(root: string, maxFiles: number, maxBytes: number, deadline: number): WorkdirScan {
  let files = 0
  let bytes = 0
  const invalidPaths: string[] = []
  const pending: string[] = [root]
  while (pending.length > 0) {
    const directory = pending.pop()
    if (directory === undefined) break
    if (Date.now() > deadline) {
      return { ok: false, reason: 'scan_failed', message: '扫描目录超时，自动建库已放弃；可先手动 git init 后重试' }
    }
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch (error) {
      return {
        ok: false,
        reason: 'scan_failed',
        message: `无法读取目录 ${relative(root, directory) || '.'}：${errorMessageOf(error)}`,
      }
    }
    for (const entry of entries) {
      if (Date.now() > deadline) {
        return { ok: false, reason: 'scan_failed', message: '扫描目录超时，自动建库已放弃；可先手动 git init 后重试' }
      }
      const fullPath = join(directory, entry.name)
      // Windows paths are case-insensitive, so a stored `.GIT` is the same
      // metadata directory and must not count against the ceiling either.
      if (entry.name.toLowerCase() === '.git' || entry.isSymbolicLink()) continue
      if (invalidPaths.length < AUTO_INIT_INVALID_NAME_SAMPLE && invalidWindowsNameOf(entry.name) !== undefined) {
        invalidPaths.push(relative(root, fullPath))
      }
      if (entry.isDirectory()) {
        pending.push(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      let size: number
      try {
        size = statSync(fullPath).size
      } catch (error) {
        // Editors and tools recreate files while the scan runs; a vanished
        // entry is not evidence that the directory is invalid.
        if (errorCodeOf(error) === 'ENOENT') continue
        return {
          ok: false,
          reason: 'scan_failed',
          message: `无法读取文件 ${relative(root, fullPath)}：${errorMessageOf(error)}`,
        }
      }
      files += 1
      bytes += size
      if (files > maxFiles || bytes > maxBytes) {
        return { ok: false, reason: 'too_large', files, bytes }
      }
    }
  }
  return { ok: true, files, bytes, invalidPaths }
}

/** Turn one failed git step into the structured result of {@link ensureRepository}. */
function gitFailure(step: string, result: GitResult): EnsureRepositoryResult {
  const stderr = result.stderr.trim()
  const detail = stderr.length > 0 ? stderr : result.stdout.trim()
  return {
    ok: false,
    code: 'git_failed',
    stderr,
    message: `${step} 失败：${detail.length > 0 ? detail.slice(0, 500) : 'git 没有给出错误输出'}`,
  }
}

/**
 * Create a git repository in `workdir` when it is not inside one yet.
 *
 * The directory is scanned before anything is written. A directory above the
 * configured file or size ceiling, or one containing names Windows cannot
 * check out, is refused without creating `.git`. Otherwise the repository is
 * initialized on `main`, configured for long paths and literal line endings,
 * given a default `.gitignore` when it has none, and committed as one baseline
 * so task worktrees start from a clean history.
 *
 * When a later step fails, the already-created `.git` directory is kept: it is
 * evidence for the failure and a useful starting point for a manual repair.
 * `git add -A` on a large directory may take minutes; this function waits for
 * it rather than imposing a timeout that would corrupt an in-progress index.
 * @param workdir - absolute directory a task would land in.
 * @param options - ceilings and scan budget; omitted values use the defaults.
 * @returns `created: false` when a repository already encloses `workdir`,
 *   `created: true` with the new counts on success, or a structured failure.
 */
export function ensureRepository(workdir: string, options: EnsureRepositoryOptions = {}): EnsureRepositoryResult {
  const existing = repoRootOf(workdir)
  if (existing !== undefined) {
    // A `.git` without a commit is an empty repository: git init alone does
    // not make a usable worktree base. Only a real HEAD counts as existing.
    const head = git(existing, ['rev-parse', '--verify', 'HEAD'])
    if (head.ok) return { ok: true, created: false }
  }

  let isDirectory: boolean
  try {
    isDirectory = statSync(workdir).isDirectory()
  } catch {
    return { ok: false, code: 'not_a_directory', message: `落地文件夹不存在：${workdir}` }
  }
  if (!isDirectory) {
    return { ok: false, code: 'not_a_directory', message: `落地文件夹不是目录：${workdir}` }
  }

  const maxFiles = options.maxFiles ?? DEFAULT_AUTO_INIT_MAX_FILES
  const maxBytes = options.maxBytes ?? DEFAULT_AUTO_INIT_MAX_BYTES
  const timeoutMs = options.scanTimeoutMs ?? AUTO_INIT_SCAN_TIMEOUT_MS
  const scan = scanWorkdir(workdir, maxFiles, maxBytes, Date.now() + timeoutMs)
  if (!scan.ok) {
    if (scan.reason === 'too_large') {
      return {
        ok: false,
        code: 'too_large',
        files: scan.files,
        bytes: scan.bytes,
        message: `目录超过自动建库上限：${scan.files} 个文件、${scan.bytes} 字节（上限 ${maxFiles} 个文件、${maxBytes} 字节）`,
      }
    }
    return { ok: false, code: 'scan_failed', message: scan.message }
  }
  if (scan.invalidPaths.length > 0) {
    return {
      ok: false,
      code: 'invalid_names',
      paths: scan.invalidPaths,
      message: `存在 Windows 非法文件名（前 ${scan.invalidPaths.length} 个）：${scan.invalidPaths.join('、')}`,
    }
  }

  const isolation = { hooksPath: options.hooksPath ?? join(workdir, '.git', 'dsh-disabled-hooks'), isolateEnvironment: true }
  const initialized = git(workdir, ['init', '-b', 'main'], isolation)
  if (!initialized.ok) return gitFailure('git init -b main', initialized)

  // Windows long paths are needed by deep project trees; literal line endings
  // keep the baseline commit from rewriting every text file on checkout.
  const longPaths = git(workdir, ['config', 'core.longpaths', 'true'], isolation)
  if (!longPaths.ok) return gitFailure('git config core.longpaths true', longPaths)
  const autocrlf = git(workdir, ['config', 'core.autocrlf', 'false'], isolation)
  if (!autocrlf.ok) return gitFailure('git config core.autocrlf false', autocrlf)

  const gitignorePath = join(workdir, '.gitignore')
  if (!existsSync(gitignorePath)) {
    try {
      // `wx` makes a concurrently created file win instead of overwriting it.
      writeFileSync(gitignorePath, '__pycache__/\n*.pyc\n.dsh-ops/\n', { encoding: 'utf8', flag: 'wx' })
    } catch (error) {
      if (errorCodeOf(error) !== 'EEXIST') {
        return {
          ok: false,
          code: 'git_failed',
          stderr: errorMessageOf(error),
          message: `写入 .gitignore 失败：${errorMessageOf(error)}`,
        }
      }
    }
  }

  const added = git(workdir, ['add', '-A'], isolation)
  if (!added.ok) return gitFailure('git add -A', added)

  const subject = `init: ${basename(workdir)} baseline before organize`
  const committed = git(workdir, ['-c', 'user.name=dsh', '-c', 'user.email=dsh@local', '-c', 'commit.gpgSign=false', 'commit', '--no-gpg-sign', '-m', subject], isolation)
  if (!committed.ok) return gitFailure(`git commit -m "${subject}"`, committed)

  return {
    ok: true,
    created: true,
    repoRoot: repoRootOf(workdir) ?? workdir,
    files: scan.files,
    bytes: scan.bytes,
  }
}
