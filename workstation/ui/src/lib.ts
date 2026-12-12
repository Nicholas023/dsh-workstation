/**
 * Polling, error, and formatting helpers shared by the workbench pages.
 *
 * The UI is a plain React application: nothing here depends on the DSH client
 * runtime or on any UI component library. Every loader receives an
 * `AbortSignal` so unmounting a page cancels its in-flight request instead of
 * leaving a state update pointing at a dead component.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ChatMessage, TaskState } from './types'
import { OPEN_STATES } from './types'

/** A polled value plus the error, loading flag, and manual refresh handle. */
export interface Polled<T> {
  /** Latest successful value; `undefined` until the first request lands. */
  readonly data: T | undefined
  /** Last failure, already rendered as one user-facing line. */
  readonly error: string | undefined
  /** True until the first request settles. */
  readonly loading: boolean
  /** Reload immediately instead of waiting for the next tick. */
  readonly refresh: () => void
}

/**
 * Poll an async source for as long as the calling component stays mounted.
 *
 * @param load - stable loader; wrap it in `useCallback`, because its identity
 *   is what restarts the poll when the page's query changes.
 * @param intervalMs - refresh period; a run that overlaps the previous one is
 *   skipped instead of queueing up behind it.
 * @param enabled - when false the timer never starts, so a page can pause
 *   polling while keeping the last value on screen; `refresh()` still works.
 * @returns the latest value, the last error, the loading flag, and a refresh
 *   handle that ignores the current interval.
 */
export function usePolled<T>(
  load: (signal: AbortSignal) => Promise<T>,
  intervalMs = 2000,
  enabled = true,
): Polled<T> {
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
      } catch (cause) {
        // An abort is a teardown, not a failure worth showing on the page.
        if (!alive || controller.signal.aborted) return
        setError(describeError(cause))
      } finally {
        busy = false
        if (alive) setLoading(false)
      }
    }
    void run()
    const timer = enabled ? window.setInterval(() => { void run() }, intervalMs) : undefined
    return () => {
      alive = false
      controller.abort()
      if (timer !== undefined) window.clearInterval(timer)
    }
  }, [load, intervalMs, enabled, revision])

  const refresh = useCallback(() => { setRevision(value => value + 1) }, [])
  return { data, error, loading, refresh }
}

/** A one-shot load with an error and a reload handle. */
export interface Loaded<T> {
  /** The loaded value, or `undefined` until the first load settles. */
  readonly data: T | undefined
  /** Last failure, already rendered as one user-facing line. */
  readonly error: string | undefined
  /** True until the first load settles. */
  readonly loading: boolean
  /** Run the loader again. */
  readonly reload: () => void
}

/**
 * Load an async value once, and again whenever `reload()` is called.
 *
 * @param load - stable loader; wrap it in `useCallback`.
 * @returns the value, the last error, the loading flag, and a reload handle.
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
      } catch (cause) {
        if (!alive || controller.signal.aborted) return
        setError(describeError(cause))
      } finally {
        if (alive) setLoading(false)
      }
    }
    void run()
    return () => {
      alive = false
      controller.abort()
    }
  }, [load, revision])

  const reload = useCallback(() => { setRevision(value => value + 1) }, [])
  return { data, error, loading, reload }
}

/**
 * Describe any thrown value as one line the pages can render verbatim.
 *
 * @param cause - the value a promise rejected with.
 * @returns the error message, or its string form for non-Error values.
 */
export function describeError(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return String(cause)
}

/**
 * Format an ISO timestamp as a local date and clock time.
 *
 * @param iso - timestamp from the ledger; unparsable values pass through.
 * @returns e.g. `2026/12/10 17:45:00`.
 */
export function formatClock(iso: string): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  return at.toLocaleString('zh-CN', { hour12: false })
}

/**
 * Collapse whitespace and shorten a sentence for a card or chip.
 *
 * @param text - source text, possibly multi-line.
 * @param max - maximum number of characters kept.
 * @returns one line, with an ellipsis when the text was cut.
 */
export function truncate(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length <= max ? normalized : `${normalized.slice(0, max)}…`
}

/**
 * Whether a task state still counts as unfinished.
 *
 * @param state - task state from the ledger.
 * @returns true for `draft` through `escalated`.
 */
export function isOpenState(state: TaskState): boolean {
  return OPEN_STATES.includes(state)
}

/** Colour family a state badge uses; each one has a matching CSS class. */
export type Tone = 'neutral' | 'info' | 'warn' | 'danger' | 'success' | 'muted'

/**
 * Map a task state onto the palette every page shares, so one state never
 * shows up green on the board and amber in the drawer.
 *
 * @param state - task state from the ledger.
 * @returns the tone name used as a CSS class suffix.
 */
export function stateTone(state: TaskState): Tone {
  switch (state) {
    case 'draft':
    case 'queued':
      return 'neutral'
    case 'running':
    case 'submitted':
    case 'reviewing':
      return 'info'
    case 'rejected':
    case 'blocked':
      return 'warn'
    case 'escalated':
    case 'failed':
      return 'danger'
    case 'passed':
    case 'done':
      return 'success'
    case 'cancelled':
      return 'muted'
    default:
      return 'neutral'
  }
}

/**
 * Whether an ISO timestamp falls on the current local calendar day.
 *
 * @param iso - timestamp from the ledger.
 * @returns true when the timestamp is today in the browser's time zone.
 */
export function isToday(iso: string): boolean {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return false
  const now = new Date()
  return at.getFullYear() === now.getFullYear()
    && at.getMonth() === now.getMonth()
    && at.getDate() === now.getDate()
}

/**
 * Narrow one SSE payload to a chat message.
 *
 * The stream is a wire boundary, so the frame is validated instead of trusted:
 * a malformed frame is dropped and the next full message still reconciles.
 *
 * @param value - `event.data` of a `chat` SSE frame, already JSON-parsed.
 * @returns the message, or `null` when the payload does not match.
 */
export function asChatMessage(value: unknown): ChatMessage | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  const id = candidate['id']
  const role = candidate['role']
  const text = candidate['text']
  const at = candidate['at']
  const reasoning = candidate['reasoning']
  if (typeof id !== 'string' || typeof text !== 'string' || typeof at !== 'string') return null
  if (role !== 'user' && role !== 'assistant') return null
  // Reasoning is optional on the wire; a present but non-string value means the
  // frame is malformed, so it is dropped like any other field mismatch.
  if (reasoning !== undefined && typeof reasoning !== 'string') return null
  return reasoning === undefined ? { id, role, text, at } : { id, role, text, reasoning, at }
}
