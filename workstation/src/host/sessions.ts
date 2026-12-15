/**
 * Managed DSH Sessions of the workbench: one fixed main session, one worker
 * session per task, and one reviewer session per task.
 *
 * Sessions are created and resumed through the same host services DSH itself
 * uses (`sessionController`, `workspaceRegistry`, `agents`), so they appear in
 * the host's session store, survive a restart, and keep their own model and
 * permission preset.
 *
 * @module dsh-workstation/host/sessions
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { SandboxBoundary } from './sandbox.ts'
import type {} from '@deepseek-ai/dsh-workspace'
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { ModelSnapshot } from '../shared/types.ts'

/** The three session roles of the workbench. */
export type SessionRole = 'main' | 'worker' | 'reviewer'

/**
 * Id of the first main session, and the prefix of every later generation.
 * A reset retires one generation and starts the next, so the chat endpoints
 * must read the live id from {@link SessionManager.mainSessionId} instead of
 * assuming this constant.
 */
export const DEFAULT_MAIN_SESSION_ID = 'dsh-workstation-main'

/** Fixed ids keep restart recovery deterministic. */
export function sessionIdOf(role: SessionRole, taskId?: string): string {
  if (role === 'main') return DEFAULT_MAIN_SESSION_ID
  if (taskId === undefined) throw new Error(`${role} session requires a task id`)
  return `dsh-workstation-${role}-${taskId.toLowerCase()}`
}

/** Agent presets the bundle declares in `cordis.patch.yml`. */
export const PRESETS: Readonly<Record<SessionRole, string>> = {
  main: 'dsh-workstation-main',
  worker: 'dsh-workstation-worker',
  reviewer: 'dsh-workstation-reviewer',
}

/** One managed session plus the role facts the host needs. */
export interface ManagedSession {
  readonly role: SessionRole
  readonly taskId?: string
  readonly agent: Agent
  readonly sessionId: SessionId
}

/** Construction inputs. */
export interface SessionManagerOptions {
  readonly ctx: Context
  /** Working directory of the main session; task sessions use their worktree. */
  readonly mainCwd: string
  /** Model snapshot for a role, read at creation time. */
  readonly modelOf: (role: SessionRole, taskId?: string) => ModelSnapshot
  /** First main-session id; later generations come from {@link SessionManager.rotateMain}. */
  readonly mainSessionId?: string
  /** Strict boundary: when supplied, every managed session stays in a write-confined mode. */
  readonly boundary?: SandboxBoundary
}

/** Creates, resumes, and messages the workbench sessions. */
export class SessionManager {
  private readonly ctx: Context
  private readonly mainCwd: string
  private readonly modelOf: (role: SessionRole, taskId?: string) => ModelSnapshot
  private readonly boundary: SandboxBoundary | undefined
  /** Live main-session id; replaces the previous generation when reset. */
  private mainId: string

  constructor(options: SessionManagerOptions) {
    this.ctx = options.ctx
    this.mainCwd = options.mainCwd
    this.modelOf = options.modelOf
    this.boundary = options.boundary
    this.mainId = options.mainSessionId ?? DEFAULT_MAIN_SESSION_ID
  }

  /**
   * Id of the main session that is live now.
   *
   * Chat history, the event stream, and the main-session-only listeners all
   * filter on this value, so a reset redirects them to the new generation
   * without touching old logs.
   */
  get mainSessionId(): string {
    return this.mainId
  }

  /**
   * Retire the current main session id and mint the next one.
   *
   * The id is timestamped so a reset is traceable in the session store. A
   * second reset within the same second would otherwise reuse the id and
   * resume the log a reset was meant to leave behind, so the generator skips
   * its own previous value.
   * @param now - clock reading to stamp; overridden by tests.
   * @returns the new main-session id.
   */
  rotateMain(now: Date = new Date()): string {
    const base = `${DEFAULT_MAIN_SESSION_ID}-${stamp(now)}`
    let next = base
    let generation = 0
    while (next === this.mainId) {
      generation += 1
      next = `${base}-${String(generation)}`
    }
    this.mainId = next
    return next
  }

