/**
 * Workstation settings: default workspace root, role defaults, review rules,
 * plan-validation knobs, automatic repository initialization, reminder
 * thresholds, and the per-role tool authorizations that let an installed plugin
 * reach a role session. Stored as one JSON document in the data directory;
 * DSH's own LLM configuration remains the source of provider/model routes.
 *
 * @module dsh-workstation/host/settings
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DEFAULT_AUTO_INIT_MAX_BYTES, DEFAULT_AUTO_INIT_MAX_FILES } from './git.ts'
import { OPEN_STATES } from '../shared/types.ts'
import type { TaskState, WorkstationSettings } from '../shared/types.ts'

/**
 * Default workspace root for a fresh install.
 *
 * The main session browses projects from here instead of the data directory. Windows keeps the
 * documented `D:\DSH-Files-v2` location; on POSIX hosts the same name lives under the home
 * directory, because `SettingsStore.save` rejects a root that is not absolute there.
 */
export const DEFAULT_WORKSPACE_ROOT = process.platform === 'win32'
  ? 'D:\\DSH-Files-v2'
  : resolve(homedir(), 'DSH-Files-v2')

/** Default settings; the model routes stay blank until the user completes onboarding. */
export const DEFAULT_SETTINGS: WorkstationSettings = {
  // The main session browses projects from here instead of the data directory.
  workspaceRoot: DEFAULT_WORKSPACE_ROOT,
  roles: {
    main: { model: { provider: '', model: '' } },
    worker: { model: { provider: '', model: '' } },
    reviewer: { model: { provider: '', model: '' } },
  },
  reviewRules: [
    '必须实际运行仓库已有的构建、测试和类型检查命令；命令失败即驳回。',
    '必须逐条对照任务书的验收标准，并给出证据：命令输出、diff 位置、运行结果。',
    '代码审查只审本次任务的 diff，不审全局；关注明显 bug、安全风险、敏感信息和与任务目标不符的改动。',
    '缺证据、结论含糊、只说“看起来没问题”均驳回。',
    '驳回必须给出具体、可执行的修改要求。',
  ].join('\n'),
  planValidation: {
    minSectionChars: 30,
    minConstraintsChars: 10,
    minChecklistItems: 3,
    forbiddenTerms: [],
  },
  ledgerReminderMinutes: 10,
  staleTaskMinutes: 30,
  // Stale wake-ups are opt-in by state: the main session cannot advance
  // `submitted`/`reviewing` itself, so only states it can act on are eligible.
  // An empty state list disables active stale reminders entirely.
  staleReminderStates: ['blocked', 'escalated'],
  // Empty means "every task matching the state list"; a non-empty list is a
  // whitelist for exactly those task ids.
  staleReminderTaskWhitelist: [],
  staleReminderCooldownMinutes: 60,
  // A workdir outside git is initialized on the first task book instead of
  // asking the user to run `git init`; the ceilings keep an accidental
  // multi-gigabyte or hostile directory from being swept into a baseline commit.
  autoInitRepo: true,
  autoInitMaxBytes: DEFAULT_AUTO_INIT_MAX_BYTES,
  autoInitMaxFiles: DEFAULT_AUTO_INIT_MAX_FILES,
  // Desktop toasts are on unless the user turns them off; every failure to show
  // one is logged and never blocks the task transition that caused it.
  notifications: true,
  // Installed plugins stay out of the three role sessions until the user names
  // their tools here; the empty lists are the default, not an oversight.
  extraTools: { main: [], worker: [], reviewer: [] },
}

/**
 * Resolve the workspace root a stored document declares.
 *
 * `workspaceRoot` was added after the first settings files were written, so an
 * absent, blank, or non-absolute value is read as "not configured yet" and
 * becomes the default. Only the load path is this permissive: {@link
 * SettingsStore.save} refuses a value the user typed that could never be the
 * main session's working directory.
 * @param value - raw `workspaceRoot` of the document.
 * @returns an absolute directory path.
 */
