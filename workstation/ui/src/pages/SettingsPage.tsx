/**
 * Settings page.
 *
 * Cards follow the order the design fixes them. Most edit persisted fields
 * (`workspaceRoot`, the three auto-init fields, `roles`, `reviewRules`,
 * `planValidation`, the two reminder thresholds, `notifications`, and the
 * three `extraTools` lists); the provider
 * card only reads `/models`, the 任务库 card also asks the Host for a backup,
 * and the remaining cards are honest "即将支持" placeholders — this page never
 * fakes a switch it cannot persist.
 *
 * Saving writes the whole document back through `PUT /settings`; a partial save
 * is never attempted because the Host stores the document as one value. The
 * backup button is the one control that is never saved: it asks the Host for a
 * new copy immediately and reports that copy's path and file count, or the
 * Host's own error.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { backup, models, saveSettings, settings } from '../api'
import { ModelPicker } from '../components/ModelPicker'
import { describeError, useLoaded } from '../lib'
import type { ModelInfo, ModelSnapshot, TaskState, WorkstationSettings } from '../types'
import { OPEN_STATES, STATE_LABELS } from '../types'

/** One editable role row. */
const ROLE_ROWS: { readonly key: keyof WorkstationSettings['roles']; readonly label: string }[] = [
  { key: 'main', label: '主会话' },
  { key: 'worker', label: '执行会话' },
  { key: 'reviewer', label: '验收会话' },
]

/** One editable third-party tool grant, keyed like the roles it applies to. */
const TOOL_ROLE_ROWS: { readonly key: keyof WorkstationSettings['extraTools']; readonly label: string }[] = [
  { key: 'main', label: '主会话' },
  { key: 'worker', label: '执行会话' },
  { key: 'reviewer', label: '验收会话' },
]

/** Bytes in one gigabyte, the unit the 建库体积上限 input shows and saves. */
const BYTES_PER_GIGABYTE = 1073741824

/** Largest whole-gigabyte ceiling that still converts to a safe-integer byte count. */
const MAX_AUTO_INIT_GIGABYTES = Math.floor(Number.MAX_SAFE_INTEGER / BYTES_PER_GIGABYTE)

/**
 * Auto-init defaults the page shows when the Host build does not answer the
 * three fields.
 *
 * They match the Host's own defaults, so a settings document that predates the
 * fields reads as 5 GB / 50,000 files / on and never shows as unsaved.
 */
const DEFAULT_AUTO_INIT_REPO = true
const DEFAULT_AUTO_INIT_MAX_BYTES = 5 * BYTES_PER_GIGABYTE
const DEFAULT_AUTO_INIT_MAX_FILES = 50000
const DEFAULT_STALE_REMINDER_STATES: TaskState[] = ['blocked', 'escalated']
const DEFAULT_STALE_REMINDER_COOLDOWN_MINUTES = 60

/** What the page loaded in one pass. */
interface SettingsData {
  readonly doc: WorkstationSettings
  readonly modelList: ModelInfo[]
  readonly modelError: string | undefined
}

/** Props of {@link SettingsPage}. */
export interface SettingsPageProps {
  /** Opens the read-only state machine page. */
  readonly onOpenMachine: () => void
}

/**
 * Parse a non-negative integer from an input's raw value.
 *
 * @param raw - the input value.
 * @param fallback - used when the value is empty or invalid.
 * @returns a non-negative integer.
 */
function parseCount(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/**
 * Read one auto-init ceiling, falling back when the Host did not answer it.
 *
 * The fields are absent from older Host builds and a hand-edited settings
 * document can hold anything; only a positive safe integer describes a usable
 * ceiling, so every other value normalizes to `fallback` instead of turning
 * every plan into a refusal or reaching the input as `NaN`.
 *
 * @param value - raw ceiling of the settings document.
 * @param fallback - default used when the value is unusable.
 * @returns a positive integer.
 */
function readAutoInitLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/**
 * Show a stored byte ceiling as whole gigabytes, the unit the input edits.
 *
 * @param bytes - stored ceiling in bytes; the Host guarantees a positive integer.
 * @returns the ceiling rounded to whole GB, never below 1.
 */
function bytesToGigabytes(bytes: number): number {
  return Math.max(1, Math.round(bytes / BYTES_PER_GIGABYTE))
}

/**
 * Parse a ceiling input, keeping a usable value when the field is emptied.
 *
 * @param raw - the input value exactly as typed.
 * @param fallback - value the input keeps when nothing usable was typed.
 * @param max - largest value the Host can store as a safe integer.
 * @returns a positive integer no greater than `max`.
 */
function parseCeiling(raw: string, fallback: number, max: number): number {
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, max)
}

