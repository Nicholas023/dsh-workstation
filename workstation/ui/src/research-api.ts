/**
 * Typed same-origin client for the research mode API.
 *
 * Every route lives below `/workstation/api/research`. The frozen contracts
 * live in `workstation/src/shared/research.ts`; the type-only import keeps one
 * shape between the Host and the UI without adding a runtime dependency on
 * the Host source tree.
 *
 * GET answers are returned directly. POST answers are unwrapped from
 * `{ ok: true, result }`; a non-2xx answer becomes a `ResearchApiError` that
 * carries the Host's own message and error code.
 */
import type {
  ResearchActionName,
  ResearchAuthorizationView,
  ResearchAttemptView,
  ResearchBatchView,
  ResearchBoardView,
  ResearchConfig,
  ResearchDetailView,
  ResearchReportView,
  ResearchCheck,
} from '../../src/shared/research'
import type {
  ResearchPart35ActionName,
  ResearchPart35AttemptView,
  ResearchPart35AuthorizationView,
  ResearchPart35BoardView,
  ResearchPart35DetailView,
} from '../../src/shared/research-part35'

const RESEARCH_API = '/workstation/api/research'

/** A provider-neutral project registered for research batches. */
export interface ResearchProject {
  readonly id: string
  readonly name: string
  readonly root: string
  readonly simulated: boolean
  readonly interpreterPath: string
}

/** Body of POST /research/projects; the Host rejects any other field. */
export interface RegisterResearchProjectInput {
  readonly name: string
  readonly root: string
  readonly simulated?: boolean
  readonly interpreter?: string
}

/** Body of POST /research/import. */
export interface ImportResearchPlanInput {
  readonly projectId: string
  readonly planFile: string
  readonly dtype?: string
  readonly tag?: string
}

/** Result of importing one plan: the batch plus whether this call created it. */
export interface ImportResearchPlanResult {
  readonly batch: ResearchBatchView
  readonly created: boolean
}

/** Body of POST /research/authorize. The Host enumerates allowed resources. */
export interface AuthorizeResearchInput {
  readonly batchId: string
  readonly action: ResearchActionName
  readonly resources: readonly string[]
}

/** Body of POST /research/start: only the batch and action, never a command. */
export interface StartResearchInput {
  readonly batchId: string
  readonly action: ResearchActionName
}

/** Body of POST /research/report. */
export interface ReportResearchInput {
  readonly batchId: string
  readonly kind?: 'batch' | 'anomaly'
}

/** Result of POST /research/archive. */
export interface ArchiveResearchResult {
  readonly archiveDir: string
  readonly manifestPath: string
  readonly files: number
}

/** Result of POST /research/tick: progress checks never call a model. */
export interface ResearchTickResult {
  readonly reminders: number
  readonly modelCalls: 0
}

/** A Host refusal, carrying the structured error instead of losing it. */
export class ResearchApiError extends Error {
  readonly code: string | undefined
  readonly status: number

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ResearchApiError'
    this.status = status
    this.code = code
  }
}

/** Narrow an unknown JSON value to a plain object. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Build the error shown for a non-2xx research answer. */
function serverError(body: unknown, text: string, status: number): ResearchApiError {
  const envelope = recordOf(recordOf(body)?.['error'])
  const code = typeof envelope?.['code'] === 'string' ? envelope['code'] : undefined
  const detail = typeof envelope?.['message'] === 'string' && envelope['message'].length > 0
    ? envelope['message']
    : undefined
  const message = detail ?? (text.trim().length > 0 ? text.trim() : `请求失败（HTTP ${status}）`)
  return new ResearchApiError(message, status, code)
}

/** Build fetch options, only carrying a signal when one was supplied. */
function requestInit(method: 'GET' | 'POST' | 'PUT', body?: unknown, signal?: AbortSignal): RequestInit {
  const init: RequestInit = { method, headers: { 'content-type': 'application/json' } }
  if (body !== undefined) init.body = JSON.stringify(body)
  if (signal !== undefined) init.signal = signal
  return init
}