function resolveWorkspaceRoot(value: string | undefined): string {
  const trimmed = value?.trim() ?? ''
  return trimmed.length > 0 && isAbsolute(trimmed) ? trimmed : DEFAULT_SETTINGS.workspaceRoot
}

/**
 * Resolve the desktop-notification switch a stored document declares.
 *
 * `notifications` was added after the first settings files were written, so an
 * absent value means the default (on). Only a real boolean is honored: the
 * document is hand-editable JSON, and a stray value must not quietly switch a
 * user-visible feature on or off.
 * @param value - raw `notifications` of the document.
 * @returns the effective switch.
 */
function resolveNotifications(value: boolean | undefined): boolean {
  return typeof value === 'boolean' ? value : DEFAULT_SETTINGS.notifications
}

/**
 * Resolve the automatic repository-creation switch a stored document declares.
 *
 * Auto-init was added after the first settings files were written, so an absent
 * value means the default (on). A non-boolean hand-edited value is ignored:
 * creating a repository is a side effect and must not be triggered by a typo.
 * @param value - raw `autoInitRepo` of the document.
 * @returns the effective switch.
 */
function resolveAutoInitRepo(value: boolean | undefined): boolean {
  return typeof value === 'boolean' ? value : DEFAULT_SETTINGS.autoInitRepo
}

/**
 * Resolve one auto-init ceiling from a stored document.
 *
 * Old documents omit the ceilings; a non-positive, fractional, or unsafe value
 * cannot describe a file count or byte budget, so it falls back to the default
 * instead of turning every plan into a refusal.
 * @param value - raw ceiling of the document.
 * @param fallback - default used when the stored value is unusable.
 * @returns a positive safe integer.
 */
function resolveAutoInitLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/**
 * Validate one auto-init ceiling before it is persisted.
 *
 * Saving is an explicit user action, so a value that could never work is
 * refused rather than silently replaced: the user must see the typo.
 * @param value - submitted ceiling.
 * @param key - settings key named in the diagnostic.
 * @returns the validated positive integer.
 * @throws when the value is not a positive safe integer.
 */
