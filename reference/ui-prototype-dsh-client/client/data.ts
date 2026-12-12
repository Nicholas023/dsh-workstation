/**
 * Workbench data access: the browser side of the Host HTTP API plus the small
 * React polling bindings every page shares. Requests go to the same-origin
 * `/workstation/api` prefix the Host registers; responses are trusted as
 * declared by `shared/types.ts` because the loopback Host is the only writer.
 *
 * @module dsh-workstation/client/data
 */
import { useCallback, useEffect, useState } from 'react'
import type { BoardPage, ReviewRecord, TaskRecord, TaskReport, TaskState, WorkstationSettings } from '../shared/types.ts'

/** Base path of the workbench API. */
export const API_BASE = '/workstation/api'

/** Default refresh period of the board, task detail, and health sources. */
export const POLL_INTERVAL_MS = 2000

/** Host health and onboarding state. */
export interface Health {
  readonly ok: boolean
  readonly needsSetup: boolean
  readonly version: string
}

/** One ledger audit entry, as `GET /task/:id` returns it. */
export interface TaskEvent {
  readonly id: number
  readonly taskId: string
  readonly action: string
  readonly from: TaskState | null
  readonly to: TaskState
  readonly at: string
  readonly detail?: string
}

/** One task with its reports, reviews, and audit trail. */
export interface TaskDetail {
  readonly task: TaskRecord
  readonly reports: readonly TaskReport[]
  readonly reviews: readonly ReviewRecord[]
  readonly events: readonly TaskEvent[]
}

/** Lifecycle actions the board may request from the Host. */
export type BoardAction = 'stop' | 'retry' | 'cancel' | 'continue' | 'terminate'

/** Chinese labels of the twelve states; the board columns aggregate them. */
export const STATE_LABELS: Readonly<Record<TaskState, string>> = {
  draft: '待派发',
  queued: '排队中',
  running: '执行中',
  submitted: '已提交',
  reviewing: '验收中',
  rejected: '已驳回',
  passed: '已通过',
  done: '已完成',
  blocked: '阻塞',
  escalated: '需决策',
  failed: '异常',
  cancelled: '已终止',
}

/** One HTTP failure with the status the Host returned. */
export class WorkstationApiError extends Error {
  /**
   * @param status - HTTP status of the failed response.
   * @param message - Structured Host message, or the status text.
   */
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'WorkstationApiError'
  }
}

/** Read one JSON response, turning a non-2xx answer into a typed error. */
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    ...(init?.body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
  })
  const text = await response.text()
  const body: unknown = text.length === 0 ? undefined : JSON.parse(text)
  if (!response.ok) {
    throw new WorkstationApiError(response.status, errorMessage(body) ?? `HTTP ${response.status}`)
  }
  // The loopback Host owns this wire contract; `shared/types.ts` is the schema.
  return body as T
}

