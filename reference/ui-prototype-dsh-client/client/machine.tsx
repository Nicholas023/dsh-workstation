/**
 * State machine page (`main` key `workbench.machine`). The page is read-only:
 * nodes, legal edges, and per-state task counts all come from the shared
 * transition table, so the drawing cannot drift from the ledger's rules.
 * Clicking a node opens the board filtered to that state.
 *
 * @module dsh-workstation/client/machine
 */
import { useCallback, useMemo } from 'react'
import type { ReactElement } from 'react'
import { TRANSITIONS } from '../shared/types.ts'
import type { TaskAction, TaskState } from '../shared/types.ts'
import { STATE_LABELS, fetchBoard, usePolled } from './data.ts'

/** Business face supplied by the registration. */
export interface MachineInjected {
  /**
   * Open the board filtered to one state.
   * @param state - state the clicked node represents.
   */
  readonly openBoard: (state: TaskState) => void
}

/** Node geometry on the canvas, in pixels. */
interface NodeBox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** Canvas edge of the drawing. */
const CANVAS = { width: 1080, height: 400 } as const

/**
 * Node positions: the happy path runs left to right on the first row, the
 * rework and escalation states sit below it, and the terminal cancellation
 * state sits on its own row.
 */
const LAYOUT: Readonly<Record<TaskState, NodeBox>> = {
  draft: { x: 24, y: 28, w: 132, h: 46 },
  queued: { x: 196, y: 28, w: 132, h: 46 },
  running: { x: 368, y: 28, w: 132, h: 46 },
  submitted: { x: 540, y: 28, w: 132, h: 46 },
  reviewing: { x: 712, y: 28, w: 132, h: 46 },
  passed: { x: 884, y: 28, w: 132, h: 46 },
  blocked: { x: 368, y: 148, w: 132, h: 46 },
  rejected: { x: 712, y: 148, w: 132, h: 46 },
  escalated: { x: 884, y: 148, w: 132, h: 46 },
  failed: { x: 540, y: 148, w: 132, h: 46 },
  cancelled: { x: 540, y: 268, w: 132, h: 46 },
  done: { x: 884, y: 268, w: 132, h: 46 },
}

/** One unique legal edge with the actions that realize it. */
interface Edge {
  readonly from: TaskState
  readonly to: TaskState
  readonly actions: readonly TaskAction[]
}

/** Fold the transition table into unique edges; two actions may share one edge. */
function buildEdges(): readonly Edge[] {
  const edges = new Map<string, { from: TaskState; to: TaskState; actions: TaskAction[] }>()
  for (const [action, transition] of Object.entries(TRANSITIONS) as ReadonlyArray<[TaskAction, { from: readonly TaskState[]; to: TaskState }]>) {
    for (const from of transition.from) {
      const key = `${from}->${transition.to}`
      const existing = edges.get(key)
      if (existing !== undefined) existing.actions.push(action)
      else edges.set(key, { from, to: transition.to, actions: [action] })
    }
  }
  return [...edges.values()]
}

/** Center of a node box. */
function center(box: NodeBox): { x: number; y: number } {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 }
}

/** SVG path from one node to another, anchored on the facing edges. */
function edgePath(edge: Edge): string {
  const from = LAYOUT[edge.from]
  const to = LAYOUT[edge.to]
  const a = center(from)
  const b = center(to)
  if (edge.from === edge.to) {
    // Self transition: a loop off the right edge of the node.
    const right = from.x + from.w
    return `M ${right - 20} ${a.y - 8} C ${right + 34} ${a.y - 34}, ${right + 34} ${a.y + 34}, ${right - 20} ${a.y + 8}`
  }
  if (Math.abs(a.y - b.y) < 1) {
    const rightwards = b.x > a.x
    const x1 = rightwards ? from.x + from.w : from.x
    const x2 = rightwards ? to.x : to.x + to.w
    return `M ${x1} ${a.y} L ${x2} ${b.y}`
  }
  const downwards = b.y > a.y
  if (Math.abs(a.x - b.x) < 1) {
    // Vertically stacked states bow around the node column instead of running
    // through the states that sit between them (for example passed → done).
    const x1 = a.x
    const y1 = downwards ? from.y + from.h : from.y
    const x2 = b.x
    const y2 = downwards ? to.y : to.y + to.h
    const mid = (y1 + y2) / 2
    const bow = downwards ? 120 : -120
    return `M ${x1} ${y1} C ${x1 + bow} ${mid}, ${x2 + bow} ${mid}, ${x2} ${y2}`
  }
  const x1 = a.x
  const y1 = downwards ? from.y + from.h : from.y
  const x2 = b.x
  const y2 = downwards ? to.y : to.y + to.h
  const mid = (y1 + y2) / 2
  return `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`
}

