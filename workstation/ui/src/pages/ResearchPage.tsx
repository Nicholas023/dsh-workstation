/**
 * Research task-card page.
 *
 * The research mode is independently enabled from its own settings document.
 * A card maps to exactly one batch: it shows only Host-verified facts,
 * evidence paths, append-only authorization and attempt rows, and local
 * reports. The page never submits a command, a free-form path to run, or a
 * model credential; starting an action sends only `{ batchId, action }` after
 * the user explicitly authorized that batch, action and resource set.
 *
 * Board and detail are polled every 4 s through `usePolled`, which aborts the
 * in-flight request and clears its timer on unmount.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { relativeTime } from '../api'
import { describeError, formatClock, useLoaded, usePolled } from '../lib'
import type { Loaded, Tone } from '../lib'
import {
  ResearchApiError,
  archiveResearch,
  authorizeResearch,
  getResearchBoard,
  getResearchConfig,
  getResearchDetail,
  importResearchPlan,
  listResearchProjects,
  recoverResearch,
  registerResearchProject,
  reportResearch,
  saveResearchConfig,
  startResearch,
} from '../research-api'
import type {
  ResearchActionName,
  ResearchAnomaly,
  ResearchAttemptView,
  ResearchAuthorizationView,
  ResearchBatchView,
  ResearchCheck,
  ResearchConfig,
  ResearchDetailView,
  ResearchProject,
  ResearchReportView,
  ResearchSubtaskName,
  ResearchTaskState,
  ResearchVerificationState,
} from '../research-api'
import '../research.css'

const RESEARCH_POLL_MS = 4000

/** Mirrors the frozen shared/research.ts lists; local so the UI build stays inside ui/. */
const RESEARCH_ACTIONS: readonly ResearchActionName[] = ['pilot', 'stage1', 'stage2']
const RESEARCH_SUBTASKS: readonly ResearchSubtaskName[] = ['history', 'recall', 'layers', 'select', 'retrieval']
const RESEARCH_STATE_LABELS: Readonly<Record<ResearchTaskState, string>> = {
  awaiting_authorization: '等待授权',
  running: '运行中',
  interrupted: '中断',
  verifying: '核验中',
  completed: '完成',
  needs_attention: '需人工处理',
}
const RESEARCH_ACTION_LABELS: Readonly<Record<ResearchActionName, string>> = {
  pilot: '首篇试跑 (pilot)',
  stage1: '第一阶段 (stage1)',
  stage2: '第二阶段 (stage2)',
}
const RESEARCH_SUBTASK_LABELS: Readonly<Record<ResearchSubtaskName, string>> = {
  history: 'history 长短前文',
  recall: 'recall 配对检索',
  layers: 'layers 逐层截断',
  select: 'select 选块对照',
  retrieval: 'retrieval 配对选块',
}

const STATE_TONES: Readonly<Record<ResearchTaskState, Tone>> = {
  awaiting_authorization: 'warn',
  running: 'info',
  interrupted: 'warn',
  verifying: 'info',
  completed: 'success',
  needs_attention: 'danger',
}

const VERIFICATION_META: Readonly<Record<ResearchVerificationState, { readonly label: string; readonly tone: Tone }>> = {
  pending: { label: '待核验', tone: 'neutral' },
  data_only: { label: '数据已核对，执行状态未证实', tone: 'warn' },
  verified: { label: '已核验', tone: 'success' },
  failed: { label: '核验失败', tone: 'danger' },
}

const ATTEMPT_STATUS_LABELS: Readonly<Record<ResearchAttemptView['status'], string>> = {
  running: '运行中',
  exited: '已退出',
  interrupted: '已中断',
  failed: '失败',
  verified: '已核验',
  unknown: '状态不明',
}
const ATTEMPT_STATUS_TONES: Readonly<Record<ResearchAttemptView['status'], Tone>> = {
  running: 'info',
  exited: 'neutral',
  interrupted: 'warn',
  failed: 'danger',
  verified: 'success',
  unknown: 'warn',
}

const REPORT_KIND_LABELS: Readonly<Record<ResearchReportView['kind'], string>> = {
  batch: '批次报告',
  anomaly: '异常报告',
}
type SummaryStatus = NonNullable<ResearchReportView['summaryStatus']>
const SUMMARY_STATUS_LABELS: Readonly<Record<SummaryStatus, string>> = {
  disabled: '摘要未启用',
  ok: '摘要已生成',
  failed: '摘要失败',
  timeout: '摘要超时',
}
const SUMMARY_STATUS_TONES: Readonly<Record<SummaryStatus, Tone>> = {
  disabled: 'muted',
  ok: 'success',
  failed: 'danger',
  timeout: 'warn',
}

const PROGRAM_COMPLETION_LABELS: Readonly<Record<ResearchBatchView['programCompletion'], string>> = {
  pending: '待定',
  pass: '通过',
  fail: '未通过',
}
const PROGRAM_COMPLETION_TONES: Readonly<Record<ResearchBatchView['programCompletion'], Tone>> = {
  pending: 'neutral',
  pass: 'success',
  fail: 'danger',
}

const STATE_HINTS: Readonly<Record<ResearchTaskState, string>> = {
  awaiting_authorization: '等待授权。请只对确实要执行的动作授权；授权后还要单独点击“启动”。',
  running: '运行中。看板自动刷新；存在活跃尝试时不会提供重复启动。',
  interrupted: '执行中断。重试需要重新授权对应动作，已消费的授权不会继承。',
  verifying: '核验中。等待证据更新；当前不显示新的授权或启动按钮。',
  completed: '本批次已完成。只读展示证据；已完成动作不再显示授权或启动。',
  needs_attention: '需人工处理。请先核对阻塞原因与已保留的原件，再决定是否重新授权未完成动作。',
}

/** Resources the Host enumerates for an authorization record. */
const SIMULATED_RESOURCES: readonly string[] = ['gpu', 'offline-sim']
const GPU_RESOURCES: readonly string[] = ['gpu']

function errorText(cause: unknown): string {
  if (cause instanceof ResearchApiError) {
    return cause.code === undefined ? cause.message : `${cause.message}（${cause.code}）`
  }
  return describeError(cause)
}

/** An action is complete only on the Host-verified evidence described by the contract. */
function isActionComplete(batch: ResearchBatchView, action: ResearchActionName): boolean {
  if (action === 'pilot') {
    if (batch.attempts.some(attempt => attempt.action === 'pilot' && attempt.status === 'verified')) return true
    return batch.checks.some(check => check.ok
      && (check.id.toLowerCase().includes('pilot') || check.label.toLowerCase().includes('pilot')))
  }
  const names: readonly ResearchSubtaskName[] = action === 'stage1'
    ? ['history', 'recall', 'layers']
    : ['select', 'retrieval']
  return names.every(name => batch.subtasks.find(subtask => subtask.name === name)?.verification === 'verified')
}

