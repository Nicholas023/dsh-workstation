/**
 * HTTP API the workbench Client reads. The API is deliberately small: board,
 * one task's detail, a few lifecycle actions, settings, the main-session chat
 * (history, send, model switch, reset, live stream), and the model catalog.
 * Everything goes through the same in-process services the tools use, so the
 * board cannot show a state the ledger does not hold and the chat cannot show a
 * message the session log does not hold.
 *
 * @module dsh-workstation/host/http
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { BoardPage, ChatStats, ModelSnapshot, ReviewRecord, TaskRecord, TaskReport, WorkstationSettings } from '../shared/types.ts'
import type { BackupResult } from './backup.ts'
import type { StateEvent } from './ledger.ts'
import type { ResearchService } from './research-service.ts'
import { routeResearch } from './research-http.ts'
import type { ResearchPart35Service } from './research-part35-service.ts'
import { routeResearchPart35 } from './research-part35-http.ts'

/** Actions the board may request from the Host. */
export type BoardAction = 'stop' | 'retry' | 'cancel' | 'continue' | 'terminate'

/** Upper bound of one chat prompt, in UTF-16 code units. */
export const MAX_CHAT_CHARS = 20_000

/** One main-session message as the workbench Client renders it. */
export interface ChatMessage {
  /** Message identity from the session log; stable while the session exists. */
  readonly id: string
  /** Who produced the message; injected context and tool traffic never appear here. */
  readonly role: 'user' | 'assistant'
  /** Concatenated `text` blocks of the message content. */
  readonly text: string
  /**
   * Concatenated `reasoning` blocks of the message content, so a reloaded
   * history still shows the thinking the live stream showed.
   *
   * Absent for user messages and for assistant messages that reasoned nothing;
   * never an empty string, so `reasoning === undefined` is the whole test.
   */
  readonly reasoning?: string
  /** Event time as an ISO 8601 instant. */
  readonly at: string
}

/** One model switch requested from the chat header. */
export interface ChatModelPatch {
  /** Provider route key; must be non-empty. */
  readonly provider: string
  /** Provider-owned model id; must be non-empty. */
  readonly model: string
  /** Adapter-owned reasoning effort; omission follows the provider default. */
  readonly reasoningEffort?: string
}

/** One selectable reasoning effort of a model route. */
export interface ModelEffort {
  /** Opaque value a settings save writes back as `ModelSnapshot.reasoningEffort`. */
  readonly id: string
  /** Human-readable effort name for selectors. */
  readonly name: string
  /** Marks the route's adapter-configured default effort. */
  readonly default?: boolean
}

/** One provider/model route the settings page may select. */
export interface ModelInfo {
  /** Provider route key. */
  readonly provider: string
  /** Human-readable provider name. */
  readonly providerName: string
  /** Model id passed back as `ModelSnapshot.model`. */
  readonly id: string
  /** Human-readable model name. */
  readonly name: string
  /** Maximum combined request and response context, when the adapter advertises one. */
  readonly contextWindow?: number
  /** Per-request output cap the adapter materializes when a caller omits one. */
  readonly maxTokens?: number
  /** Supported reasoning efforts, least to greatest. */
  readonly efforts: readonly ModelEffort[]
}

/** One transcript delta of the assistant stream, as the chat page renders it. */
export interface ChatDelta {
  /** `text` is answer copy; `reasoning` is the model's thinking, folded separately. */
  readonly kind: 'text' | 'reasoning'
  /** Incremental text; the page appends it to the matching kind of the same step. */
  readonly text: string
  /** Turn owning the attempt that produced this delta. */
  readonly turn: number
  /** Step owning the attempt that produced this delta. */
  readonly step: number
}

/** One frame of the chat Server-Sent Events stream. */
export type ChatStreamEvent =
  | { readonly type: 'message'; readonly data: ChatMessage }
  | { readonly type: 'delta'; readonly data: ChatDelta }
  | { readonly type: 'turn-end'; readonly data: { readonly turn: number; readonly reason: string } }
  | { readonly type: 'board'; readonly data: { readonly total: number } }

