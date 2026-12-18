import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

function persona(id: string): string {
  const block = patch.split(/\n(?=    - id: )/)
    .find(part => part.startsWith(`    - id: ${id}-preset`))
  if (block === undefined) throw new Error(`missing preset ${id}`)
  const prefix = /^\s+prefix: \|-\s*$/m.exec(block)
  if (prefix === null) throw new Error(`missing persona prefix for ${id}`)
  const lines = block.slice(prefix.index + prefix[0].length).replace(/^\r?\n/, '').split(/\r?\n/)
  const content = lines.find(line => line.trim().length > 0)
  if (content === undefined) throw new Error(`empty persona prefix for ${id}`)
  const indent = /^ */.exec(content)?.[0].length ?? 0
  const prompt: string[] = []
  for (const line of lines) {
    if (line.trim().length === 0) prompt.push('')
    else if ((line.match(/^ */)?.[0].length ?? 0) >= indent) prompt.push(line.slice(indent))
    else break
  }
  return prompt.join('\n').trimEnd()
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
