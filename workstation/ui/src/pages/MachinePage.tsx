/**
 * Read-only state machine page.
 *
 * The node set, every edge, and every edge label are derived from the shared
 * `TRANSITIONS` table, so the drawing cannot drift from the rules the Host
 * enforces. Node coordinates are hand-placed: the happy path runs left to
 * right, the rework and escalation states hang below it, and the terminal
 * failure/cancellation states sit on the bottom row.
 *
 * Clicking a node opens the board filtered to that state; nothing here can
 * mutate a task.
 */
import { useCallback, useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import { board } from '../api'
import { stateTone, usePolled } from '../lib'
import type { TaskState } from '../types'
import { ALL_STATES, STATE_LABELS, TRANSITIONS } from '../types'

/** One node's placement on the canvas, in pixels. */
interface NodeBox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/** Width and height every node box shares. */
const NODE_W = 124
const NODE_H = 56

/** Drawing surface; nodes never leave it. */
const CANVAS = { width: 1080, height: 380 } as const

/**
 * Hand-placed nodes.
 *
 * Rows: 0 = happy path, 1 = rework / escalation / blocking, 2 = terminal states.
 * Columns step by 180 px, which leaves a 56 px lane for edge labels.
 */
const LAYOUT: Readonly<Record<TaskState, NodeBox>> = {
  draft: { x: 24, y: 56, w: NODE_W, h: NODE_H },
  queued: { x: 204, y: 56, w: NODE_W, h: NODE_H },
  running: { x: 384, y: 56, w: NODE_W, h: NODE_H },
  submitted: { x: 564, y: 56, w: NODE_W, h: NODE_H },
  reviewing: { x: 744, y: 56, w: NODE_W, h: NODE_H },
  passed: { x: 924, y: 56, w: NODE_W, h: NODE_H },
  blocked: { x: 384, y: 176, w: NODE_W, h: NODE_H },
  escalated: { x: 564, y: 176, w: NODE_W, h: NODE_H },
  rejected: { x: 744, y: 176, w: NODE_W, h: NODE_H },
  failed: { x: 564, y: 296, w: NODE_W, h: NODE_H },
  cancelled: { x: 204, y: 296, w: NODE_W, h: NODE_H },
  done: { x: 924, y: 296, w: NODE_W, h: NODE_H },
}

/**
 * Hand-tuned routing, keyed by `from->to`.
 *
 * A generic router would still produce every edge, but these paths keep the
 * long rework and escalation edges out of the node boxes.
 */
const EDGE_PATHS: Readonly<Record<string, string>> = {
  'draft->queued': 'M 148 84 L 204 84',
  'queued->running': 'M 328 84 L 384 84',
  'running->running': 'M 424 56 C 424 18 492 18 492 56',
  'running->blocked': 'M 424 112 Q 396 144 424 176',
  'blocked->running': 'M 456 176 Q 484 144 456 112',
  'running->submitted': 'M 508 84 L 564 84',
  'rejected->submitted': 'M 744 190 C 700 185 665 150 650 112',
  'submitted->reviewing': 'M 688 84 L 744 84',
  'reviewing->passed': 'M 868 84 L 924 84',
  'reviewing->rejected': 'M 806 112 L 806 176',
  'rejected->running': 'M 760 176 C 700 150 540 150 508 112',
  'rejected->escalated': 'M 744 204 L 688 204',
  'escalated->running': 'M 598 176 C 590 124 540 120 508 100',
  'passed->done': 'M 986 112 L 986 296',
  'running->failed': 'M 490 112 C 570 170 626 210 626 296',
  'reviewing->failed': 'M 744 100 C 716 160 720 250 688 296',
}

/** Where each edge's action name is drawn, in canvas coordinates. */
const EDGE_LABELS: Readonly<Record<string, { readonly x: number; readonly y: number; readonly anchor: 'start' | 'middle' | 'end' }>> = {
  'draft->queued': { x: 176, y: 76, anchor: 'middle' },
  'queued->running': { x: 356, y: 76, anchor: 'middle' },
  'running->running': { x: 458, y: 14, anchor: 'middle' },
  'running->blocked': { x: 392, y: 148, anchor: 'end' },
  'blocked->running': { x: 488, y: 148, anchor: 'start' },
  'running->submitted': { x: 536, y: 76, anchor: 'middle' },
  'rejected->submitted': { x: 694, y: 146, anchor: 'middle' },
  'submitted->reviewing': { x: 716, y: 76, anchor: 'middle' },
  'reviewing->passed': { x: 896, y: 76, anchor: 'middle' },
  'reviewing->rejected': { x: 794, y: 148, anchor: 'end' },
  'rejected->running': { x: 650, y: 140, anchor: 'middle' },
  'rejected->escalated': { x: 716, y: 196, anchor: 'middle' },
  'escalated->running': { x: 604, y: 128, anchor: 'start' },
  'passed->done': { x: 996, y: 204, anchor: 'start' },
  'running->failed': { x: 634, y: 254, anchor: 'start' },
  'reviewing->failed': { x: 728, y: 242, anchor: 'end' },
}

/** One unique legal edge and the actions that realise it. */
interface MachineEdge {
  readonly key: string
  readonly from: TaskState
  readonly to: TaskState
  readonly actions: readonly string[]
}

/**
 * Fold the transition table into unique edges: two actions may share one edge,
 * and a self transition stays a single loop carrying every action name.
 *
 * @returns the edges in table order.
 */
function buildEdges(): MachineEdge[] {
  const edges = new Map<string, { key: string; from: TaskState; to: TaskState; actions: string[] }>()
  for (const transition of TRANSITIONS) {
    const key = `${transition.from}->${transition.to}`
    const existing = edges.get(key)
    if (existing !== undefined) {
      if (!existing.actions.includes(transition.action)) existing.actions.push(transition.action)
      continue
    }
    edges.set(key, { key, from: transition.from, to: transition.to, actions: [transition.action] })
  }
  return [...edges.values()]
}

/**
 * Fallback route between two node centers, used only if the transition table
 * gains an edge this file has not routed yet.
 *
 * @param edge - the edge to draw.
 * @returns an SVG path.
 */
function fallbackPath(edge: MachineEdge): string {
  const from = LAYOUT[edge.from]
  const to = LAYOUT[edge.to]
  return `M ${from.x + from.w / 2} ${from.y + from.h / 2} L ${to.x + to.w / 2} ${to.y + to.h / 2}`
}

/** Props of {@link MachinePage}. */
export interface MachinePageProps {
  /** Open the board filtered to the states behind the clicked node. */
  readonly onFilter: (states: TaskState[]) => void
}

/**
 * Render the read-only state machine.
 *
 * @param props - board navigation callback.
 * @returns the page element.
 */
export function MachinePage(props: MachinePageProps): ReactElement {
  const load = useCallback((signal: AbortSignal) => board(ALL_STATES, 300, signal), [])
  const page = usePolled(load, 3000)
  const edges = useMemo(buildEdges, [])
  const counts = useMemo(() => {
    const byState = new Map<TaskState, number>()
    for (const task of page.data?.items ?? []) {
      byState.set(task.state, (byState.get(task.state) ?? 0) + 1)
    }
    return byState
  }, [page.data])
  const [focusState, setFocusState] = useState<TaskState | null>(null)
  const states = Object.keys(LAYOUT) as TaskState[]

  return (
    <div className="page">
      <header className="page-head">
        <div className="head-main">
          <h1 className="head-title">状态机</h1>
          <p className="head-sub">只读视图：12 个状态与核心合法流转；箭头上的名字就是推进该边所需的动作。点击节点跳到看板筛选。</p>
        </div>
        <div className="kpi-row">
          <div className="kpi"><span className="kpi-value">{states.length}</span><span className="kpi-label">状态</span></div>
          <div className="kpi"><span className="kpi-value">{edges.length}</span><span className="kpi-label">合法流转边</span></div>
          <div className="kpi"><span className="kpi-value">{page.data?.total ?? 0}</span><span className="kpi-label">任务总数</span></div>
        </div>
      </header>

      {page.error !== undefined ? <p className="banner banner-error">读取任务数失败：{page.error}</p> : null}

      <div className="legend">
        <span>节点数字为该状态的任务数（按最近 {page.data?.items.length ?? 0} 条记录统计）</span>
        <span>箭头 = 合法流转，边上是动作名</span>
        <span>创建、取消、终止等入口 / 出口动作不画线；图中展示其余合法流转</span>
      </div>

      <div className="machine-wrap">
        <div className="machine-canvas" style={{ width: CANVAS.width, height: CANVAS.height }}>
          <svg
            className="machine-edges"
            width={CANVAS.width}
            height={CANVAS.height}
            role="img"
            aria-label="任务状态流转图"
          >
            <defs>
              <marker
                id="machine-arrow"
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 8 4 L 0 8 z" fill="currentColor" />
              </marker>
            </defs>
            {edges.map(edge => {
              const focused = focusState !== null && (edge.from === focusState || edge.to === focusState)
              return (
              <g key={edge.key} className={focused ? 'machine-edge edge-focus' : 'machine-edge'}>
                <path
                  d={EDGE_PATHS[edge.key] ?? fallbackPath(edge)}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.3}
                  markerEnd="url(#machine-arrow)"
                >
                  <title>{`${STATE_LABELS[edge.from]} → ${STATE_LABELS[edge.to]}：${edge.actions.join('、')}`}</title>
                </path>
                <text
                  className="edge-label"
                  x={EDGE_LABELS[edge.key]?.x ?? LAYOUT[edge.from].x}
                  y={EDGE_LABELS[edge.key]?.y ?? LAYOUT[edge.from].y}
                  textAnchor={EDGE_LABELS[edge.key]?.anchor ?? 'middle'}
                >
                  {edge.actions.join(' / ')}
                </text>
              </g>
              )
            })}
          </svg>

          {states.map(state => {
            const box = LAYOUT[state]
            const count = counts.get(state) ?? 0
            return (
              <button
                key={state}
                type="button"
                className={`machine-node tone-${stateTone(state)}${focusState === state ? ' node-focus' : ''}`}
                style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
                aria-label={`${STATE_LABELS[state]}，${count} 个任务，点击筛选看板`}
                onClick={() => { props.onFilter([state]) }}
                onMouseEnter={() => { setFocusState(state) }}
                onMouseLeave={() => { setFocusState(current => current === state ? null : current) }}
                onFocus={() => { setFocusState(state) }}
                onBlur={() => { setFocusState(current => current === state ? null : current) }}
              >
                <span className="node-label">{STATE_LABELS[state]}</span>
                <span className="node-code mono">{state}</span>
                <span className="node-count">{count} 个任务</span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