/** The Host-facing API the HTTP layer exposes. */
export interface WorkstationApi {
  /**
   * Service health, onboarding state, and restart-recovery progress.
   *
   * `restoring` is true while unfinished tasks are being resumed, and `ready`
   * becomes true once the main session exists. Both are additive fields: a
   * client that only reads `ok`/`needsSetup` keeps working.
   */
  health(): {
    readonly ok: boolean
    readonly needsSetup: boolean
    readonly version: string
    readonly restoring: boolean
    readonly ready: boolean
  }
  /** Board page. */
  board(query: { readonly states?: readonly string[]; readonly limit?: number; readonly offset?: number }): BoardPage
  /** One task with its reports, reviews, and audit trail. */
  detail(id: string): { readonly task: TaskRecord; readonly reports: readonly TaskReport[]; readonly reviews: readonly ReviewRecord[]; readonly events: readonly StateEvent[] } | undefined
  /** Run a lifecycle action on a task. */
  act(id: string, action: BoardAction): Promise<unknown>
  /** Current settings. */
  settings(): WorkstationSettings
  /** Save settings. */
  saveSettings(next: WorkstationSettings): Promise<WorkstationSettings>
  /**
   * 备份工作台数据目录：`tasks/`、`settings.json`、`workstation.sqlite`
   * 复制到 `<dataDir>/backups/<yyyyMMdd-HHmmss>/`。
   *
   * 数据库副本由 `VACUUM INTO` 生成，因此台账以 WAL 模式开着时拿到的仍是一份
   * 自洽的单文件快照；失败以抛错表达，由路由转成结构化错误。
   * @returns 备份目录的绝对路径与已写入文件（相对该目录）。
   */
  backup(): Promise<BackupResult>
  /** Main-session chat history, oldest message first. */
  chatHistory(): { readonly messages: readonly ChatMessage[] }
  /**
   * Whole-log statistics of the live main session.
   *
   * A session that was never created answers all zeros instead of failing, so
   * the composer strip renders before the first turn.
   */
  chatStats(): ChatStats
  /**
   * Deliver one user prompt to the main session.
   * @param text - non-empty prompt of at most {@link MAX_CHAT_CHARS} characters.
   */
  sendChat(text: string): Promise<void>
  /** Id of the main session the chat endpoints currently read and stream. */
  mainSessionId(): string
  /**
   * Reset the main session context: retire the live main session and start a
   * fresh conversation under a new id. Nothing is deleted.
   * @returns the id of the new main session.
   */
  resetChat(): Promise<string>
  /**
   * Switch the main session's model and make it the workbench default.
   *
   * Settings and the live session change together, so a successful call means
   * the running conversation already uses the new route and every session
   * created later starts on it.
   * @param patch - provider, model, and optional reasoning effort.
   * @returns the model the Host stored as the main role's model.
   */
  chatModel(patch: ChatModelPatch): Promise<ModelSnapshot>
  /** Every provider/model route the LLM service currently advertises. */
  models(): Promise<{ readonly models: readonly ModelInfo[] }>
}

/** Base path of the workbench API. */
export const API_PREFIX = '/workstation/api'

/** Register the API on the host's loopback web server. */
export function registerHttp(ctx: Context, api: WorkstationApi, research?: ResearchService, part35?: ResearchPart35Service): () => void {
  return ctx.webServer.register({
    kind: 'prefix',
    auth: 'anonymous',
    path: '/workstation',
    handler: async (req, res) => {
      try {
        await route(req, res, ctx, api, research, part35)
      } catch (error) {
        json(res, 500, { ok: false, error: { code: 'internal', message: String(error) } })
      }
    },
  })
}

