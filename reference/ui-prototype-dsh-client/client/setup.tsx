/**
 * Chat-page decorations of the workbench: the first-run guide card (shown only
 * while the Host reports `needsSetup` and the conversation is the active page)
 * and the conversation header's reset-context button. Neither blocks chat: the
 * guide is dismissible and the button only forwards the Host's `/compact`
 * command to the bound session.
 *
 * @module dsh-workstation/client/setup
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import type { UsePanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ModelSnapshot, WorkstationSettings } from '../shared/types.ts'
import { fetchHealth, fetchSettings, saveSettings, useLoaded, usePolled } from './data.ts'

/** Business face supplied by the guide registration. */
export interface SetupInjected {
  /** Open the workbench settings panel. */
  readonly openSettings: () => void
}

/** Props of the guide card: the active panel hook and the injected navigation. */
export interface SetupCardProps extends SetupInjected {
  readonly usePanelInfo: UsePanelInfo
}

/** One role row of the guide form. */
interface RoleDraft {
  readonly provider: string
  readonly model: string
  readonly contextBudget: string
}

/** Role keys of the three managed sessions, in display order. */
const ROLE_ROWS: ReadonlyArray<{ readonly key: 'main' | 'worker' | 'reviewer'; readonly label: string }> = [
  { key: 'main', label: '主会话' },
  { key: 'worker', label: '执行' },
  { key: 'reviewer', label: '验收' },
]

/** Empty role draft from a stored model snapshot. */
function roleDraftOf(model: ModelSnapshot): RoleDraft {
  return {
    provider: model.provider,
    model: model.model,
    contextBudget: model.contextBudget === undefined ? '' : String(model.contextBudget),
  }
}

/**
 * Render the first-run guide.
 * @param props - active-panel hook and the injected settings navigation.
 * @returns the guide element, or null while setup is complete, dismissed, or
 * the user is on another page.
 */
export function SetupCard(props: SetupCardProps): ReactElement | null {
  const health = usePolled(useCallback((signal: AbortSignal) => fetchHealth(signal), []))
  const activePanel = props.usePanelInfo(info => info.activePanelId)
  const settings = useLoaded(useCallback((signal: AbortSignal) => fetchSettings(signal), []))
  const [dismissed, setDismissed] = useState(false)
  if (dismissed || activePanel !== null || health.data?.needsSetup !== true) return null
  return (
    <aside className="wb-setup" aria-label="首次启动引导">
      <div className="wb-setup-head">
        <div>
          <h2 className="wb-setup-title">开始之前：配置三个角色</h2>
          <p className="wb-setup-hint">检查模型配置，然后为三个角色选择默认模型与上下文预算。不完成也可以继续聊天。</p>
        </div>
        <button type="button" className="wb-button wb-close" onClick={() => { setDismissed(true) }}>稍后</button>
      </div>
      {settings.data === undefined
        ? <p className="wb-setup-hint">{settings.error ?? '正在读取工作台设置…'}</p>
        : <SetupForm initial={settings.data} openSettings={props.openSettings} />}
      <div className="wb-setup-actions">
        <button type="button" className="wb-button" onClick={props.openSettings}>工作台设置</button>
      </div>
    </aside>
  )
}

/** Owner share of the guide form. */
interface SetupFormProps {
  readonly initial: WorkstationSettings
  readonly openSettings: () => void
}

/**
 * Three-role model and budget editor used by the guide.
 * @param props - the persisted settings document and the settings navigation.
 * @returns the form element.
 */