/** Read the structured message from an error body. */
function errorMessage(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const error = (body as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return undefined
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' ? message : undefined
}

/** Describe a failed request for an inline banner. */
export function describeError(cause: unknown): string {
  if (cause instanceof WorkstationApiError) return `工作台接口 ${cause.status}：${cause.message}`
  if (cause instanceof Error) return cause.message
  return String(cause)
}

/** Read Host health. */
export function fetchHealth(signal: AbortSignal): Promise<Health> {
  return request<Health>('/health', { signal })
}

/** Read one board page. */
export function fetchBoard(states: readonly TaskState[] | null, signal: AbortSignal): Promise<BoardPage> {
  const params = new URLSearchParams({ limit: '200', offset: '0' })
  if (states !== null && states.length > 0) params.set('states', states.join(','))
  return request<BoardPage>(`/board?${params.toString()}`, { signal })
}

/** Read one task with its reports, reviews, and audit trail. */
export function fetchTaskDetail(id: string, signal: AbortSignal): Promise<TaskDetail> {
  return request<TaskDetail>(`/task/${encodeURIComponent(id)}`, { signal })
}

/** Ask the Host to run a lifecycle action on one task. */
export function sendBoardAction(id: string, action: BoardAction): Promise<unknown> {
  return request<unknown>(`/task/${encodeURIComponent(id)}/action`, {
    method: 'POST',
    body: JSON.stringify({ action }),
  })
}

/** Read the persisted workstation settings. */
export function fetchSettings(signal: AbortSignal): Promise<WorkstationSettings> {
  return request<WorkstationSettings>('/settings', { signal })
}

/** Persist a complete settings document. */
export function saveSettings(next: WorkstationSettings): Promise<WorkstationSettings> {
  return request<WorkstationSettings>('/settings', { method: 'PUT', body: JSON.stringify(next) })
}

/** A polled value plus the error and refresh handle a page renders. */
export interface Polled<T> {
  readonly data: T | undefined
  readonly error: string | undefined
  readonly loading: boolean
  /** Reload immediately without waiting for the next tick. */
  readonly refresh: () => void
}

/**
 * Poll an async source until the calling component unmounts.
 * @param load - stable loader (wrap it in `useCallback`); receives one abort signal per mount.
 * @param intervalMs - refresh period; overlapping runs are skipped.
 * @returns the latest value, the last error, and a manual refresh handle.
 */
export function usePolled<T>(load: (signal: AbortSignal) => Promise<T>, intervalMs = POLL_INTERVAL_MS): Polled<T> {
  const [data, setData] = useState<T | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    let busy = false
    const run = async (): Promise<void> => {
      if (busy) return
      busy = true
      try {
        const next = await load(controller.signal)
        if (!alive) return
        setData(next)
        setError(undefined)
        setLoading(false)
      } catch (cause) {
        if (!alive || controller.signal.aborted) return
        setError(describeError(cause))
        setLoading(false)
      } finally {
        busy = false
      }
    }
    void run()
    const timer = window.setInterval(() => { void run() }, intervalMs)
    return () => {
      alive = false
      controller.abort()
      window.clearInterval(timer)
    }
  }, [load, intervalMs, revision])
  const refresh = useCallback(() => { setRevision(value => value + 1) }, [])
  return { data, error, loading, refresh }
}

/** One loaded value with its error and reload handle. */
export interface Loaded<T> {
  readonly data: T | undefined
  readonly error: string | undefined
  readonly loading: boolean
  /** Run the loader again. */
  readonly reload: () => void
}

/**
 * Load an async value once per dependency change.
 * @param load - stable loader (wrap it in `useCallback`).
 * @returns the value, the last error, and a manual reload handle.
 */
export function useLoaded<T>(load: (signal: AbortSignal) => Promise<T>): Loaded<T> {
  const [data, setData] = useState<T | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    const run = async (): Promise<void> => {
      try {
        const next = await load(controller.signal)
        if (!alive) return
        setData(next)
        setError(undefined)
        setLoading(false)
      } catch (cause) {
        if (!alive || controller.signal.aborted) return
        setError(describeError(cause))
        setLoading(false)
      }
    }
    void run()
    return () => { alive = false; controller.abort() }
  }, [load, revision])
  const reload = useCallback(() => { setRevision(value => value + 1) }, [])
  return { data, error, loading, reload }
}

/** Last path segment of a work directory. */
export function basenamePath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return cut === -1 ? trimmed : trimmed.slice(cut + 1)
}

/** Format an ISO timestamp as local clock time; unparsable values pass through. */
export function formatClock(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return at.toLocaleString('zh-CN', { hour12: false })
}

/** Format an ISO timestamp as "刚刚 / N 分钟前 / N 小时前 / 日期". */
export function formatRelative(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  const minutes = Math.floor((Date.now() - at.getTime()) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return at.toLocaleDateString('zh-CN')
}

/** Every artifact named by the task's reports and reviews, de-duplicated. */
export function collectArtifacts(detail: TaskDetail): readonly string[] {
  const seen = new Set<string>()
  for (const report of detail.reports) for (const artifact of report.artifacts) seen.add(artifact)
  for (const review of detail.reviews) for (const evidence of review.evidence) seen.add(evidence)
  return [...seen]
}