function unconsumedAuthorization(
  batch: ResearchBatchView,
  action: ResearchActionName,
): ResearchAuthorizationView | undefined {
  return batch.authorizations.find(auth => auth.action === action && auth.consumedAt === undefined)
}

interface DisplayAnomaly {
  readonly anomaly: ResearchAnomaly
  readonly fallbackSubtask: ResearchSubtaskName
}

function anomaliesOf(batch: ResearchBatchView): readonly DisplayAnomaly[] {
  return batch.subtasks.flatMap(subtask => subtask.anomalies.map(anomaly => ({
    anomaly,
    fallbackSubtask: subtask.name,
  })))
}

/** Busy lock + abort ownership for one user-triggered mutation area. */
interface ActionRunner {
  readonly busy: string | null
  readonly error: string | undefined
  readonly notice: string | undefined
  readonly run: (key: string, task: (signal: AbortSignal) => Promise<string | undefined>) => Promise<boolean>
}

/**
 * Serialize mutations in one scope: null while idle, the key while busy. The
 * ref lock closes the double-click window before React renders `disabled`.
 */
function useActionRunner(): ActionRunner {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const lock = useRef(false)
  const controllerRef = useRef<AbortController | null>(null)

  useEffect(() => () => { controllerRef.current?.abort() }, [])

  const run = async (
    key: string,
    task: (signal: AbortSignal) => Promise<string | undefined>,
  ): Promise<boolean> => {
    if (lock.current) return false
    lock.current = true
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setBusy(key)
    setError(undefined)
    setNotice(undefined)
    try {
      const message = await task(controller.signal)
      if (controller.signal.aborted) return false
      if (message !== undefined) setNotice(message)
      return true
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorText(cause))
      return false
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null
      lock.current = false
      setBusy(null)
    }
  }

  return { busy, error, notice, run }
}

function ResearchLayout({ children }: { readonly children: ReactNode }): ReactElement {
  return (
    <div className="page research-page">
      <header className="page-head research-page-head">
        <div className="head-main">
          <h1 className="head-title">科研任务卡</h1>
          <p className="head-sub">
            独立启用的科研模式。一张卡对应一个批次：只读展示核验进度、授权、异常与原件的证据路径；工作台不判断科研假设，也不改写科研程序的原始结果。
          </p>
        </div>
      </header>
      {children}
    </div>
  )
}

function PathList({ paths }: { readonly paths: readonly string[] }): ReactElement {
  if (paths.length === 0) return <span className="research-muted">未记录</span>
  return (
    <ul className="research-path-list">
      {paths.map((path, index) => (
        <li key={`${index}:${path}`}><code className="research-path">{path}</code></li>
      ))}
    </ul>
  )
}

