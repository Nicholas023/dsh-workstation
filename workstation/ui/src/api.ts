/**
 * Thin fetch layer over the workbench Host API.
 *
 * Every call is same-origin under `/workstation/api`; the Host is the only
 * writer of the ledger, so responses are trusted as declared by `types.ts`.
 * Failures surface as `Error` with the Host's structured message, which the
 * pages render verbatim — a missing endpoint must never look like success.
 */
import type {
  BoardPage, ChatDelta, ChatEvent, ChatMessage, ChatStats, ModelInfo, ModelSnapshot, TaskDetail, TaskState, WorkstationSettings,
} from './types'

const API = '/workstation/api'

/** Build request options that only carry a signal when one was supplied. */
function withSignal(signal?: AbortSignal): RequestInit {
  return signal === undefined ? {} : { signal }
}

/**
 * JSON request helper; a non-2xx answer becomes a readable `Error`.
 *
 * @param path - API path below `/workstation/api`.
 * @param init - optional fetch options (method, body, signal).
 * @returns the parsed JSON body.
 */
export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const text = await response.text()
  const body = text.length === 0 ? undefined : JSON.parse(text) as unknown
  if (!response.ok) {
    const message = body !== null && typeof body === 'object' && 'error' in body
      ? String((body as { error: { message?: unknown } }).error.message ?? text)
      : text
    throw new Error(message || `HTTP ${response.status}`)
  }
  return body as T
}

/**
 * Read Host health and onboarding state.
 *
 * @param signal - abort signal owned by the polling page.
 * @returns `{ ok, needsSetup, version }`.
 */
export function health(signal?: AbortSignal): Promise<{ ok: boolean; needsSetup: boolean; version: string }> {
  return request('/health', withSignal(signal))
}

/**
 * Read one board page.
 *
 * @param states - states to include; `null` asks the Host for every state.
 * @param limit - maximum number of records in the page.
 * @param signal - abort signal owned by the polling page.
 * @returns the page plus the unfiltered total.
 */
export function board(states: TaskState[] | null, limit = 200, signal?: AbortSignal): Promise<BoardPage> {
  const query = states === null ? `?limit=${limit}` : `?limit=${limit}&states=${states.join(',')}`
  return request(`/board${query}`, withSignal(signal))
}

/**
 * Read one task with its reports, reviews, and audit trail.
 *
 * @param id - task id such as `TASK-0001`.
 * @param signal - abort signal owned by the polling page.
 * @returns the task detail record.
 */
export function taskDetail(id: string, signal?: AbortSignal): Promise<TaskDetail> {
  return request(`/task/${encodeURIComponent(id)}`, withSignal(signal))
}

/**
 * Ask the Host to run one lifecycle action on a task.
 *
 * @param id - task id the action applies to.
 * @param action - one of `stop`, `retry`, `cancel`, `continue`, `terminate`.
 * @returns whatever the Host reports for the action.
 */
export function act(id: string, action: string): Promise<unknown> {
  return request(`/task/${encodeURIComponent(id)}/action`, { method: 'POST', body: JSON.stringify({ action }) })
}

/**
 * Read the persisted workbench settings.
 *
 * @param signal - abort signal owned by the loading page.
 * @returns the complete settings document.
 */
export function settings(signal?: AbortSignal): Promise<WorkstationSettings> {
  return request('/settings', withSignal(signal))
}

/**
 * Persist a complete settings document.
 *
 * The Host stores the whole document, so the caller must send back the
 * object it read, with only the edited fields replaced.
 *
 * @param next - absolute settings, never a patch.
 * @returns the settings the Host actually stored.
 */
export function saveSettings(next: WorkstationSettings): Promise<WorkstationSettings> {
  return request('/settings', { method: 'PUT', body: JSON.stringify(next) })
}

/**
 * Ask the Host for one timestamped backup of the workbench data directory.
 *
 * The Host copies `tasks/`, `settings.json`, and a snapshot of
 * `workstation.sqlite` into `<dataDir>/backups/<yyyyMMdd-HHmmss>/`; a failed
 * run answers a structured error, which becomes an `Error` carrying the Host's
 * own message. The request takes no input.
 *
 * @returns the completed backup directory and the files it contains, relative
 *   to that directory.
 */
export function backup(): Promise<{ ok: true; path: string; files: string[] }> {
  return request('/backup', { method: 'POST', body: JSON.stringify({}) })
}