/** One raw request: parse JSON defensively and turn non-2xx into Host text. */
async function rawRequest<T>(path: string, init: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${RESEARCH_API}${path}`, init)
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'AbortError') throw cause
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new ResearchApiError(`无法连接工作台：${message}`, 0, 'network_error')
  }
  const text = await response.text()
  let body: unknown
  let parsed = true
  try {
    body = text.length === 0 ? undefined : JSON.parse(text) as unknown
  } catch {
    parsed = false
    body = undefined
  }
  if (!response.ok) throw serverError(body, text, response.status)
  if (!parsed) throw new ResearchApiError('服务端响应不是有效 JSON。', response.status, 'invalid_response')
  if (body === undefined) throw new ResearchApiError('服务端返回了空响应。', response.status, 'invalid_response')
  return body as T
}

/** POST and unwrap the `{ ok: true, result }` envelope promised by the Host. */
async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const answer = await rawRequest<unknown>(path, requestInit('POST', body, signal))
  const record = recordOf(answer)
  if (record?.['ok'] === true && 'result' in record) return record['result'] as T
  if (record?.['ok'] === false) {
    const envelope = recordOf(record['error'])
    const message = typeof envelope?.['message'] === 'string' ? envelope['message'] : '服务端拒绝了请求。'
    const code = typeof envelope?.['code'] === 'string' ? envelope['code'] : undefined
    throw new ResearchApiError(message, 200, code)
  }
  throw new ResearchApiError('服务端响应格式不符合约定：缺少 result。', 200, 'invalid_response')
}

/** Read the research-only switch and its summary switch. */
export function getResearchConfig(signal?: AbortSignal): Promise<ResearchConfig> {
  return rawRequest('/config', requestInit('GET', undefined, signal))
}

/** Persist the complete research settings document (never a partial patch). */
export function saveResearchConfig(config: ResearchConfig, signal?: AbortSignal): Promise<ResearchConfig> {
  return rawRequest('/config', requestInit('PUT', {
    enabled: config.enabled,
    summaryEnabled: config.summaryEnabled,
  }, signal))
}

/** Read the one-card-per-batch board. */
export function getResearchBoard(signal?: AbortSignal): Promise<ResearchBoardView> {
  return rawRequest('/board', requestInit('GET', undefined, signal))
}

/** Read one batch with its append-only audit events. */
export function getResearchDetail(batchId: string, signal?: AbortSignal): Promise<ResearchDetailView> {
  return rawRequest(`/batch/${encodeURIComponent(batchId)}`, requestInit('GET', undefined, signal))
}

/** List registered research projects. */
export async function listResearchProjects(signal?: AbortSignal): Promise<ResearchProject[]> {
  const answer = await rawRequest<{ projects: ResearchProject[] }>('/projects', requestInit('GET', undefined, signal))
  return answer.projects
}

/** Register a project root; the Host remains the only validator. */
export function registerResearchProject(input: RegisterResearchProjectInput, signal?: AbortSignal): Promise<ResearchProject> {
  return post('/projects', input, signal)
}

/** Import one plan file relative to an already registered project root. */
export function importResearchPlan(input: ImportResearchPlanInput, signal?: AbortSignal): Promise<ImportResearchPlanResult> {
  return post('/import', input, signal)
}

/** Grant one batch/action/resource combination; authorization is never global. */
export function authorizeResearch(input: AuthorizeResearchInput, signal?: AbortSignal): Promise<ResearchAuthorizationView> {
  return post('/authorize', input, signal)
}

/** Start one already-authorized action; only batchId and action are sent. */
export function startResearch(input: StartResearchInput, signal?: AbortSignal): Promise<ResearchAttemptView> {
  return post('/start', input, signal)
}

/** Ask the Host to write a local batch or anomaly report. */
export function reportResearch(input: ReportResearchInput, signal?: AbortSignal): Promise<ResearchReportView> {
  return post('/report', input, signal)
}

/** Archive a batch while preserving its source scientifically-owned results. */
export function archiveResearch(batchId: string, signal?: AbortSignal): Promise<ArchiveResearchResult> {
  return post('/archive', { batchId }, signal)
}

/** Re-check restored processes and artifacts without starting anything. */
export function recoverResearch(signal?: AbortSignal): Promise<ResearchBoardView> {
  return post('/recover', {}, signal)
}

/** Run one progress check; the result records that no model was called. */
export function tickResearch(signal?: AbortSignal): Promise<ResearchTickResult> {
  return post('/tick', {}, signal)
}

/** Body of POST /research/part35/authorize: batch, frozen action and enumerated resources. */
export interface Part35AuthorizeInput {
  readonly batchId: string
  readonly action: ResearchPart35ActionName
  readonly resources: readonly string[]
}

/** Body of POST /research/part35/start: only the batch and frozen action, never a command. */
export interface Part35StartInput {
  readonly batchId: string
  readonly action: ResearchPart35ActionName
}

/** Result of POST /research/part35/archive. */
export interface Part35ArchiveResult {
  readonly archiveDir: string
  readonly manifestPath: string
  readonly files: number
}

/** Read the Part 3.5 project/batch board (one imported project and its single batch). */
export function getPart35Board(signal?: AbortSignal): Promise<ResearchPart35BoardView> {
  return rawRequest('/part35/board', requestInit('GET', undefined, signal))
}

/** Read one Part 3.5 batch with its append-only audit events. */
export function getPart35Detail(batchId: string, signal?: AbortSignal): Promise<ResearchPart35DetailView> {
  return rawRequest(`/part35/batch/${encodeURIComponent(batchId)}`, requestInit('GET', undefined, signal))
}

/** Grant the single frozen `test` action for one Part 3.5 batch. */
export function part35Authorize(input: Part35AuthorizeInput, signal?: AbortSignal): Promise<ResearchPart35AuthorizationView> {
  return post('/part35/authorize', input, signal)
}

/** Start the already-authorized `test` action; only batchId and action are sent. */
export function part35Start(input: Part35StartInput, signal?: AbortSignal): Promise<ResearchPart35AttemptView> {
  return post('/part35/start', input, signal)
}

/** Re-check restored Part 3.5 processes and artifacts without starting anything. */
export function part35Recover(signal?: AbortSignal): Promise<ResearchPart35BoardView> {
  return post('/part35/recover', {}, signal)
}

/** Run the CPU-only verification for one Part 3.5 batch; it never touches the GPU. */
export function part35CpuCheck(batchId: string, signal?: AbortSignal): Promise<ResearchCheck[]> {
  return post('/part35/cpu-check', { batchId }, signal)
}

/** Ask the Host to write a local Part 3.5 batch or anomaly report. */
export function part35Report(batchId: string, kind?: 'batch' | 'anomaly', signal?: AbortSignal): Promise<ResearchReportView> {
  const body = kind === undefined ? { batchId } : { batchId, kind }
  return post('/part35/report', body, signal)
}

/** Archive a Part 3.5 batch while preserving its source-owned results. */
export function part35Archive(batchId: string, signal?: AbortSignal): Promise<Part35ArchiveResult> {
  return post('/part35/archive', { batchId }, signal)
}

/** Re-export the frozen shared DTOs for page modules that sit beside the API client. */
export type {
  ResearchActionName,
  ResearchAnomaly,
  ResearchAuthorizationView,
  ResearchAttemptView,
  ResearchBatchView,
  ResearchBoardView,
  ResearchCheck,
  ResearchConfig,
  ResearchDetailView,
  ResearchReportView,
  ResearchSubtaskName,
  ResearchSubtaskView,
  ResearchTaskState,
  ResearchVerificationState,
} from '../../src/shared/research'

export type {
  ResearchComparison,
  ResearchCriteriaSummary,
  ResearchExternalRun,
  ResearchIntegrity,
  ResearchManualReview,
  ResearchModelAsset,
  ResearchOrigin,
  ResearchPart35ActionName,
  ResearchPart35Anomaly,
  ResearchPart35AttemptView,
  ResearchPart35AuthorizationView,
  ResearchPart35BatchView,
  ResearchPart35BoardView,
  ResearchPart35DetailView,
  ResearchPart35SubtaskName,
  ResearchPart35SubtaskView,
  ResearchProjectProfile,
  ResearchScientific,
  ResearchStageRow,
} from '../../src/shared/research-part35'
