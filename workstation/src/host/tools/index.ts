/**
 * Tool layer of the workbench: the model-facing tools of the three session
 * roles, the shared construction helpers, and the role allow-lists.
 *
 * Main tools drive plans, dispatch, and supervision; worker tools report back
 * and ask for decisions; reviewer tools decide one verdict. Every tool
 * validates its arguments with a zod schema and returns one JSON object — a
 * failure is a value, never an exception handed to the model.
 *
 * @module dsh-workstation/host/tools
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { TaskRow } from '../ledger.ts'
import type { SessionManager } from '../sessions.ts'
import type { SettingsStore } from '../settings.ts'
import type { TaskService } from '../tasks.ts'
import { mainTools } from './main.ts'
import { reviewerTools } from './reviewer.ts'
import { workerTools } from './worker.ts'

/** The three session roles of the workbench. */
export type ToolRole = 'main' | 'worker' | 'reviewer'

/** Dependencies the tool layer needs, injected by the bundle entry. */
export interface ToolDeps {
  /** Task lifecycle service: plans, ledger, board, merge. */
  readonly tasks: TaskService
  /** Managed main, worker, and reviewer sessions. */
  readonly sessions: SessionManager
  /** Absolute data directory holding `tasks/` and `worktrees/`. */
  readonly dataDir: string
  /** Runtime settings; plan validation reads the deployment-owned forbidden terms. */
  readonly settings?: SettingsStore
}

/** Every tool returns one JSON object; failures are values, not exceptions. */
export type ToolResult = Readonly<Record<string, unknown>>

/** The execution fields workbench tools read. */
export interface ToolExecContext {
  /** Agent on whose behalf the call runs; its session id identifies the task. */
  readonly agent?: Agent
}

/** One tool definition source: a zod argument schema plus its typed body. */
export interface ToolSpec<S extends z.ZodType> {
  /** Model-facing tool name. */
  readonly name: string
  /** Chinese description explaining when to call the tool. */
  readonly description: string
  /** Strict zod schema for the arguments. */
  readonly schema: S
  /** Body receiving validated arguments and the calling agent. */
  readonly execute: (args: z.infer<S>, exec: ToolExecContext) => Promise<ToolResult>
}

/**
 * Capabilities shared by the three role modules. Passing them in keeps the
 * role modules free of a runtime import cycle back to this module.
 */
export interface ToolKit {
  /** Plugin context; registrations are disposed with it. */
  readonly ctx: Context
  /** Task lifecycle service. */
  readonly tasks: TaskService
  /** Managed sessions. */
  readonly sessions: SessionManager
  /** Absolute data directory of the workbench. */
  readonly dataDir: string
  /** Runtime settings, when the bundle supplied them. */
  readonly settings?: SettingsStore
  /** Build one tool definition; see {@link defineJsonTool}. */
  readonly define: <S extends z.ZodType>(spec: ToolSpec<S>) => ToolDefinition
  /** Build the standard failure value `{ ok: false, error: { code, message } }`. */
  readonly fail: (code: string, message: string) => ToolResult
  /** Read a human-readable message from an unknown thrown value. */
  readonly messageOf: (error: unknown) => string
  /** Resolve the task a worker or reviewer session belongs to. */
  readonly taskOfSession: (role: 'worker' | 'reviewer', sessionId: string | undefined) => TaskRow | undefined
  /** Cancel the active turn of one session; returns whether a live agent took it. */
  readonly cancelTurn: (sessionId: string | null | undefined) => boolean
  /** Resolve after the session's active work reaches quiescence. */
  readonly whenIdle: (sessionId: string | null | undefined) => Promise<void>
}

/** Tool names of the main session: the seven workbench tools and nothing else. */
const MAIN_TOOL_NAMES: readonly string[] = [
  'read_file',
  'write_plan',
  'dispatch_task',
  'task_board',
  'send_task_message',
  'stop_task',
  'decide_task',
]

/**
 * The shell tool this platform registers.
 *
 * The bundle's presets mount exactly one shell tool: `pwsh` on Windows and
 * `bash` everywhere else (`cordis.patch.yml` disables the other by
 * `process.platform`). A name the platform never registers would be rejected
 * by `tools.restrict()`, so these lists carry only the mounted one;
 * `WorkstationRuntime.confine()` filters against the live registry as a second
 * guard for every tool name, not only this one.
 */
