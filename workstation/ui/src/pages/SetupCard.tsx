/**
 * First-run guide shown at the top of the chat page while the Host reports
 * `needsSetup`.
 *
 * It does four mechanical things the design asks for: show whether a provider
 * is configured, let the user pick one model per role, let them set the
 * context budget, and confirm the default workspace root the main session
 * browses projects from. Nothing here is decorative: every check reflects the
 * values the Host actually returned, and "开始工作" only closes the card after
 * the settings were accepted.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { models, saveSettings, settings } from '../api'
import { ModelPicker } from '../components/ModelPicker'
import { describeError, useLoaded } from '../lib'
import type { ModelInfo, ModelSnapshot, WorkstationSettings } from '../types'

/** The three roles the workbench configures independently. */
const ROLE_ROWS: { readonly key: keyof WorkstationSettings['roles']; readonly label: string }[] = [
  { key: 'main', label: '主会话' },
  { key: 'worker', label: '执行会话' },
  { key: 'reviewer', label: '验收会话' },
]

/** Props of {@link SetupCard}. */
export interface SetupCardProps {
  /** Called after the Host accepted the settings; the card must disappear. */
  readonly onDone: () => void
  /** Hides the card for this browser session without saving anything. */
  readonly onLater: () => void
  /** Sends the user to the full settings page for anything beyond this card. */
  readonly onOpenSettings: () => void
}

/**
 * Render the first-run card.
 *
 * @param props - completion and navigation callbacks.
 * @returns the card element.
 */
