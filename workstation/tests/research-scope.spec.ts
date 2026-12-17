/**
 * AC-09 scope regression for the research-mode integration.
 *
 * Research mode is a Host-only HTTP surface. It must not add agent tools, a
 * generic command surface, subagents, desktop control, or GPU/model probing.
 * These checks are static or in-process only: no Cordis runtime, real model,
 * GPU, network, or real research script is started. The ResearchService test
 * copies only work/data/scripts from the docs fixture into an OS temp dir and
 * never calls start().
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { guardToolExecution, workstationToolsFor, type GuardableAgent, type GuardableExecution, type SandboxBoundary } from '../src/host/sandbox.ts'
import { toolNamesFor, type ToolRole } from '../src/host/tools/index.ts'
import { ResearchService } from '../src/host/research-service.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKSTATION = resolve(HERE, '..')
const ROLES: readonly ToolRole[] = ['main', 'worker', 'reviewer']
const readSource = (relative: string): string => readFileSync(resolve(WORKSTATION, relative), 'utf8')

/** Exact disclosure order from workstation/src/host/sandbox.ts ROLE_TOOL_NAMES. */
const EXPECTED_ROLE_TOOLS: Readonly<Record<ToolRole, readonly string[]>> = {
  main: ['read_file', 'copy_to_sandbox', 'write_plan', 'dispatch_task', 'task_board', 'send_task_message', 'stop_task', 'decide_task'],
  worker: ['read_file', 'copy_to_sandbox', 'report_task', 'commit_worktree', 'ask_main', 'read', 'write', 'edit', 'web_search', 'web_fetch'],
  reviewer: ['read_task_plan', 'read_task_diff', 'review_decide'],
}
const EXPECTED_ROLE_TOOL_COUNTS: Readonly<Record<ToolRole, number>> = { main: 8, worker: 10, reviewer: 3 }

const sandboxSource = readSource('src/host/sandbox.ts')