const SHELL_TOOL_NAME: string = process.platform === 'win32' ? 'pwsh' : 'bash'

/**
 * Tool names of a worker session: the workbench reporting tools plus the
 * official DSH tools a worker needs to change files and run verification.
 */
const WORKER_TOOL_NAMES: readonly string[] = [
  'read_file',
  'report_task',
  'ask_main',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  SHELL_TOOL_NAME,
  'job_output',
  'job_list',
  'job_kill',
  'web_search',
  'web_fetch',
  'skill',
  'todo_write',
  'subagent',
]

/** Tool names of a reviewer session: read-only inspection of the diff plus the verdict. */
const REVIEWER_TOOL_NAMES: readonly string[] = [
  'read_file',
  'review_decide',
  'glob',
  'grep',
  SHELL_TOOL_NAME,
  'job_output',
  'job_list',
]

/** Allowed tool names per role. */
const ROLE_TOOLS: Readonly<Record<ToolRole, readonly string[]>> = {
  main: MAIN_TOOL_NAMES,
  worker: WORKER_TOOL_NAMES,
  reviewer: REVIEWER_TOOL_NAMES,
}

/** Pattern of a ledger task id (`TASK-0001`). */
const TASK_ID_PATTERN = /^TASK-\d+$/

/** Recent tasks scanned when a session id cannot be resolved from its name alone. */
const SESSION_SCAN_LIMIT = 500

/**
 * Read the tool names one role may call.
 *
 * The lists include the official DSH tool names the role keeps; the preset
 * layer restricts each agent context to the names the live registry actually
 * mounts for that agent, which is what {@link toolNamesFor} cannot know on its
 * own.
 * @param role - session role of the workbench.
 * @returns the allowed names, in disclosure order.
 */
export function toolNamesFor(role: ToolRole): readonly string[] {
  return ROLE_TOOLS[role]
}

/**
 * Build one model-facing tool definition from a zod argument schema.
 *
 * Arguments are validated against `spec.schema`; invalid arguments and thrown
 * body errors both become `{ ok: false, error: { code, message } }` values, so
 * the model always receives a structured result.
 * @param spec - tool name, description, argument schema, and typed body.
 * @returns definition ready for `ctx.tools.register`.
 */
export function defineJsonTool<S extends z.ZodType>(spec: ToolSpec<S>): ToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: parametersOf(spec.schema),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args: unknown, exec: ToolExecContext): Promise<ToolResult> {
      const parsed = spec.schema.safeParse(args)
      if (!parsed.success) {
        return { ok: false, error: { code: 'invalid_arguments', message: formatIssues(parsed.error) } }
      }
      try {
        return await spec.execute(parsed.data, exec)
      } catch (error) {
        return { ok: false, error: { code: 'tool_failed', message: messageOf(error) } }
      }
    },
  }
}

/**
 * Register the workbench tools of every role on the host tool registry.
 *
 * Registration is global; each agent context restricts itself to
 * {@link toolNamesFor} of its role plus the tools the user authorized for that
 * role in settings, and the runtime filters both against the live registry.
 * @param ctx - plugin context; registrations are disposed with it.
 * @param deps - task service, session manager, data directory, and runtime settings.
 * @returns one disposer that unregisters every tool registered here.
 */
export function registerTools(ctx: Context, deps: ToolDeps): () => void {
  const kit = createToolKit(ctx, deps)
  const definitions = [...mainTools(kit), ...workerTools(kit), ...reviewerTools(kit)]
  const disposers = definitions.map(definition => ctx.tools.register(definition))
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
}

/**
 * Assemble the helper bag handed to the role modules.
 * @param ctx - plugin context.
 * @param deps - task service, session manager, and data directory.
 * @returns the shared capabilities of the tool layer.
 */