function validateAutoInitLimit(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${key} 必须是正整数：${String(value)}`)
  }
  return value
}

/** Whether a hand-edited JSON document omitted a value (absent or null). */
function isOmitted(value: unknown): value is null | undefined {
  return value === undefined || value === null
}

/**
 * Normalize one role's stored tool names.
 *
 * The document is hand-editable JSON and predates `extraTools`, so the load
 * path keeps only non-empty strings after trimming and collapses duplicates.
 * It never fails: one malformed entry must not make the workbench unable to
 * start, and an unauthorized tool is inert anyway.
 * @param value - raw role entry of the document.
 * @returns the usable tool names, first occurrence winning.
 */
function readToolNames(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const names: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const name = entry.trim()
    if (name.length === 0 || names.includes(name)) continue
    names.push(name)
  }
  return names
}

/**
 * Validate one role's tool names before they are persisted.
 *
 * Saving is the user's explicit authorization, so a value that could never
 * name a tool is refused instead of silently dropped: a blank entry is a typo
 * the user must see. A duplicate grants nothing new and is collapsed to the
 * first occurrence.
 * @param value - raw role entry of the submitted document.
 * @param role - role being validated, named in the diagnostic.
 * @returns the tool names to store, trimmed and deduplicated.
 * @throws when the value is not a list of non-empty strings.
 */
function validateToolNames(value: unknown, role: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error(`extraTools.${role} 必须是字符串数组`)
  }
  const names: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new Error(`extraTools.${role} 只能包含字符串工具名：${JSON.stringify(entry)}`)
    }
    const name = entry.trim()
    if (name.length === 0) throw new Error(`extraTools.${role} 不允许空字符串工具名`)
    if (!names.includes(name)) names.push(name)
  }
  return names
}

/**
 * Read the authorization lists of a stored document.
 *
 * Every role is filled, so an older document that predates `extraTools` reads
 * as "nothing authorized" rather than leaving the runtime to guess.
 * @param value - raw `extraTools` of the document.
 * @returns one list per role.
 */
function readExtraTools(value: unknown): WorkstationSettings['extraTools'] {
  const record = typeof value === 'object' && value !== null ? value as Readonly<Record<string, unknown>> : {}
  return {
    main: readToolNames(record.main),
    worker: readToolNames(record.worker),
    reviewer: readToolNames(record.reviewer),
  }
}

/**
 * Validate the authorization lists of a settings document before saving.
 * @param value - submitted `extraTools`.
 * @returns the normalized lists, one entry per role.
 * @throws when the value is not an object or a role list is not a string array.
 */
function validateExtraTools(value: unknown): WorkstationSettings['extraTools'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('extraTools 必须是包含 main、worker、reviewer 的对象')
  }
  const record = value as Readonly<Record<string, unknown>>
  return {
    main: validateToolNames(record.main ?? [], 'main'),
    worker: validateToolNames(record.worker ?? [], 'worker'),
    reviewer: validateToolNames(record.reviewer ?? [], 'reviewer'),
  }
}

/** Read the reminder-state whitelist, defaulting when the field is absent or invalid. */
function readReminderStates(value: unknown): readonly TaskState[] {
  if (!Array.isArray(value)) return DEFAULT_SETTINGS.staleReminderStates
  const states: TaskState[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !(OPEN_STATES as readonly string[]).includes(entry)) continue
    const state = entry as TaskState
    if (!states.includes(state)) states.push(state)
  }
  return states
}

/** Read the task-id whitelist; absent or malformed entries read as "no whitelist". */
function readTaskWhitelist(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (id.length === 0 || ids.includes(id)) continue
    ids.push(id)
  }
  return ids
}

/** Read a positive integer setting, falling back when the stored value is unusable. */
function resolvePositiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/** Validate the reminder-state whitelist before persisting it. */
function validateReminderStates(value: unknown): readonly TaskState[] {
  if (!Array.isArray(value)) throw new Error('staleReminderStates 必须是状态数组')
  const states: TaskState[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !(OPEN_STATES as readonly string[]).includes(entry)) {
      throw new Error(`staleReminderStates 含未知状态：${JSON.stringify(entry)}`)
    }
    const state = entry as TaskState
    if (!states.includes(state)) states.push(state)
  }
  return states
}

/** Validate the task-id whitelist before persisting it. */
function validateTaskWhitelist(value: unknown): readonly string[] {
  if (!Array.isArray(value)) throw new Error('staleReminderTaskWhitelist 必须是任务 id 数组')
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new Error(`staleReminderTaskWhitelist 只能包含字符串任务 id：${JSON.stringify(entry)}`)
    }
    const id = entry.trim()
    if (id.length === 0) throw new Error('staleReminderTaskWhitelist 不允许空任务 id')
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

/** Read/write the workstation settings document. */
export class SettingsStore {
  private readonly path: string
  private current: WorkstationSettings

  constructor(dataDir: string) {
    this.path = join(dataDir, 'settings.json')
    this.current = this.read()
  }

  /** Current settings (a frozen snapshot). */
  get(): WorkstationSettings {
    return this.current
  }

  /**
   * Replace settings with a validated document and persist atomically.
   *
   * The only cross-field rule is that `workspaceRoot` must be absolute: a
   * relative path can never become the main session's working directory. The
   * directory itself may be missing, unmounted, or created later — the
   * runtime falls back to the data directory at start-up instead of failing a
   * save over a drive that happens to be offline. A document that omits
   * `notifications` keeps the stored switch, so an older Client saving the rest
   * of the page cannot re-enable notifications the user turned off. A document
   * that omits `extraTools` likewise keeps the stored authorizations; a supplied
   * one is validated as three string arrays so a blank or duplicate tool name is
   * reported instead of becoming an inert grant. The three auto-init fields
   * follow the same backward-compatibility rule: omitted values keep the stored
   * ones, while supplied ceilings must be positive integers.
   * @param next - complete settings document, as the Client read it back.
   * @returns the stored document.
   */
  save(next: WorkstationSettings): WorkstationSettings {
    const workspaceRoot = next.workspaceRoot.trim()
    if (!isAbsolute(workspaceRoot)) {
      throw new Error(`workspaceRoot 必须是绝对路径：${next.workspaceRoot}`)
    }
    // 请求体是 HTTP 送来的 JSON：老版本设置页回存时不会带 extraTools，
    // 缺省保留已存授权，否则一次无关保存会把用户授过的插件工具收回。
    const extraTools = next.extraTools === undefined || next.extraTools === null
      ? this.current.extraTools
      : validateExtraTools(next.extraTools)
    // 自动建库字段同样是后加的：老页面回存时缺省保留原值，显式给出的阈值
    // 必须是正整数，0 或小数意味着用户写错了单位，不能静默替换。
    const incoming: Partial<WorkstationSettings> = next
    const autoInitRepo = typeof incoming.autoInitRepo === 'boolean' ? incoming.autoInitRepo : this.current.autoInitRepo
    const autoInitMaxBytes = isOmitted(incoming.autoInitMaxBytes)
      ? this.current.autoInitMaxBytes
      : validateAutoInitLimit(incoming.autoInitMaxBytes, 'autoInitMaxBytes')
    const autoInitMaxFiles = isOmitted(incoming.autoInitMaxFiles)
      ? this.current.autoInitMaxFiles
      : validateAutoInitLimit(incoming.autoInitMaxFiles, 'autoInitMaxFiles')
    // Reminder controls are also newer than old settings pages: omitted values
    // keep what the user configured, while supplied lists are validated so a
    // typo in a state name cannot silently disable or widen the reminder.
    const staleReminderStates = isOmitted(incoming.staleReminderStates)
      ? this.current.staleReminderStates
      : validateReminderStates(incoming.staleReminderStates)
    const staleReminderTaskWhitelist = isOmitted(incoming.staleReminderTaskWhitelist)
      ? this.current.staleReminderTaskWhitelist
      : validateTaskWhitelist(incoming.staleReminderTaskWhitelist)
    const staleReminderCooldownMinutes = isOmitted(incoming.staleReminderCooldownMinutes)
      ? this.current.staleReminderCooldownMinutes
      : validateAutoInitLimit(incoming.staleReminderCooldownMinutes, 'staleReminderCooldownMinutes')
    const stored: WorkstationSettings = {
      ...next,
      workspaceRoot,
      // 请求体是 HTTP 送来的 JSON：老版本设置页回存时不会带上这个新字段，
      // 缺省必须保持原值，否则用户关掉的通知会被一次无关保存悄悄打开。
      notifications: typeof next.notifications === 'boolean' ? next.notifications : this.current.notifications,
      extraTools,
      autoInitRepo,
      autoInitMaxBytes,
      autoInitMaxFiles,
      staleReminderStates,
      staleReminderTaskWhitelist,
      staleReminderCooldownMinutes,
    }
    this.current = stored
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.tmp`
    writeFileSync(temporary, JSON.stringify(stored, null, 2), 'utf8')
    renameSync(temporary, this.path)
    return stored
  }

  /** Deep-merge a partial patch over current settings and persist it. */
  update(patch: Partial<WorkstationSettings>): WorkstationSettings {
    const merged: WorkstationSettings = {
      workspaceRoot: patch.workspaceRoot ?? this.current.workspaceRoot,
      roles: {
        main: patch.roles?.main ?? this.current.roles.main,
        worker: patch.roles?.worker ?? this.current.roles.worker,
        reviewer: patch.roles?.reviewer ?? this.current.roles.reviewer,
      },
      reviewRules: patch.reviewRules ?? this.current.reviewRules,
      planValidation: patch.planValidation ?? this.current.planValidation,
      ledgerReminderMinutes: patch.ledgerReminderMinutes ?? this.current.ledgerReminderMinutes,
      staleTaskMinutes: patch.staleTaskMinutes ?? this.current.staleTaskMinutes,
      staleReminderStates: patch.staleReminderStates ?? this.current.staleReminderStates,
      staleReminderTaskWhitelist: patch.staleReminderTaskWhitelist ?? this.current.staleReminderTaskWhitelist,
      staleReminderCooldownMinutes: patch.staleReminderCooldownMinutes ?? this.current.staleReminderCooldownMinutes,
      autoInitRepo: patch.autoInitRepo ?? this.current.autoInitRepo,
      autoInitMaxBytes: patch.autoInitMaxBytes ?? this.current.autoInitMaxBytes,
      autoInitMaxFiles: patch.autoInitMaxFiles ?? this.current.autoInitMaxFiles,
      notifications: patch.notifications ?? this.current.notifications,
      // 与 roles 同样逐角色回退：补丁只改一个角色的授权时，其余角色保持原样。
      extraTools: {
        main: patch.extraTools?.main ?? this.current.extraTools.main,
        worker: patch.extraTools?.worker ?? this.current.extraTools.worker,
        reviewer: patch.extraTools?.reviewer ?? this.current.extraTools.reviewer,
      },
    }
    return this.save(merged)
  }

  /** Load the document, falling back to defaults when absent or corrupt. */
  private read(): WorkstationSettings {
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<WorkstationSettings>
      return {
        workspaceRoot: resolveWorkspaceRoot(raw.workspaceRoot),
        roles: {
          main: raw.roles?.main ?? DEFAULT_SETTINGS.roles.main,
          worker: raw.roles?.worker ?? DEFAULT_SETTINGS.roles.worker,
          reviewer: raw.roles?.reviewer ?? DEFAULT_SETTINGS.roles.reviewer,
        },
        reviewRules: raw.reviewRules ?? DEFAULT_SETTINGS.reviewRules,
        planValidation: raw.planValidation ?? DEFAULT_SETTINGS.planValidation,
        ledgerReminderMinutes: raw.ledgerReminderMinutes ?? DEFAULT_SETTINGS.ledgerReminderMinutes,
        staleTaskMinutes: raw.staleTaskMinutes ?? DEFAULT_SETTINGS.staleTaskMinutes,
        staleReminderStates: readReminderStates(raw.staleReminderStates),
        staleReminderTaskWhitelist: readTaskWhitelist(raw.staleReminderTaskWhitelist),
        staleReminderCooldownMinutes: resolvePositiveInteger(
          raw.staleReminderCooldownMinutes,
          DEFAULT_SETTINGS.staleReminderCooldownMinutes,
        ),
        autoInitRepo: resolveAutoInitRepo(raw.autoInitRepo),
        autoInitMaxBytes: resolveAutoInitLimit(raw.autoInitMaxBytes, DEFAULT_SETTINGS.autoInitMaxBytes),
        autoInitMaxFiles: resolveAutoInitLimit(raw.autoInitMaxFiles, DEFAULT_SETTINGS.autoInitMaxFiles),
        notifications: resolveNotifications(raw.notifications),
        extraTools: readExtraTools(raw.extraTools),
      }
    } catch {
      return DEFAULT_SETTINGS
    }
  }
}

/**
 * Read the settings document of a data directory as a one-shot snapshot.
 *
 * The task service uses this by default, so a settings change saved after the
 * workbench started still decides the next auto-init attempt. The runtime's
 * long-lived store remains the single owner of writes.
 * @param dataDir - absolute workstation data directory.
 * @returns stored settings, or defaults when the document is absent or corrupt.
 */
export function readSettings(dataDir: string): WorkstationSettings {
  return new SettingsStore(dataDir).get()
}
