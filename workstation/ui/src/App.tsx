/**
 * Workbench shell.
 *
 * A fixed 260 px sidebar with the primary destinations and a connection
 * footer, plus the routed page body. The shell owns the health and open-task
 * polls so the footer, the chat task strip, and the board all read the same
 * ledger snapshot instead of each inventing one.
 *
 * The sidebar collapses to a 64 px icon rail below 900 px; the pages are
 * single-column and keep working without the labels.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { board, health } from './api'
import { isOpenState, usePolled } from './lib'
import type { TaskState } from './types'
import { BoardPage } from './pages/BoardPage'
import { ChatPage } from './pages/ChatPage'
import { MachinePage } from './pages/MachinePage'
import { ResearchPage } from './pages/ResearchPage'
import { SettingsPage } from './pages/SettingsPage'

/** Primary destinations; research is a separately enabled mode inside the same shell. */
type PageKey = 'chat' | 'board' | 'machine' | 'research' | 'settings'

/** One sidebar row. */
interface NavEntry {
  readonly key: PageKey
  readonly label: string
  readonly icon: ReactElement
}

/** 16 px stroke icons drawn inline; no icon library is pulled in. */
const ICONS: Record<PageKey, ReactElement> = {
  chat: (
    <svg viewBox="0 0 16 16" className="nav-icon" aria-hidden="true">
      <path d="M2.2 3.6h11.6v6.6H8l-3 2.6v-2.6H2.2z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  ),
  board: (
    <svg viewBox="0 0 16 16" className="nav-icon" aria-hidden="true">
      <rect x="2.2" y="2.6" width="3.2" height="10.8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <rect x="6.4" y="2.6" width="3.2" height="7.4" rx="1" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <rect x="10.6" y="2.6" width="3.2" height="9" rx="1" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  ),
  machine: (
    <svg viewBox="0 0 16 16" className="nav-icon" aria-hidden="true">
      <circle cx="4" cy="3.8" r="1.9" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="12" cy="8" r="1.9" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="4" cy="12.2" r="1.9" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M5.9 3.8h3.2a2.9 2.9 0 0 1 2.9 2.9M5.9 12.2h3.2a2.9 2.9 0 0 0 2.9-2.9" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  ),
  research: (
    <svg viewBox="0 0 16 16" className="nav-icon" aria-hidden="true">
      <path d="M3 2.2h7.2L13 5v8.8H3z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M4.8 8.2h5.4M4.8 10.7h4M10 2.4V5h2.8" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  ),
  settings: (
    <svg viewBox="0 0 16 16" className="nav-icon" aria-hidden="true">
      <circle cx="8" cy="8" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M8 1.6v2.1M8 12.3v2.1M1.6 8h2.1M12.3 8h2.1M3.5 3.5l1.5 1.5M11 11l1.5 1.5M12.5 3.5L11 5M5 11l-1.5 1.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  ),
}

/** Sidebar order is fixed by the design. */
const NAV: readonly NavEntry[] = [
  { key: 'chat', label: '主聊天', icon: ICONS.chat },
  { key: 'board', label: '任务看板', icon: ICONS.board },
  { key: 'research', label: '科研', icon: ICONS.research },
  { key: 'machine', label: '状态机', icon: ICONS.machine },
  { key: 'settings', label: '设置', icon: ICONS.settings },
]

/**
 * Render the workbench application.
 *
 * @returns the shell element.
 */
export default function App(): ReactElement {
  const [page, setPage] = useState<PageKey>('chat')
  const [boardFilter, setBoardFilter] = useState<TaskState[] | null>(null)
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null)
  const [setupDismissed, setSetupDismissed] = useState(false)

  const loadHealth = useCallback((signal: AbortSignal) => health(signal), [])
  const healthPoll = usePolled(loadHealth, 5000)

  const loadBoard = useCallback((signal: AbortSignal) => board(null, 300, signal), [])
  const boardPoll = usePolled(loadBoard, 4000)

  const openTasks = (boardPoll.data?.items ?? []).filter(task => isOpenState(task.state))

  /** Keep the browser tab title in step with the current destination. */
  useEffect(() => {
    const label = NAV.find(entry => entry.key === page)?.label ?? '工作台'
    document.title = `${label} · 超级 Agent 工作台`
  }, [page])

  /** Switch destination; leaving the board clears the one-shot filter. */
  const go = (next: PageKey): void => {
    setPage(next)
    if (next !== 'board') {
      setBoardFilter(null)
      setFocusTaskId(null)
    }
  }

  /** Open the board filtered to a node's states (state machine page). */
  const openBoard = (states: TaskState[] | null): void => {
    setBoardFilter(states)
    setFocusTaskId(null)
    setPage('board')
  }

  /** Open the board with one task's drawer expanded (chat task card). */
  const openTask = (id: string): void => {
    setBoardFilter(null)
    setFocusTaskId(id)
    setPage('board')
  }

  const healthTone = healthPoll.error !== undefined
    ? 'danger'
    : healthPoll.data === undefined ? 'warn' : 'success'
  const healthLabel = healthPoll.error !== undefined
    ? '未连接'
    : healthPoll.data === undefined ? '连接中' : '已连接'
  const needsSetup = healthPoll.data?.needsSetup === true && !setupDismissed

  return (
    <div className="shell" data-page={page}>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">DSH</span>
          <div className="brand-text">
            <span className="brand-title">超级 Agent 工作台</span>
          </div>
        </div>

        <nav className="nav" aria-label="主导航">
          {NAV.map(entry => (
            <button
              key={entry.key}
              type="button"
              className="nav-row"
              aria-current={page === entry.key ? 'page' : undefined}
              title={entry.label}
              onClick={() => { go(entry.key) }}
            >
              {entry.icon}
              <span className="nav-label">{entry.label}</span>
            </button>
          ))}
        </nav>

        <footer className="sidebar-foot">
          <div className={`conn tone-${healthTone}`} title={healthPoll.error ?? healthLabel}>
            <span className={`dot tone-${healthTone}`} aria-hidden="true" />
            <span className="foot-text">{healthLabel}</span>
          </div>
          <div className="foot-metric foot-text">
            未结任务 <strong>{openTasks.length}</strong>
          </div>
          <div className="foot-text foot-version">v{healthPoll.data?.version ?? '—'}</div>
        </footer>
      </aside>

      <main className="main">
        {page === 'chat'
          ? (
            <ChatPage
              needsSetup={needsSetup}
              onDismissSetup={() => { setSetupDismissed(true) }}
              onOpenTask={openTask}
              onOpenSettings={() => { go('settings') }}
            />
          )
          : null}
        {page === 'board'
          ? <BoardPage initialStates={boardFilter} initialTaskId={focusTaskId} />
          : null}
        {page === 'machine'
          ? <MachinePage onFilter={states => { openBoard(states) }} />
          : null}
        {page === 'research'
          ? <ResearchPage />
          : null}
        {page === 'settings'
          ? <SettingsPage onOpenMachine={() => { setPage('machine') }} />
          : null}
      </main>
    </div>
  )
}