/** Route one request; every branch answers with JSON except the chat stream. */
async function route(req: IncomingMessage, res: ServerResponse, ctx: Context, api: WorkstationApi, research?: ResearchService, part35?: ResearchPart35Service): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname.replace(/\/+$/, '')
  const method = req.method ?? 'GET'

  // Only same-origin requests may mutate or read the board.
  if (!sameOrigin(req)) {
    json(res, 403, { ok: false, error: { code: 'forbidden', message: 'same-origin request required' } })
    return
  }

  // The research surface is separate: disabled mode is enforced inside its
  // service, and its handlers validate their own bounded bodies.
  // The Part 3.5 router must be tried first: the generic research prefix also
  // matches /workstation/api/research/part35/*.
  if (part35 !== undefined && await routeResearchPart35(req, res, url, part35)) return
  if (research !== undefined && await routeResearch(req, res, url, research)) return

  if (method === 'GET' && path === `${API_PREFIX}/health`) {
    json(res, 200, api.health())
    return
  }

  if (method === 'GET' && path === `${API_PREFIX}/board`) {
    const states = url.searchParams.get('states')?.split(',').map(value => value.trim()).filter(Boolean)
    json(res, 200, api.board({
      ...(states === undefined || states.length === 0 ? {} : { states }),
      limit: numberParam(url, 'limit', 200),
      offset: numberParam(url, 'offset', 0),
    }))
    return
  }

  if (method === 'GET' && path.startsWith(`${API_PREFIX}/task/`)) {
    const id = decodeURIComponent(path.slice(`${API_PREFIX}/task/`.length))
    const detail = api.detail(id)
    if (detail === undefined) {
      json(res, 404, { ok: false, error: { code: 'not_found', message: `task not found: ${id}` } })
      return
    }
    json(res, 200, detail)
    return
  }

  if (method === 'POST' && path.startsWith(`${API_PREFIX}/task/`) && path.endsWith('/action')) {
    const id = decodeURIComponent(path.slice(`${API_PREFIX}/task/`.length, -'/action'.length))
    const body = await readJson(req)
    const action = (body as { action?: unknown }).action
    if (!isBoardAction(action)) {
      json(res, 400, { ok: false, error: { code: 'bad_request', message: 'action must be one of stop, retry, cancel, continue, terminate' } })
      return
    }
    json(res, 200, { ok: true, result: await api.act(id, action) })
    return
  }

  if (path === `${API_PREFIX}/settings`) {
    if (method === 'GET') {
      json(res, 200, api.settings())
      return
    }
    if (method === 'PUT') {
      json(res, 200, await api.saveSettings(await readJson(req) as WorkstationSettings))
      return
    }
  }

  // 数据备份：把 tasks/、settings.json、workstation.sqlite 写进带时间戳的目录。
  // 失败必须是这条路由自己的结构化错误，不能落到最外层的 internal。
  if (method === 'POST' && path === `${API_PREFIX}/backup`) {
    try {
      json(res, 200, await api.backup())
    } catch (error) {
      json(res, 500, { ok: false, error: { code: 'backup_failed', message: error instanceof Error ? error.message : String(error) } })
    }
    return
  }

  // Reset the main session context (a fresh conversation, not a compaction).
  if (method === 'POST' && path === `${API_PREFIX}/chat/reset`) {
    json(res, 200, { ok: true, sessionId: await api.resetChat() })
    return
  }

  // Switch the main session's model: one call writes the workbench default and
  // applies it to the conversation that is live, so the picker can no longer
  // leave the two on different routes. The body is untrusted input, so an empty
  // or non-string field is answered here instead of reaching settings.
  if (method === 'POST' && path === `${API_PREFIX}/chat/model`) {
    const patch = chatModelPatchOf(await readJson(req))
    if (patch === undefined) {
      json(res, 400, {
        ok: false,
        error: { code: 'bad_request', message: 'provider and model must be non-empty strings; reasoningEffort must be a non-empty string when present' },
      })
      return
    }
    try {
      json(res, 200, { ok: true, model: await api.chatModel(patch) })
    } catch (error) {
      json(res, 500, {
        ok: false,
        error: { code: 'model_switch_failed', message: error instanceof Error ? error.message : String(error) },
      })
    }
    return
  }

  // Chat history of the live main session; a session that never ran answers empty.
  if (method === 'GET' && path === `${API_PREFIX}/chat/history`) {
    json(res, 200, api.chatHistory())
    return
  }

  // Composer statistics: whole-log counts plus the latest usage and occupancy.
  if (method === 'GET' && path === `${API_PREFIX}/chat/stats`) {
    json(res, 200, api.chatStats())
    return
  }

  // One user prompt into the main session. Validation happens here because
  // this is the untrusted-input boundary; the runtime re-checks the same bound.
  if (method === 'POST' && path === `${API_PREFIX}/chat/message`) {
    const body = await readJson(req)
    const text = (body as { text?: unknown }).text
    if (typeof text !== 'string' || text.trim().length === 0) {
      json(res, 400, { ok: false, error: { code: 'bad_request', message: 'text must be a non-empty string' } })
      return
    }
    if (text.length > MAX_CHAT_CHARS) {
      json(res, 400, { ok: false, error: { code: 'bad_request', message: `text must be at most ${String(MAX_CHAT_CHARS)} characters` } })
      return
    }
    await api.sendChat(text)
    json(res, 200, { ok: true })
    return
  }

  // Live main-session events; this branch owns the response until the client
  // closes, so it never falls through to the JSON error below.
  if (method === 'GET' && path === `${API_PREFIX}/chat/stream`) {
    await streamChat(ctx, res, api)
    return
  }

  // Model catalog for the settings page. Discovery failures inside one
  // provider are swallowed by the runtime, so this branch cannot 500.
  if (method === 'GET' && path === `${API_PREFIX}/models`) {
    json(res, 200, await api.models())
    return
  }

  json(res, 404, { ok: false, error: { code: 'not_found', message: `no route for ${method} ${path}` } })
}

