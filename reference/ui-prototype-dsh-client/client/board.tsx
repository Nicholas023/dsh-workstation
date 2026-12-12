/**
 * Task board page (`main` key `workbench.board`). Eight columns aggregate the
 * twelve ledger states; the header filters and the detail drawer read the same
 * HTTP API. The page polls the Host every {@link POLL_INTERVAL_MS} and never
 * writes a state itself — every mutation is one of the Host's lifecycle
 * actions, so the ledger stays the only authority on a task's state.
 *
 * @module dsh-workstation/client/board
 */
import { useCallback, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { BOARD_COLUMNS, OPEN_STATES, canTransition } from '../shared/types.ts'
import type { TaskRecord, TaskState } from '../shared/types.ts'
import {
  STATE_LABELS, POLL_INTERVAL_MS, basenamePath, collectArtifacts, fetchBoard, fetchTaskDetail, formatClock, formatRelative,
  sendBoardAction, useLoaded, usePolled,
} from './data.ts'
import type { BoardAction, TaskDetail } from './data.ts'

/** Business face supplied by the registration. */
export interface BoardInjected {
  /**
   * Take the state filter another page requested (the state machine's node
   * click) and clear it, so a later visit starts from the default filter.
   * @returns the requested states, or null when no jump is pending.
   */
  readonly takeRequestedStates: () => readonly TaskState[] | null
}

/** Filter dropdown options; the default shows the unfinished states. */
const FILTER_OPTIONS: ReadonlyArray<{ readonly value: string; readonly label: string; readonly states: readonly TaskState[] | null }> = [
  { value: 'open', label: '未结任务', states: OPEN_STATES },
  { value: 'all', label: '全部任务', states: null },
  ...BOARD_COLUMNS.map(column => ({ value: column.key, label: column.label, states: column.states })),
]

/** The column a task state belongs to, for the card's badge. */
function columnLabelOf(state: TaskState): string {
  return BOARD_COLUMNS.find(column => column.states.includes(state))?.label ?? state
}

/** Whether every search word occurs in the task's id, title, or work directory. */
function matchesSearch(task: TaskRecord, words: readonly string[]): boolean {
  if (words.length === 0) return true
  const haystack = `${task.id} ${task.title} ${task.workdir}`.toLowerCase()
  return words.every(word => haystack.includes(word))
}

/**
 * Render the task board.
 * @param props - injected filter hand-off from the state machine page.
 * @returns the board page element.
 */
export function BoardPage(props: BoardInjected): ReactElement {
  const [states, setStates] = useState<readonly TaskState[] | null>(() => props.takeRequestedStates() ?? OPEN_STATES)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const load = useCallback((signal: AbortSignal) => fetchBoard(states, signal), [states])
  const page = usePolled(load)
  const words = useMemo(() => search.trim().toLowerCase().split(/\s+/u).filter(Boolean), [search])
  const items = page.data?.items ?? []
  const visible = useMemo(() => items.filter(task => matchesSearch(task, words)), [items, words])
  const counts = useMemo(() => {
    const byState = new Map<TaskState, number>()
    for (const task of visible) {
      byState.set(task.state, (byState.get(task.state) ?? 0) + 1)
    }
    return { running: byState.get('running') ?? 0, blocked: (byState.get('blocked') ?? 0) + (byState.get('escalated') ?? 0), review: (byState.get('submitted') ?? 0) + (byState.get('reviewing') ?? 0) }
  }, [visible])

  const activeFilter = FILTER_OPTIONS.find(option => sameStates(option.states, states))?.value ?? 'custom'

  return (
    <div className="wb-page">
      <header className="wb-head">
        <div className="wb-head-row">
          <div>
            <h1 className="wb-title">任务看板</h1>
            <p className="wb-sub">每 {POLL_INTERVAL_MS / 1000} 秒自动刷新 · 共 {page.data?.total ?? 0} 条记录</p>
          </div>
          <div className="wb-kpis">
            <div className="wb-kpi"><span className="wb-kpi-value">{visible.length}</span><span className="wb-kpi-label">当前视图</span></div>
            <div className="wb-kpi"><span className="wb-kpi-value">{counts.running}</span><span className="wb-kpi-label">执行中</span></div>
            <div className="wb-kpi"><span className="wb-kpi-value">{counts.review}</span><span className="wb-kpi-label">待验收</span></div>
            <div className="wb-kpi"><span className="wb-kpi-value">{counts.blocked}</span><span className="wb-kpi-label">阻塞/需决策</span></div>
          </div>
        </div>
        <div className="wb-toolbar">
          <input
            className="wb-input"
            type="search"
            value={search}
            placeholder="搜索任务号、标题或工作目录"
            aria-label="搜索任务"
            style={{ width: 260 }}
            onChange={(event) => { setSearch(event.target.value) }}
          />
          <select
            className="wb-select"
            value={activeFilter}
            aria-label="状态筛选"
            onChange={(event) => {
              const option = FILTER_OPTIONS.find(candidate => candidate.value === event.target.value)
              setStates(option?.states ?? OPEN_STATES)
            }}
          >
            {activeFilter === 'custom' && <option value="custom">自定义筛选</option>}
            {FILTER_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <button type="button" className="wb-button" onClick={page.refresh}>刷新</button>
          {page.error !== undefined && <span className="wb-sub">刷新失败：{page.error}</span>}
        </div>
      </header>
      {page.loading && page.data === undefined
        ? <p className="wb-empty">正在读取任务库…</p>
        : (
          <div className="wb-board">
            {BOARD_COLUMNS.map(column => {
              const columnItems = visible.filter(task => column.states.includes(task.state))
              return (
                <section key={column.key} className="wb-column" aria-label={column.label}>
                  <div className="wb-column-head">
                    <span className="wb-column-title">{column.label}</span>
                    <span className="wb-column-count">{columnItems.length}</span>
                  </div>
                  <div className="wb-cards">
                    {columnItems.length === 0 && <p className="wb-muted" style={{ padding: '8px 4px' }}>暂无任务</p>}
                    {columnItems.map(task => (
                      <button
                        key={task.id}
                        type="button"
                        className={`wb-card${task.id === selected ? ' selected' : ''}`}
                        onClick={() => { setSelected(task.id) }}
                      >
                        <span className="wb-card-id">{task.id}</span>
                        <span className="wb-card-title">{task.title}</span>
                        <span className="wb-card-meta">
                          <span className={`wb-chip state-${column.key}`}>{STATE_LABELS[task.state]}</span>
                          <span className="wb-card-path" title={task.workdir}>{basenamePath(task.workdir)}</span>
                        </span>
                        <span className="wb-card-meta">
                          <span>验收第 {task.reviewRound} 轮</span>
                          <span>· 最近活动 {formatRelative(task.lastActivityAt)}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )
            })}
          </div>
        )}
      {selected !== undefined && (
        <TaskDrawer
          id={selected}
          onClose={() => { setSelected(undefined) }}
          onChanged={page.refresh}
        />
      )}
    </div>
  )
}

/** Whether two state filters select the same states. */
function sameStates(left: readonly TaskState[] | null, right: readonly TaskState[] | null): boolean {
  if (left === null || right === null) return left === right
  if (left.length !== right.length) return false
  return left.every(state => right.includes(state))
}

/** Owner share of the drawer. */
interface TaskDrawerProps {
  readonly id: string
  readonly onClose: () => void
  /** Called after a successful action so the board reloads. */
  readonly onChanged: () => void
}

/**
 * Task detail drawer: plan path, latest report, review records, artifacts, and
 * the lifecycle actions the Host accepts.
 * @param props - task id, close handler, and the board's refresh hook.
 * @returns the drawer element.
 */
function TaskDrawer(props: TaskDrawerProps): ReactElement {
  const load = useCallback((signal: AbortSignal) => fetchTaskDetail(props.id, signal), [props.id])
  const detail = useLoaded(load)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const task = detail.data?.task

  const runAction = (action: BoardAction): void => {
    setBusy(true)
    setActionError(undefined)
    setNotice(undefined)
    void sendBoardAction(props.id, action)
      .then(() => {
        setNotice(`已提交动作：${ACTION_LABELS[action]}`)
        detail.reload()
        props.onChanged()
      })
      .catch((cause: unknown) => { setActionError(cause instanceof Error ? cause.message : String(cause)) })
      .finally(() => { setBusy(false) })
  }

  return (
    <>
      <button type="button" className="wb-drawer-scrim" aria-label="关闭任务详情" onClick={props.onClose} />
      <aside className="wb-drawer" role="dialog" aria-modal="true" aria-label={`任务详情 ${props.id}`}>
        <div className="wb-drawer-head">
          <div>
            <h2 className="wb-drawer-title">{task?.title ?? props.id}</h2>
            <p className="wb-sub">{props.id}{task === undefined ? '' : ` · 验收第 ${task.reviewRound} 轮`}</p>
          </div>
          <button type="button" className="wb-button wb-close" onClick={props.onClose}>关闭</button>
        </div>
        <div className="wb-drawer-body">
          {detail.error !== undefined && <p className="wb-error" style={{ margin: 0 }}>{detail.error}</p>}
          {actionError !== undefined && <p className="wb-error" style={{ margin: 0 }}>{actionError}</p>}
          {notice !== undefined && <p className="wb-note">{notice}</p>}
          {task === undefined
            ? <p className="wb-muted">正在读取任务详情…</p>
            : (
              <>
                <section className="wb-section">
                  <h3 className="wb-section-title">任务书与工作目录</h3>
                  <dl className="wb-kv">
                    <dt>状态</dt><dd>{STATE_LABELS[task.state]}（{columnLabelOf(task.state)}）</dd>
                    <dt>任务书</dt><dd>{task.planPath}</dd>
                    <dt>工作目录</dt><dd>{task.workdir}</dd>
                    <dt>仓库根</dt><dd>{task.repoRoot}</dd>
                    <dt>分支</dt><dd>{task.branch ?? '—'}</dd>
                    <dt>模型</dt><dd>{task.model.provider === '' ? '未配置' : `${task.model.provider} / ${task.model.model}`}</dd>
                    <dt>创建</dt><dd>{formatClock(task.createdAt)}</dd>
                    <dt>最近活动</dt><dd>{formatClock(task.lastActivityAt)}（{formatRelative(task.lastActivityAt)}）</dd>
                  </dl>
                </section>
                <LatestReport detail={detail.data} />
                <Reviews detail={detail.data} />
                <section className="wb-section">
                  <h3 className="wb-section-title">产物</h3>
                  {detail.data === undefined || collectArtifacts(detail.data).length === 0
                    ? <p className="wb-muted">暂无产记录</p>
                    : <ul className="wb-list">{collectArtifacts(detail.data).map(path => <li key={path} className="wb-list-item"><span>{path}</span></li>)}</ul>}
                </section>
                <section className="wb-section">
                  <h3 className="wb-section-title">状态流转</h3>
                  {detail.data === undefined || detail.data.events.length === 0
                    ? <p className="wb-muted">暂无审计记录</p>
                    : (
                      <ul className="wb-list">
                        {detail.data.events.slice(-8).reverse().map(event => (
                          <li key={event.id} className="wb-list-item">
                            <span className="wb-list-meta">{formatClock(event.at)} · {event.action}</span>
                            <span>{event.from === null ? '—' : STATE_LABELS[event.from]} → {STATE_LABELS[event.to]}</span>
                            {event.detail !== undefined && <span className="wb-muted">{event.detail}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                </section>
              </>
            )}
        </div>
        <div className="wb-drawer-foot">
          <button type="button" className="wb-button" disabled={busy || task === undefined || task.state === 'done' || task.state === 'cancelled'} onClick={() => { runAction('stop') }}>停止</button>
          <button type="button" className="wb-button" disabled={busy || task === undefined || task.state === 'done' || task.state === 'cancelled'} onClick={() => { runAction('continue') }}>继续</button>
          <button
            type="button"
            className="wb-button danger"
            disabled={busy || task === undefined || !canTransition(task.state, 'terminate')}
            onClick={() => { runAction('terminate') }}
          >终止</button>
        </div>
      </aside>
    </>
  )
}

/** Chinese labels of the drawer's actions. */
const ACTION_LABELS: Readonly<Record<BoardAction, string>> = {
  stop: '停止',
  retry: '重试',
  cancel: '取消',
  continue: '继续',
  terminate: '终止',
}

/** Latest worker report of the task. */
function LatestReport(props: { readonly detail: TaskDetail | undefined }): ReactElement {
  const report = props.detail?.reports.at(-1)
  return (
    <section className="wb-section">
      <h3 className="wb-section-title">最近汇报</h3>
      {report === undefined
        ? <p className="wb-muted">暂无汇报</p>
        : (
          <>
            <p className="wb-list-meta">{formatClock(report.at)} · {report.kind}{report.unstructured === true ? ' · 非结构化' : ''}</p>
            <pre className="wb-pre">{report.summary}</pre>
            {report.verification.length > 0 && <p className="wb-note">验证：{report.verification.join('；')}</p>}
            {report.nextStep !== undefined && <p className="wb-note">下一步：{report.nextStep}</p>}
            {report.question !== undefined && <p className="wb-note">待回答：{report.question}</p>}
          </>
        )}
    </section>
  )
}

/** Reviewer verdicts of the task. */
function Reviews(props: { readonly detail: TaskDetail | undefined }): ReactElement {
  const reviews = props.detail?.reviews ?? []
  return (
    <section className="wb-section">
      <h3 className="wb-section-title">验收记录</h3>
      {reviews.length === 0
        ? <p className="wb-muted">暂无验收记录</p>
        : (
          <ul className="wb-list">
            {[...reviews].reverse().map(review => (
              <li key={`${review.round}-${review.at}`} className="wb-list-item">
                <span className="wb-list-meta">
                  第 {review.round} 轮 ·
                  <span className={`wb-chip ${review.verdict === 'pass' ? 'state-done' : 'state-failed'}`}>
                    {review.verdict === 'pass' ? '通过' : '驳回'}
                  </span>
                  · {formatClock(review.at)}
                </span>
                <span>{review.reason}</span>
                {review.checks.filter(check => !check.ok).map(check => (
                  <span key={check.text} className="wb-muted">未通过：{check.text}{check.evidence === undefined ? '' : `（${check.evidence}）`}</span>
                ))}
              </li>
            ))}
          </ul>
        )}
    </section>
  )
}