/** Read a literal Set<string> member list from source; EXECUTION_TOOLS is not exported. */
function extractSetMembers(source: string, constant: string): string[] {
  const marker = 'const ' + constant + ' = new Set(['
  const start = source.indexOf(marker)
  if (start === -1) throw new Error('missing set literal: ' + constant)
  const open = source.indexOf('[', start)
  const close = source.indexOf('])', open)
  if (open === -1 || close === -1) throw new Error('unterminated set literal: ' + constant)
  const block = source.slice(open + 1, close)
  const names: string[] = []
  for (const match of block.matchAll(/['"]([a-z][a-z0-9_]*)['"]/g)) {
    if (match[1] !== undefined) names.push(match[1])
  }
  return [...new Set(names)]
}

const EXECUTION_TOOLS = extractSetMembers(sandboxSource, 'EXECUTION_TOOLS')
const EXPECTED_EXECUTION_TOOLS = ['bash', 'pwsh', 'subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent', 'job_output', 'job_list', 'job_kill', 'workflow', 'run_command', 'shell', 'terminal']
/** Shipped DSH computer-use tool names; none is in a workbench role list. */
const COMPUTER_CONTROL_TOOL_NAMES = ['cua', 'cua_run_code', 'cua_reset', 'cua_get_api_reference', 'run_code', 'computer_use', 'computer-use', 'desktop_control', 'ui_cua', 'ui-cua']

function agentFor(role: ToolRole): GuardableAgent {
  if (role === 'main') return { id: 'dsh-workstation-main', session: { header: { cwd: WORKSTATION } } }
  return { id: 'dsh-workstation-' + role + '-task-0001', session: { header: { cwd: WORKSTATION } } }
}

function invocationFor(role: ToolRole, name: string): GuardableExecution {
  return { name, arguments: {}, agent: agentFor(role) }
}

/** The guard must refuse non-role tools before touching a boundary. */
const untouchedBoundary = new Proxy({} as SandboxBoundary, {
  get() { throw new Error('guard touched the filesystem boundary while refusing a non-role tool') },
})

describe('AC-09 workstation tool surface', () => {
  it('keeps the exact 8/10/3 role sequences and the same sequence through toolNamesFor', () => {
    for (const role of ROLES) {
      const tools = workstationToolsFor(role)
      expect(tools).toEqual(EXPECTED_ROLE_TOOLS[role])
      expect(tools).toHaveLength(EXPECTED_ROLE_TOOL_COUNTS[role])
      expect(new Set(tools).size).toBe(tools.length)
      expect(toolNamesFor(role)).toEqual(tools)
    }
  })

  it('does not put a research, execution, or computer-control tool in any role list', () => {
    for (const role of ROLES) {
      const tools = workstationToolsFor(role)
      for (const name of [...EXECUTION_TOOLS, ...COMPUTER_CONTROL_TOOL_NAMES]) {
        expect(tools).not.toContain(name)
      }
      expect(tools.filter(name => /research|cua|shell|terminal|subagent/i.test(name))).toEqual([])
    }
  })
})

describe('AC-09 generic execution and computer-control guards', () => {
  it('reads the complete EXECUTION_TOOLS set from sandbox.ts instead of guessing', () => {
    expect(new Set(EXECUTION_TOOLS)).toEqual(new Set(EXPECTED_EXECUTION_TOOLS))
  })

  it('refuses every EXECUTION_TOOLS name for main, worker, and reviewer', () => {
    for (const role of ROLES) {
      for (const name of EXECUTION_TOOLS) {
        const reason = guardToolExecution(untouchedBoundary, invocationFor(role, name))
        expect(reason).toMatch(/严格沙箱已禁用任意 shell、子代理和后台作业/)
      }
    }
  })

  it('refuses shipped computer-use tool names for all three roles as untrusted', () => {
    for (const role of ROLES) {
      for (const name of COMPUTER_CONTROL_TOOL_NAMES) {
        const reason = guardToolExecution(untouchedBoundary, invocationFor(role, name))
        expect(reason).toMatch(/严格沙箱未信任工具/)
        expect(reason).toContain(name)
      }
    }
  })
})

const hostResearchFiles = readdirSync(resolve(WORKSTATION, 'src/host')).filter(name => /^research.*\.ts$/.test(name)).sort()
const researchSources: ReadonlyArray<{ readonly name: string; readonly text: string }> = [
  ...hostResearchFiles.map(name => ({ name: 'src/host/' + name, text: readSource('src/host/' + name) })),
  { name: 'src/shared/research.ts', text: readSource('src/shared/research.ts') },
  { name: 'src/shared/research-part35.ts', text: readSource('src/shared/research-part35.ts') },
]
const researchServiceSource = readSource('src/host/research-service.ts')

const ALLOWED_RESEARCH_IMPORTS = new Set([
  'node:child_process', 'node:crypto', 'node:fs', 'node:http', 'node:path', 'node:sqlite',
  '../shared/research.ts', '../shared/research-part35.ts', './research.ts', '../shared/types.ts', '@deepseek-ai/dsh-llm', './research-service.ts', './research-kv.ts', './research-ledger.ts', './research-adapter.ts', './research-part35-adapter.ts', './research-part35-ledger.ts', './research-part35-service.ts', './research-part35-http.ts',
])

function importSpecifiers(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
    if (match[1] !== undefined) found.add(match[1])
  }
  for (const match of text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (match[1] !== undefined) found.add(match[1])
  }
  return [...found]
}

describe('AC-09 research modules stay off the agent tool plane', () => {
  it('scans every host research module plus the shared research contract', () => {
    expect(hostResearchFiles).toEqual(['research-adapter.ts', 'research-http.ts', 'research-kv.ts', 'research-ledger.ts', 'research-migration.ts', 'research-part35-adapter.ts', 'research-part35-http.ts', 'research-part35-ledger.ts', 'research-part35-service.ts', 'research-service.ts', 'research-summary.ts'])
    expect(researchSources.map(source => source.name)).toContain('src/shared/research.ts')
  })

  it('imports only local research code and whitelisted Node built-ins', () => {
    for (const source of researchSources) {
      for (const specifier of importSpecifiers(source.text)) {
        expect(ALLOWED_RESEARCH_IMPORTS.has(specifier)).toBe(true)
      }
      if (source.name !== 'src/host/research-summary.ts') expect(source.text).not.toMatch(/@deepseek-ai\//)
      expect(source.text).not.toMatch(/\bfrom\s+['"]zod['"]/)
    }
  })

  it('has no Cordis context, tool registration, or agent/session creation', () => {
    const forbidden: readonly RegExp[] = [
      /\bctx\b/,
      /\b(?:tools|toolRegistry)\s*\.\s*(?:register|define|guard)\b/,
      /\b(?:registerTools|registerTool|defineJsonTool|defineTool|ToolDefinition|ToolSpec|ToolKit|toolNamesFor)\b/,
      /\bagents\s*\.\s*(?:create|spawn|get|list|register|run)\b/,
      /\b(?:sessionController|spawnAgent|createAgent|subagent)\b/,
    ]
    for (const source of researchSources) {
      // Comments describe the boundary; the assertions below inspect executable source only.
      const code = source.text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      for (const pattern of forbidden) expect(code).not.toMatch(pattern)
    }
  })

  it('keeps process launch on the registered interpreter plus a fixed script and enumerated args', () => {
    const childProcessImport = /import\s*\{([^}]+)\}\s*from\s*['"]node:child_process['"]/.exec(researchServiceSource)
    expect(childProcessImport).not.toBeNull()
    const importedNames = (childProcessImport?.[1] ?? '')
      .split(',')
      .map(part => part.trim().replace(/^type\s+/, ''))
      .filter(part => part.length > 0)
      .sort()
    expect(importedNames).toEqual(['ChildProcess', 'execFileSync', 'spawn'])
    for (const source of researchSources) {
      if (source.name !== 'src/host/research-service.ts' && source.name !== 'src/host/research-part35-service.ts') expect(source.text).not.toContain('node:child_process')
    }

    expect(researchServiceSource.match(/\bspawn\s*\(/g)).toHaveLength(1)
    const spawnAt = researchServiceSource.indexOf('spawn(project.interpreterPath, args')
    expect(spawnAt).toBeGreaterThan(-1)
    const spawnCall = researchServiceSource.slice(spawnAt, spawnAt + 400)
    expect(spawnCall).toMatch(/shell:\s*false/)
    expect(spawnCall).toMatch(/cwd:\s*project\.root/)
    expect(spawnCall).toMatch(/stdio:\s*'ignore'/)
    expect(spawnCall).toMatch(/windowsHide:\s*true/)
    expect(spawnCall).toMatch(/env:\s*this\.childEnvironment\(attemptId, simulated\)/)
    expect(researchServiceSource).not.toMatch(/shell:\s*true/)
    expect(researchServiceSource).not.toMatch(/\b(?:execSync|execFile|fork|spawnSync)\s*\(/)

    expect(researchServiceSource).toContain("const scriptPath = join(project.root, 'scripts', 'run_experiment.py')")
    expect(researchServiceSource.replace(/\s+/g, ' ')).toContain("const args = simulated ? [scriptPath, action, '--offline-sim'] : [scriptPath, action, '--cuda']")
    const resourceLiteral = /const ALLOWED_RESOURCES[^=]*=\s*\[([^\]]+)\]/.exec(researchServiceSource)?.[1] ?? ''
    const resources: string[] = []
    for (const match of resourceLiteral.matchAll(/'([^']+)'/g)) if (match[1] !== undefined) resources.push(match[1])
    expect(resources).toEqual(['gpu', 'offline-sim'])
  })

  it('uses execFileSync only for fixed liveness/identity probes, never as a general command runner', () => {
    const calls = [...researchServiceSource.matchAll(/\bexecFileSync\s*\(([^\n]+)/g)]
    expect(calls).toHaveLength(3)
    expect(calls[0]?.[1]).toContain("'tasklist'")
    expect(calls[1]?.[1]).toContain("'wmic.exe'")
    expect(calls[2]?.[1]).toContain("'ps'")
    expect(researchServiceSource).not.toMatch(/\b(?:execSync|execFile|fork|spawnSync)\s*\(/)
  })

  it('has no GPU probe, direct network client, hardcoded model vendor, or credential lookup', () => {
    const forbidden: readonly RegExp[] = [
      /nvidia[-_ ]?smi|\bnvml\b|\bpynvml\b|\btorch\b|\btensorflow\b|\bcupy\b/i,
      /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\baxios\b|\bundici\b|node:https|node:net|node:dgram/,
      /\b(?:openai|anthropic|ollama)\b/i,
      /\bapi[_-]?key\b|\bBearer\b/i,
      /chat\/completions|responses\/create|generateContent|v1\/models/i,
    ]
    for (const source of researchSources) {
      for (const pattern of forbidden) expect(source.text).not.toMatch(pattern)
      if (source.name !== 'src/host/research-summary.ts') expect(source.text).not.toMatch(/@deepseek-ai\/dsh-llm/i)
    }
    const summary = readSource('src/host/research-summary.ts')
    expect(summary).toContain("import type { GenerateOptions, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'")
    expect(summary).toMatch(/port\.stream\(options\)/)
    expect(summary).not.toMatch(/new OpenRouter|new OpenAI|new Anthropic|http\.request|https\.request/)
  })

  it('exposes only the enumerated same-origin research routes from research-http.ts', () => {
    const text = readSource('src/host/research-http.ts')
    const routes = new Set<string>()
    for (const match of text.matchAll(/\$\{PREFIX\}([A-Za-z0-9_./-]*)/g)) {
      routes.add(match[1] ?? '')
    }
    expect([...routes].sort()).toEqual(['/archive', '/authorize', '/batch/', '/board', '/config', '/import', '/projects', '/recover', '/report', '/start', '/tick'])
    expect(text.match(/^export\s/gm)).toHaveLength(1)
    expect(text).toMatch(/^export async function routeResearch\(/m)
    expect(text).not.toMatch(/\b(?:child_process|spawn|execSync|execFileSync|shell)\b/)
    expect(text).not.toMatch(/\/(?:command|commands|shell|exec|run|cua|tools)\b/)
  })
})

describe('AC-09 research is wired only through the Host HTTP surface', () => {
  it('passes ResearchService from WorkstationRuntime to routeResearch, not into the tool registry', () => {
    const http = readSource('src/host/http.ts')
    expect(http).toContain("import { routeResearch } from './research-http.ts'")
    expect(http).toMatch(/if \(research !== undefined && await routeResearch\(req, res, url, research\)\) return/)

    const runtime = readSource('src/host/runtime.ts')
    const runtimeFlat = runtime.replace(/\s+/g, ' ')
    expect(runtimeFlat).toContain('this.research = new ResearchService({ dataDir: config.dataDir,')
    expect(runtimeFlat).toContain('summaryProvider: facts => summarizeResearchWithModel(ctx.llm, this.settingsStore.get().roles.main.model, facts)')
    expect(runtime).toContain('registerHttp(ctx, this, this.research, this.part35)')
    expect(runtime).toContain('new ResearchPart35Service({ dataDir: config.dataDir })')
    expect(http).toContain("import { routeResearchPart35 } from './research-part35-http.ts'")
    expect(http).toMatch(/routeResearchPart35\(req, res, url, part35\)\) return/)
    expect(runtime.match(/\bregisterTools\(/g)).toHaveLength(1)
    expect(runtime.replace(/\s+/g, ' ')).toContain('registerTools(ctx, { tasks: this.tasks, sessions: this.sessions, dataDir: this.config.dataDir, settings: this.settingsStore, boundary: this.boundary })')

    const toolsIndex = readSource('src/host/tools/index.ts').replace(/\s+/g, ' ')
    expect(toolsIndex).toContain('const definitions = [...mainTools(kit), ...workerTools(kit), ...reviewerTools(kit)]')
    for (const name of ['index.ts', 'main.ts', 'worker.ts', 'reviewer.ts']) {
      expect(readSource('src/host/tools/' + name)).not.toMatch(/research/i)
    }
  })
})

const patch = readSource('cordis.patch.yml').replace(/\r\n/g, '\n')
const EXPECTED_PRESET_PLUGINS: Readonly<Record<string, readonly string[]>> = {
  'dsh-workstation-main-preset': ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', 'cordis:group', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-command-compact', '@deepseek-ai/dsh-compaction-tool-result-pruner'],
  'dsh-workstation-worker-preset': ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-web', 'cordis:group', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-command-compact', '@deepseek-ai/dsh-compaction-tool-result-pruner'],
  'dsh-workstation-reviewer-preset': ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', 'cordis:group', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-command-compact', '@deepseek-ai/dsh-compaction-tool-result-pruner'],
}

function unquote(value: string): string {
  const trimmed = value.trim()
  return trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'") ? trimmed.slice(1, -1) : trimmed
}

function presetBlock(rowId: string): string {
  const marker = '    - id: ' + rowId + '\n'
  const start = patch.indexOf(marker)
  if (start === -1) throw new Error('missing preset row: ' + rowId)
  const bodyStart = start + marker.length
  const rest = patch.slice(bodyStart)
  const next = rest.search(/\n(?:- id: |    - id: )/)
  return patch.slice(start, next === -1 ? patch.length : bodyStart + next)
}

function pluginNames(block: string): string[] {
  let pluginsIndent = -1
  const names: string[] = []
  for (const line of block.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (trimmed === 'plugins:') { pluginsIndent = indent; continue }
    if (pluginsIndent < 0) continue
    if (indent <= pluginsIndent) { pluginsIndent = -1; continue }
    const match = /^name:\s*(.+)$/.exec(trimmed)
    if (match?.[1] !== undefined) names.push(unquote(match[1]))
  }
  return names
}

describe('AC-09 cordis presets add no command, subagent, shell, or computer-use plugin', () => {
  it('keeps exactly the three existing preset rows and the original plugin lists', () => {
    const rowIds = [...patch.matchAll(/^    - id: ([A-Za-z0-9_-]+)\s*$/gm)].map(match => match[1])
    expect(rowIds).toEqual(['dsh-workstation', 'dsh-workstation-main-preset', 'dsh-workstation-worker-preset', 'dsh-workstation-reviewer-preset'])
    for (const [rowId, expected] of Object.entries(EXPECTED_PRESET_PLUGINS)) {
      const block = presetBlock(rowId)
      expect(pluginNames(block)).toEqual(expected)
      expect(block).not.toContain('ui-cua')
      for (const name of expected) expect(name).not.toMatch(/bash|pwsh|subagent|tool-jobs|tool-skill|tool-todo|cua|research/i)
    }
  })

  it('keeps the profile-level ui-cua override disabled', () => {
    expect([...patch.matchAll(/^- id: ui-cua\s*$/gm)]).toHaveLength(1)
    const start = patch.indexOf('- id: ui-cua')
    const block = patch.slice(start).split(/\n(?=- )/)[0] ?? ''
    expect(block).toMatch(/^- id: ui-cua\n  config:\n    enabled: false\s*$/)
    expect(block).not.toMatch(/enabled:\s*true/)
  })
})

describe('AC-09 ResearchService works without Cordis and registers no tools', () => {
  it('imports a plan, ticks, and authorizes in a temp ledger without a Cordis context', () => {
    const fixtureRoot = resolve(WORKSTATION, 'docs/research-reports/evidence/complete/project')
    expect(existsSync(fixtureRoot)).toBe(true)
    const base = mkdtempSync(join(tmpdir(), 'ws-research-scope-'))
    let service: ResearchService | undefined
    try {
      const dataDir = join(base, 'data')
      mkdirSync(dataDir, { recursive: true })
      const projectRoot = join(base, 'project')
      for (const dir of ['work', 'data', 'scripts']) cpSync(join(fixtureRoot, dir), join(projectRoot, dir), { recursive: true })

      service = new ResearchService({ dataDir, pollIntervalMs: 20 })
      expect(service.config()).toEqual({ enabled: false, summaryEnabled: false })
      expect(service.tick()).toEqual({ reminders: 0, modelCalls: 0 })
      service.setConfig({ enabled: true })

      const project = service.registerProject({ name: 'AC-09 scope fixture', root: projectRoot, simulated: true })
      const imported = service.importPlan({ projectId: project.id, planFile: 'work/plan-Qwen3-0.6B-Base-explore.json' })
      expect(imported.created).toBe(true)
      expect(imported.batch.expectedItems).toBe(160)
      expect(imported.batch.expectedRows).toBe(2112)
      expect(imported.batch.state).toBe('awaiting_authorization')
      expect(imported.batch.programCompletion).toBe('pending')
      expect(service.tick()).toEqual({ reminders: 0, modelCalls: 0 })

      const authorized = service.authorize({ batchId: imported.batch.id, action: 'pilot', resources: ['offline-sim'] })
      expect(authorized.action).toBe('pilot')
      expect(authorized.resources).toEqual(['offline-sim'])
      expect(authorized.consumedAt).toBeUndefined()
      expect(service.tick()).toEqual({ reminders: 0, modelCalls: 0 })

      const detail = service.detail(imported.batch.id)
      expect(detail).toBeDefined()
      expect(detail?.batch.authorizations).toHaveLength(1)
      expect(service.board().batches).toHaveLength(1)
    } finally {
      service?.close()
      rmSync(base, { recursive: true, force: true })
    }
  })
})
