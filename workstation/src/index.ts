/**
 * Host entry of the dsh-workstation bundle.
 *
 * The workbench owns the task ledger, task plans, git worktrees, and the three
 * managed sessions (main, worker, reviewer). The profile supplies `dataDir`;
 * every other setting lives in the workbench settings document.
 *
 * @module dsh-workstation
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-workspace'
import { WorkstationRuntime } from './host/runtime.ts'

/** Loader name of the plugin. */
export const name = 'dsh-workstation'

/** Host services the workbench needs. */
export const inject = ['agents', 'sessionController', 'sessionPersistence', 'permissionPresets', 'approval', 'tools', 'systemPrompt', 'webServer', 'llm', 'tokenMeter']

/** Configuration supplied by the profile entry. */
export interface Config {
  /** Absolute data directory: ledger database, task plans, worktrees, settings. */
  readonly dataDir: string
  /** Absolute installation sandbox directory: agent worktrees, plans, attachments and inbox. */
  readonly sandboxDir?: string
  /** Optional absolute installation app directory, protected from agent access. */
  readonly appDir?: string
}

/**
 * Mount the workbench.
 *
 * @param ctx - plugin context; every registration is disposed with it.
 * @param config - data directory of this workbench instance.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (typeof config?.dataDir !== 'string' || config.dataDir.length === 0) {
    throw new Error('dsh-workstation: dataDir is required')
  }
  const runtime = new WorkstationRuntime(ctx, config)
  ctx.effect(() => () => runtime.stop())
  await runtime.start()
  ctx.logger.info('dsh-workstation ready; dataDir=%s sandboxDir=%s', config.dataDir, runtime.sandboxDir)
}
