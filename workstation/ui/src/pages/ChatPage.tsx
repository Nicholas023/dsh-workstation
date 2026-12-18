/**
 * Main conversation page.
 *
 * One conversation, one input, and a compact strip of the three most recently
 * active unfinished tasks underneath. The transcript comes from
 * `GET /chat/history`, new turns arrive over the SSE stream, and the model
 * selector switches the main session through `POST /chat/model`, which changes
 * the workbench default and the live conversation together. Anything the Host
 * does not provide (for example a missing reset endpoint) is shown as an error
 * banner instead of being simulated.
 *
 * Assistant answers render through the minimal Markdown renderer in
 * `../markdown`; user turns and thinking text stay plain so a message the user
 * typed is never reformatted.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import {
  asChatDelta, basename, board, chatHistory, chatStats, models, openChatStream, relativeTime, resetChat,
  sendChat, setChatModel, settings,
} from '../api'
import { ModelPicker } from '../components/ModelPicker'
import { asChatMessage, describeError, isOpenState, stateTone, truncate, useLoaded, usePolled } from '../lib'
import { Markdown } from '../markdown'
import type { ChatMessage, ChatStats, ModelInfo, ModelSnapshot, WorkstationSettings } from '../types'
import { STATE_LABELS } from '../types'
import { SetupCard } from './SetupCard'

/** Id prefix of a message the page added before the Host echoed it back. */
const LOCAL_PREFIX = 'local-'

/** How long the page waits for a `turn-end` frame before unlocking the input. */
const TURN_TIMEOUT_MS = 180_000

/** Live assistant bubble: one attempt's answer and thinking, both still growing. */
interface StreamDraft {
  /** Turn owning this attempt. */
  readonly turn: number
  /** Step owning this attempt; a new step starts a new bubble. */
  readonly step: number
  /** Answer text appended so far. */
  readonly text: string
  /** Thinking text appended so far. */
  readonly reasoning: string
}

/** Compact token count: `987`, `12.3K`, `83.7M`. */
function formatTokens(value: number): string {
  const round = (scaled: number): string => scaled.toFixed(1).replace(/\.0$/, '')
  if (value >= 1_000_000) return `${round(value / 1_000_000)}M`
  if (value >= 1_000) return `${round(value / 1_000)}K`
  return String(Math.round(value))
}

/** Integer percentage, clamped to 0..100. */
function formatPercent(ratio: number): string {
  return `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`
}

/**
 * Place an incoming message in the transcript.
 *
 * Three cases matter: the message is already known (replace it), it reconciled
 * an optimistic user bubble (replace that one instead of appending a clone), or
 * it is new (append).
 *
 * @param previous - transcript rendered so far.
 * @param incoming - message delivered by the stream.
 * @returns the next transcript.
 */
function mergeMessage(previous: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  if (previous.some(message => message.id === incoming.id)) {
    return previous.map(message => (message.id === incoming.id ? incoming : message))
  }
  const localIndex = previous.findIndex(message => (
    message.id.startsWith(LOCAL_PREFIX) && message.role === incoming.role && message.text === incoming.text
  ))
  if (localIndex >= 0) {
    const next = previous.slice()
    next[localIndex] = incoming
    return next
  }
  return [...previous, incoming]
}

/** Props of {@link ChatPage}. */
export interface ChatPageProps {
  /** True while the Host reports that onboarding is still required. */
  readonly needsSetup: boolean
  /** Hide the onboarding card for this browser session. */
  readonly onDismissSetup: () => void
  /** Open the board with one task's drawer already expanded. */
  readonly onOpenTask: (id: string) => void
  /** Navigate to the settings page. */
  readonly onOpenSettings: () => void
}

/** Header data loaded once: available models and the main-role settings. */
interface ChatHeaderData {
  readonly modelList: ModelInfo[]
  readonly doc: WorkstationSettings | undefined
  readonly modelError: string | undefined
  readonly settingsError: string | undefined
}

/**
 * Render the main conversation page.
 *
 * @param props - onboarding state and navigation callbacks.
 * @returns the page element.
 */