export function SetupCard(props: SetupCardProps): ReactElement {
  const load = useCallback(async (signal: AbortSignal) => {
    const initial = await settings(signal)
    // A missing model route is reported, not fatal: the user may still set the
    // parts of the document this card edits.
    let modelList: ModelInfo[] = []
    let modelError: string | undefined
    try {
      modelList = (await models(signal)).models
    } catch (cause) {
      modelError = describeError(cause)
    }
    return { initial, modelList, modelError }
  }, [])
  const loaded = useLoaded(load)

  const [draft, setDraft] = useState<WorkstationSettings | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (loaded.data !== undefined) setDraft(loaded.data.initial)
  }, [loaded.data])

  const modelList = loaded.data?.modelList ?? []
  const hasProvider = modelList.length > 0
  const rolesConfigured = draft !== undefined
    && ROLE_ROWS.every(row => draft.roles[row.key].model.model !== '')
  const budgets: { row: string; value: number | undefined }[] = draft === undefined
    ? []
    : ROLE_ROWS.map(row => ({ row: row.label, value: draft.roles[row.key].model.contextBudget }))
  const hasBudget = budgets.some(entry => (entry.value ?? 0) > 0)

  /** Replace one role's model snapshot without touching the other roles. */
  const updateRole = (key: keyof WorkstationSettings['roles'], patch: Partial<ModelSnapshot>): void => {
    setDraft(current => {
      if (current === undefined) return current
      return {
        ...current,
        roles: {
          ...current.roles,
          [key]: { model: { ...current.roles[key].model, ...patch } },
        },
      }
    })
  }

  /** Persist the card's document; only a stored result closes the card. */
  const start = async (): Promise<void> => {
    if (draft === undefined || saving) return
    setSaving(true)
    setSaveError(undefined)
    try {
      await saveSettings(draft)
      props.onDone()
    } catch (cause) {
      setSaveError(describeError(cause))
    } finally {
      setSaving(false)
    }
  }

  if (loaded.loading && draft === undefined) {
    return <div className="setup-card"><p className="setup-sub">正在读取工作台配置…</p></div>
  }

  if (loaded.error !== undefined || draft === undefined) {
    return (
      <div className="setup-card">
        <div className="setup-head">
          <div>
            <h2 className="setup-title">首次启动需要确认配置</h2>
            <p className="setup-sub">读取设置失败：{loaded.error ?? 'Host 没有返回设置'}</p>
          </div>
        </div>
        <div className="setup-foot">
          <button type="button" className="btn" onClick={loaded.reload}>重试</button>
          <button type="button" className="btn primary" onClick={props.onOpenSettings}>打开设置页</button>
          <button type="button" className="btn ghost" onClick={props.onLater}>稍后</button>
        </div>
      </div>
    )
  }

  return (
    <section className="setup-card" aria-label="首次启动引导">
      <div className="setup-head">
        <div>
          <h2 className="setup-title">欢迎使用 DSH 超级 Agent 工作台</h2>
          <p className="setup-sub">先确认模型、预算与默认总工作区，之后所有任务都由主会话派发、执行会话干活、验收会话把关。</p>
        </div>
      </div>

      <ul className="check-list">
        <li className={hasProvider ? 'check-item check-ok' : 'check-item check-bad'}>
          <span className="check-mark" aria-hidden="true">{hasProvider ? '✓' : '!'}</span>
          <span>
            {hasProvider
              ? `已发现 ${modelList.length} 个可用模型`
              : '未发现可用模型：请先在 DSH 原生界面添加服务商'}
          </span>
          {hasProvider ? null : (
            <a className="link-inline" href="/manage" target="_blank" rel="noreferrer">打开 DSH 管理界面</a>
          )}
        </li>
        <li className={rolesConfigured ? 'check-item check-ok' : 'check-item check-bad'}>
          <span className="check-mark" aria-hidden="true">{rolesConfigured ? '✓' : '!'}</span>
          <span>{rolesConfigured ? '三个角色的默认模型已选择' : '三个角色还需要各选一个默认模型'}</span>
        </li>
        <li className={hasBudget ? 'check-item check-ok' : 'check-item check-pending'}>
          <span className="check-mark" aria-hidden="true">{hasBudget ? '✓' : '·'}</span>
          <span>{hasBudget ? '已设置上下文预算' : '上下文预算可选：留空表示沿用模型默认窗口'}</span>
        </li>
      </ul>

      {loaded.data?.modelError !== undefined
        ? <p className="setup-sub">读取模型列表失败：{loaded.data.modelError}</p>
        : null}

      <div className="role-grid">
        {ROLE_ROWS.map(row => (
          <div className="role-line" key={row.key}>
            <span className="role-name">{row.label}</span>
            <ModelPicker
              value={draft.roles[row.key].model}
              models={modelList}
              disabled={saving}
              dense
              onChange={patch => { updateRole(row.key, patch) }}
            />
            <label className="budget-field">
              <span className="picker-label">预算</span>
              <input
                className="input input-number"
                type="number"
                min={0}
                step={1000}
                placeholder="tokens"
                aria-label={`${row.label}上下文预算`}
                value={draft.roles[row.key].model.contextBudget ?? ''}
                disabled={saving}
                onChange={event => {
                  const raw = event.target.value.trim()
                  const parsed = Number.parseInt(raw, 10)
                  updateRole(row.key, {
                    contextBudget: raw === '' || !Number.isFinite(parsed) || parsed <= 0 ? undefined : parsed,
                  })
                }}
              />
            </label>
          </div>
        ))}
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
            setDraft(current => (current === undefined ? current : { ...current, workspaceRoot: value }))
          }}
        />
        <span>主会话的默认根，任务书的 workdir 优先从这里选；必须是绝对路径，相对路径会被 Host 拒绝。</span>
      </label>

      {saveError !== undefined ? <p className="banner banner-error">保存失败：{saveError}</p> : null}
      <div className="setup-foot">
        <span className="setup-hint">保存后会进入主聊天；随时可在设置页修改。</span>
        <button type="button" className="btn ghost" onClick={props.onLater}>稍后</button>
        <button type="button" className="btn" onClick={props.onOpenSettings}>打开设置页</button>
        <button type="button" className="btn primary" disabled={saving} onClick={() => { void start() }}>
          {saving ? '保存中…' : '开始工作'}
        </button>
      </div>
    </section>
  )
}
