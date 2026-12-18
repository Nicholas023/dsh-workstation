/**
 * Workbench settings. The same form is registered twice: as one page of the
 * shell's Settings dialog (`settings.section`, id `workbench`) and as the
 * `workbench.settings` main panel the sidebar's Settings row opens, so both
 * surfaces read and write one document. Values are drafted locally and saved
 * with one `PUT /workstation/api/settings`; DSH's own model configuration
 * stays in DSH settings and this page only names the routes to use.
 *
 * @module dsh-workstation/client/settings
 */
import { useCallback, useState } from 'react'
import type { ReactElement } from 'react'
import type { ModelSnapshot, WorkstationSettings } from '../shared/types.ts'
import { fetchBoard, fetchSettings, saveSettings, useLoaded, usePolled } from './data.ts'

/** Business face supplied by the settings registrations. */
export interface SettingsInjected {
  /** Open the task board panel. */
  readonly openBoard: () => void
  /** Open the state machine panel. */
  readonly openMachine: () => void
  /**
   * Open the Plugins main panel.
   * @returns false when this profile has no Plugins panel registered.
   */
  readonly openPlugins: () => boolean
}

/** Owner share of the settings section page. */
export interface SettingsSectionProps extends SettingsInjected {
  /** Close the shell's settings dialog. */
  readonly close: () => void
}

/** Owner share of the settings main panel. */
export type SettingsPageProps = SettingsInjected

/** Role keys of the three managed sessions. */
const ROLES: ReadonlyArray<{ readonly key: 'main' | 'worker' | 'reviewer'; readonly label: string; readonly hint: string }> = [
  { key: 'main', label: '主会话', hint: '与用户对话、派发任务、做决策' },
  { key: 'worker', label: '执行会话', hint: '在任务 worktree 内实现任务书' },
  { key: 'reviewer', label: '验收会话', hint: '只读审查 diff 并给出证据' },
]