export function ChatPage(props: ChatPageProps): ReactElement {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [historyError, setHistoryError] = useState<string | undefined>(undefined)
  const [streamIssue, setStreamIssue] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [savingModel, setSavingModel] = useState(false)
  const [settingsDoc, setSettingsDoc] = useState<WorkstationSettings | undefined>(undefined)
  const [stream, setStreamState] = useState<StreamDraft | undefined>(undefined)
  /** Mirrors `stream` for handlers that must read it without waiting for a render. */
  const streamRef = useRef<StreamDraft | undefined>(undefined)
  /** Thinking text kept after a settlement, keyed by the message id it belongs to. */
  const [thinkingById, setThinkingById] = useState<Record<string, string>>({})
  const [tokensPerSecond, setTokensPerSecond] = useState<number | undefined>(undefined)
  /** Previous statistics sample, used to derive tokens per second. */
  const previousStats = useRef<{ readonly tokens: number; readonly sampledAt: number } | undefined>(undefined)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const messagesRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  /** Whether the next transcript growth should keep the latest message in view. */
  const followRef = useRef(true)
  const [following, setFollowing] = useState(true)

  /** Write the live draft to both the ref and the render state. */
  const setStream = useCallback((next: StreamDraft | undefined): void => {
    streamRef.current = next
    setStreamState(next)
  }, [])

  const loadHeader = useCallback(async (signal: AbortSignal): Promise<ChatHeaderData> => {
    let modelList: ModelInfo[] = []
    let modelError: string | undefined
    let doc: WorkstationSettings | undefined
    let settingsError: string | undefined
    try {
      modelList = (await models(signal)).models
    } catch (cause) {
      modelError = describeError(cause)
    }
    try {
      doc = await settings(signal)
    } catch (cause) {
      settingsError = describeError(cause)
    }
    return { modelList, doc, modelError, settingsError }
  }, [])
  const header = useLoaded(loadHeader)

  const loadRecent = useCallback((signal: AbortSignal) => board(null, 300, signal), [])
  const recentPoll = usePolled(loadRecent, 3000)
  const refreshRecent = recentPoll.refresh

  const loadStats = useCallback((signal: AbortSignal) => chatStats(signal), [])
  const statsPoll = usePolled(loadStats, 2000)

  // Seed the transcript once; the stream appends every later turn.
  useEffect(() => {
    let alive = true
    chatHistory()
      .then(next => { if (alive) setMessages(next.messages) })
      .catch(cause => { if (alive) setHistoryError(describeError(cause)) })
      .finally(() => { if (alive) setHistoryLoaded(true) })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (header.data?.doc !== undefined) setSettingsDoc(header.data.doc)
  }, [header.data])

  useEffect(() => {
    const dispose = openChatStream(
      event => {
        setStreamIssue(undefined)
        if (event.type === 'delta') {
          const delta = asChatDelta(event.data)
          if (delta === null) return
          const current = streamRef.current
          // A new turn or step starts a fresh bubble; deltas never merge across
          // steps, so a later step cannot append to an earlier answer.
          if (current !== undefined && current.turn === delta.turn && current.step === delta.step) {
            setStream(delta.kind === 'text'
              ? { ...current, text: current.text + delta.text }
              : { ...current, reasoning: current.reasoning + delta.text })
          } else {
            setStream({
              turn: delta.turn,
              step: delta.step,
              text: delta.kind === 'text' ? delta.text : '',
              reasoning: delta.kind === 'reasoning' ? delta.text : '',
            })
          }
          return
        }
        if (event.type === 'message') {
          const incoming = asChatMessage(event.data)
          if (incoming === null) return
          // The durable settlement replaces the live bubble: hand its thinking
          // to the message id it settles into, then drop the draft so the copy
          // never appears twice.
          if (incoming.role === 'assistant') {
            const current = streamRef.current
            if (current !== undefined && current.reasoning.length > 0) {
              setThinkingById(previous => ({ ...previous, [incoming.id]: current.reasoning }))
            }
            setStream(undefined)
          }
          setMessages(previous => mergeMessage(previous, incoming))
          return
        }
        if (event.type === 'turn-end') {
          setStream(undefined)
          setSending(false)
          return
        }
        if (event.type === 'board') refreshRecent()
      },
      () => { setStreamIssue('实时连接已断开，浏览器会自动重连…') },
    )
    return dispose
  }, [refreshRecent, setStream])

  // Tokens per second across two consecutive samples; the first sample only
  // establishes the baseline, so nothing is shown until a second one lands.
  useEffect(() => {
    const sample = statsPoll.data
    if (sample === undefined) return
    const previous = previousStats.current
    previousStats.current = { tokens: sample.tokens, sampledAt: sample.sampledAt }
    if (previous === undefined) return
    const seconds = (sample.sampledAt - previous.sampledAt) / 1000
    if (seconds <= 0) return
    const delta = sample.tokens - previous.tokens
    setTokensPerSecond(delta <= 0 ? 0 : delta / seconds)
  }, [statsPoll.data])

  // A Host that accepts a turn but never closes it must not lock the input.
  useEffect(() => {
    if (!sending) return undefined
    const timer = window.setTimeout(() => {
      setSending(false)
      setActionError('等待主会话响应超时（180 秒），请检查 Host 的 /chat/stream。')
    }, TURN_TIMEOUT_MS)
    return () => { window.clearTimeout(timer) }
  }, [sending])

  const mainModel = settingsDoc?.roles.main.model

  /**
   * Send one main-session model to the Host and adopt the model it stored.
   *
   * The Host writes the workbench default and switches the live session in the
   * same request, so the page never writes the choice into its local settings
   * document before that answer: adopting `model` from the response is the only
   * way the two views stay equal.
   * @param next - provider, model, and effort the picker asked for.
   */
  const persistMainModel = async (next: ModelSnapshot): Promise<void> => {
    const stored = await setChatModel({
      provider: next.provider,
      model: next.model,
      ...(next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort }),
    })
    // 只在 Host 确认之后才落本地文档：模型选择器的显示值因此不会先于服务端生效。
    setSettingsDoc(previous => previous === undefined ? previous : {
      ...previous,
      roles: { ...previous.roles, main: { model: stored.model } },
    })
  }

  /** Switch the main-role model through the Host; never fakes a successful save. */
  const saveMainModel = async (patch: Partial<ModelSnapshot>): Promise<void> => {
    const current = settingsDoc
    if (current === undefined || savingModel) return
    const next: ModelSnapshot = { ...current.roles.main.model, ...patch }
    if (next.provider.length === 0 || next.model.length === 0) {
      setActionError('保存主会话模型失败：服务商和模型都不能为空')
      return
    }
    setSavingModel(true)
    setActionError(undefined)
    try {
      await persistMainModel(next)
    } catch (cause) {
      // The Host refused the switch, so the local document rolls back to the
      // snapshot this save started from and the Host's own message is shown.
      setSettingsDoc(current)
      setActionError(`保存主会话模型失败：${describeError(cause)}`)
    } finally {
      setSavingModel(false)
    }
  }

  /** Send the composer text as one user turn. */
  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (text.length === 0 || sending) return
    const local: ChatMessage = {
      id: `${LOCAL_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`,
      role: 'user',
      text,
      at: new Date().toISOString(),
    }
    setMessages(previous => [...previous, local])
    followRef.current = true
    setFollowing(true)
    setDraft('')
    setStream(undefined)
    setSending(true)
    setActionError(undefined)
    try {
      await sendChat(text)
    } catch (cause) {
      // The Host rejected the turn, so the optimistic bubble is not real.
      setMessages(previous => previous.filter(message => message.id !== local.id))
      setDraft(text)
      setSending(false)
      setActionError(`发送失败：${describeError(cause)}`)
    }
  }

  /** Clear the main session's context; failures stay visible. */
  const resetContext = async (): Promise<void> => {
    if (resetting) return
    const confirmed = window.confirm('重置主会话上下文？新会话会清空当前对话，任务账本与历史会话仍保留。')
    if (!confirmed) return
    setResetting(true)
    setActionError(undefined)
    try {
      await resetChat()
      // The Host builds the new session from the stored main model, so this
      // re-apply is normally a no-op. It runs anyway so the picker and the
      // fresh conversation cannot end up on different routes when the stored
      // choice changed while this page was open; a Host refusal is reported
      // without pretending the reset itself failed.
      const model = mainModel
      if (model !== undefined && model.provider.length > 0 && model.model.length > 0) {
        try {
          await persistMainModel(model)
        } catch (cause) {
          setActionError(`重置完成，但重新应用主会话模型失败：${describeError(cause)}`)
        }
      }
      const history = await chatHistory()
      setMessages(history.messages)
      // The retired generation's draft and thinking belong to a conversation
      // this page no longer shows.
      setStream(undefined)
      setThinkingById({})
      setHistoryError(undefined)
    } catch (cause) {
      setActionError(`重置上下文失败：${describeError(cause)}`)
    } finally {
      setResetting(false)
    }
  }

  /** Enter sends, Shift+Enter inserts a newline, IME composition never sends. */
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent.isComposing) return
    event.preventDefault()
    void send()
  }

  useEffect(() => {
    const node = scrollRef.current
    const end = messagesRef.current
    if (node === null || end === null) return
    if (!followRef.current) return
    // Keep the latest message in view instead of the task strip below it.
    const viewport = node.getBoundingClientRect()
    const delta = end.getBoundingClientRect().bottom - viewport.bottom + 24
    if (delta > 0) node.scrollTop += delta
    else if (delta < 0) node.scrollTop = Math.max(0, node.scrollTop + delta)
  }, [messages, sending, stream])

  /** Remember whether the reader is near the latest message before new content arrives. */
  const handleChatScroll = (): void => {
    const node = scrollRef.current
    const end = messagesRef.current
    if (node === null || end === null) return
    const next = end.getBoundingClientRect().bottom <= node.getBoundingClientRect().bottom + 64
    followRef.current = next
    setFollowing(current => (current === next ? current : next))
  }

  /** Return to the newest message and resume following the live stream. */
  const jumpToLatest = (): void => {
    const node = scrollRef.current
    const end = messagesRef.current
    if (node === null || end === null) return
    followRef.current = true
    setFollowing(true)
    node.scrollTo({ top: node.scrollTop + end.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom + 24, behavior: 'smooth' })
  }

  // Grow the composer with the draft, up to the stylesheet's cap, so a long
  // multi-line prompt stays readable without pushing the page off screen.
  useEffect(() => {
    const node = composerRef.current
    if (node === null) return
    node.style.height = 'auto'
    node.style.height = `${Math.min(node.scrollHeight, 220)}px`
  }, [draft])

  const openTasks = (recentPoll.data?.items ?? [])
    .filter(task => isOpenState(task.state))
    .sort((left, right) => right.lastActivityAt.localeCompare(left.lastActivityAt))
  const recentTasks = openTasks.slice(0, 3)
  const modelHint = header.data?.settingsError ?? undefined

  return (
    <div className="page">
      <header className="page-head">
        <div className="head-main">
          <h1 className="head-title">主工作会话</h1>
          <p className="head-sub">在这里下达目标；主会话负责写任务书、派发、收汇报，并把需要你决策的事带回来。</p>
        </div>
        <div className="head-actions">
          <ModelPicker
            value={mainModel}
            models={header.data?.modelList ?? []}
            disabled={settingsDoc === undefined || savingModel}
            onChange={patch => { void saveMainModel(patch) }}
          />
          <button
            type="button"
            className="btn"
            disabled={resetting}
            title="清空主会话上下文并开启新会话"
            onClick={() => { void resetContext() }}
          >
            {resetting ? '重置中…' : '重置上下文'}
          </button>
        </div>
      </header>

      {historyError !== undefined ? <p className="banner banner-error">读取对话历史失败：{historyError}</p> : null}
      {streamIssue !== undefined ? <p className="banner banner-warn">{streamIssue}</p> : null}
      {actionError !== undefined ? <p className="banner banner-error">{actionError}</p> : null}
      {modelHint !== undefined ? <p className="banner banner-warn">读取设置失败，模型选择器已禁用：{modelHint}</p> : null}

      <div className="chat-scroll" ref={scrollRef} onScroll={handleChatScroll}>
        {props.needsSetup
          ? (
            <SetupCard
              onDone={props.onDismissSetup}
              onLater={props.onDismissSetup}
              onOpenSettings={props.onOpenSettings}
            />
          )
          : null}

        <div className="messages" ref={messagesRef}>
          {!historyLoaded && historyError === undefined && messages.length === 0
            ? (
              <p className="loading-text" role="status" aria-live="polite">正在读取对话…</p>
            )
            : null}
          {historyLoaded && messages.length === 0 && historyError === undefined
            ? (
              <div className="empty-state">
                <p className="empty-title">还没有对话</p>
                <p className="head-sub">直接描述你想做的事：主会话会把它写成任务书，经你确认后派给执行会话。</p>
              </div>
            )
            : null}
          {messages.map((message) => {
            // Thinking recorded for the live bubble wins over the history copy the
            // Host replays; a message with neither renders no thinking section.
            const thinking = message.role === 'assistant'
              ? thinkingById[message.id] ?? message.reasoning
              : undefined
            return (
              <article key={message.id} className={`msg msg-${message.role}`}>
                {thinking === undefined || thinking.length === 0
                  ? null
                  : <ThinkingSection text={thinking} streaming={false} />}
                {/* 只有 assistant 正文按 Markdown 渲染；用户输入保持纯文本。 */}
                {message.role === 'assistant'
                  ? <div className="bubble"><Markdown text={message.text} /></div>
                  : <div className="bubble">{message.text}</div>}
                <span className="msg-meta">{message.role === 'user' ? '你' : '主会话'} · {relativeTime(message.at)}</span>
              </article>
            )
          })}
          {stream !== undefined && (stream.text.length > 0 || stream.reasoning.length > 0)
            ? (
              <article className="msg msg-assistant msg-streaming" key="streaming">
                {stream.reasoning.length > 0
                  ? <ThinkingSection text={stream.reasoning} streaming={stream.text.length === 0} />
                  : null}
                {stream.text.length > 0
                  ? (
                    // 流式增量同样按 Markdown 渲染，光标由渲染器追加在正文末尾。
                    <div className="bubble">
                      <Markdown text={stream.text} caret />
                    </div>
                  )
                  : null}
                <span className="msg-meta">主会话 · 正在输出</span>
              </article>
            )
            : null}
          {sending && stream === undefined
            ? <p className="pending-row" role="status">主会话正在处理…</p>
            : null}
        </div>

        {recentTasks.length > 0
          ? (
            <section className="task-strip" aria-label="最近未结任务">
              <div className="strip-head">
                <span className="strip-title">最近未结任务</span>
                <span className="strip-count">共 {openTasks.length} 个未结</span>
              </div>
              <div className="task-cards">
                {recentTasks.map(task => (
                  <article className="task-card" key={task.id}>
                    <div className="card-top">
                      <span className="mono">{task.id}</span>
                      <span className={`badge tone-${stateTone(task.state)}`}>{STATE_LABELS[task.state]}</span>
                    </div>
                    <p className="task-title">{task.title}</p>
                    <p className="task-meta" title={task.workdir}>
                      {basename(task.workdir)} · {relativeTime(task.lastActivityAt)}
                    </p>
                    <p className="task-summary">
                      {task.lastReport === undefined
                        ? '暂无汇报'
                        : truncate(task.lastReport.summary, 80)}
                    </p>
                    <button type="button" className="link-btn" onClick={() => { props.onOpenTask(task.id) }}>
                      查看详情
                    </button>
                  </article>
                ))}
              </div>
            </section>
          )
          : null}
      </div>

      <div className="composer">
        {!following
          ? (
            <button type="button" className="jump-latest" onClick={jumpToLatest}>
              <span aria-hidden="true">↓</span> 回到最新消息
            </button>
          )
          : null}
        <textarea
          ref={composerRef}
          className="textarea composer-input"
          rows={3}
          value={draft}
          placeholder="给主会话下达任务…（Enter 发送，Shift+Enter 换行）"
          aria-label="主会话输入框"
          onChange={event => { setDraft(event.target.value) }}
          onKeyDown={handleKeyDown}
        />
        <div className="composer-foot">
          <span className="hint">{sending ? '等待主会话响应…' : 'Enter 发送 · Shift+Enter 换行'}</span>
          <button
            type="button"
            className="btn primary"
            disabled={sending || draft.trim().length === 0}
            onClick={() => { void send() }}
          >
            {sending ? '发送中…' : '发送'}
          </button>
        </div>
        {statsPoll.data === undefined
          ? null
          : <StatsStrip stats={statsPoll.data} tokensPerSecond={tokensPerSecond} />}
      </div>
    </div>
  )
}