function ResearchSubtaskTable({ batch }: { readonly batch: ResearchBatchView }): ReactElement {
  return (
    <section className="research-block" aria-label="五子任务核验进度">
      <div className="research-section-head">
        <h3 className="research-section-title">五子任务核验进度</h3>
        <span className="research-count">已验证条目与测量行</span>
      </div>
      <div className="research-subtable-wrap">
        <table className="research-subtable">
          <caption className="research-sr-only">五个子任务：已验证条目/预计、已验证行/预计行、最后进度、阻塞原因与证据路径</caption>
          <thead>
            <tr>
              <th scope="col">子任务</th>
              <th scope="col">核验状态</th>
              <th scope="col">已验证条目 / 预计</th>
              <th scope="col">已验证行 / 预计行</th>
              <th scope="col">最后进度</th>
              <th scope="col">阻塞原因</th>
              <th scope="col">可追溯证据路径</th>
            </tr>
          </thead>
          <tbody>
            {RESEARCH_SUBTASKS.map(name => {
              const view = batch.subtasks.find(subtask => subtask.name === name)
              if (view === undefined) {
                return (
                  <tr key={name}>
                    <th scope="row" className="research-subtask-name">{RESEARCH_SUBTASK_LABELS[name]}</th>
                    <td colSpan={6} className="research-muted">该子任务的核验记录未提供。</td>
                  </tr>
                )
              }
              const meta = VERIFICATION_META[view.verification]
              return (
                <tr key={name}>
                  <th scope="row" className="research-subtask-name">
                    <span>{RESEARCH_SUBTASK_LABELS[name]}</span>
                    <span className="research-subtask-action mono">{view.action}</span>
                  </th>
                  <td data-label="核验状态">
                    <span className={`badge tone-${meta.tone} research-verify-badge`}>{meta.label}</span>
                  </td>
                  <td data-label="已验证条目 / 预计" className="research-num">
                    {view.verifiedItems} / {view.expectedItems}
                    {view.missingItems.length > 0
                      ? <span className="research-missing">缺 {view.missingItems.length}</span>
                      : null}
                  </td>
                  <td data-label="已验证行 / 预计行" className="research-num">
                    {view.verifiedRows} / {view.expectedRows}
                  </td>
                  <td data-label="最后进度">
                    {view.lastProgressAt !== undefined
                      ? <time dateTime={view.lastProgressAt} title={formatClock(view.lastProgressAt)}>{formatClock(view.lastProgressAt)}</time>
                      : <span className="research-muted">未记录</span>}
                  </td>
                  <td data-label="阻塞原因">
                    {view.blockedReason !== undefined && view.blockedReason.length > 0
                      ? <span className="research-blocked-text">{view.blockedReason}</span>
                      : <span className="research-muted">—</span>}
                  </td>
                  <td data-label="可追溯证据路径">
                    <PathList paths={view.evidencePaths} />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function ResearchAnomalyList({ batch }: { readonly batch: ResearchBatchView }): ReactElement {
  const items = anomaliesOf(batch)
  return (
    <section className="research-block" aria-label="异常与保留证据">
      <div className="research-section-head">
        <h3 className="research-section-title">异常与已保留原文件</h3>
        <span className="research-count">批次计数 {batch.anomalies} · 明细 {items.length}</span>
      </div>
      {items.length === 0
        ? (
          <p className="research-empty-line">
            {batch.anomalies > 0
              ? `批次记录了 ${batch.anomalies} 条异常，但当前未提供子任务明细；请生成并查看异常报告。`
              : '未发现异常。'}
          </p>
        )
        : (
          <ul className="research-anomaly-list">
            {items.map(({ anomaly, fallbackSubtask }, index) => {
              const subtask = anomaly.subtask ?? fallbackSubtask
              return (
                <li
                  key={`${anomaly.code}:${subtask}:${anomaly.itemId ?? ''}:${anomaly.path ?? ''}:${anomaly.row ?? ''}:${index}`}
                  className="research-anomaly"
                >
                  <div className="research-anomaly-head">
                    <code className="research-anomaly-code">{anomaly.code}</code>
                    <span className="research-anomaly-message">{anomaly.message}</span>
                  </div>
                  <div className="research-anomaly-meta">
                    <span>子任务：{RESEARCH_SUBTASK_LABELS[subtask]}</span>
                    {anomaly.itemId !== undefined ? <span>条目：<code>{anomaly.itemId}</code></span> : null}
                    <span>路径：{anomaly.path !== undefined ? <code>{anomaly.path}</code> : '未记录'}</span>
                    <span>行：{anomaly.row !== undefined ? anomaly.row : '未记录'}</span>
                    <span className={anomaly.preserved ? 'research-preserved' : 'research-unpreserved'}>
                      {anomaly.preserved ? '已保留原文件' : '未标记已保留原文件'}
                    </span>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
    </section>
  )
}

function ResearchMissingItems({ batch }: { readonly batch: ResearchBatchView }): ReactElement | null {
  const rows = RESEARCH_SUBTASKS.flatMap(name => {
    const view = batch.subtasks.find(subtask => subtask.name === name)
    return view !== undefined && view.missingItems.length > 0
      ? [{ name, items: view.missingItems }]
      : []
  })
  if (rows.length === 0) return null
  const total = rows.reduce((count, row) => count + row.items.length, 0)
  return (
    <details className="research-fold research-missing-fold">
      <summary className="research-fold-summary">缺失条目明细（{total} 项）</summary>
      <ul className="research-missing-list">
        {rows.map(row => (
          <li key={row.name}>
            <span className="research-missing-subtask">{RESEARCH_SUBTASK_LABELS[row.name]}</span>
            <span className="research-missing-ids mono">{row.items.join('、')}</span>
          </li>
        ))}
      </ul>
    </details>
  )
}

function ResearchAttempts({ attempts }: { readonly attempts: readonly ResearchAttemptView[] }): ReactElement {
  return (
    <section className="research-record-col" aria-label="执行尝试记录">
      <div className="research-section-head">
        <h3 className="research-section-title">执行尝试</h3>
        <span className="research-count">{attempts.length} 条</span>
      </div>
      {attempts.length === 0
        ? <p className="research-empty-line">尚无执行尝试。</p>
        : (
          <ul className="research-record-list">
            {attempts.map(attempt => (
              <li className="research-record-item" key={attempt.id}>
                <div className="research-record-head">
                  <span className="research-record-title">第 {attempt.attemptNo} 次 · {RESEARCH_ACTION_LABELS[attempt.action]}</span>
                  <span className={`badge tone-${ATTEMPT_STATUS_TONES[attempt.status]} research-verify-badge`}>
                    {ATTEMPT_STATUS_LABELS[attempt.status]}
                  </span>
                </div>
                <p className="research-record-meta mono">{attempt.id}</p>
                <p className="research-record-meta">
                  pid {attempt.pid ?? '未记录'} · 开始 {formatClock(attempt.startedAt)} · 结束 {attempt.endedAt !== undefined ? formatClock(attempt.endedAt) : '未记录'} · 退出码 {attempt.exitCode ?? '未记录'}
                </p>
                {attempt.message !== undefined ? <p className="research-record-text">{attempt.message}</p> : null}
                <PathList paths={attempt.evidencePaths} />
              </li>
            ))}
          </ul>
        )}
    </section>
  )
}

function ResearchAuthorizations({ authorizations }: { readonly authorizations: readonly ResearchAuthorizationView[] }): ReactElement {
  return (
    <section className="research-record-col" aria-label="授权记录">
      <div className="research-section-head">
        <h3 className="research-section-title">授权记录</h3>
        <span className="research-count">{authorizations.length} 条</span>
      </div>
      {authorizations.length === 0
        ? <p className="research-empty-line">尚无授权记录。</p>
        : (
          <ul className="research-record-list">
            {authorizations.map(auth => (
              <li className="research-record-item" key={auth.id}>
                <div className="research-record-head">
                  <span className="research-record-title">{RESEARCH_ACTION_LABELS[auth.action]}</span>
                  <span className={`badge tone-${auth.consumedAt === undefined ? 'warn' : 'muted'}`}>
                    {auth.consumedAt === undefined ? '未消费' : '已消费'}
                  </span>
                </div>
                <p className="research-record-meta mono">{auth.id}</p>
                <p className="research-record-meta">
                  资源：{auth.resources.length > 0 ? auth.resources.join(' + ') : '未记录'} · 授权于 {formatClock(auth.grantedAt)}
                </p>
                <p className="research-record-meta">
                  {auth.consumedAt !== undefined
                    ? `消费于 ${formatClock(auth.consumedAt)}${auth.consumedByAttemptId !== undefined ? ` · 尝试 ${auth.consumedByAttemptId}` : ''}`
                    : '尚未被启动消费。'}
                </p>
              </li>
            ))}
          </ul>
        )}
    </section>
  )
}

function ResearchChecks({ checks }: { readonly checks: readonly ResearchCheck[] }): ReactElement {
  const okCount = checks.filter(check => check.ok).length
  return (
    <section className="research-record-col" aria-label="程序完成验收检查">
      <div className="research-section-head">
        <h3 className="research-section-title">程序完成验收检查</h3>
        <span className="research-count">{okCount} / {checks.length} 通过</span>
      </div>
      {checks.length === 0
        ? <p className="research-empty-line">尚无程序验收检查。</p>
        : (
          <ul className="research-record-list">
            {checks.map(check => (
              <li className={check.ok ? 'research-check research-check-ok' : 'research-check research-check-bad'} key={check.id}>
                <div className="research-record-head">
                  <span className="research-check-mark" aria-hidden="true">{check.ok ? '✓' : '✗'}</span>
                  <span className="mono">{check.id}</span>
                  <span className="research-record-title">{check.label}</span>
                </div>
                {check.note !== undefined ? <p className="research-record-text">{check.note}</p> : null}
                <PathList paths={check.evidence} />
              </li>
            ))}
          </ul>
        )}
    </section>
  )
}

function summaryMeta(status: ResearchReportView['summaryStatus']): { readonly label: string; readonly tone: Tone } {
  if (status === undefined) return { label: '摘要状态未记录', tone: 'muted' }
  return { label: SUMMARY_STATUS_LABELS[status], tone: SUMMARY_STATUS_TONES[status] }
}

function ResearchReports({ reports }: { readonly reports: readonly ResearchReportView[] }): ReactElement {
  const latest = reports.length > 0
    ? reports.reduce((newest, report) => (report.createdAt > newest.createdAt ? report : newest))
    : undefined
  const latestMeta = summaryMeta(latest?.summaryStatus)
  return (
    <section className="research-record-col" aria-label="本地报告与摘要状态">
      <div className="research-section-head">
        <h3 className="research-section-title">本地报告与摘要状态</h3>
        <span className={`badge tone-${latestMeta.tone} research-verify-badge`}>
          {reports.length > 0 ? `最新：${latestMeta.label}` : '尚无报告' }
        </span>
      </div>
      {reports.length === 0
        ? <p className="research-empty-line">尚无本地报告。报告只由工作台在本机生成。</p>
        : (
          <ul className="research-record-list">
            {reports.map(report => {
              const meta = summaryMeta(report.summaryStatus)
              return (
                <li className="research-record-item" key={report.id}>
                  <div className="research-record-head">
                    <span className="badge tone-info">{REPORT_KIND_LABELS[report.kind]}</span>
                    <span className="mono">{report.id}</span>
                    <span className={`badge tone-${meta.tone}`}>{meta.label}</span>
                  </div>
                  <p className="research-record-meta">{formatClock(report.createdAt)}</p>
                  <p className="research-record-meta research-break"><code>{report.path}</code></p>
                  <p className="research-record-meta research-break">SHA-256 <code>{report.sha256}</code></p>
                  {report.summaryNote !== undefined
                    ? <p className="research-record-text">摘要备注：{report.summaryNote}</p>
                    : null}
                </li>
              )
            })}
          </ul>
        )}
    </section>
  )
}

function ResearchEvents({ detail, error }: {
  readonly detail: ResearchDetailView | undefined
  readonly error: string | undefined
}): ReactElement {
  return (
    <section className="research-events" aria-label="批次审计事件">
      <div className="research-section-head">
        <h3 className="research-section-title">审计事件</h3>
        <span className="research-count">{detail === undefined ? (error === undefined ? '读取中' : '未读取') : `${detail.events.length} 条`}</span>
      </div>
      {error !== undefined ? <p role="alert" className="research-inline-error">读取详情失败：{error}</p> : null}
      {detail === undefined
        ? (error === undefined ? <p className="research-empty-line">正在读取该批次的详情…</p> : null)
        : detail.events.length === 0
          ? <p className="research-empty-line">尚无审计事件。</p>
          : (
            <ol className="research-event-list">
              {detail.events.map((event, index) => (
                <li key={`${event.at}:${event.kind}:${index}`} className="research-event-item">
                  <time className="research-event-time mono" dateTime={event.at}>{formatClock(event.at)}</time>
                  <span className="research-event-kind mono">{event.kind}</span>
                  <span className="research-event-detail">{event.detail}</span>
                </li>
              ))}
            </ol>
          )}
    </section>
  )
}

interface ResearchImportPanelProps {
  readonly projects: Loaded<ResearchProject[]>
  readonly defaultOpen: boolean
  readonly onImported: (batchId: string) => void
  readonly onChanged: () => void
}

function ResearchImportPanel(props: ResearchImportPanelProps): ReactElement {
  const formRunner = useActionRunner()
  const list = props.projects.data ?? []
  const [projectName, setProjectName] = useState('')
  const [projectRoot, setProjectRoot] = useState('')
  const [interpreter, setInterpreter] = useState('')
  const [simulated, setSimulated] = useState(true)
  const [projectId, setProjectId] = useState('')
  const [planFile, setPlanFile] = useState('')
  const [dtype, setDtype] = useState('')
  const [tag, setTag] = useState('')
  const [localError, setLocalError] = useState<string | undefined>(undefined)
  const [panelOpen, setPanelOpen] = useState(props.defaultOpen)
  const busy = formRunner.busy !== null

  useEffect(() => {
    if (projectId.length > 0) return
    const first = props.projects.data?.[0]
    if (first !== undefined) setProjectId(first.id)
  }, [props.projects.data, projectId])

  const submitRegister = async (): Promise<void> => {
    if (busy) return
    const name = projectName.trim()
    const root = projectRoot.trim()
    const interpreterText = interpreter.trim()
    if (name.length === 0 || root.length === 0) {
      setLocalError('请填写项目名称和项目根目录（root）。')
      return
    }
    setLocalError(undefined)
    let registered: ResearchProject | undefined
    const ok = await formRunner.run('register', async signal => {
      const project = await registerResearchProject({
        name,
        root,
        simulated,
        ...(interpreterText.length > 0 ? { interpreter: interpreterText } : {}),
      }, signal)
      registered = project
      return `已登记项目「${project.name}」（${project.id}）；随后可在下方导入计划。`
    })
    if (ok && registered !== undefined) {
      setProjectId(registered.id)
      setProjectName('')
      setProjectRoot('')
      setInterpreter('')
      props.projects.reload()
    }
  }

  const submitImport = async (): Promise<void> => {
    if (busy) return
    const plan = planFile.trim()
    if (projectId.length === 0 || plan.length === 0) {
      setLocalError(projectId.length === 0 ? '请先登记并选择一个项目，再填写计划文件名。' : '请填写计划文件名。')
      return
    }
    setLocalError(undefined)
    const dtypeText = dtype.trim()
    const tagText = tag.trim()
    let importedId: string | undefined
    const ok = await formRunner.run('import', async signal => {
      const outcome = await importResearchPlan({
        projectId,
        planFile: plan,
        ...(dtypeText.length > 0 ? { dtype: dtypeText } : {}),
        ...(tagText.length > 0 ? { tag: tagText } : {}),
      }, signal)
      importedId = outcome.batch.id
      return outcome.created
        ? `已创建批次 ${outcome.batch.id}（${outcome.batch.title}）。`
        : `计划已导入过，现有批次 ${outcome.batch.id} 未重复创建。`
    })
    if (ok) {
      setPlanFile('')
      if (importedId !== undefined) {
        props.onImported(importedId)
        props.onChanged()
      }
    }
  }

  return (
    <details
      className="research-import-panel"
      open={panelOpen}
      onToggle={event => { setPanelOpen(event.currentTarget.open) }}
    >
      <summary className="research-import-summary">
        <span className="research-import-title">项目登记与计划导入</span>
        <span className="research-import-caption">root + 计划文件名；Host 校验；导入不运行脚本</span>
      </summary>
      <div className="research-import-body">
        <p className="research-import-intro">
          登记只保存项目名、根目录、模拟标记与可选解释器。导入只解析所选项目根内的计划文件并生成批次；不会启动 Python、探测显卡、调用模型或改写已有结果。
        </p>
        {props.projects.error !== undefined
          ? (
            <p className="research-inline-error" role="alert">
              读取已登记项目失败：{props.projects.error}
              <button type="button" className="link-btn research-link-btn" onClick={props.projects.reload}>重试</button>
            </p>
          )
          : null}
        {props.projects.loading && list.length === 0
          ? <p className="research-empty-line">正在读取已登记项目…</p>
          : null}
        {localError !== undefined ? <p className="research-inline-error" role="alert">{localError}</p> : null}
        {formRunner.error !== undefined ? <p className="research-inline-error" role="alert">{formRunner.error}</p> : null}
        {formRunner.notice !== undefined ? <p className="research-notice" role="status">{formRunner.notice}</p> : null}

        <section className="research-import-section" aria-label="登记科研项目">
          <h3 className="research-section-title">1. 登记项目</h3>
          <form className="research-form" onSubmit={event => { event.preventDefault(); void submitRegister() }}>
            <div className="research-form-grid">
              <label className="research-field">
                <span className="research-field-label">项目名称</span>
                <input
                  className="input research-input"
                  value={projectName}
                  onChange={event => { setProjectName(event.target.value); setLocalError(undefined) }}
                  placeholder="例如 KV Cache 层敏感度研究"
                  autoComplete="off"
                  required
                />
              </label>
              <label className="research-field research-field-wide">
                <span className="research-field-label">项目根目录（root）</span>
                <input
                  className="input research-input"
                  value={projectRoot}
                  onChange={event => { setProjectRoot(event.target.value); setLocalError(undefined) }}
                  placeholder="研究项目根目录；由 Host 校验，页面不直接读写"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">解释器（可选）</span>
                <input
                  className="input research-input"
                  value={interpreter}
                  onChange={event => { setInterpreter(event.target.value); setLocalError(undefined) }}
                  placeholder="留空使用项目登记的解释器"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="research-checkbox-label research-form-check">
                <input
                  type="checkbox"
                  checked={simulated}
                  onChange={event => { setSimulated(event.target.checked) }}
                />
                <span>模拟数据（仅离线模拟）</span>
              </label>
            </div>
            <div className="research-form-foot">
              <button type="submit" className="btn primary" disabled={busy}>
                {formRunner.busy === 'register' ? '登记中…' : '登记项目'}
              </button>
              <span className="research-form-hint">只登记名称、root、模拟标记与可选解释器；不提交命令行，也不读取项目内容。</span>
            </div>
          </form>
        </section>

        <section className="research-import-section" aria-label="导入已有科研计划">
          <h3 className="research-section-title">2. 导入计划（不运行脚本）</h3>
          <form className="research-form" onSubmit={event => { event.preventDefault(); void submitImport() }}>
            <div className="research-form-grid">
              <label className="research-field research-field-wide">
                <span className="research-field-label">项目</span>
                <select
                  className="select research-select"
                  value={projectId}
                  onChange={event => { setProjectId(event.target.value); setLocalError(undefined) }}
                  disabled={list.length === 0}
                  required
                >
                  <option value="" disabled>{list.length === 0 ? '尚无已登记项目' : '选择项目…'}</option>
                  {list.map(project => (
                    <option key={project.id} value={project.id}>
                      {project.name} · {project.id} · {project.simulated ? '模拟' : '非模拟'}
                    </option>
                  ))}
                </select>
              </label>
              <label className="research-field research-field-wide">
                <span className="research-field-label">计划文件名（项目内相对路径）</span>
                <input
                  className="input research-input"
                  value={planFile}
                  onChange={event => { setPlanFile(event.target.value); setLocalError(undefined) }}
                  placeholder="work/plan-Qwen3-0.6B-Base-explore.json"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">精度 dtype（可选）</span>
                <input
                  className="input research-input"
                  value={dtype}
                  onChange={event => { setDtype(event.target.value) }}
                  placeholder="例如 bf16"
                  autoComplete="off"
                />
              </label>
              <label className="research-field">
                <span className="research-field-label">标签 tag（可选）</span>
                <input
                  className="input research-input"
                  value={tag}
                  onChange={event => { setTag(event.target.value) }}
                  placeholder="例如 explore"
                  autoComplete="off"
                />
              </label>
            </div>
            <div className="research-form-foot">
              <button type="submit" className="btn" disabled={busy || list.length === 0}>
                {formRunner.busy === 'import' ? '导入中…' : '导入计划（不运行脚本）'}
              </button>
              <span className="research-form-hint">planFile 只是项目根内的相对文件名，由 Host 校验边界后读取。导入不会运行任何脚本。</span>
            </div>
          </form>
        </section>
      </div>
    </details>
  )
}

interface ResearchBatchCardProps {
  readonly batch: ResearchBatchView
  readonly selected: boolean
  readonly onSelect: (batchId: string) => void
  readonly onChanged: () => void
  readonly detail: ResearchDetailView | undefined
  readonly detailError: string | undefined
}

function ResearchBatchCard(props: ResearchBatchCardProps): ReactElement {
  const { batch, selected, detail, detailError, onChanged, onSelect } = props
  const authRunner = useActionRunner()
  const reportRunner = useActionRunner()
  const [confirmArchive, setConfirmArchive] = useState(false)
  const resources = batch.simulated ? SIMULATED_RESOURCES : GPU_RESOURCES
  const authorizationAllowed = batch.state === 'awaiting_authorization'
    || batch.state === 'interrupted'
    || batch.state === 'needs_attention'
  const actionRows = RESEARCH_ACTIONS.map(action => ({
    action,
    done: isActionComplete(batch, action),
    auth: unconsumedAuthorization(batch, action),
  }))
  const completedActions = actionRows.filter(row => row.done).length
  const resourceNote = batch.simulated
    ? '资源 gpu + offline-sim（仅离线模拟）'
    : '资源 gpu（非模拟批次）'

  const authorizeAction = async (action: ResearchActionName): Promise<void> => {
    const ok = await authRunner.run(`authorize:${action}`, async signal => {
      await authorizeResearch({ batchId: batch.id, action, resources }, signal)
      return `已提交 ${action} 的授权。授权只对当前批次与这个动作有效；还要再点击“启动”才会进入执行。`
    })
    if (ok) onChanged()
  }

  const startAction = async (action: ResearchActionName): Promise<void> => {
    const ok = await authRunner.run(`start:${action}`, async signal => {
      await startResearch({ batchId: batch.id, action }, signal)
      return `已提交 ${action} 的启动请求；进度与核验状态会随后刷新。`
    })
    if (ok) onChanged()
  }

  const makeReport = async (kind: 'batch' | 'anomaly'): Promise<void> => {
    const ok = await reportRunner.run(`report:${kind}`, async signal => {
      const created = await reportResearch({ batchId: batch.id, kind }, signal)
      return `已生成本地${kind === 'batch' ? '批次' : '异常'}报告：${created.path}`
    })
    if (ok) onChanged()
  }

  const archiveBatch = async (): Promise<void> => {
    const ok = await reportRunner.run('archive', async signal => {
      const result = await archiveResearch(batch.id, signal)
      return `已归档到 ${result.archiveDir}（${result.files} 个文件；清单 ${result.manifestPath}）。`
    })
    setConfirmArchive(false)
    if (ok) onChanged()
  }

  return (
    <article
      className={selected ? 'research-batch-card research-batch-card-selected' : 'research-batch-card'}
      aria-label={`科研批次 ${batch.id}：${batch.title}`}
    >
      <header className="research-batch-head">
        <div className="research-batch-heading">
          <div className="research-batch-kicker">
            <span className="mono">{batch.id}</span>
            <span aria-hidden="true">·</span>
            <span>{batch.projectName}</span>
            <span className="research-batch-project mono">{batch.projectId}</span>
            {batch.simulated
              ? <span className="badge tone-warn research-sim-badge" title="该批次标记为离线模拟数据">模拟数据</span>
              : <span className="badge tone-muted research-sim-badge" title="该批次未标记为离线模拟数据">非模拟数据</span>}
          </div>
          <h2 className="research-batch-title">{batch.title}</h2>
          <p className="research-batch-times">
            创建 {formatClock(batch.createdAt)} · 更新 {formatClock(batch.updatedAt)}（{relativeTime(batch.updatedAt)}）
          </p>
        </div>
        <div className="research-batch-head-side">
          <span className={`badge tone-${STATE_TONES[batch.state]} research-state-badge`}>
            {RESEARCH_STATE_LABELS[batch.state]}
          </span>
          <button
            type="button"
            className={selected ? 'btn is-active research-btn-sm' : 'btn research-btn-sm'}
            aria-pressed={selected}
            aria-label={`查看批次 ${batch.id} 的审计事件`}
            onClick={() => { onSelect(batch.id) }}
          >
            {selected ? '审计事件已展开' : '查看审计事件'}
          </button>
        </div>
      </header>

      <dl className="research-identity-grid">
        <div className="research-identity-item"><dt>模型</dt><dd>{batch.model}</dd></div>
        <div className="research-identity-item"><dt>revision</dt><dd>{batch.revision}</dd></div>
        <div className="research-identity-item"><dt>精度</dt><dd>{batch.dtype}</dd></div>
        <div className="research-identity-item"><dt>tag</dt><dd>{batch.tag}</dd></div>
        <div className="research-identity-item"><dt>split</dt><dd>{batch.split}</dd></div>
        <div className="research-identity-item"><dt>seed</dt><dd>{batch.seed !== undefined ? batch.seed : '未记录'}</dd></div>
      </dl>

      <details className="research-fold">
        <summary className="research-fold-summary">批次身份、运行目录与指纹</summary>
        <dl className="research-detail-grid">
          <div className="research-detail-row">
            <dt>项目</dt>
            <dd>{batch.projectName} <span className="mono">{batch.projectId}</span></dd>
          </div>
          <div className="research-detail-row">
            <dt>运行目录</dt>
            <dd className="research-break"><code>{batch.runDir}</code></dd>
          </div>
          <div className="research-detail-row">
            <dt>计划 SHA-256</dt>
            <dd className="research-break"><code>{batch.planSha256}</code></dd>
          </div>
          <div className="research-detail-row">
            <dt>数据清单 SHA-256</dt>
            <dd className="research-break"><code>{batch.dataSha256}</code></dd>
          </div>
          <div className="research-detail-row">
            <dt>实现指纹</dt>
            <dd>
              {Object.keys(batch.implementation).length === 0
                ? <span className="research-muted">未记录</span>
                : (
                  <ul className="research-hash-list">
                    {Object.entries(batch.implementation).map(([name, value]) => (
                      <li key={name}><span className="mono">{name}</span> <code className="research-break">{value}</code></li>
                    ))}
                  </ul>
                )}
            </dd>
          </div>
        </dl>
      </details>

      <div className="research-metric-grid">
        <div className="research-metric">
          <span className="research-metric-label">已验证条目</span>
          <span className="research-metric-value">{batch.verifiedItems}<span className="research-metric-of"> / {batch.expectedItems}</span></span>
        </div>
        <div className="research-metric">
          <span className="research-metric-label">已验证行</span>
          <span className="research-metric-value">{batch.verifiedRows}<span className="research-metric-of"> / {batch.expectedRows}</span></span>
        </div>
        <div className="research-metric">
          <span className="research-metric-label">异常</span>
          <span className="research-metric-value">{batch.anomalies}</span>
        </div>
        <div className="research-metric">
          <span className="research-metric-label">程序完成</span>
          <span className={`badge tone-${PROGRAM_COMPLETION_TONES[batch.programCompletion]} research-program-badge`}>
            {PROGRAM_COMPLETION_LABELS[batch.programCompletion]}
          </span>
        </div>
        <div className="research-metric research-metric-wide">
          <span className="research-metric-label">科研解释</span>
          <span className="research-interpretation">{batch.researchInterpretation === 'not_evaluated' ? '未评估（not_evaluated）' : batch.researchInterpretation}</span>
        </div>
      </div>
      <p className="research-disclaimer">
        程序是否按方案完成与数据是否支持研究假设分开记录。工作台不根据指标方向判断结论，也不因负面结果自动返工、调参或删样本。
      </p>

      {batch.blockedReason !== undefined && batch.blockedReason.length > 0
        ? (
          <p className="research-block-reason" role="status">
            <span className="research-block-reason-label">阻塞原因</span>
            <span>{batch.blockedReason}</span>
          </p>
        )
        : null}

      <section className="research-action-panel" aria-label="授权与启动">
        <div className="research-section-head">
          <h3 className="research-section-title">授权与启动</h3>
          <span className="research-count">动作 {completedActions} / {RESEARCH_ACTIONS.length} 已完成</span>
        </div>
        <p className="research-state-hint">{STATE_HINTS[batch.state]}</p>
        <div className="research-action-rows">
          {actionRows.map(({ action, done, auth }) => (
            <div className={done ? 'research-action-row research-action-row-done' : 'research-action-row'} key={action}>
              <div className="research-action-name">
                <span className="research-action-label">{RESEARCH_ACTION_LABELS[action]}</span>
                <span className="research-action-code mono">{action}</span>
              </div>
              <div className="research-action-controls">
                {done
                  ? <span className="research-action-done">已完成</span>
                  : authorizationAllowed
                    ? (auth !== undefined
                        ? (
                          <>
                            <button
                              type="button"
                              className="btn primary research-btn"
                              disabled={authRunner.busy !== null}
                              onClick={() => { void startAction(action) }}
                              aria-label={`启动 ${action}`}
                            >
                              {authRunner.busy === `start:${action}` ? '提交中…' : `启动 ${action}`}
                            </button>
                            <span className="research-action-resource">
                              已授权 · 资源 {auth.resources.length > 0 ? auth.resources.join(' + ') : '未记录'}
                            </span>
                          </>
                        )
                        : (
                          <>
                            <button
                              type="button"
                              className="btn research-btn"
                              disabled={authRunner.busy !== null}
                              onClick={() => { void authorizeAction(action) }}
                              aria-label={`授权 ${action}，${resourceNote}`}
                            >
                              {authRunner.busy === `authorize:${action}` ? '提交中…' : `授权 ${action}`}
                            </button>
                            <span className="research-action-resource">{resourceNote}</span>
                          </>
                        ))
                    : <span className="research-action-unavailable">当前状态不可发起授权或启动</span>}
              </div>
            </div>
          ))}
        </div>
        {authorizationAllowed
          ? (
            <p className="research-action-note">
              授权只绑定批次 <span className="mono">{batch.id}</span> 与单个动作，不覆盖整批，不继承已消费的授权。启动请求只发送 batchId 与 action，不携带命令、路径或模型密钥。
              {batch.simulated
                ? ' 本批标记为模拟数据，授权含 offline-sim：仅离线模拟，不探测显卡、不初始化 CUDA。'
                : ' 本批未标记模拟数据，授权资源为 gpu；只有你明确确认真实 GPU 授权时才应启动。'}
            </p>
          )
          : null}
        {authRunner.error !== undefined
          ? <p className="research-inline-error" role="alert">{authRunner.error}</p>
          : null}
        {authRunner.notice !== undefined
          ? <p className="research-notice" role="status">{authRunner.notice}</p>
          : null}
      </section>

      <ResearchSubtaskTable batch={batch} />
      <ResearchMissingItems batch={batch} />
      <ResearchAnomalyList batch={batch} />

      <div className="research-records-grid">
        <ResearchAttempts attempts={batch.attempts} />
        <ResearchAuthorizations authorizations={batch.authorizations} />
        <ResearchChecks checks={batch.checks} />
        <ResearchReports reports={batch.reports} />
      </div>

      <footer className="research-card-foot">
        <div className="research-foot-group">
          <span className="research-foot-label">本地报告</span>
          <button
            type="button"
            className="btn"
            disabled={reportRunner.busy !== null}
            onClick={() => { void makeReport('batch') }}
          >
            {reportRunner.busy === 'report:batch' ? '生成中…' : '生成批次报告'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={reportRunner.busy !== null}
            onClick={() => { void makeReport('anomaly') }}
          >
            {reportRunner.busy === 'report:anomaly' ? '生成中…' : '生成异常报告'}
          </button>
        </div>
        <div className="research-foot-group research-foot-archive">
          <span className="research-foot-label">归档</span>
          {confirmArchive
            ? (
              <>
                <span className="research-archive-confirm">确认归档此批次？原始科研文件与校验值仍保留可核对。</span>
                <button type="button" className="btn danger" disabled={reportRunner.busy !== null} onClick={() => { void archiveBatch() }}>
                  {reportRunner.busy === 'archive' ? '归档中…' : '确认归档'}
                </button>
                <button type="button" className="btn ghost" disabled={reportRunner.busy !== null} onClick={() => { setConfirmArchive(false) }}>取消</button>
              </>
            )
            : <button type="button" className="btn" disabled={reportRunner.busy !== null} onClick={() => { setConfirmArchive(true) }}>归档…</button>}
        </div>
        <p className="research-foot-note">报告由工作台在本机生成；模型摘要按科研设置执行，默认关闭。</p>
        {reportRunner.error !== undefined
          ? <p className="research-inline-error" role="alert">{reportRunner.error}</p>
          : null}
        {reportRunner.notice !== undefined
          ? <p className="research-notice" role="status">{reportRunner.notice}</p>
          : null}
      </footer>

      {selected ? <ResearchEvents detail={detail} error={detailError} /> : null}
    </article>
  )
}

interface ResearchWorkspaceProps {
  readonly config: ResearchConfig
  readonly savingConfig: boolean
  readonly configError: string | undefined
  readonly configReadError: string | undefined
  readonly onSaveConfig: (next: ResearchConfig) => Promise<void>
}

function ResearchWorkspace(props: ResearchWorkspaceProps): ReactElement {
  const { config } = props
  const loadBoard = useCallback((signal: AbortSignal) => getResearchBoard(signal), [])
  const board = usePolled(loadBoard, RESEARCH_POLL_MS)
  const loadProjects = useCallback((signal: AbortSignal) => listResearchProjects(signal), [])
  const projects = useLoaded(loadProjects)
  const recoverRunner = useActionRunner()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const batches = board.data?.batches ?? []
  const activeId = selectedId !== null && batches.some(batch => batch.id === selectedId)
    ? selectedId
    : batches[0]?.id ?? null


  const loadDetail = useCallback((signal: AbortSignal): Promise<ResearchDetailView | undefined> => (
    activeId === null ? Promise.resolve(undefined) : getResearchDetail(activeId, signal)
  ), [activeId])
  const detail = usePolled(loadDetail, RESEARCH_POLL_MS, activeId !== null)
  const detailView = activeId !== null && detail.data?.batch.id === activeId ? detail.data : undefined
  const detailError = activeId !== null ? detail.error : undefined

  const refreshAll = (): void => {
    board.refresh()
    detail.refresh()
  }

  const reconnectCheck = async (): Promise<void> => {
    const ok = await recoverRunner.run('recover', async signal => {
      await recoverResearch(signal)
      return '已重新核对已登记进程与磁盘产物；看板与详情已刷新。'
    })
    if (ok) refreshAll()
  }

  return (
    <>
      <div className="research-toolbar" role="group" aria-label="科研模式与刷新控制">
        <label className="research-checkbox-label">
          <input
            type="checkbox"
            checked={config.enabled}
            disabled={props.savingConfig}
            onChange={event => { void props.onSaveConfig({ enabled: event.target.checked, summaryEnabled: config.summaryEnabled }) }}
          />
          <span>科研模式（独立开关）</span>
        </label>
        <label
          className="research-checkbox-label"
          title="默认关闭。开启后 Host 仅在用户生成报告时整理已核准的结构化汇总；不发送原文、token 或密钥。"
        >
          <input
            type="checkbox"
            checked={config.summaryEnabled}
            disabled={props.savingConfig}
            onChange={event => { void props.onSaveConfig({ enabled: config.enabled, summaryEnabled: event.target.checked }) }}
          />
          <span>允许模型摘要</span>
        </label>
        <span className="research-toolbar-hint">
          摘要默认关闭，仅结构化汇总。每 {RESEARCH_POLL_MS / 1000} 秒自动刷新看板与当前详情。
        </span>
        <div className="research-toolbar-actions">
          <button type="button" className="btn" onClick={refreshAll}>刷新</button>
          <button type="button" className="btn" disabled={recoverRunner.busy !== null} onClick={() => { void reconnectCheck() }}>
            {recoverRunner.busy === 'recover' ? '核对中…' : '重新核对进程与产物'}
          </button>
        </div>
      </div>

      <div className="research-scroll">
        <div className="research-container">
          {props.configError !== undefined
            ? <p className="research-inline-error" role="alert">保存科研模式设置失败：{props.configError}</p>
            : null}
          {props.configReadError !== undefined
            ? <p className="research-inline-error" role="alert">刷新科研开关失败：{props.configReadError}</p>
            : null}
          {recoverRunner.error !== undefined
            ? <p className="research-inline-error" role="alert">{recoverRunner.error}</p>
            : null}
          {recoverRunner.notice !== undefined
            ? <p className="research-notice" role="status">{recoverRunner.notice}</p>
            : null}

          <ResearchImportPanel
            projects={projects}
            defaultOpen={batches.length === 0}
            onImported={(batchId) => { setSelectedId(batchId) }}
            onChanged={refreshAll}
          />

          {board.error !== undefined
            ? <p className="research-inline-error" role="alert">读取科研看板失败：{board.error}</p>
            : null}

          {board.loading && board.data === undefined && board.error === undefined
            ? <p className="loading-text" role="status" aria-busy="true">正在读取科研看板…</p>
            : null}

          {board.data !== undefined && batches.length === 0
            ? (
              <section className="research-empty-state" aria-label="暂无科研批次">
                <h2 className="research-empty-title">还没有科研批次</h2>
                <p className="research-empty-text">先在“项目登记与计划导入”中登记项目，再导入一个计划文件。导入只生成批次卡，不会运行脚本或探测显卡。</p>
              </section>
            )
            : null}

          {batches.length > 0
            ? (
              <div className="research-batch-list">
                {batches.map(batch => {
                  const isActive = batch.id === activeId
                  return (
                    <ResearchBatchCard
                      key={batch.id}
                      batch={batch}
                      selected={isActive}
                      onSelect={(batchId) => { setSelectedId(batchId) }}
                      onChanged={refreshAll}
                      detail={isActive ? detailView : undefined}
                      detailError={isActive ? detailError : undefined}
                    />
                  )
                })}
              </div>
            )
            : null}
        </div>
      </div>
    </>
  )
}

interface ResearchGateProps {
  readonly saving: boolean
  readonly configError: string | undefined
  readonly configReadError: string | undefined
  readonly summaryEnabled: boolean
  readonly onEnable: () => void
}

function ResearchGate(props: ResearchGateProps): ReactElement {
  return (
    <div className="research-scroll">
      <div className="research-container">
        <section className="research-gate" aria-labelledby="research-gate-title">
          <p className="research-gate-eyebrow">科研模式 · 独立开关</p>
          <h2 id="research-gate-title" className="research-gate-title">科研模式未启用</h2>
          <p className="research-gate-text">
            科研模式独立于常规工作台，默认关闭。它只展示科研批次、核验进度、授权与证据；启用本身不会启动任何科研程序，也不会调用模型。模型摘要开关默认关闭。
          </p>
          <ul className="research-gate-points">
            <li>启用后再读取科研看板；关闭后不显示批次、证据或授权控件。</li>
            <li>任何启动都必须逐批次、逐动作明确授权，且只发送 batchId 与 action。</li>
            <li>科研程序的原始结果、校验值与解释权仍归科研侧；工作台不推断科研结论。</li>
          </ul>
          <div className="research-gate-actions">
            <button type="button" className="btn primary research-gate-btn" disabled={props.saving} onClick={props.onEnable}>
              {props.saving ? '正在启用…' : '启用科研模式'}
            </button>
            <span className="research-gate-note">
              当前模型摘要：{props.summaryEnabled ? '开启（仅结构化汇总）' : '关闭'}。启用后可在页面内调整。
            </span>
          </div>
          {props.configError !== undefined
            ? <p className="research-inline-error" role="alert">保存科研模式设置失败：{props.configError}</p>
            : null}
          {props.configReadError !== undefined
            ? <p className="research-inline-error" role="alert">刷新科研开关失败：{props.configReadError}</p>
            : null}
        </section>
      </div>
    </div>
  )
}

/** Render the independently enabled research task-card page. */
export function ResearchPage(): ReactElement {
  const loadConfig = useCallback((signal: AbortSignal) => getResearchConfig(signal), [])
  const configPoll = usePolled(loadConfig, RESEARCH_POLL_MS)
  const [config, setConfig] = useState<ResearchConfig | undefined>(undefined)
  const [savingConfig, setSavingConfig] = useState(false)
  const [configError, setConfigError] = useState<string | undefined>(undefined)
  const savingConfigLock = useRef(false)
  const saveAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (configPoll.data !== undefined) setConfig(configPoll.data)
  }, [configPoll.data])

  useEffect(() => () => { saveAbortRef.current?.abort() }, [])

  const saveConfig = async (next: ResearchConfig): Promise<void> => {
    if (savingConfigLock.current) return
    savingConfigLock.current = true
    setSavingConfig(true)
    setConfigError(undefined)
    saveAbortRef.current?.abort()
    const controller = new AbortController()
    saveAbortRef.current = controller
    try {
      const stored = await saveResearchConfig(next, controller.signal)
      if (controller.signal.aborted) return
      setConfig(stored)
      configPoll.refresh()
    } catch (cause) {
      if (!controller.signal.aborted) setConfigError(errorText(cause))
    } finally {
      if (saveAbortRef.current === controller) saveAbortRef.current = null
      savingConfigLock.current = false
      setSavingConfig(false)
    }
  }

  if (config === undefined) {
    return (
      <ResearchLayout>
        <div className="research-scroll">
          <div className="research-container">
            {configPoll.error !== undefined
              ? (
                <div className="research-load-error" role="alert">
                  <p>读取科研模式配置失败：{configPoll.error}</p>
                  <button type="button" className="btn" onClick={configPoll.refresh}>重试</button>
                </div>
              )
              : <p className="loading-text" role="status" aria-busy="true">正在读取科研模式配置…</p>}
          </div>
        </div>
      </ResearchLayout>
    )
  }

  if (!config.enabled) {
    return (
      <ResearchLayout>
        <ResearchGate
          saving={savingConfig}
          configError={configError}
          configReadError={configPoll.error}
          summaryEnabled={config.summaryEnabled}
          onEnable={() => { void saveConfig({ enabled: true, summaryEnabled: config.summaryEnabled }) }}
        />
      </ResearchLayout>
    )
  }

  return (
    <ResearchLayout>
      <ResearchWorkspace
        config={config}
        savingConfig={savingConfig}
        configError={configError}
        configReadError={configPoll.error}
        onSaveConfig={saveConfig}
      />
    </ResearchLayout>
  )
}

export default ResearchPage