function SetupForm(props: SetupFormProps): ReactElement {
  const [draft, setDraft] = useState<Record<'main' | 'worker' | 'reviewer', RoleDraft>>({
    main: roleDraftOf(props.initial.roles.main.model),
    worker: roleDraftOf(props.initial.roles.worker.model),
    reviewer: roleDraftOf(props.initial.roles.reviewer.model),
  })
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | undefined>(undefined)
  const [failed, setFailed] = useState<string | undefined>(undefined)

  const save = (): void => {
    setSaving(true)
    setFailed(undefined)
    setMessage(undefined)
    void saveSettings({
      ...props.initial,
      roles: {
        main: { model: mergeRole(props.initial.roles.main.model, draft.main) },
        worker: { model: mergeRole(props.initial.roles.worker.model, draft.worker) },
        reviewer: { model: mergeRole(props.initial.roles.reviewer.model, draft.reviewer) },
      },
    })
      .then(() => { setMessage('已保存') })
      .catch((cause: unknown) => { setFailed(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { setSaving(false) })
  }

  return (
    <>
      <div className="wb-setup-role" aria-hidden="true">
        <span className="wb-field"><span>角色</span></span>
        <span className="wb-field"><span>服务商</span></span>
        <span className="wb-field"><span>模型</span></span>
        <span className="wb-field"><span>预算</span></span>
      </div>
      {ROLE_ROWS.map(role => (
        <div key={role.key} className="wb-setup-role">
          <span style={{ fontWeight: 600 }}>{role.label}</span>
          <input
            className="wb-input"
            aria-label={`${role.label}服务商`}
            value={draft[role.key].provider}
            placeholder="服务商"
            onChange={(event) => { setDraft(previous => ({ ...previous, [role.key]: { ...previous[role.key], provider: event.target.value } })) }}
          />
          <input
            className="wb-input"
            aria-label={`${role.label}模型`}
            value={draft[role.key].model}
            placeholder="模型"
            onChange={(event) => { setDraft(previous => ({ ...previous, [role.key]: { ...previous[role.key], model: event.target.value } })) }}
          />
          <input
            className="wb-input"
            aria-label={`${role.label}上下文预算`}
            inputMode="numeric"
            value={draft[role.key].contextBudget}
            placeholder="预算"
            onChange={(event) => { setDraft(previous => ({ ...previous, [role.key]: { ...previous[role.key], contextBudget: event.target.value } })) }}
          />
        </div>
      ))}
      <p className="wb-setup-hint">
        {ROLE_ROWS.map(role => `${role.label}${draft[role.key].provider.trim() === '' || draft[role.key].model.trim() === '' ? '未配置' : '已配置'}`).join(' · ')}
      </p>
      <div className="wb-setup-actions">
        <button type="button" className="wb-button primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button>
        {message !== undefined && <span className="wb-setup-hint">{message}</span>}
        {failed !== undefined && <span className="wb-setup-hint" style={{ color: 'var(--dsw-alias-state-error-primary)' }}>{failed}</span>}
      </div>
    </>
  )
}

/** Merge one role draft back into a stored model snapshot. */
function mergeRole(model: ModelSnapshot, draft: RoleDraft): ModelSnapshot {
  const budget = draft.contextBudget.trim()
  return {
    provider: draft.provider.trim(),
    model: draft.model.trim(),
    ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
    ...(budget === '' ? {} : { contextBudget: Number.parseInt(budget, 10) }),
  }
}

/** Outcome of one reset-context request, as the header button reports it. */
export interface ResetOutcome {
  readonly ok: boolean
  readonly message?: string
}

/** Business face supplied by the header-utilities registration. */
export interface ResetInjected {
  /** Request `/compact` on the bound session. */
  readonly compact: () => Promise<ResetOutcome>
}

/**
 * Render the conversation header's reset-context button.
 * @param props - the injected `/compact` request.
 * @returns the button element.
 */
export function ChatResetButton(props: ResetInjected): ReactElement {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ResetOutcome | undefined>(undefined)
  useEffect(() => {
    if (result === undefined) return
    const timer = window.setTimeout(() => { setResult(undefined) }, 3000)
    return () => { window.clearTimeout(timer) }
  }, [result])
  const label = busy ? '重置中…' : result === undefined ? '重置上下文' : result.ok ? '已重置' : '重置失败'
  return (
    <button
      type="button"
      className="wb-button wb-reset"
      disabled={busy}
      title={result?.message ?? '压缩当前会话上下文（/compact）'}
      onClick={() => {
        setBusy(true)
        void props.compact()
          .then(outcome => { setResult(outcome) })
          .catch((cause: unknown) => { setResult({ ok: false, message: cause instanceof Error ? cause.message : String(cause) }) })
          .finally(() => { setBusy(false) })
      }}
    >{label}</button>
  )
}