function createToolKit(ctx: Context, deps: ToolDeps): ToolKit {
  return {
    ctx,
    tasks: deps.tasks,
    sessions: deps.sessions,
    dataDir: deps.dataDir,
    ...(deps.settings === undefined ? {} : { settings: deps.settings }),
    define: defineJsonTool,
    fail: (code, message) => ({ ok: false, error: { code, message } }),
    messageOf,
    taskOfSession: (role, sessionId) => resolveTaskOfSession(deps.tasks, role, sessionId),
    cancelTurn: sessionId => cancelAgentTurn(ctx, sessionId),
    whenIdle: sessionId => awaitIdle(ctx, sessionId),
  }
}

/**
 * Project a zod schema to the JSON Schema sent to the model.
 * @param schema - argument schema of one tool.
 * @returns draft 2020-12 object schema without the `$schema` document marker.
 */
function parametersOf(schema: z.ZodType): Record<string, unknown> {
  const json: Record<string, unknown> = { ...z.toJSONSchema(schema) }
  // `$schema` is a document marker; providers receive only the schema body.
  delete json['$schema']
  return json
}

/**
 * Render one zod validation failure as a single actionable line.
 * @param error - failed parse result of a tool schema.
 * @returns path-qualified issues separated by semicolons.
 */
function formatIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => issue.path.length === 0 ? issue.message : `${issue.path.map(String).join('.')}: ${issue.message}`)
    .join('; ')
}

/**
 * Read the message of an unknown thrown value.
 * @param error - value caught from a failing call.
 * @returns the error message, or the string form of the value.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read the session column a role owns on its task.
 * @param row - task row.
 * @param role - asking role.
 * @returns the recorded session id, or null when the task has none yet.
 */
function ownerSessionOf(row: TaskRow, role: 'worker' | 'reviewer'): string | null {
  return role === 'worker' ? row.workerSessionId : row.reviewerSessionId
}

/**
 * Resolve the task a worker or reviewer session belongs to.
 *
 * Session ids are deterministic (`dsh-workstation-worker-task-0001`), so the
 * owner is usually one ledger read away; the scan covers ids recorded by an
 * earlier naming scheme.
 * @param tasks - task service owning the ledger.
 * @param role - the asking role.
 * @param sessionId - calling session id, or undefined outside an agent turn.
 * @returns the task row, or undefined when the session owns no task.
 */
function resolveTaskOfSession(
  tasks: TaskService,
  role: 'worker' | 'reviewer',
  sessionId: string | undefined,
): TaskRow | undefined {
  if (sessionId === undefined) return undefined
  const prefix = `dsh-workstation-${role}-`
  if (sessionId.startsWith(prefix)) {
    const candidate = sessionId.slice(prefix.length).toUpperCase()
    if (TASK_ID_PATTERN.test(candidate)) {
      const row = tasks.ledger.get(candidate)
      if (row !== undefined && ownerSessionOf(row, role) === sessionId) return row
    }
  }
  return tasks.ledger.list([], SESSION_SCAN_LIMIT, 0).rows.find(row => ownerSessionOf(row, role) === sessionId)
}

/**
 * Cancel the active turn of one managed session.
 * @param ctx - host context owning the agent registry.
 * @param sessionId - session to interrupt; null/undefined is a no-op.
 * @returns whether a live agent accepted the cancellation.
 */
function cancelAgentTurn(ctx: Context, sessionId: string | null | undefined): boolean {
  if (sessionId === null || sessionId === undefined) return false
  const agent = ctx.agents.get(sessionId as SessionId)
  if (agent === undefined) return false
  try {
    agent.cancel({ kind: 'user' })
    return true
  } catch (error) {
    // Cancellation is best effort: a queue-write failure must not fail the tool.
    ctx.logger.warn('dsh-workstation: cancel of %s failed: %s', sessionId, messageOf(error))
    return false
  }
}

/**
 * Resolve after the session's active work reaches quiescence.
 * @param ctx - host context owning the agent registry.
 * @param sessionId - session to wait for; null/undefined or a dead session resolves immediately.
 */
async function awaitIdle(ctx: Context, sessionId: string | null | undefined): Promise<void> {
  if (sessionId === null || sessionId === undefined) return
  const agent = ctx.agents.get(sessionId as SessionId)
  if (agent === undefined) return
  await agent.whenIdle()
}
