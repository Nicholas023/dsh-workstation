import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

type PromptPlugin = { id?: string; config?: { prefix?: unknown } }
type PresetRow = {
  name?: string
  config?: { id?: string; plugins?: readonly PromptPlugin[] }
}
type PatchRow = { insert?: readonly PresetRow[] }

const patch = parse(readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')) as readonly PatchRow[]
const presets = patch.flatMap(row => row.insert ?? [])
  .filter(row => row.name === '@deepseek-ai/dsh-agent-preset')

function persona(id: string): string {
  const preset = presets.find(row => row.config?.id === id)
  if (preset === undefined) throw new Error(`missing preset ${id}`)
  const prefix = preset.config?.plugins?.find(plugin => plugin.id === 'persona')?.config?.prefix
  if (typeof prefix !== 'string') throw new Error(`missing persona prefix for ${id}`)
  return prefix
}

describe('workstation agent prompt presets', () => {
  it('embeds workbench-specific swarm coordination in the main persona', () => {
    const prompt = persona('dsh-workstation-main')
    for (const token of [
      '蜂群式协调', 'task_board', 'read_file', 'copy_to_sandbox', 'write_plan', 'dispatch_task',
      'send_task_message', 'stop_task', 'decide_task', 'worktree', 'reviewer',
    ]) expect(prompt).toContain(token)
    expect(prompt).toContain('worker 和 reviewer 都没有 shell 或命令执行工具')
    expect(prompt).toContain('工作台没有通用的子代理')
    expect(prompt).not.toMatch(/\b(list_agents|interrupt_agent|subagent_fork|subagent|workflow)\b/)
    expect(prompt.length).toBeGreaterThan(1500)
    expect(prompt.length).toBeLessThan(6000)
  })

  it('does not inject the main-session coordination method into other roles', () => {
    for (const id of ['dsh-workstation-worker', 'dsh-workstation-reviewer']) {
      expect(persona(id)).not.toContain('蜂群式协调')
      expect(persona(id)).not.toContain('dispatch_task')
    }
  })
})