/**
 * Answer `GET /chat/stream` with the main session's live events as Server-Sent
 * Events. Three planes travel: the human's prompts and the assembled assistant
 * message (`message`), the assistant's live answer and thinking (`delta`), and
 * turn ends plus the board total. Every other session event carries context the
 * chat does not render.
 *
 * The response stays open until the client disconnects; the returned promise
 * settles on that close so the route handler keeps ownership of the socket.
 * @param ctx - host context whose `session/event` and `agent/assistant-stream` the stream observes.
 * @param res - response streaming the frames.
 * @param api - board reader used for the header's task total.
 */
async function streamChat(ctx: Context, res: ServerResponse, api: WorkstationApi): Promise<void> {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  // Reconnect delay the browser honors after a dropped stream.
  res.write('retry: 2000\n\n')

  /** Set once the client is gone; writes after it are dropped, never thrown. */
  let closed = false
  /** Write one `chat` frame; the JSON payload is one line by construction. */
  const push = (event: ChatStreamEvent): void => {
    if (closed) return
    res.write(`event: chat\ndata: ${JSON.stringify(event)}\n\n`)
  }
  /** Push the total the workbench header shows. */
  const pushBoard = (): void => {
    push({ type: 'board', data: { total: api.board({ limit: 0 }).total } })
  }

  // Seed the board so a freshly opened page does not wait for the next turn.
  pushBoard()
  const dispose = ctx.on('session/event', (session, event) => {
    // Read the live id per event: a reset retires the old generation, and its
    // late events must not reach a page that already shows the new context.
    if (session.header.id !== api.mainSessionId()) return
    const message = chatMessageOf(event)
    if (message !== undefined) {
      push({ type: 'message', data: message })
      return
    }
    if (event.type !== 'turn/end') return
    push({ type: 'turn-end', data: { turn: event.data.turn, reason: event.data.reason.kind } })
    // Task states only move inside turns, so the count refreshes with them.
    pushBoard()
  })

  // Live copy is a separate, process-local plane: the durable `message` frame
  // still arrives from `session/event` once the attempt settles.
  const attempts = new Map<string, { readonly turn: number; readonly step: number }>()
  const disposeStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    // Filter on the live main id so worker, reviewer, and retired generations
    // never leak into this page's stream.
    if (agent.id !== api.mainSessionId()) return
    const delta = chatDeltaOf(frame, attempts)
    if (delta !== undefined) push({ type: 'delta', data: delta })
  })

  await new Promise<void>((resolve) => {
    /** Release the observers and the socket exactly once, on close or error. */
    const cleanup = (): void => {
      if (closed) return
      closed = true
      disposeStream()
      dispose()
      res.end()
      resolve()
    }
    res.once('close', cleanup)
    res.once('error', cleanup)
  })
}

/**
 * Project one `agent/assistant-stream` frame onto a chat delta.
 *
 * Only `start`, `chunk`, and `end` frames exist. The `start` frame is the only
 * one carrying the turn and step, so it records the attempt position and the
 * chunk frames look it up; `end` retires that record. Chunk kinds without user
 * copy (block boundaries, tool-call arguments, usage, finish) yield no delta.
 * The loop streams thinking as its own `reasoning-delta`, so a chunk that is
 * not reasoning is answer text by construction.
 * @param frame - one ordered start, chunk, or end publication.
 * @param attempts - per-connection attempt positions, updated in place.
 * @returns the delta the page should append, or `undefined` for this frame.
 */