/** Format a token count for a compact model chip. */
function formatTokens(value: number | undefined): string {
  if (value === undefined) return ''
  if (value >= 1000) return `${Math.round(value / 1000)}K`
  return String(value)
}

/** One role key of the third-party tool grants. */
type ToolRole = keyof WorkstationSettings['extraTools']

/** Raw comma-separated text of each role's tool grants, as typed in the inputs. */
type ToolText = Record<ToolRole, string>

/**
 * Canonicalize a list of tool names: trim, drop empties, drop repeats.
 *
 * Saving runs this over the draft again, so a Host reading the stored document
 * never sees a padded, empty, or duplicated entry.
 *
 * @param names - tool names, possibly padded or repeated.
 * @returns the names in first-seen order.
 */
function sanitizeToolNames(names: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const name of names) {
    const trimmed = name.trim()
    if (trimmed.length > 0) seen.add(trimmed)
  }
  return [...seen]
}

/**
 * Split one input's raw text into distinct, non-empty tool names.
 *
 * The inputs are comma-separated, but a pasted list often uses full-width
 * commas or newlines, so every comma and run of whitespace separates names.
 *
 * @param raw - the input value exactly as typed.
 * @returns the names in first-seen order.
 */
function parseToolNames(raw: string): string[] {
  return sanitizeToolNames(raw.split(/[,，\s]+/))
}

/** Render one role's tool grants as the comma-separated text its input shows. */
function joinToolNames(names: readonly string[]): string {
  return names.join('，')
}

/**
 * Build the text buffers of every role from one grants object.
 *
 * @param tools - the document's `extraTools`.
 * @returns one comma-separated string per role.
 */
function toolTextOf(tools: WorkstationSettings['extraTools']): ToolText {
  return {
    main: joinToolNames(tools.main),
    worker: joinToolNames(tools.worker),
    reviewer: joinToolNames(tools.reviewer),
  }
}

/**
 * Read one role's stored tool names, keeping only strings.
 *
 * `extraTools` arrives over HTTP, so a list holding anything else is dropped
 * instead of reaching the input as `[object Object]`.
 *
 * @param value - raw `extraTools[role]` of a settings document.
 * @returns the tool names, or an empty list when the value is not an array.
 */
function readToolNames(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

/** Read the stale-reminder state list, keeping only states the Host accepts. */
function readReminderStates(value: unknown): TaskState[] {
  if (!Array.isArray(value)) return [...DEFAULT_STALE_REMINDER_STATES]
  const states: TaskState[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !OPEN_STATES.includes(item as TaskState)) continue
    if (!states.includes(item as TaskState)) states.push(item as TaskState)
  }
  return states
}

/** Toggle one state in the stale-reminder state list. */
function toggleReminderState(current: readonly TaskState[], state: TaskState): TaskState[] {
  return current.includes(state)
    ? current.filter(item => item !== state)
    : [...current, state]
}

/**
 * Fill the settings fields a Host build may not answer yet.
 *
 * The page edits the normalized document and compares the draft against the
 * same normalized baseline, so a missing `extraTools` list or a missing
 * auto-init field never shows the page as dirty before the user touched
 * anything.
 *
 * @param doc - settings document as the Host answered it.
 * @returns the same document with every `extraTools` list and auto-init field present.
 */
function normalizeSettings(doc: WorkstationSettings): WorkstationSettings {
  const value: unknown = doc.extraTools
  const tools = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
  return {
    ...doc,
    autoInitRepo: typeof doc.autoInitRepo === 'boolean' ? doc.autoInitRepo : DEFAULT_AUTO_INIT_REPO,
    autoInitMaxBytes: readAutoInitLimit(doc.autoInitMaxBytes, DEFAULT_AUTO_INIT_MAX_BYTES),
    autoInitMaxFiles: readAutoInitLimit(doc.autoInitMaxFiles, DEFAULT_AUTO_INIT_MAX_FILES),
    staleReminderStates: readReminderStates(doc.staleReminderStates),
    staleReminderTaskWhitelist: readToolNames(doc.staleReminderTaskWhitelist),
    staleReminderCooldownMinutes: typeof doc.staleReminderCooldownMinutes === 'number'
      && Number.isFinite(doc.staleReminderCooldownMinutes)
      && doc.staleReminderCooldownMinutes > 0
      ? Math.floor(doc.staleReminderCooldownMinutes)
      : DEFAULT_STALE_REMINDER_COOLDOWN_MINUTES,
    extraTools: {
      main: readToolNames(tools['main']),
      worker: readToolNames(tools['worker']),
      reviewer: readToolNames(tools['reviewer']),
    },
  }
}

