/**
 * Strict filesystem boundary for the workbench's managed agents.
 *
 * This is the host-side policy every model tool passes before it touches a
 * file. Allowed roots are the installation sandbox and explicitly configured
 * workspace roots. Runtime data and application trees are always protected;
 * the task-book metadata subtree is readable but not writable by agents.
 *
 * Path checks canonicalize existing ancestors (symbolic links, junctions and
 * Windows short names included) before containment is tested. The boundary
 * fails closed on malformed, relative-without-cwd, UNC/device and ADS paths.
 *
 * @module dsh-workstation/host/sandbox
 */
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {} from '@deepseek-ai/dsh-tools'

/** Structured refusal raised by the strict boundary. */
export class SandboxDeniedError extends Error {
  readonly code = 'SANDBOX_DENIED'
}

/** Options accepted by {@link SandboxBoundary}. */
export interface SandboxBoundaryOptions {
  /** Installation sandbox directory (must already exist). */
  readonly sandboxDir: string
  /** Optional explicit application-code directory. */
  readonly appDir?: string
  /** Runtime data directory; it and the standard installation app/data trees stay protected. */
  readonly dataDir: string
  /** Explicit workspace roots. They must be existing directories disjoint from protected trees. */
  readonly workspaceRoots?: readonly string[]
}

/** Path access kind checked by the boundary. */
export type SandboxAccess = 'read' | 'write'

/** One resolved path and the root that admitted it. */
export interface SandboxResolution {
  /** Real absolute path (hardened lexical form even when the leaf does not exist yet). */
  readonly path: string
  /** Allowed root containing the path. */
  readonly root: string
}

/** Maximum bytes accepted by the controlled copy-in operation. */
export const MAX_COPY_BYTES = 32 * 1024 * 1024