/** Read a non-negative integer from an input; an empty value falls back. */
function readCount(value: string, fallback: number): number {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** Copy one role's model snapshot with a patch applied. */
function patchModel(model: ModelSnapshot, patch: Partial<ModelSnapshot>): ModelSnapshot {
  return { ...model, ...patch }
}

/**
 * Render a settings surface.
 * @param props - injected navigation; `close` is present on the dialog section.
 * @returns the settings element.
 */
export function WorkbenchSettings(props: SettingsSectionProps | SettingsPageProps): ReactElement {
  const load = useCallback((signal: AbortSignal) => fetchSettings(signal), [])
  const loaded = useLoaded(load)
  return (
    <div className="wb-page">
      <header className="wb-head">
        <div className="wb-head-row">
          <div>
            <h1 className="wb-title">工作台设置</h1>
            <p className="wb-sub">模型与预算、验收规范、任务书校验、任务库与插件入口</p>
          </div>
          {'close' in props && <button type="button" className="wb-button" onClick={props.close}>完成</button>}
        </div>
      </header>
      <div className="wb-settings">
        {loaded.error !== undefined && <p className="wb-error" style={{ margin: '0 0 10px' }}>{loaded.error}</p>}
        {loaded.data === undefined
          ? <p className="wb-empty">{loaded.loading ? '正在读取设置…' : '设置不可用'}</p>
            : <SettingsForm initial={loaded.data} injected={props} />}
      </div>
    </div>
  )
}

/** Owner share of the editable form. */
interface SettingsFormProps {
  readonly initial: WorkstationSettings
  readonly injected: SettingsInjected
}

/**
 * Editable settings document; eight groups, one save bar.
 * @param props - the persisted document and the injected navigation.
 * @returns the form element.
 */
function SettingsForm(props: SettingsFormProps): ReactElement {
  const [draft, setDraft] = useState<WorkstationSettings>(props.initial)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>(undefined)
  const [pluginNote, setPluginNote] = useState<string | undefined>(undefined)
  const board = usePolled(useCallback((signal: AbortSignal) => fetchBoard(null, signal), []))
  const edit = (next: WorkstationSettings): void => {
    setDraft(next)
    setDirty(true)
    setSaved(false)
  }

  const save = (): void => {
    setSaving(true)
    setSaveError(undefined)
    void saveSettings(draft)
      .then((persisted) => {
        setDraft(persisted)
        setDirty(false)
        setSaved(true)
      })
      .catch((cause: unknown) => { setSaveError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { setSaving(false) })
  }

  return (
    <div className="wb-settings-list">
      <section className="wb-group">
        <div className="wb-group-head">
          <h2 className="wb-group-title">模型与服务商</h2>
          <p className="wb-group-hint">服务商与模型来自 DSH 的模型配置；这里只记录三个角色默认使用的路由与预算。</p>
        </div>
        {ROLES.map(role => (
          <div key={role.key} className="wb-role">
            <span className="wb-role-name" title={role.hint}>{role.label}</span>
            <label className="wb-field">
              <span>服务商</span>
              <input
                className="wb-input"
                value={draft.roles[role.key].model.provider}
                placeholder="如 deepseek"
                onChange={(event) => {
                  edit({
                    ...draft,
                    roles: {
                      ...draft.roles,
                      [role.key]: { model: patchModel(draft.roles[role.key].model, { provider: event.target.value }) },
                    },
                  })
                }}
              />
            </label>
            <label className="wb-field">
              <span>模型</span>
              <input
                className="wb-input"
                value={draft.roles[role.key].model.model}
                placeholder="如 deepseek-chat"
                onChange={(event) => {
                  edit({
                    ...draft,
                    roles: {
                      ...draft.roles,
                      [role.key]: { model: patchModel(draft.roles[role.key].model, { model: event.target.value }) },
                    },
                  })
                }}
              />
            </label>
            <label className="wb-field">
              <span>思考深度</span>
              <input
                className="wb-input"
                value={draft.roles[role.key].model.reasoningEffort ?? ''}
                placeholder="可选"
                onChange={(event) => {
                  const value = event.target.value
                  edit({
                    ...draft,
                    roles: {
                      ...draft.roles,
                      [role.key]: {
                        model: patchModel(draft.roles[role.key].model, value === '' ? { reasoningEffort: undefined } : { reasoningEffort: value }),
                      },
                    },
                  })
                }}
              />
            </label>
            <label className="wb-field">
              <span>上下文预算（token）</span>
              <input
                className="wb-input"
                inputMode="numeric"
                value={draft.roles[role.key].model.contextBudget === undefined ? '' : String(draft.roles[role.key].model.contextBudget)}
                placeholder="如 128000"
                onChange={(event) => {
                  const value = event.target.value.trim() === '' ? undefined : readCount(event.target.value, 0)
                  edit({
                    ...draft,
                    roles: {
                      ...draft.roles,
                      [role.key]: { model: patchModel(draft.roles[role.key].model, { contextBudget: value }) },
                    },
                  })
                }}
              />
            </label>
          </div>
        ))}
      </section>

      <section className="wb-group">
        <div className="wb-group-head">
          <h2 className="wb-group-title">会话默认</h2>
          <p className="wb-group-hint">主会话的被动提醒节奏与任务停滞判定；执行/验收会话沿用上方的角色预算。</p>
        </div>
        <div className="wb-grid">
          <label className="wb-field">
            <span>账本被动提醒间隔（分钟）</span>
            <input
              className="wb-input"
              inputMode="numeric"
              value={String(draft.ledgerReminderMinutes)}
              onChange={(event) => {
                edit({ ...draft, ledgerReminderMinutes: readCount(event.target.value, draft.ledgerReminderMinutes) })
              }}
            />
          </label>
          <label className="wb-field">
            <span>任务停滞判定（分钟）</span>
            <input
              className="wb-input"
              inputMode="numeric"
              value={String(draft.staleTaskMinutes)}
              onChange={(event) => {
                edit({ ...draft, staleTaskMinutes: readCount(event.target.value, draft.staleTaskMinutes) })
              }}
            />
          </label>
        </div>
      </section>

      <section className="wb-group">
        <div className="wb-group-head">
          <h2 className="wb-group-title">验收规范</h2>
          <p className="wb-group-hint">追加到验收会话系统提示的全局规则；与任务书验收标准同时生效。</p>
        </div>
        <textarea
          className="wb-textarea"
          value={draft.reviewRules}
          onChange={(event) => { edit({ ...draft, reviewRules: event.target.value }) }}
        />
      </section>

      <section className="wb-group">
        <div className="wb-group-head">
          <h2 className="wb-group-title">任务书校验</h2>
          <p className="wb-group-hint">派发前的八股校验阈值；不满足即拒绝派发并返回结构化错误。</p>
        </div>
        <div className="wb-grid">
          <label className="wb-field">
            <span>章节最少字数</span>
            <input
              className="wb-input"
              inputMode="numeric"
              value={String(draft.planValidation.minSectionChars)}
              onChange={(event) => {
                edit({ ...draft, planValidation: { ...draft.planValidation, minSectionChars: readCount(event.target.value, draft.planValidation.minSectionChars) } })
              }}
            />
          </label>
          <label className="wb-field">
            <span>约束最少字数</span>
            <input
              className="wb-input"
              inputMode="numeric"
              value={String(draft.planValidation.minConstraintsChars)}
              onChange={(event) => {
                edit({ ...draft, planValidation: { ...draft.planValidation, minConstraintsChars: readCount(event.target.value, draft.planValidation.minConstraintsChars) } })
              }}
            />
          </label>
          <label className="wb-field">
            <span>验收清单最少条数</span>
            <input
              className="wb-input"
              inputMode="numeric"
              value={String(draft.planValidation.minChecklistItems)}
              onChange={(event) => {
                edit({ ...draft, planValidation: { ...draft.planValidation, minChecklistItems: readCount(event.target.value, draft.planValidation.minChecklistItems) } })
              }}
            />
          </label>
          <label className="wb-field">
            <span>禁用词（逗号分隔）</span>
            <input
              className="wb-input"
              value={draft.planValidation.forbiddenTerms.join(', ')}
              placeholder="如 大概, 应该"
              onChange={(event) => {
                const terms = event.target.value.split(/[,，]/u).map(term => term.trim()).filter(Boolean)
                edit({ ...draft, planValidation: { ...draft.planValidation, forbiddenTerms: terms } })
              }}
            />
          </label>
        </div>
      </section>

      <section className="wb-group">
        <div className="wb-group-head">
          <h2 className="wb-group-title">状态机</h2>
          <p className="wb-group-hint">状态与流转由代码定义，不在这里编辑；打开状态机查看只读视图。</p>
        </div>
        <div className="wb-savebar">
          <button type="button" className="wb-button" onClick={props.injected.openMachine}>打开状态机</button>
        </div>
      </section>

      <section className="wb-group">
        <div className="wb-group-head">
          <h2 className="wb-group-title">任务库</h2>
          <p className="wb-group-hint">账本、任务书与 worktree 由 Host 写在工作台数据目录；导出/备份尚未接入。</p>
        </div>
        <p className="wb-note">当前记录：{board.data?.total ?? 0} 个任务{board.error === undefined ? '' : `（读取失败：${board.error}）`}</p>
        <div className="wb-savebar">
          <button type="button" className="wb-button" onClick={props.injected.openBoard}>打开任务看板</button>
        </div>
      </section>

      <section className="wb-group">
        <div className="wb-group-head">
          <h2 className="wb-group-title">外观</h2>
          <p className="wb-group-hint">工作台沿用 DSH 的主题与字号设置，不单独维护第二套外观。</p>
        </div>
        <p className="wb-note">在 DSH 设置的外观页切换浅色/深色主题与字号，工作台会同步跟随。</p>
      </section>

      <section className="wb-group">
        <div className="wb-group-head">
          <h2 className="wb-group-title">插件管理入口</h2>
          <p className="wb-group-hint">安装、启用、停用 bundle 仍由 DSH 插件管理页负责。</p>
        </div>
        <div className="wb-savebar">
          <button
            type="button"
            className="wb-button"
            onClick={() => {
              const opened = props.injected.openPlugins()
              setPluginNote(opened ? undefined : '当前 profile 没有安装插件管理面板。')
            }}
          >打开插件管理</button>
          {pluginNote !== undefined && <span className="wb-note">{pluginNote}</span>}
        </div>
      </section>

      <div className="wb-savebar">
        <button type="button" className="wb-button primary" disabled={saving || !dirty} onClick={save}>
          {saving ? '保存中…' : '保存设置'}
        </button>
        <button type="button" className="wb-button" disabled={saving} onClick={() => { setDraft(props.initial); setDirty(false); setSaved(false) }}>放弃修改</button>
        {saved && !dirty && <span className="wb-note">已保存</span>}
        {saveError !== undefined && <span className="wb-note" style={{ color: 'var(--dsw-alias-state-error-primary)' }}>{saveError}</span>}
        <span className="wb-note" style={{ marginLeft: 'auto' }}>数据目录由 Host 配置项 dataDir 决定</span>
      </div>
    </div>
  )
}