  /**
   * Make `id` the live main-session id again: the rollback of a failed reset,
   * and the startup read of the persisted generation.
   * @param id - id that was current before {@link rotateMain}.
   */
  restoreMain(id: string): void {
    this.mainId = id
  }

  /** Resolve an existing session or create it with the role preset and model. */
  async ensure(role: SessionRole, cwd: string, title: string, taskId?: string): Promise<ManagedSession> {
    const ctx = this.ctx
    if (this.boundary !== undefined) cwd = this.boundary.assertDirectory(cwd)
    // The main role reads the live id so a reset creates a fresh conversation;
    // task roles derive theirs from the stable task id.
    const sessionId = role === 'main' ? this.mainId : sessionIdOf(role, taskId)
    let resolved = await ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in resolved && resolved.error.code === 'session/not-found') {
      // The session cwd becomes the sandbox workspace root; a worker therefore
      // starts inside its task worktree, never in the shared checkout.
      await ctx.sessionController.create({
        sessionId: sessionId as SessionId,
        cwd,
        agentPreset: PRESETS[role],
      })
      resolved = await ctx.sessionController.resolveAgent(sessionId as SessionId)
    }
    if ('error' in resolved) throw resolved.error
    const agent = resolved.agent
    // The workbench settings document is authoritative over the model of every
    // managed session. It is applied on each resolve — session just created,
    // resumed after a restart, or already live — because DSH records its own
    // `agentDefaultModel` when a session is created and a resumed session
    // carries the selection it had. A settings change therefore reaches the
    // session that is running, instead of waiting for the next one.
    applyModel(agent, this.modelOf(role, taskId))
    // Every managed role is re-pinned on each resolve, including resumed
    // sessions, so stale danger-full-access choices cannot reopen a boundary.
    this.enforceRole(agent, role)
    await ctx.sessionController.rename({ sessionId: sessionId as SessionId, title })
    return { role, ...(taskId === undefined ? {} : { taskId }), agent, sessionId: sessionId as SessionId }
  }

  /** Pin the mode and approval policy for one managed role. */
  enforceRole(agent: Agent, role: SessionRole): void {
    if (this.boundary === undefined) {
      // Legacy standalone manager: keep the historical least-privilege modes.
      setSandboxMode(agent.session, role === 'worker' ? 'workspace-write' : 'read-only')
      this.ctx.approval.setPolicy(agent, 'never')
      return
    }
    setSandboxMode(agent.session, role === 'worker' ? 'workspace-write' : 'read-only')
    this.ctx.approval.setPolicy(agent, 'never')
  }

  /** Deliver a message to a live session: a new turn when idle, steering when busy. */
  async send(sessionId: string, text: string): Promise<void> {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    if (agent === undefined) throw new Error(`session is not live: ${sessionId}`)
    const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    if (agent.status === 'idle') agent.followup(message)
    else agent.steer(message)
  }

  /** Wake the main session with a report, question, or reminder. */
  async wakeMain(text: string): Promise<void> {
    await this.send(this.mainId, text)
  }
}

/** Stamp one reset generation as local `yyyyMMddHHmmss`. */
function stamp(now: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(now.getFullYear(), 4)}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * Apply one role model to a live session.
 *
 * The call is idempotent: `agent.model.select` records nothing when the session
 * already runs the same provider, model, and effort, and records a new
 * `model/selection` otherwise — which is what makes the workbench settings win
 * over DSH's own default and over the selection a resumed session carries.
 *
 * An empty provider or model means "not configured yet", which is a legitimate
 * state on a fresh deployment: writing it into the session would fail the model
 * selection projection and abort the whole bundle, so the session keeps DSH's
 * default until onboarding stores a concrete route.
 * @param agent - live agent of the managed session.
 * @param model - role model read from the workbench settings document.
 */
export function applyModel(agent: Agent, model: ModelSnapshot): void {
  if (model.provider.length === 0 || model.model.length === 0) return
  const effort = model.reasoningEffort?.trim()
  agent.model.select({
    provider: model.provider,
    model: model.model,
    ...(effort === undefined || effort.length === 0 ? {} : { reasoningEffort: effort as never }),
  })
}
