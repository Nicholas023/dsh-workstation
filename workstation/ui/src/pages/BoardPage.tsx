/**
 * Task board page.
 *
 * Eight columns over the ledger, a KPI strip, search plus state filters, and a
 * 420 px detail drawer. The drawer is the only place lifecycle actions can be
 * triggered from the UI: stop and terminate ask for a second confirmation, and
 * a rejected action is reported with the Host's own message.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { act, basename, board, relativeTime, taskDetail } from '../api'
import { describeError, formatClock, isToday, isOpenState, stateTone, truncate, usePolled } from '../lib'
import type {
  ReviewCheck, ReviewRecord, TaskDetail, TaskRecord, TaskReport, TaskState,
} from '../types'
import { ALL_STATES, BOARD_COLUMNS, OPEN_STATES, STATE_LABELS } from '../types'

/** Lifecycle actions the board may request, mirroring the Host contract. */
type BoardAction = 'stop' | 'retry' | 'cancel' | 'continue' | 'terminate'

/** One action button in the drawer footer. */
interface ActionSpec {
  readonly action: BoardAction
  readonly label: string
  /** States from which the Host accepts the action. */
  readonly allowed: readonly TaskState[]
  /** Dangerous actions need an inline second confirmation. */
  readonly needsConfirm: boolean
}

/** States the Host accepts for a terminate request (passed, done and cancelled are final). */
const TERMINABLE_STATES: readonly TaskState[] = ALL_STATES.filter(state =>
  state !== 'passed' && state !== 'done' && state !== 'cancelled',
)

/** The three actions the board exposes; retry/cancel stay with the main session. */
const ACTION_SPECS: readonly ActionSpec[] = [
  { action: 'stop', label: '停止', allowed: ['queued', 'running', 'blocked', 'rejected', 'submitted', 'reviewing'], needsConfirm: true },
  { action: 'continue', label: '继续', allowed: ['escalated'], needsConfirm: false },
  { action: 'terminate', label: '终止', allowed: TERMINABLE_STATES, needsConfirm: true },
]

/** Chinese labels of the report kinds. */
const REPORT_KIND_LABELS: Record<TaskReport['kind'], string> = {
  progress: '进展',
  blocked: '阻塞',
  done: '完成',
  failed: '失败',
}

/** Props of {@link BoardPage}. */
export interface BoardPageProps {
  /** States to show on first mount; `null` means the unfinished-task default. */
  readonly initialStates: TaskState[] | null
  /** Task whose drawer opens on first mount. */
  readonly initialTaskId: string | null
}

/** Props of the detail drawer. */
interface DrawerProps {
  readonly task: TaskRecord
  readonly detail: TaskDetail | undefined
  readonly detailError: string | undefined
  readonly onClose: () => void
  readonly onChanged: () => void
}

/**
 * Render one evidence line from a reviewer check.
 *
 * @param props - the check and its stable key.
 * @returns the list item.
 */
function CheckLine({ check }: { readonly check: ReviewCheck }): ReactElement {
  return (
    <li className={check.ok ? 'check-line check-line-ok' : 'check-line check-line-bad'}>
      <span aria-hidden="true">{check.ok ? '✓' : '✗'}</span>
      <span>{check.text}{check.evidence === undefined ? '' : `（证据：${check.evidence}）`}</span>
    </li>
  )
}

/**
 * Render the task detail drawer.
 *
 * @param props - the record, its loaded detail, and the drawer callbacks.
 * @returns the drawer element.
 */