/**
 * Render the read-only state machine.
 * @param props - injected board navigation.
 * @returns the page element.
 */
export function MachinePage(props: MachineInjected): ReactElement {
  const load = useCallback((signal: AbortSignal) => fetchBoard(null, signal), [])
  const page = usePolled(load)
  const edges = useMemo(buildEdges, [])
  const counts = useMemo(() => {
    const byState = new Map<TaskState, number>()
    for (const task of page.data?.items ?? []) byState.set(task.state, (byState.get(task.state) ?? 0) + 1)
    return byState
  }, [page.data])

  return (
    <div className="wb-page">
      <header className="wb-head">
        <div className="wb-head-row">
          <div>
            <h1 className="wb-title">状态机</h1>
            <p className="wb-sub">只读视图：12 个状态与合法流转边；点击状态跳转到看板筛选</p>
          </div>
          <div className="wb-kpis">
            <div className="wb-kpi"><span className="wb-kpi-value">{edges.length}</span><span className="wb-kpi-label">合法流转边</span></div>
            <div className="wb-kpi"><span className="wb-kpi-value">{page.data?.total ?? 0}</span><span className="wb-kpi-label">任务总数</span></div>
            <div className="wb-kpi"><span className="wb-kpi-value">{counts.get('running') ?? 0}</span><span className="wb-kpi-label">执行中</span></div>
          </div>
        </div>
        {page.error !== undefined && <p className="wb-sub">读取任务数失败：{page.error}</p>}
        <div className="wb-legend">
          <span>节点数字为该状态的任务数（按最近 {page.data?.items.length ?? 0} 条记录统计）</span>
          <span>箭头为合法流转</span>
        </div>
      </header>
      <div className="wb-machine">
        <div className="wb-machine-canvas" style={{ width: CANVAS.width, height: CANVAS.height }}>
          <svg className="wb-machine-edges" width={CANVAS.width} height={CANVAS.height} aria-hidden="true">
            <defs>
              <marker id="wb-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 8 4 L 0 8 z" fill="var(--dsw-alias-border-l4)" />
              </marker>
            </defs>
            {edges.map(edge => (
              <path
                key={`${edge.from}-${edge.to}`}
                d={edgePath(edge)}
                fill="none"
                stroke="var(--dsw-alias-border-l4)"
                strokeWidth={1.2}
                markerEnd="url(#wb-arrow)"
              >
                <title>{STATE_LABELS[edge.from]} → {STATE_LABELS[edge.to]}：{edge.actions.join('、')}</title>
              </path>
            ))}
          </svg>
          {(Object.keys(LAYOUT) as readonly TaskState[]).map(state => {
            const box = LAYOUT[state]
            return (
              <button
                key={state}
                type="button"
                className="wb-node"
                style={{ left: box.x, top: box.y, width: box.w, minHeight: box.h }}
                aria-label={`${STATE_LABELS[state]}，${counts.get(state) ?? 0} 个任务`}
                onClick={() => { props.openBoard(state) }}
              >
                <span className="wb-node-label">{STATE_LABELS[state]}</span>
                <span className="wb-node-state">{state}</span>
                <span className="wb-node-count">{counts.get(state) ?? 0} 个任务</span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