function denied(message: string): never {
  throw new SandboxDeniedError(`严格沙箱拒绝：${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function comparable(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

/** Whether `target` is `root` itself or lies beneath it. */
export function isWithinPath(root: string, target: string): boolean {
  const rel = relative(comparable(root), comparable(target))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function canonicalExisting(path: string, label: string): string {
  let real: string
  try {
    real = realpathSync.native(path)
  } catch (error) {
    return denied(`${label} 不存在或无法解析：${path}（${error instanceof Error ? error.message : String(error)}）`)
  }
  // Node may return a Win32 namespace prefix from native realpath; normalize it
  // to the ordinary drive/UNC spelling while keeping the identity canonical.
  if (process.platform === 'win32' && real.startsWith('\\\\?\\')) real = real.slice(4)
  return real
}

function checkRawInput(input: string, label: string): void {
  if (input.length === 0) denied(`${label} 不能为空`)
  if (input.includes('\0')) denied(`${label} 含有 NUL 字节`)
  if (/[\r\n]/.test(input)) denied(`${label} 含有换行`)
  if (process.platform !== 'win32') return
  if (/^[\\/]{2}/.test(input)) denied(`${label} 不能使用 UNC、设备或 Win32 命名空间路径`)
  if (/^[a-zA-Z]:(?![\\/]|$)/.test(input)) denied(`${label} 不能使用驱动器相对路径`)
  if (input.indexOf(':', 2) !== -1) denied(`${label} 不能包含 Windows 备用数据流或冒号`)
}

/** Canonicalize an existing path or the deepest existing ancestor of a new one. */
function canonicalTarget(absolute: string): string {
  let current = absolute
  const suffix: string[] = []
  for (;;) {
    try {
      const real = canonicalExisting(current, '路径')
      return suffix.length === 0 ? real : join(real, ...suffix.reverse())
    } catch (error) {
      if (error instanceof SandboxDeniedError) {
        // realpath only failed because this component is absent: distinguish a
        // missing leaf from a dangling link or an inspection error below.
        let missing = false
        try {
          lstatSync(current)
        } catch (inspect) {
          missing = (inspect as NodeJS.ErrnoException).code === 'ENOENT'
        }
        if (!missing) throw error
      } else {
        throw error
      }
    }
    const parent = dirname(current)
    if (parent === current) denied(`无法定位路径的已有父目录：${absolute}`)
    suffix.push(basename(current))
    current = parent
  }
}

/** Strict filesystem boundary used by tools, sessions, and task dispatch. */
export class SandboxBoundary {
  /** Canonical installation sandbox directory. */
  readonly sandboxDir: string
  /** Canonical runtime data directory. */
  readonly dataDir: string
  /** Agent-readable, agent-read-only task metadata directory. */
  readonly metadataDir: string
  /** Canonical protected directories that no managed agent may address. */
  readonly protectedDirs: readonly string[]
  private workspaceRootsCanonical: string[] = []

  constructor(options: SandboxBoundaryOptions) {
    if (typeof options.sandboxDir !== 'string' || !isAbsolute(options.sandboxDir)) denied('sandboxDir 必须是绝对路径')
    if (typeof options.dataDir !== 'string' || !isAbsolute(options.dataDir)) denied('dataDir 必须是绝对路径')
    checkRawInput(options.sandboxDir, 'sandboxDir')
    checkRawInput(options.dataDir, 'dataDir')
    const sandbox = canonicalExisting(options.sandboxDir, 'sandboxDir')
    if (!statSync(sandbox).isDirectory()) denied('sandboxDir 不是目录')
    const dataLexical = resolve(options.dataDir)
    const data = canonicalTarget(dataLexical)
    const sandboxInstallRoot = dirname(sandbox)
    const dataHome = dirname(data)
    const isStandardInstallLayout = basename(data).toLowerCase() === 'workstation' && basename(dataHome).toLowerCase() === 'data'
    const dataInstallRoot = isStandardInstallLayout ? dirname(dataHome) : dataHome
    if (options.appDir !== undefined && !isAbsolute(options.appDir)) denied('appDir 必须是绝对路径')
    if (options.appDir !== undefined) checkRawInput(options.appDir, 'appDir')
    const protectedTargets = [dataLexical, ...(isStandardInstallLayout ? [dataHome] : []), ...(options.appDir === undefined ? [] : [options.appDir]),
      join(sandboxInstallRoot, 'app'), join(sandboxInstallRoot, 'data'), join(sandboxInstallRoot, 'data', 'workstation'),
      join(dataInstallRoot, 'app'), join(dataInstallRoot, 'data')]
    const protectedList = protectedTargets.flatMap(path => [resolve(path), canonicalTarget(resolve(path))])
    const protectedDirs = [...new Set(protectedList.map(comparable))].map(item => protectedList.find(path => comparable(path) === item) as string)
    for (const guarded of protectedDirs) {
      if (isWithinPath(guarded, sandbox) || isWithinPath(sandbox, guarded)) {
        denied(`sandboxDir 不能与受保护目录重叠：${guarded}`)
      }
    }
    this.sandboxDir = sandbox
    this.dataDir = data
    this.metadataDir = join(sandbox, '.dsh-workstation')
    this.protectedDirs = Object.freeze(protectedDirs)
    const metadataTarget = canonicalTarget(this.metadataDir)
    if (!isWithinPath(sandbox, metadataTarget)) denied('沙箱元数据目录不能通过符号链接离开 sandbox')
    if (existsSync(metadataTarget) && !statSync(metadataTarget).isDirectory()) denied('沙箱元数据路径不是目录')
    this.setWorkspaceRoots(options.workspaceRoots ?? [])
  }

  /** Current allowed workspace roots (excluding the always-allowed sandbox). */
  get workspaceRoots(): readonly string[] {
    return [...this.workspaceRootsCanonical]
  }

  /** Replace the configured workspace roots after canonical validation. */
  setWorkspaceRoots(roots: readonly string[]): void {
    this.workspaceRootsCanonical = this.validatedWorkspaceRoots(roots)
  }

  /** Validate a candidate set without changing the active roots. */
  private validatedWorkspaceRoots(roots: readonly string[]): string[] {
    const next: string[] = []
    for (const root of roots) {
      if (typeof root !== 'string' || !isAbsolute(root)) denied('工作区根必须是绝对路径')
      checkRawInput(root, '工作区根')
      const canonical = canonicalExisting(root, '工作区根')
      if (!statSync(canonical).isDirectory()) denied(`工作区根不是目录：${root}`)
      if (isWithinPath(this.sandboxDir, canonical) || isWithinPath(canonical, this.sandboxDir)) {
        denied('工作区根不能与安装 sandbox 重叠')
      }
      for (const guarded of this.protectedDirs) {
        if (isWithinPath(guarded, canonical) || isWithinPath(canonical, guarded)) {
          denied(`工作区根不能包含或位于受保护目录：${guarded}`)
        }
      }
      if (isWithinPath(this.metadataDir, canonical)) denied('工作区根不能指向受保护的沙箱元数据')
      if (!next.some(item => comparable(item) === comparable(canonical))) next.push(canonical)
    }
    return next
  }

  /** Whether an existing directory is an acceptable workspace root. */
  isWorkspaceCandidate(path: string): boolean {
    try {
      this.validatedWorkspaceRoots([path])
      return true
    } catch {
      return false
    }
  }

  /** Allowed roots in search order: the sandbox first, then workspaces. */
  allowedRoots(): readonly string[] {
    return [this.sandboxDir, ...this.workspaceRootsCanonical]
  }

  /** Whether a canonical path lies in the runtime-managed task metadata subtree. */
  isMetadata(path: string): boolean {
    return isWithinPath(this.metadataDir, path)
  }

  /**
   * Resolve one model-supplied path and verify the requested access.
   * @throws SandboxDeniedError when malformed, escaping an allowed root, or
   * writing runtime-managed task metadata.
   */
  resolvePath(input: string, options: { readonly cwd?: string; readonly access?: SandboxAccess } = {}): SandboxResolution {
    if (typeof input !== 'string') denied('路径必须是字符串')
    const access = options.access ?? 'read'
    checkRawInput(input, '路径')
    let absolute: string
    if (isAbsolute(input)) {
      absolute = resolve(input)
    } else {
      if (options.cwd === undefined || options.cwd.length === 0) denied('相对路径缺少会话工作目录')
      checkRawInput(options.cwd, '会话工作目录')
      absolute = resolve(options.cwd, input)
    }
    let canonical: string
    try {
      canonical = canonicalTarget(absolute)
    } catch (error) {
      if (error instanceof SandboxDeniedError) throw error
      return denied(`无法规范化路径 ${input}：${error instanceof Error ? error.message : String(error)}`)
    }
    const root = this.allowedRoots().find(candidate => isWithinPath(candidate, canonical))
    if (root === undefined) {
      const hint = access === 'write'
        ? '只能修改 sandbox 或已配置工作区内的文件'
        : '只能读取 sandbox 或已配置工作区内的文件；其他位置的文件请先用 copy_to_sandbox 复制进 sandbox'
      return denied(`${access === 'read' ? '读取' : '写入'}路径不在允许目录内：${input}。${hint}。`)
    }
    if (access === 'write' && this.isMetadata(canonical)) {
      return denied('任务书、台账附件与运行时元数据只读，不能由智能体修改')
    }
    if (access === 'write' && this.isMetadata(absolute)) {
      return denied('任务书、台账附件与运行时元数据只读，不能通过链接修改')
    }
    if (canonical.split(/[\\/]/).some(segment => segment.toLowerCase() === '.git')) {
      return denied('Git 元数据（.git）包含内部配置，不允许智能体访问')
    }
    try {
      const fileStats = statSync(canonical)
      if (fileStats.isFile() && fileStats.nlink > 1) denied('硬链接文件无法证明内容属于允许目录，已拒绝访问')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return { path: canonical, root }
  }

  /** Resolve a main-session read-only host path without widening writer permissions. */
  resolveMainRead(input: string, options: { readonly cwd?: string } = {}): { readonly path: string } {
    if (typeof input !== 'string') denied('path must be a string')
    checkRawInput(input, 'path')
    let absolute: string
    if (isAbsolute(input)) absolute = resolve(input)
    else {
      if (options.cwd === undefined || options.cwd.length === 0) denied('relative path requires cwd')
      checkRawInput(options.cwd, 'cwd')
      absolute = resolve(options.cwd, input)
    }
    let canonical: string
    try { canonical = canonicalTarget(absolute) } catch (error) {
      if (error instanceof SandboxDeniedError) throw error
      return denied(`cannot normalize path ${input}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const legacy = [join(this.dataDir, 'tasks'), join(this.dataDir, 'worktrees')].some(root => isWithinPath(root, canonical))
    const guarded = this.protectedDirs.some(root => isWithinPath(root, canonical) || isWithinPath(root, absolute))
    if (guarded && !legacy) denied('main host read cannot access credentials, runtime data or app files')
    if (canonical.split(/[\\/]/).some(segment => segment.toLowerCase() === '.git')) denied('Git metadata is not readable')
    try {
      const stats = statSync(canonical)
      if (stats.isFile() && stats.nlink > 1) denied('hard-linked file is not readable')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return { path: canonical }
  }


  /** Resolve an existing directory required as a session/process working directory. */
  assertDirectory(input: string): string {
    const result = this.resolvePath(input, { access: 'read' })
    let stats
    try {
      stats = statSync(result.path)
    } catch (error) {
      return denied(`无法检查目录 ${input}：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!stats.isDirectory()) denied(`不是目录：${input}`)
    return result.path
  }

  /** Resolve a task landing directory without allowing sandbox control trees. */
  assertTaskWorkdir(input: string): string {
    const resolved = this.resolvePath(input, { access: 'write' }).path
    const reservedTrees = [join(this.sandboxDir, 'inbox'), join(this.sandboxDir, 'worktrees'), this.metadataDir]
    if (comparable(resolved) === comparable(this.sandboxDir) || reservedTrees.some(root => isWithinPath(root, resolved))) {
      denied('任务工作目录不能是 sandbox 根、inbox、worktrees 或工作台元数据目录')
    }
    let stats
    try { stats = statSync(resolved) } catch (error) {
      return denied(`无法检查任务工作目录 ${input}：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!stats.isDirectory()) denied(`任务工作目录不是目录：${input}`)
    return resolved
  }

  /**
   * Controlled copy-in: an external ordinary file may be copied into the
   * sandbox inbox, never linked or exposed in place. Protected runtime trees
   * cannot be copy sources.
   * @param source - absolute source file outside/inside allowed roots (protected trees excluded).
   * @param destination - optional path relative to the sandbox inbox.
   * @param overwrite - whether an existing inbox file may be replaced.
   */
  copyToSandbox(source: string, destination?: string, overwrite = false): { readonly path: string; readonly bytes: number } {
    if (typeof source !== 'string' || !isAbsolute(source)) denied('复制来源必须是绝对路径')
    checkRawInput(source, '复制来源')
    try {
      if (lstatSync(source).isSymbolicLink()) denied('复制来源不能是符号链接或联接')
    } catch (error) {
      if (error instanceof SandboxDeniedError) throw error
      return denied(`复制来源不存在或无法检查：${source}`)
    }
    const sourceCanonical = canonicalExisting(resolve(source), '复制来源')
    if ([sourceCanonical, resolve(source)].some(path => path.split(sep).some(part => part.toLowerCase() === '.git'))) {
      denied('不允许复制 Git 元数据（.git）')
    }
    if (!statSync(sourceCanonical).isFile()) denied('复制来源必须是普通文件')
    const sourceInsideProtected = this.protectedDirs.some(guarded => isWithinPath(guarded, sourceCanonical) || isWithinPath(guarded, resolve(source)))
    if (sourceInsideProtected) denied('不能复制工作台数据、凭据或应用运行文件')
    let fromFd: number | undefined
    try {
      fromFd = openSync(sourceCanonical, constants.O_RDONLY)
      const sourceStats = fstatSync(fromFd)
      if (!sourceStats.isFile()) denied('复制来源必须是普通文件')
      if (sourceStats.nlink > 1) denied('复制来源是硬链接文件，无法证明内容属于该路径')
      if (sourceStats.size > MAX_COPY_BYTES) denied(`复制来源超过单文件 ${MAX_COPY_BYTES} 字节上限`)
    } catch (error) {
      if (fromFd !== undefined) closeSync(fromFd)
      if (error instanceof SandboxDeniedError) throw error
      return denied(`无法打开复制来源：${error instanceof Error ? error.message : String(error)}`)
    }
    let bytes: Buffer
    try {
      bytes = readFileSync(fromFd)
    } catch (error) {
      return denied(`无法读取复制来源：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      closeSync(fromFd)
    }
    if (bytes.byteLength > MAX_COPY_BYTES) denied(`复制来源超过单文件 ${MAX_COPY_BYTES} 字节上限`)
    const inbox = join(this.sandboxDir, 'inbox')
    const relativeDestination = destination === undefined ? basename(sourceCanonical) : destination
    if (typeof relativeDestination !== 'string' || isAbsolute(relativeDestination)) denied('复制目标必须是 sandbox/inbox 内的相对路径')
    checkRawInput(relativeDestination, '复制目标')
    const destinationAbsolute = resolve(inbox, relativeDestination)
    if (!isWithinPath(inbox, destinationAbsolute)) denied('复制目标必须位于 sandbox/inbox 内')
    const destinationCanonical = this.resolvePath(destinationAbsolute, { access: 'write' }).path
    if (comparable(destinationCanonical) !== comparable(destinationAbsolute)) denied('复制目标不能经过符号链接或联接')
    try {
      mkdirSync(dirname(destinationCanonical), { recursive: true })
      // Re-resolve after creation so a concurrently introduced reparse point
      // cannot redirect the leaf.
      const fresh = this.resolvePath(destinationAbsolute, { access: 'write' }).path
      if (fresh !== destinationCanonical) denied('复制目标已改变')
      if (overwrite) {
        // Replace a directory entry without truncating the object it points to.
        const temporary = join(dirname(fresh), `.inbox-${randomUUID()}`)
        const fd = openSync(temporary, 'wx', 0o600)
        try {
          try { writeFileSync(fd, bytes) } finally { closeSync(fd) }
          renameSync(temporary, fresh)
        } catch (error) {
          rmSync(temporary, { force: true })
          throw error
        }
      } else {
        writeFileSync(fresh, bytes, { flag: 'wx', mode: 0o600 })
      }
      return { path: fresh, bytes: bytes.byteLength }
    } catch (error) {
      if (error instanceof SandboxDeniedError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') denied('复制目标已存在；如需替换请显式 overwrite=true')
      return denied(`无法写入沙箱：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** The structural agent fields the tool guard reads. */
export interface GuardableAgent {
  readonly id: string
  readonly session: { readonly header: { readonly cwd?: string } }
}

/** One tool invocation as seen by the guard. */
export interface GuardableExecution {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: GuardableAgent
}

const EXECUTION_TOOLS = new Set([
  'bash', 'pwsh', 'subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
  'job_output', 'job_list', 'job_kill', 'workflow', 'run_command', 'shell', 'terminal',
])

const WORKSTATION_TOOLS = new Set([
  'read_file', 'copy_to_sandbox', 'write_plan', 'dispatch_task', 'task_board',
  'send_task_message', 'stop_task', 'decide_task', 'report_task', 'commit_worktree',
  'ask_main', 'review_decide', 'read_task_plan', 'read_task_diff',
])

const ROLE_TOOL_NAMES: Readonly<Record<'main' | 'worker' | 'reviewer', readonly string[]>> = {
  main: ['read_file', 'copy_to_sandbox', 'write_plan', 'dispatch_task', 'task_board', 'send_task_message', 'stop_task', 'decide_task'],
  worker: ['read_file', 'copy_to_sandbox', 'report_task', 'commit_worktree', 'ask_main', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
  reviewer: ['read_task_plan', 'read_task_diff', 'review_decide'],
}

/** Role-specific Host tools exposed by the strict workbench profile. */
export function workstationToolsFor(role: 'main' | 'worker' | 'reviewer'): readonly string[] {
  return ROLE_TOOL_NAMES[role]
}

export function managedRole(agent: GuardableAgent): 'main' | 'worker' | 'reviewer' | 'child' {
  if (agent.id === 'dsh-workstation-main' || agent.id.startsWith('dsh-workstation-main-')) return 'main'
  if (agent.id.startsWith('dsh-workstation-worker-')) return 'worker'
  if (agent.id.startsWith('dsh-workstation-reviewer-')) return 'reviewer'
  return 'child'
}

function pathField(args: Record<string, unknown>, primary: string, fallback = 'path'): string | undefined {
  const value = args[primary]
  if (typeof value === 'string' && value.length > 0) return value
  const other = args[fallback]
  return typeof other === 'string' && other.length > 0 ? other : undefined
}

/**
 * Host tool guard for the workbench. It blocks workbench-only tools for other
 * sessions and restricts managed roles to their role-specific capabilities. File tools are
 * admitted only when every model-supplied path canonicalizes under an allowed
 * root; mutation also rejects runtime-managed task metadata.
 * @param boundary - policy owned by the runtime.
 * @param execution - invocation handed to the guard.
 * @returns a model-facing denial reason, or undefined when the call may run.
 */
export function guardToolExecution(boundary: SandboxBoundary, execution: GuardableExecution, workingDirectory?: string): string | undefined {
  const agent = execution.agent
  const name = execution.name
  if (agent === undefined) {
    return WORKSTATION_TOOLS.has(name) ? '严格沙箱拒绝：工作台工具只能由工作台受管会话调用。' : undefined
  }
  const role = managedRole(agent)
  // Do not change the authority of other plugins in the shared Host profile.
  // The workbench's own roles have an explicit stable id prefix, and they do
  // not receive the subagent tool, so no delegated child can escape this scope.
  if (role === 'child') {
    return WORKSTATION_TOOLS.has(name) ? '严格沙箱拒绝：该会话不是工作台受管角色，不能调用工作台工具。' : undefined
  }
  const cwd = workingDirectory ?? agent.session.header.cwd
  if (name === 'copy_to_sandbox' && role === 'reviewer') {
    return '严格沙箱拒绝 copy_to_sandbox：验收会话只读。'
  }
  if (EXECUTION_TOOLS.has(name)) {
    return '严格沙箱已禁用任意 shell、子代理和后台作业：这些能力可以绕过目录边界；请使用受控文件工具，或先用 copy_to_sandbox 复制外部文件。'
  }
  if (!ROLE_TOOL_NAMES[role].includes(name)) {
    if ((name === 'write' || name === 'edit') && role !== 'worker') return `严格沙箱拒绝 ${name}：当前角色为只读。`
    if (WORKSTATION_TOOLS.has(name)) return `严格沙箱拒绝 ${name}：当前工作台角色没有此工具权限。`
    return `严格沙箱未信任工具 ${name}：可能绕过文件目录边界，已拒绝执行。`
  }
  const args = execution.arguments
  if (!isRecord(args)) return `严格沙箱拒绝 ${name}：参数不是对象。`
  if (Object.prototype.hasOwnProperty.call(args, 'sandbox_permissions')) {
    return '严格沙箱不允许提权参数 sandbox_permissions；批准策略固定为 never。'
  }
  const effectiveCwd = cwd === undefined ? undefined : (() => {
    try { return boundary.assertDirectory(cwd) } catch { return undefined }
  })()
  const check = (input: string | undefined, primary: string, access: SandboxAccess): string | undefined => {
    if (input === undefined) return `严格沙箱拒绝 ${name}：缺少路径参数 ${primary}。`
    try {
      boundary.resolvePath(input, { access, ...(effectiveCwd === undefined ? {} : { cwd: effectiveCwd }) })
      return undefined
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  }
  if (name === 'read_file') {
    const input = pathField(args, 'path', 'file_path')
    if (input === undefined) return `严格沙箱拒绝 ${name}：缺少路径参数 path。`
    if (role === 'main') {
      try {
        boundary.resolveMainRead(input, cwd === undefined ? {} : { cwd })
        return undefined
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }
    return check(input, 'path', 'read')
  }
  if (name === 'read') return check(pathField(args, 'file_path', 'path'), 'file_path', 'read')
  if (name === 'write' || name === 'edit') {
    if (effectiveCwd === undefined) return `严格沙箱拒绝 ${name}：worker 工作目录不可用。`
    if (!isWithinPath(join(boundary.sandboxDir, 'worktrees'), effectiveCwd)
      || isWithinPath(effectiveCwd, join(boundary.sandboxDir, 'worktrees'))) {
      return `严格沙箱拒绝 ${name}：worker cwd 必须是 sandbox/worktrees 下的任务目录。`
    }
    const path = pathField(args, 'file_path', 'path')
    const issue = check(path, 'file_path', 'write')
    if (issue !== undefined) return issue
    try {
      const resolved = boundary.resolvePath(path as string, { cwd: effectiveCwd, access: 'write' })
      if (!isWithinPath(effectiveCwd, resolved.path)) return `严格沙箱拒绝 ${name}：worker 只能修改自己的任务 worktree。`
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
    return undefined
  }
  if (name === 'write_plan') {
    if (role !== 'main') return `严格沙箱拒绝 write_plan：只有主会话可以写任务书。`
    let workdirIssue: string | undefined
    try {
      if (typeof args.workdir !== 'string') return '严格沙箱拒绝 write_plan：workdir 必须是字符串。'
      boundary.assertTaskWorkdir(args.workdir)
    } catch (error) {
      workdirIssue = error instanceof Error ? error.message : String(error)
    }
    if (workdirIssue !== undefined) return workdirIssue
    if (args.attachments !== undefined) {
      if (!Array.isArray(args.attachments)) return '严格沙箱拒绝 write_plan：attachments 必须是路径数组。'
      for (const attachment of args.attachments) {
        if (typeof attachment !== 'string') return '严格沙箱拒绝 write_plan：每个附件路径必须是字符串。'
        const issue = check(attachment, 'attachments', 'read')
        if (issue !== undefined) return issue
      }
    }
    return undefined
  }
  return undefined
}