/**
 * Collapsible thinking of one assistant bubble.
 *
 * Thinking is folded away from the answer copy: grey italics, its own bordered
 * block above the bubble, open by default and collapsible per bubble.
 * @param props.text - thinking text appended so far.
 * @param props.streaming - true while the answer itself has not started.
 * @returns the thinking block.
 */
function ThinkingSection(props: { readonly text: string; readonly streaming: boolean }): ReactElement {
  const [open, setOpen] = useState(true)
  return (
    <section className="thinking">
      <button
        type="button"
        className="thinking-head"
        aria-expanded={open}
        onClick={() => { setOpen(value => !value) }}
      >
        <span className="thinking-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span>{props.streaming ? '思考过程（进行中）' : '思考过程'}</span>
      </button>
      {open ? <div className="thinking-body">{props.text}</div> : null}
    </section>
  )
}

/**
 * Composer statistics strip.
 *
 * Renders the DSH-shaped reading: turns and steps, decode speed, billed tokens
 * with the cache hit share, and context occupancy as a progress ring. The Host
 * samples every two seconds; a missing speed reading means the second sample
 * has not landed yet.
 * @param props.stats - latest Host sample.
 * @param props.tokensPerSecond - derived decode speed, absent until two samples exist.
 * @returns the strip element.
 */