/**
 * Render the settings page.
 *
 * @param props - page navigation callback.
 * @returns the page element.
 */
export function SettingsPage(props: SettingsPageProps): ReactElement {
  const load = useCallback(async (signal: AbortSignal): Promise<SettingsData> => {
    const doc = normalizeSettings(await settings(signal))
    let modelList: ModelInfo[] = []
    let modelError: string | undefined
    try {
      modelList = (await models(signal)).models
    } catch (cause) {
      modelError = describeError(cause)
    }
    return { doc, modelList, modelError }
  }, [])
  const loaded = useLoaded(load)

  const [draft, setDraft] = useState<WorkstationSettings | undefined>(undefined)
  /** Raw text of the three tool-grant inputs; kept apart so a comma can be typed. */
  const [toolText, setToolText] = useState<ToolText | undefined>(undefined)
  /** Raw text of the task-id whitelist; kept apart so a comma can be typed. */
  const [staleWhitelistText, setStaleWhitelistText] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [savedAt, setSavedAt] = useState<string | undefined>(undefined)
  /** True while the one in-flight backup request runs; the button is disabled. */
  const [backingUp, setBackingUp] = useState(false)
  const [backupResult, setBackupResult] = useState<{ path: string; files: string[] } | undefined>(undefined)
  const [backupError, setBackupError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (loaded.data === undefined) return
    setDraft(loaded.data.doc)
    setToolText(toolTextOf(loaded.data.doc.extraTools))
    setStaleWhitelistText(joinToolNames(loaded.data.doc.staleReminderTaskWhitelist))
  }, [loaded.data])

  const modelList = loaded.data?.modelList ?? []
  const dirty = draft !== undefined && loaded.data !== undefined
    && JSON.stringify(draft) !== JSON.stringify(loaded.data.doc)

  /** Replace the draft with the result of one edit, never mutating in place. */
  const patchDraft = (mutate: (current: WorkstationSettings) => WorkstationSettings): void => {
    setDraft(current => (current === undefined ? current : mutate(current)))
    setSavedAt(undefined)
  }

  /** Replace one role's model snapshot. */
  const updateRole = (key: keyof WorkstationSettings['roles'], patch: Partial<ModelSnapshot>): void => {
    patchDraft(current => ({
      ...current,
      roles: { ...current.roles, [key]: { model: { ...current.roles[key].model, ...patch } } },
    }))
  }

  /**
   * Replace one role's tool-grant text and the draft value it parses to.
   *
   * The text buffer keeps exactly what was typed (so a trailing comma does not
   * vanish mid-word), while the draft receives the parsed list the save sends.
   */
  const updateToolGrant = (role: ToolRole, raw: string): void => {
    setToolText(current => (current === undefined ? current : { ...current, [role]: raw }))
    patchDraft(current => ({
      ...current,
      extraTools: { ...current.extraTools, [role]: parseToolNames(raw) },
    }))
  }

  /** Drop every local edit, including the tool-grant text buffers. */
  const discard = (): void => {
    if (loaded.data === undefined) return
    setDraft(loaded.data.doc)
    setToolText(toolTextOf(loaded.data.doc.extraTools))
    setStaleWhitelistText(joinToolNames(loaded.data.doc.staleReminderTaskWhitelist))
  }

  /** Persist the draft; a failure keeps the draft and shows the Host message. */
  const save = async (): Promise<void> => {
    if (draft === undefined || saving) return
    setSaving(true)
    setSaveError(undefined)
    try {
      // The Host stores exactly what it is handed, so the tool grants are
      // canonicalized once more here: trimmed, without empties or repeats.
      const next: WorkstationSettings = {
        ...draft,
        staleReminderTaskWhitelist: parseToolNames(staleWhitelistText ?? joinToolNames(draft.staleReminderTaskWhitelist)),
        extraTools: {
          main: sanitizeToolNames(draft.extraTools.main),
          worker: sanitizeToolNames(draft.extraTools.worker),
          reviewer: sanitizeToolNames(draft.extraTools.reviewer),
        },
      }
      await saveSettings(next)
      loaded.reload()
      setSavedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }))
    } catch (cause) {
      setSaveError(describeError(cause))
    } finally {
      setSaving(false)
    }
  }

  /**
   * Ask the Host for one backup of the task library.
   *
   * Success shows the directory and how many files went into it; a failure
   * shows the Host's own message instead of a generic one. The button stays
   * disabled for the whole request, because the Host refuses a second backup
   * while one is running.
   */
  const runBackup = async (): Promise<void> => {
    if (backingUp) return
    setBackingUp(true)
    setBackupError(undefined)
    try {
      const result = await backup()
      setBackupResult({ path: result.path, files: result.files })
    } catch (cause) {
      setBackupResult(undefined)
      setBackupError(describeError(cause))
    } finally {
      setBackingUp(false)
    }
  }

  const providers = new Map<string, ModelInfo[]>()
  for (const model of modelList) {
    const bucket = providers.get(model.provider) ?? []
    bucket.push(model)
    providers.set(model.provider, bucket)
  }

  return (
    <div className="page">
      <header className="page-head">
        <div className="head-main">
          <h1 className="head-title">设置</h1>
          <p className="head-sub">模型、验收规范、任务书校验、通知与任务库；第三方工具按角色显式授权；状态机本身只读，改动需要改代码。</p>
        </div>
        <div className="head-actions">
          {saving || dirty || savedAt !== undefined
            ? <span className="save-status" role="status">{saving ? '保存中…' : dirty ? '有未保存的修改' : `已保存 ${savedAt}`}</span>
            : null}
          <button type="button" className="btn primary" disabled={!dirty || saving} onClick={() => { void save() }}>
            {saving ? '保存中…' : '保存设置'}
          </button>
          <button type="button" className="btn ghost" disabled={!dirty || saving} onClick={discard}>
            放弃修改
          </button>
        </div>
      </header>

      {loaded.error !== undefined
        ? (
          <p className="banner banner-error">
            读取设置失败：{loaded.error}
            <button type="button" className="link-btn" onClick={loaded.reload}>重试</button>
          </p>
        )
        : null}
      {saveError !== undefined ? <p className="banner banner-error">保存失败：{saveError}</p> : null}
      {loaded.data?.modelError !== undefined
        ? <p className="banner banner-warn">读取模型列表失败，模型下拉不可用：{loaded.data.modelError}</p>
        : null}

      <div className="settings-scroll">
        {draft === undefined
          ? (
            <p className="muted-text loading-text" role="status" aria-busy="true">正在读取设置…</p>
          )
          : (
            <div className="settings-grid">
              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">模型与服务商</h2>
                  <p className="group-hint">只展示 DSH 已配置的路由；新增服务商在 DSH 管理界面（同源 <span className="mono">/manage</span>）里配置。</p>
                </div>
                {providers.size === 0
                  ? (
                    <p className="muted-text">
                      没有发现可用模型。
                      <a className="link-inline" href="/manage" target="_blank" rel="noreferrer">打开 DSH 管理界面添加</a>
                    </p>
                  )
                  : (
                    <div className="provider-cards">
                      {[...providers].map(([provider, list]) => (
                        <div className="provider-card" key={provider}>
                          <div className="provider-head">
                            <span className="provider-name">{list[0]?.providerName ?? provider}</span>
                            <span className="provider-id mono">{provider}</span>
                          </div>
                          <div className="model-chips">
                            {list.map(model => (
                              <span className="model-chip" key={model.id} title={`${model.id}${model.contextWindow === undefined ? '' : ` · ${formatTokens(model.contextWindow)} tokens`}`}>
                                {model.name}
                              </span>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                <p className="muted-text">
                  服务商与模型由 DSH 自带的设置界面维护；该页与本页同源，用工作台当前地址的端口打开即可。
                </p>
                <a className="btn" href="/manage" target="_blank" rel="noreferrer">打开管理界面配置</a>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">会话默认</h2>
                  <p className="group-hint">三个角色各自的默认模型、思考深度与上下文预算；主会话在聊天页顶部也能改。</p>
                </div>
                <div className="role-rows">
                  {ROLE_ROWS.map(row => (
                    <div className="role-line" key={row.key}>
                      <span className="role-name">{row.label}</span>
                      <ModelPicker
                        value={draft.roles[row.key].model}
                        models={modelList}
                        disabled={saving}
                        onChange={patch => { updateRole(row.key, patch) }}
                      />
                      <label className="budget-field">
                        <span className="picker-label">预算（tokens）</span>
                        <input
                          className="input input-number"
                          type="number"
                          min={0}
                          step={1000}
                          placeholder="沿用模型默认"
                          aria-label={`${row.label}上下文预算`}
                          value={draft.roles[row.key].model.contextBudget ?? ''}
                          disabled={saving}
                          onChange={event => {
                            const raw = event.target.value.trim()
                            updateRole(row.key, {
                              contextBudget: raw === '' ? undefined : parseCount(raw, 0) || undefined,
                            })
                          }}
                        />
                      </label>
                    </div>
                  ))}
                </div>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">提醒与唤醒</h2>
                  <p className="group-hint">
                    账本提醒按固定间隔把未结任务摘要带入主会话；停滞提醒只在指定状态的任务长时间没有活动时唤醒主会话。
                    状态列表留空即关闭停滞提醒。
                  </p>
                </div>
                <div className="field-grid">
                  <label className="field">
                    <span>账本提醒间隔（分钟）</span>
                    <input
                      className="input input-number"
                      type="number"
                      min={0}
                      value={draft.ledgerReminderMinutes}
                      disabled={saving}
                      onChange={event => {
                        const value = parseCount(event.target.value, 0)
                        patchDraft(current => ({ ...current, ledgerReminderMinutes: value }))
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>任务无进展阈值（分钟）</span>
                    <input
                      className="input input-number"
                      type="number"
                      min={0}
                      value={draft.staleTaskMinutes}
                      disabled={saving}
                      onChange={event => {
                        const value = parseCount(event.target.value, 0)
                        patchDraft(current => ({ ...current, staleTaskMinutes: value }))
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>停滞提醒冷却（分钟）</span>
                    <input
                      className="input input-number"
                      type="number"
                      min={1}
                      value={draft.staleReminderCooldownMinutes}
                      disabled={saving}
                      onChange={event => {
                        const value = parseCount(event.target.value, 1)
                        patchDraft(current => ({ ...current, staleReminderCooldownMinutes: Math.max(1, value) }))
                      }}
                    />
                  </label>
                </div>
                <div className="field">
                  <span>允许触发停滞提醒的状态</span>
                  <div className="chips reminder-chips" role="group" aria-label="停滞提醒状态">
                    {OPEN_STATES.map(state => {
                      const active = draft.staleReminderStates.includes(state)
                      return (
                        <button
                          key={state}
                          type="button"
                          className={active ? 'chip chip-active' : 'chip'}
                          aria-pressed={active}
                          disabled={saving}
                          onClick={() => {
                            patchDraft(current => ({
                              ...current,
                              staleReminderStates: toggleReminderState(current.staleReminderStates, state),
                            }))
                          }}
                        >
                          {STATE_LABELS[state]}
                        </button>
                      )
                    })}
                  </div>
                </div>
                <label className="field">
                  <span>任务白名单（逗号分隔；留空表示所有符合状态的任务）</span>
                  <input
                    className="input mono"
                    type="text"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="例如 TASK-0001, TASK-0042"
                    value={staleWhitelistText ?? joinToolNames(draft.staleReminderTaskWhitelist)}
                    disabled={saving}
                    onChange={event => {
                      const raw = event.target.value
                      setStaleWhitelistText(raw)
                      patchDraft(current => ({
                        ...current,
                        staleReminderTaskWhitelist: parseToolNames(raw),
                      }))
                    }}
                  />
                </label>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">第三方插件授权</h2>
                  <p className="group-hint">
                    第三方插件默认不进入角色会话，只有这里列出的工具才会加入。
                    逗号分隔工具名，例如 <span className="mono">web_search, mcp__codeidx__search_code</span>；留空表示该角色不授权任何第三方工具。
                  </p>
                </div>
                <div className="field-grid">
                  {TOOL_ROLE_ROWS.map(row => (
                    <label className="field" key={row.key}>
                      <span>{row.label}授权工具</span>
                      <input
                        className="input mono"
                        type="text"
                        spellCheck={false}
                        autoComplete="off"
                        placeholder="留空表示不授权"
                        aria-label={`${row.label}第三方工具授权`}
                        value={toolText?.[row.key] ?? joinToolNames(draft.extraTools[row.key])}
                        disabled={saving}
                        onChange={event => { updateToolGrant(row.key, event.target.value) }}
                      />
                    </label>
                  ))}
                </div>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">验收规范</h2>
                  <p className="group-hint">全局验收规范会追加到验收会话的系统提示里，与任务书验收标准同时生效。</p>
                </div>
                <textarea
                  className="textarea"
                  rows={9}
                  value={draft.reviewRules}
                  disabled={saving}
                  aria-label="全局验收规范"
                  onChange={event => {
                    const value = event.target.value
                    patchDraft(current => ({ ...current, reviewRules: value }))
                  }}
                />
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">任务书校验</h2>
                  <p className="group-hint">任务书派发前必须通过八股校验；这里是长度与清单的阈值，失败会返回结构化错误并停止。</p>
                </div>
                <div className="field-grid">
                  <label className="field">
                    <span>每节最小字符数</span>
                    <input
                      className="input input-number"
                      type="number"
                      min={0}
                      value={draft.planValidation.minSectionChars}
                      disabled={saving}
                      onChange={event => {
                        const value = parseCount(event.target.value, 0)
                        patchDraft(current => ({
                          ...current,
                          planValidation: { ...current.planValidation, minSectionChars: value },
                        }))
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>约束节最小字符数</span>
                    <input
                      className="input input-number"
                      type="number"
                      min={0}
                      value={draft.planValidation.minConstraintsChars}
                      disabled={saving}
                      onChange={event => {
                        const value = parseCount(event.target.value, 0)
                        patchDraft(current => ({
                          ...current,
                          planValidation: { ...current.planValidation, minConstraintsChars: value },
                        }))
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>验收清单最少条目</span>
                    <input
                      className="input input-number"
                      type="number"
                      min={0}
                      value={draft.planValidation.minChecklistItems}
                      disabled={saving}
                      onChange={event => {
                        const value = parseCount(event.target.value, 0)
                        patchDraft(current => ({
                          ...current,
                          planValidation: { ...current.planValidation, minChecklistItems: value },
                        }))
                      }}
                    />
                  </label>
                </div>
                <label className="field">
                  <span>禁止词（逗号或换行分隔）</span>
                  <textarea
                    className="textarea"
                    rows={3}
                    value={draft.planValidation.forbiddenTerms.join('，')}
                    disabled={saving}
                    onChange={event => {
                      const terms = event.target.value
                        .split(/[,，\s]+/)
                        .map(term => term.trim())
                        .filter(term => term.length > 0)
                      patchDraft(current => ({
                        ...current,
                        planValidation: { ...current.planValidation, forbiddenTerms: terms },
                      }))
                    }}
                  />
                </label>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">状态机（只读）</h2>
                  <p className="group-hint">12 个状态与合法流转由代码定义；本页只展示，不允许编辑或新增边。</p>
                </div>
                <div className="state-grid">
                  {(Object.keys(STATE_LABELS) as (keyof typeof STATE_LABELS)[]).map(state => (
                    <span className="state-cell" key={state}>
                      <span>{STATE_LABELS[state]}</span>
                      <span className="mono muted-text">{state}</span>
                    </span>
                  ))}
                </div>
                <button type="button" className="btn" onClick={props.onOpenMachine}>打开状态机页面</button>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">任务库与数据</h2>
                  <p className="group-hint">主会话的默认根、非 git 目录的自动建库，以及任务库的即时备份；任务书导出与清理策略 Host 尚未提供端点。</p>
                </div>
                <label className="field">
                  <span>默认总工作区</span>
                  <input
                    className="input mono"
                    type="text"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={'D:\\DSH-Files-v2'}
                    value={draft.workspaceRoot}
                    disabled={saving}
                    onChange={event => {
                      const value = event.target.value
                      patchDraft(current => ({ ...current, workspaceRoot: value }))
                    }}
                  />
                  <span>
                    主会话的默认根，任务书的 workdir 优先从这里选；必须是绝对路径。目录暂时不存在也能保存，
                    启动时会回退到工作台数据目录并告警。
                  </span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={draft.autoInitRepo}
                    disabled={saving}
                    onChange={event => {
                      const value = event.target.checked
                      patchDraft(current => ({ ...current, autoInitRepo: value }))
                    }}
                  />
                  <span>自动为非 git 目录建库</span>
                </label>
                <div className="field-grid">
                  <label className="field">
                    <span>建库体积上限（GB）</span>
                    <input
                      className="input input-number"
                      type="number"
                      min={1}
                      step={1}
                      value={bytesToGigabytes(draft.autoInitMaxBytes)}
                      disabled={saving}
                      onChange={event => {
                        const gigabytes = parseCeiling(
                          event.target.value,
                          bytesToGigabytes(draft.autoInitMaxBytes),
                          MAX_AUTO_INIT_GIGABYTES,
                        )
                        patchDraft(current => ({ ...current, autoInitMaxBytes: gigabytes * BYTES_PER_GIGABYTE }))
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>建库文件数上限</span>
                    <input
                      className="input input-number"
                      type="number"
                      min={1}
                      step={1000}
                      value={draft.autoInitMaxFiles}
                      disabled={saving}
                      onChange={event => {
                        const files = parseCeiling(
                          event.target.value,
                          draft.autoInitMaxFiles,
                          Number.MAX_SAFE_INTEGER,
                        )
                        patchDraft(current => ({ ...current, autoInitMaxFiles: files }))
                      }}
                    />
                  </label>
                </div>
                <p className="muted-text">
                  超过体积或文件数上限、存在 Windows 非法文件名、或 git 初始化失败时都不会建库：
                  write_plan 返回结构化错误且任务不落盘，由主会话转告用户。
                </p>
                <button type="button" className="btn" disabled={backingUp} onClick={() => { void runBackup() }}>
                  {backingUp ? '备份中…' : '立即备份'}
                </button>
                <p className="muted-text">
                  把 tasks/、settings.json 与账本快照写入数据目录下带时间戳的 backups 目录；备份期间按钮保持禁用，Host 会拒绝并发备份。
                </p>
                {backupError !== undefined ? <p className="banner banner-error">备份失败：{backupError}</p> : null}
                {backupResult === undefined
                  ? null
                  : (
                    <>
                      <p className="placeholder">
                        <span className="badge tone-success">已备份</span>
                        <span>共 {backupResult.files.length} 个文件，写入</span>
                      </p>
                      <p className="mono path-line" title={backupResult.path}>{backupResult.path}</p>
                    </>
                  )}
                <p className="placeholder">
                  <span className="badge tone-muted">即将支持</span>
                  任务书导出与清理策略将在这里配置。
                </p>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">外观</h2>
                  <p className="group-hint">主题与语言。</p>
                </div>
                <p className="placeholder">
                  <span className="badge tone-muted">即将支持</span>
                  当前固定深色工作台主题；主题切换与语言选择尚未实现。
                </p>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">通知</h2>
                  <p className="group-hint">
                    任务进入待验收、阻塞、升级、已完成时，由 Host 弹出桌面通知；目前仅 Windows 生效，开关随整份设置保存，
                    换机器也沿用这里的选择。
                  </p>
                </div>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={draft.notifications}
                    disabled={saving}
                    onChange={event => {
                      const value = event.target.checked
                      patchDraft(current => ({ ...current, notifications: value }))
                    }}
                  />
                  <span>任务状态变化时弹出桌面通知</span>
                </label>
              </section>

              <section className="group">
                <div className="group-head">
                  <h2 className="group-title">插件管理</h2>
                  <p className="group-hint">
                    插件安装与禁用仍由 DSH 原生界面负责；工作台不重复造一套插件管理页。
                    点下面的按钮，在同源的新窗口里打开 DSH 自带的设置界面，在那里安装、启用或禁用插件，以及配置模型服务商。
                  </p>
                </div>
                <a className="btn primary" href="/manage" target="_blank" rel="noreferrer">打开 DSH 管理界面（插件 / 模型服务商）</a>
                <p className="muted-text">
                  地址是工作台同源的 <span className="mono">/manage</span>：工作台读出本次启动的 DSH token，302 到 DSH 根路径完成登录，所以点开就是 DSH 原生界面。
                  返回 503 表示没读到启动 token，请按提示改用 launch.ps1 启动，或从控制台复制 <span className="mono">dsh web:</span> 那一行的地址。
                </p>
              </section>
            </div>
          )}
      </div>
    </div>
  )
}