function TaskDrawer(props: DrawerProps): ReactElement {
  const [pending, setPending] = useState<BoardAction | null>(null)
  const [acting, setActing] = useState<BoardAction | null>(null)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const drawerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeRef.current?.focus()
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Tab') return
      const drawer = drawerRef.current
      if (drawer === null) return
      const focusable = Array.from(drawer.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter(element => element.getClientRects().length > 0)
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      if (event.shiftKey) {
        if (document.activeElement === first || !drawer.contains(document.activeElement)) {
          event.preventDefault()
          last.focus()
        }
      } else if (document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
      previous?.focus()
    }
  }, [])

  const task = props.task
  const reports = (props.detail?.reports ?? []).slice(-5).reverse()
  const reviews = (props.detail?.reviews ?? []).slice(-5).reverse()
  const events = (props.detail?.events ?? []).slice(-12).reverse()
  const effort = task.model.reasoningEffort === undefined ? '' : ` · ${task.model.reasoningEffort}`

  /** Run one lifecycle action and refresh on success only. */
  const runAction = async (action: BoardAction): Promise<void> => {
    setActing(action)
    setActionError(undefined)
    try {
      await act(task.id, action)
      setPending(null)
      props.onChanged()
    } catch (cause) {
      setActionError(describeError(cause))
    } finally {
      setActing(null)
    }
  }

  return (
    <>
      <button type="button" className="drawer-scrim" aria-label="关闭详情" onClick={props.onClose} />
      <aside ref={drawerRef} className="drawer" role="dialog" aria-modal="true" aria-label={`任务 ${task.id} 详情`}>
        <header className="drawer-head">
          <div className="drawer-head-main">
            <p className="mono drawer-id">{task.id}</p>
            <h2 className="drawer-title">{task.title}</h2>
            <span className={`badge tone-${stateTone(task.state)}`}>{STATE_LABELS[task.state]}</span>
          </div>
          <button ref={closeRef} type="button" className="btn ghost" onClick={props.onClose}>关闭</button>
        </header>

        <div className="drawer-body" tabIndex={-1}>
          {props.detailError !== undefined
            ? <p className="banner banner-error">读取任务详情失败：{props.detailError}</p>
            : null}

          <section className="section">
            <h3 className="section-title">基本信息</h3>
            <dl className="kv">
              <dt>任务号</dt><dd className="mono">{task.id}</dd>
              <dt>工作目录</dt><dd title={task.workdir}>{task.workdir}</dd>
              <dt>仓库根</dt><dd title={task.repoRoot}>{basename(task.repoRoot)}</dd>
              <dt>分支</dt><dd className="mono">{task.branch ?? '—'}</dd>
              <dt>模型</dt><dd>{task.model.provider} / {task.model.model}{effort}</dd>
              <dt>验收轮次</dt><dd>{task.reviewRound} 轮</dd>
              <dt>创建时间</dt><dd>{formatClock(task.createdAt)}</dd>
              <dt>最近活动</dt><dd>{formatClock(task.lastActivityAt)}</dd>
            </dl>
          </section>

          <section className="section">
            <h3 className="section-title">任务书</h3>
            <p className="mono path-line" title={task.planPath}>{task.planPath}</p>
            <p className="muted-text">任务书全文由主会话用 read_file 读取；这里只展示落点路径。</p>
          </section>

          <section className="section">
            <h3 className="section-title">最近汇报</h3>
            {reports.length === 0
              ? <p className="muted-text">{props.detail === undefined ? '加载中…' : '还没有汇报。'}</p>
              : (
                <ul className="list">
                  {reports.map(report => (
                    <li className="list-item" key={`${report.at}-${report.kind}`}>
                      <div className="list-meta">
                        <span className={`badge tone-${report.kind === 'blocked' ? 'warn' : report.kind === 'failed' ? 'danger' : 'info'}`}>
                          {REPORT_KIND_LABELS[report.kind]}
                        </span>
                        <span>{formatClock(report.at)}</span>
                        {report.unstructured === true ? <span className="badge tone-muted">未结构化</span> : null}
                      </div>
                      <p className="list-text">{report.summary}</p>
                      {report.artifacts.length === 0 ? null : (
                        <ul className="evidence">
                          {report.artifacts.map(artifact => <li className="mono" key={artifact}>{artifact}</li>)}
                        </ul>
                      )}
                      {report.verification.length === 0 ? null : (
                        <ul className="evidence">
                          {report.verification.map(line => <li className="mono" key={line}>{line}</li>)}
                        </ul>
                      )}
                      {report.nextStep === undefined ? null : <p className="list-text muted-text">下一步：{report.nextStep}</p>}
                      {report.question === undefined ? null : <p className="list-text danger-text">提问：{report.question}</p>}
                    </li>
                  ))}
                </ul>
              )}
          </section>

          <section className="section">
            <h3 className="section-title">验收记录与证据</h3>
            {reviews.length === 0
              ? <p className="muted-text">{props.detail === undefined ? '加载中…' : '还没有验收记录。'}</p>
              : (
                <ul className="list">
                  {reviews.map((review: ReviewRecord) => (
                    <li className="list-item" key={`${review.at}-${review.round}`}>
                      <div className="list-meta">
                        <span className={`badge tone-${review.verdict === 'pass' ? 'success' : 'danger'}`}>
                          {review.verdict === 'pass' ? '通过' : '驳回'}
                        </span>
                        <span>第 {review.round} 轮</span>
                        <span>{formatClock(review.at)}</span>
                      </div>
                      <p className="list-text">{review.reason}</p>
                      {review.evidence.length === 0 ? null : (
                        <ul className="evidence">
                          {review.evidence.map(line => <li key={line}>{line}</li>)}
                        </ul>
                      )}
                      {review.checks.length === 0
                        ? null
                        : <ul className="check-lines">{review.checks.map(check => <CheckLine key={check.text} check={check} />)}</ul>}
                    </li>
                  ))}
                </ul>
              )}
          </section>

          <section className="section">
            <h3 className="section-title">状态时间线</h3>
            {events.length === 0
              ? <p className="muted-text">{props.detail === undefined ? '加载中…' : '还没有状态事件。'}</p>
              : (
                <ol className="timeline">
                  {events.map(event => (
                    <li className="timeline-item" key={event.id}>
                      <span className="timeline-time mono">{formatClock(event.at)}</span>
                      <span className="timeline-text">
                        <span className="mono">{event.action}</span>
                        {event.from === null
                          ? ` → ${STATE_LABELS[event.to]}`
                          : ` ${STATE_LABELS[event.from]} → ${STATE_LABELS[event.to]}`}
                        {event.detail === undefined ? '' : ` · ${truncate(event.detail, 40)}`}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
          </section>
        </div>

        <footer className="drawer-foot">
          {actionError !== undefined ? <p className="banner banner-error foot-error">{actionError}</p> : null}
          {pending === null
            ? (
              <div className="action-row">
                {ACTION_SPECS.map(spec => (
                  <button
                    key={spec.action}
                    type="button"
                    className={spec.action === 'terminate' ? 'btn danger' : 'btn'}
                    disabled={acting !== null || !spec.allowed.includes(task.state)}
                    onClick={() => { setPending(spec.action) }}
                  >
                    {spec.label}
                  </button>
                ))}
              </div>
            )
            : (
              <div className="confirm-row">
                <span className="confirm-text">
                  {pending === 'terminate'
                    ? `确认终止 ${task.id}？终止后任务进入已取消，不可恢复。`
                    : `确认停止 ${task.id}？执行会话会被中断。`}
                </span>
                <button
                  type="button"
                  className="btn danger"
                  disabled={acting !== null}
                  onClick={() => { void runAction(pending) }}
                >
                  {acting === null ? '确认' : '执行中…'}
                </button>
                <button type="button" className="btn ghost" disabled={acting !== null} onClick={() => { setPending(null) }}>
                  取消
                </button>
              </div>
            )}
        </footer>
      </aside>
    </>
  )
}

/**
 * Render the task board.
 *
 * @param props - initial filter and the task to open on mount.
 * @returns the page element.
 */
export function BoardPage(props: BoardPageProps): ReactElement {
  const [activeStates, setActiveStates] = useState<Set<TaskState>>(
    () => new Set(props.initialStates ?? OPEN_STATES),
  )
  const [search, setSearch] = useState('')
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [selectedId, setSelectedId] = useState<string | null>(props.initialTaskId)
  const showingAll = ALL_STATES.every(state => activeStates.has(state))
  const showingOpen = OPEN_STATES.every(state => activeStates.has(state))
    && !ALL_STATES.some(state => !OPEN_STATES.includes(state) && activeStates.has(state))

  const loadBoard = useCallback((signal: AbortSignal) => board(ALL_STATES, 300, signal), [])
  const page = usePolled(loadBoard, 2000, autoRefresh)

  const loadDetail = useCallback(
    (signal: AbortSignal) => (selectedId === null
      ? Promise.resolve(undefined)
      : taskDetail(selectedId, signal)),
    [selectedId],
  )
  const detail = usePolled(loadDetail, 2000, selectedId !== null)

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setSelectedId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [])

  const items = page.data?.items ?? []
  const open = items.filter(task => isOpenState(task.state))
  const running = items.filter(task => task.state === 'running')
  const awaiting = items.filter(task => task.state === 'submitted' || task.state === 'reviewing')
  const blocked = items.filter(task => task.state === 'blocked' || task.state === 'escalated')
  const doneToday = items.filter(task => (
    (task.state === 'passed' || task.state === 'done') && isToday(task.updatedAt)
  ))

  // The detail poll keeps the previous task's value for one tick after the
  // selection changes; only handed to the drawer once it matches the open id.
  const activeDetail = detail.data !== undefined && detail.data.task.id === selectedId
    ? detail.data
    : undefined
  const activeDetailError = activeDetail === undefined ? detail.error : undefined

  const query = search.trim().toLowerCase()
  const matches = (task: TaskRecord): boolean => {
    if (query.length === 0) return true
    return [task.id, task.title, task.workdir, basename(task.workdir)]
      .some(value => value.toLowerCase().includes(query))
  }

  /** Toggle every state a column groups. */
  const toggleColumn = (states: readonly TaskState[]): void => {
    setActiveStates(previous => {
      const next = new Set(previous)
      const allActive = states.every(state => next.has(state))
      for (const state of states) {
        if (allActive) next.delete(state)
        else next.add(state)
      }
      return next
    })
  }

  const selectedTask = items.find(task => task.id === selectedId)
  const shownTotal = BOARD_COLUMNS.reduce((count, column) => {
    const columnStates = column.states.filter(state => activeStates.has(state))
    return count + (columnStates.length === 0 ? 0 : items.filter(task => columnStates.includes(task.state) && matches(task)).length)
  }, 0)

  return (
    <div className="page">
      <header className="page-head">
        <div className="head-main">
          <h1 className="head-title">任务看板</h1>
          <p className="head-sub">任务状态只能由合法动作推进；卡片来自账本，不提供拖拽改状态。</p>
        </div>
        <div className="kpi-row">
          <div className="kpi"><span className="kpi-value">{open.length}</span><span className="kpi-label">未结</span></div>
          <div className="kpi"><span className="kpi-value">{running.length}</span><span className="kpi-label">执行中</span></div>
          <div className="kpi"><span className="kpi-value">{awaiting.length}</span><span className="kpi-label">待验收</span></div>
          <div className="kpi"><span className="kpi-value">{blocked.length}</span><span className="kpi-label">阻塞 / 需决策</span></div>
          <div className="kpi"><span className="kpi-value">{doneToday.length}</span><span className="kpi-label">今日完成</span></div>
        </div>
      </header>

      <div className="toolbar">
        <input
          className="input search-input"
          type="search"
          value={search}
          placeholder="搜索任务号 / 标题 / 工作目录"
          aria-label="搜索任务"
          onChange={event => { setSearch(event.target.value) }}
        />
        <div className="chips">
          {BOARD_COLUMNS.map(column => {
            const active = column.states.every(state => activeStates.has(state))
            return (
              <button
                key={column.key}
                type="button"
                className={active ? 'chip chip-active' : 'chip'}
                aria-pressed={active}
                onClick={() => { toggleColumn(column.states) }}
              >
                {column.label}
              </button>
            )
          })}
        </div>
        <div className="toolbar-right">
          <button
            type="button"
            className={showingOpen ? 'btn is-active' : 'btn ghost'}
            aria-pressed={showingOpen}
            onClick={() => { setActiveStates(new Set(OPEN_STATES)) }}
          >
            只看未结
          </button>
          <button
            type="button"
            className={showingAll ? 'btn is-active' : 'btn ghost'}
            aria-pressed={showingAll}
            onClick={() => { setActiveStates(new Set(BOARD_COLUMNS.flatMap(column => column.states))) }}
          >
            显示全部
          </button>
          <label className="checkbox-label">
            <input type="checkbox" checked={autoRefresh} onChange={event => { setAutoRefresh(event.target.checked) }} />
            自动刷新（2s）
          </label>
          <button type="button" className="btn" onClick={page.refresh}>刷新</button>
        </div>
      </div>

      {page.error !== undefined ? <p className="banner banner-error">读取看板失败：{page.error}</p> : null}

      {page.loading && page.data === undefined && page.error === undefined
        ? (
          <p className="loading-text" role="status" aria-busy="true">正在读取任务看板…</p>
        )
        : (
      <div className="board-scroll">
        {items.length > 0 && shownTotal === 0
          ? (
            <div className="board-empty" role="status">
              <p className="board-empty-title">没有匹配的任务</p>
              <p className="muted-text">试试换个关键词，或恢复显示全部状态。</p>
              <button type="button" className="btn" onClick={() => { setSearch(''); setActiveStates(new Set(ALL_STATES)) }}>清除筛选</button>
            </div>
          )
          : null}
        <div className="board-columns">
          {BOARD_COLUMNS.map(column => {
            const columnStates = column.states.filter(state => activeStates.has(state))
            const visible = columnStates.length === 0
              ? []
              : items
                .filter(task => columnStates.includes(task.state) && matches(task))
                .sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt))
            return (
              <section className={`column tone-${stateTone(column.states[0])}`} key={column.key} aria-label={column.label}>
                <header className="column-head">
                  <span className={`dot tone-${stateTone(column.states[0])}`} aria-hidden="true" />
                  <span className="column-title">{column.label}</span>
                  <span className="column-count">{visible.length}</span>
                </header>
                <div className="column-body">
                  {visible.length === 0
                    ? <p className="empty-column">{columnStates.length === 0 ? '已筛除' : '暂无任务'}</p>
                    : visible.map(task => (
                      <button
                        key={task.id}
                        type="button"
                        className={task.id === selectedId ? 'board-card board-card-selected' : 'board-card'}
                        onClick={() => { setSelectedId(task.id) }}
                      >
                        <span className="card-top">
                          <span className="mono">{task.id}</span>
                          <span className={`dot tone-${stateTone(task.state)}`} aria-hidden="true" />
                        </span>
                        <span className="card-title">{task.title}</span>
                        <span className="card-dir" title={task.workdir}>{basename(task.workdir)}</span>
                        <span className="card-meta">
                          <span className={`badge tone-${stateTone(task.state)}`}>{STATE_LABELS[task.state]}</span>
                          <span>验收 {task.reviewRound} 轮</span>
                        </span>
                        <span className="card-foot">{relativeTime(task.lastActivityAt)}</span>
                      </button>
                    ))}
                </div>
              </section>
            )
          })}
        </div>
      </div>
        )}

      {selectedTask !== undefined
        ? (
          <TaskDrawer
            key={selectedTask.id}
            task={activeDetail?.task ?? selectedTask}
            detail={activeDetail}
            detailError={activeDetailError}
            onClose={() => { setSelectedId(null) }}
            onChanged={() => { page.refresh(); detail.refresh() }}
          />
        )
        : null}
    </div>
  )
}