/**
 * Read every provider/model route the Host has configured.
 *
 * @param signal - abort signal owned by the loading page.
 * @returns the flat model list; grouping by provider is a UI concern.
 */
export function models(signal?: AbortSignal): Promise<{ models: ModelInfo[] }> {
  return request('/models', withSignal(signal))
}

/**
 * Read the persisted history of the single main conversation.
 *
 * @param signal - abort signal owned by the loading page.
 * @returns the messages in transcript order.
 */
export function chatHistory(signal?: AbortSignal): Promise<{ messages: ChatMessage[] }> {
  return request('/chat/history', withSignal(signal))
}

/**
 * Send one user turn to the main conversation.
 *
 * @param text - message text, already trimmed by the caller.
 * @returns `{ ok: true }` once the Host accepted the turn.
 */
export function sendChat(text: string): Promise<{ ok: boolean }> {
  return request('/chat/message', { method: 'POST', body: JSON.stringify({ text }) })
}

/**
 * Ask the Host to clear the main session's context.
 *
 * The contract does not guarantee this endpoint; the chat page shows the
 * Host's own error when it is unavailable instead of pretending to reset.
 *
 * @returns `{ ok: true }` once the Host accepted the reset.
 */
export function resetChat(): Promise<{ ok: boolean }> {
  return request('/chat/reset', { method: 'POST', body: JSON.stringify({}) })
}

/**
 * Read the whole-log statistics of the main conversation.
 *
 * @param signal - abort signal owned by the polling page.
 * @returns counts, token totals, and context occupancy for the composer strip.
 */
export function chatStats(signal?: AbortSignal): Promise<ChatStats> {
  return request('/chat/stats', withSignal(signal))
}

/**
 * Switch the model of the main conversation.
 *
 * The Host owns this choice: one request writes the workbench default for the
 * main role and applies it to the session that is running, so a successful
 * answer means both changed. The caller adopts the returned model instead of
 * assuming its own patch won.
 *
 * @param patch - provider, model, and optional reasoning effort; a blank effort
 *   means "follow the provider default".
 * @returns the model the Host stored as the main role's model.
 */
export function setChatModel(patch: {
  provider: string
  model: string
  reasoningEffort?: string
}): Promise<{ ok: true; model: ModelSnapshot }> {
  return request('/chat/model', { method: 'POST', body: JSON.stringify(patch) })
}

/**
 * Narrow one SSE payload to a transcript delta.
 *
 * The stream is a wire boundary, so the frame is validated instead of trusted:
 * a malformed frame is dropped and the assembled message still reconciles the
 * transcript.
 *
 * @param value - `event.data` of a `chat` SSE frame, already JSON-parsed.
 * @returns the delta, or `null` when the payload does not match.
 */
export function asChatDelta(value: unknown): ChatDelta | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  const kind = candidate['kind']
  const text = candidate['text']
  const turn = candidate['turn']
  const step = candidate['step']
  if (kind !== 'text' && kind !== 'reasoning') return null
  if (typeof text !== 'string' || typeof turn !== 'number' || typeof step !== 'number') return null
  return { kind, text, turn, step }
}

/**
 * Open the main-session SSE stream.
 *
 * @param onEvent - called for every parsed `chat` frame.
 * @param onError - called when the stream drops; `EventSource` reconnects on
 *   its own, so the caller only has to show a "reconnecting" hint.
 * @returns the disposer that closes the stream.
 */
export function openChatStream(onEvent: (event: ChatEvent) => void, onError?: () => void): () => void {
  const source = new EventSource(`${API}/chat/stream`)
  const handle = (event: MessageEvent<string>): void => {
    try {
      onEvent(JSON.parse(event.data) as ChatEvent)
    } catch {
      // A malformed frame is ignored; the next full message still reconciles.
    }
  }
  source.onmessage = handle
  source.addEventListener('chat', handle)
  if (onError !== undefined) source.onerror = () => { onError() }
  return () => { source.close() }
}

/**
 * Last path segment of a file-system path, Windows or POSIX.
 *
 * @param path - absolute or relative path as the Host stores it.
 * @returns the final segment without trailing separators.
 */
export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return cut === -1 ? trimmed : trimmed.slice(cut + 1)
}

/**
 * Format an ISO timestamp as "刚刚 / N 分钟前 / N 小时前 / N 天前".
 *
 * @param iso - timestamp from the ledger.
 * @returns a short relative age, or the raw value when it cannot be parsed.
 */
export function relativeTime(iso: string): string {
  const delta = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(delta) || delta < 0) return iso
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}