function StatsStrip(props: { readonly stats: ChatStats; readonly tokensPerSecond: number | undefined }): ReactElement {
  const { stats } = props
  // Ring geometry: radius 6 inside a 16px box, so the dash array is the
  // circumference and the drawn part is that circumference times the ratio.
  const circumference = 2 * Math.PI * 6
  const ratio = Math.min(1, Math.max(0, stats.contextRatio))
  return (
    <div className="composer-stats" aria-label="会话统计">
      <span className="stat-strong">{stats.turns} 轮 {stats.steps} 步</span>
      {props.tokensPerSecond === undefined
        ? null
        : (
          <>
            <span className="stat-sep">·</span>
            <span>{String(Math.round(props.tokensPerSecond))} tok/s</span>
          </>
        )}
      <span className="stat-sep">|</span>
      <span title={`${String(stats.tokens)} tokens，其中缓存命中 ${String(stats.cachedTokens)}`}>
        {formatTokens(stats.tokens)} tok · 缓存命中 {formatPercent(stats.cacheHitRate)}
      </span>
      <span className="stat-sep">|</span>
      <span
        className="stat-context"
        title={`上下文 ${String(stats.contextTokens)} / ${String(stats.contextWindow)} tokens`}
      >
        <svg className="stat-ring" viewBox="0 0 16 16" aria-hidden="true">
          <circle className="stat-ring-track" cx="8" cy="8" r="6" />
          <circle
            className="stat-ring-value"
            cx="8"
            cy="8"
            r="6"
            strokeDasharray={`${(circumference * ratio).toFixed(2)} ${circumference.toFixed(2)}`}
          />
        </svg>
        {formatPercent(ratio)}
      </span>
    </div>
  )
}