export function chatDeltaOf(
  frame: AssistantStreamFrame,
  attempts: Map<string, { readonly turn: number; readonly step: number }>,
): ChatDelta | undefined {
  const attempt = String(frame.attemptId)
  if (frame.type === 'start') {
    attempts.set(attempt, { turn: frame.turn, step: frame.step })
    return undefined
  }
  if (frame.type === 'end') {
    attempts.delete(attempt)
    return undefined
  }
  const chunk = frame.chunk
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return undefined
  if (chunk.text.length === 0) return undefined
  // A start frame precedes its first chunk on one attempt; the fallback only
  // guards a page that joined mid-attempt.
  const position = attempts.get(attempt) ?? { turn: 0, step: 0 }
  return {
    kind: chunk.type === 'reasoning-delta' ? 'reasoning' : 'text',
    text: chunk.text,
    turn: position.turn,
    step: position.step,
  }
}

/**
 * Project one session event onto a chat message.
 *
 * `user/message` is the model-visible user surface, which also carries
 * `agent.inject()` context (ledger reminders, file notices, scheduled wakes);
 * only a direct human prompt (`source.kind === 'user'`) is chat copy. Assistant
 * messages yield their text blocks plus their reasoning blocks, which the chat
 * page folds above the answer; tool calls stay out.
 * @param event - any session event.
 * @returns the chat message, or `undefined` for events the chat does not show.
 */
export function chatMessageOf(event: SessionEvent): ChatMessage | undefined {
  if (event.type === 'user/message') {
    if (event.data.source.kind !== 'user') return undefined
    return chatMessageOfContent(String(event.data.id), 'user', event.data.content, event.time)
  }
  if (event.type === 'assistant/message') {
    return chatMessageOfContent(String(event.data.message.id), 'assistant', event.data.message.content, event.time)
  }
  return undefined
}

/** Build one chat message, dropping content with no text a bubble could show. */
function chatMessageOfContent(
  id: string,
  role: ChatMessage['role'],
  content: readonly ContentBlock[],
  time: number,
): ChatMessage | undefined {
  const text = textOf(content)
  if (text.trim().length === 0) return undefined
  const at = new Date(time).toISOString()
  // History replay folds the same thinking the live stream folded, so a
  // reloaded assistant message keeps its reasoning instead of losing it.
  const reasoning = role === 'assistant' ? reasoningOf(content) : ''
  return reasoning.length === 0 ? { id, role, text, at } : { id, role, text, reasoning, at }
}

/** Concatenate the message's text blocks; images and tool calls are not chat copy. */
function textOf(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Concatenate the message's reasoning blocks in order; other block types are not thinking. */
function reasoningOf(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'reasoning') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Accept only requests whose Origin matches the live loopback authority. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  const host = req.headers.host
  if (host === undefined) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** Read an integer query parameter with a default. */
function numberParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name)
  if (raw === null) return fallback
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/** Read a bounded JSON body. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > 1_000_000) throw new Error('request body exceeds 1 MB')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text.length === 0 ? {} : JSON.parse(text)
}

/** Write a JSON response. */
function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/** Narrow an unknown value to a board action. */
function isBoardAction(value: unknown): value is BoardAction {
  return value === 'stop' || value === 'retry' || value === 'cancel' || value === 'continue' || value === 'terminate'
}

/**
 * Validate one `POST /chat/model` body.
 *
 * The body crosses the HTTP boundary, so each field is checked instead of
 * trusted: an empty provider or model would be persisted as the workbench
 * default and then fail the model selection projection the next time a session
 * starts. Whitespace is trimmed before the check so a blank string cannot slip
 * through, and an absent or blank effort is dropped rather than stored as an
 * empty choice.
 * @param value - parsed JSON body of the request.
 * @returns the validated pair, or `undefined` when the body is unusable.
 */
function chatModelPatchOf(value: unknown): ChatModelPatch | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { readonly provider?: unknown; readonly model?: unknown; readonly reasoningEffort?: unknown }
  const provider = typeof record.provider === 'string' ? record.provider.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  if (provider.length === 0 || model.length === 0) return undefined
  if (record.reasoningEffort !== undefined && typeof record.reasoningEffort !== 'string') return undefined
  const effort = typeof record.reasoningEffort === 'string' ? record.reasoningEffort.trim() : ''
  return {
    provider,
    model,
    ...(effort.length === 0 ? {} : { reasoningEffort: effort }),
  }
}
