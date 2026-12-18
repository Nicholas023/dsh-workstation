/**
 * Plan (task book) parsing and the eight-legged validation gate.
 *
 * The plan is the only authoritative input of a task. Validation is
 * deterministic and runs before anything is written or dispatched: a plan that
 * fails any rule never reaches disk and never starts a session.
 *
 * @module dsh-workstation/shared/plan
 */
import type { Deliverable, DeliverableKind } from './types.ts'

/** The five required sections, in the order a plan must declare them. */
export const PLAN_SECTIONS = ['目标', '范围', '交付物', '验收标准', '约束'] as const

/** One required section name. */
export type PlanSection = (typeof PLAN_SECTIONS)[number]

/** Caller-supplied plan fields; everything else is assembled by the tool. */
export interface PlanInput {
  /** Plan title, 4–120 characters, single line. */
  readonly title: string
  /**
   * Absolute working directory; must be an existing directory.
   *
   * `validatePlan` requires the final directory to be inside a git work tree.
   * Creating one is not validation's job: `createPlan` attempts an automatic
   * `git init` with a baseline commit for a non-git directory before validation
   * runs, so a caller that validates on its own must create the repository
   * first or accept the `workdir_not_git` issue.
   */
  readonly workdir: string
  /** Plan body: the five sections, each with a heading. */
  readonly body: string
  /** Optional absolute attachment paths; each must exist. */
  readonly attachments?: readonly string[]
}

/** Filesystem and git facts the validator needs; injected so the module stays pure. */
export interface PlanEnvironment {
  /** Whether `path` is absolute on this platform. */
  isAbsolute(path: string): boolean
  /** Whether `path` exists. */
  exists(path: string): boolean
  /** Whether `path` is a directory. */
  isDirectory(path: string): boolean
  /** Resolve the enclosing git work-tree root, or `undefined` when not inside one. */
  repoRootOf(path: string): string | undefined
}

/** One validation failure, addressed to the main session. */
export interface PlanIssue {
  /** Stable machine code, e.g. `missing_section`, `forbidden_term`. */
  readonly code: string
  /** Human-readable, actionable message. */
  readonly message: string
  /** The section the issue belongs to, when it belongs to one. */
  readonly section?: PlanSection
}

/** Parsed plan body after validation. */
export interface ParsedPlan {
  /** Section text, without the heading line. */
  readonly sections: Readonly<Record<PlanSection, string>>
  /** Deliverables parsed from `## 交付物`. */
  readonly deliverables: readonly Deliverable[]
  /** Acceptance checklist parsed from `## 验收标准`. */
  readonly checklist: readonly string[]
}

/** Validation result: parsed plan on success, every issue on failure. */
export type PlanValidation = { readonly ok: true; readonly plan: ParsedPlan } | { readonly ok: false; readonly issues: readonly PlanIssue[] }

/** Defaults used when the caller does not configure stricter values. */
export const PLAN_LIMITS = {
  titleMin: 4,
  titleMax: 120,
  sectionMin: 30,
  constraintsMin: 10,
  deliverableMin: 4,
  checklistItemMin: 10,
  checklistMin: 3,
} as const

/** Placeholder and wishy-washy terms the plan must not contain. */
export const DEFAULT_FORBIDDEN_TERMS = [
  'TBD', 'TODO', '待定', '待补充', '稍后', '等等', '视情况', '自行发挥', '随便', '看情况', '尽量', '大概', '可能', '或许', '也许', '不确定',
] as const

/** Placeholder spellings the plan must not contain. */
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [/<[^>\n]{0,40}>/, /\bxxx\b/i, /\.\.\./, /…/]

/** Count non-whitespace characters, so CJK text is measured the way authors count it. */
function charCount(text: string): number {
  return [...text.replace(/\s+/g, '')].length
}

/** Normalize a heading label. */
function headingOf(line: string): PlanSection | undefined {
  const match = /^##\s+(.+?)\s*$/.exec(line)
  if (!match) return undefined
  const label = match[1]?.trim()
  return PLAN_SECTIONS.find(section => section === label)
}

/** Parse the five sections and reject missing, duplicated, or out-of-order headings. */
function parseSections(body: string, issues: PlanIssue[]): Partial<Record<PlanSection, string>> {
  const found: { section: PlanSection; start: number; end: number }[] = []
  const lines = body.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const section = headingOf(lines[index] ?? '')
    if (section === undefined) continue
    if (found.some(item => item.section === section)) {
      issues.push({ code: 'duplicate_section', message: `小节“${section}”出现了不止一次`, section })
      continue
    }
    found.push({ section, start: index + 1, end: lines.length })
  }
  if (found.length === 0) {
    issues.push({ code: 'missing_all_sections', message: '任务书正文必须包含五个小节：目标、范围、交付物、验收标准、约束' })
    return {}
  }
  for (let index = 0; index < found.length; index += 1) {
    const current = found[index]
    if (current === undefined) continue
    const next = found[index + 1]
    if (next !== undefined) current.end = next.start - 1
  }
  const expected = PLAN_SECTIONS.filter(section => found.some(item => item.section === section))
  const actual = found.map(item => item.section)
  if (actual.join('|') !== expected.join('|')) {
    issues.push({ code: 'section_order', message: `小节必须按顺序出现：${PLAN_SECTIONS.join(' → ')}；当前顺序：${actual.join(' → ')}` })
  }
  const sections: Partial<Record<PlanSection, string>> = {}
  for (const item of found) {
    sections[item.section] = lines.slice(item.start, item.end).join('\n').trim()
  }
  return sections
}

/** Parse `- [代码] 描述` deliverable lines; any other non-empty line is an error. */
function parseDeliverables(text: string, issues: PlanIssue[]): readonly Deliverable[] {
  const deliverables: Deliverable[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const match = /^[-*]\s*\[(代码|文档|数据)\]\s*(.+)$/.exec(line)
    if (!match) {
      issues.push({ code: 'deliverable_format', message: `交付物行必须是“- [代码|文档|数据] 描述”格式，实际是：${line}`, section: '交付物' })
      continue
    }
    const kindLabel = match[1] as '代码' | '文档' | '数据'
    const kind: DeliverableKind = kindLabel === '代码' ? 'code' : kindLabel === '文档' ? 'doc' : 'data'
    const textValue = (match[2] ?? '').trim()
    if (charCount(textValue) < PLAN_LIMITS.deliverableMin) {
      issues.push({ code: 'deliverable_too_short', message: `交付物描述至少 ${PLAN_LIMITS.deliverableMin} 字：${textValue}`, section: '交付物' })
      continue
    }
    deliverables.push({ kind, text: textValue })
  }
  if (deliverables.length === 0) {
    issues.push({ code: 'deliverable_missing', message: '交付物至少需要一条“- [代码|文档|数据] 描述”', section: '交付物' })
  }
  return deliverables
}

/** Parse `- [ ] 描述` acceptance lines; other lines are allowed as prose. */
function parseChecklist(text: string, issues: PlanIssue[]): readonly string[] {
  const items: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const match = /^[-*]\s*\[(?: |x|X)\]\s*(.+)$/.exec(line)
    if (match) {
      const item = (match[1] ?? '').trim()
      if (charCount(item) < PLAN_LIMITS.checklistItemMin) {
        issues.push({ code: 'checklist_too_short', message: `验收清单项至少 ${PLAN_LIMITS.checklistItemMin} 字：${item}`, section: '验收标准' })
        continue
      }
      items.push(item)
      continue
    }
    // Short prose lines in the acceptance section are tolerated only when they are not empty.
    if (charCount(line) < PLAN_LIMITS.checklistItemMin) {
      issues.push({ code: 'acceptance_prose', message: `验收标准里出现了不可判定的短句：${line}；请改成“- [ ] 可勾选项”`, section: '验收标准' })
    }
  }
  if (items.length < PLAN_LIMITS.checklistMin) {
    issues.push({ code: 'checklist_missing', message: `验收标准至少需要 ${PLAN_LIMITS.checklistMin} 条“- [ ] 可勾选项”，当前 ${items.length} 条`, section: '验收标准' })
  }
  return items
}

/** Check the scope section's required `做：` / `不做：` boundary lines. */
function checkScopeBoundary(text: string, issues: PlanIssue[]): void {
  const hasDo = /(^|\n)\s*[-*]\s*做[：:]\s*\S+/.test(text)
  const hasNotDo = /(^|\n)\s*[-*]\s*不做[：:]\s*\S+/.test(text)
  if (!hasDo) issues.push({ code: 'scope_missing_do', message: '范围必须写边界，并且包含一行“- 做：…”', section: '范围' })
  if (!hasNotDo) issues.push({ code: 'scope_missing_not_do', message: '范围必须写边界，并且包含一行“- 不做：…”', section: '范围' })
}

/** Reject placeholder spellings across the whole plan body. */
function checkPlaceholders(body: string, issues: PlanIssue[]): void {
  for (const pattern of PLACEHOLDER_PATTERNS) {
    const match = pattern.exec(body)
    if (match) {
      issues.push({ code: 'placeholder', message: `任务书不能包含占位写法：${match[0]}` })
    }
  }
}

/** Reject wishy-washy terms across the whole plan body. */
function checkForbiddenTerms(body: string, issues: PlanIssue[]): void {
  for (const term of DEFAULT_FORBIDDEN_TERMS) {
    if (body.includes(term)) {
      issues.push({ code: 'forbidden_term', message: `任务书不能包含模糊/占位词：${term}` })
    }
  }
}

/**
 * Validate a plan input; the caller must not write or dispatch on `ok: false`.
 *
 * This function never creates a repository: `workdir_not_git` fires whenever
 * `workdir` is not inside a git work tree. Automatic initialization belongs to
 * `createPlan`, which runs it first and reports its own refusal; a caller that
 * validates directly must ensure the directory is already a git work tree.
 */
export function validatePlan(input: PlanInput, env: PlanEnvironment): PlanValidation {
  const issues: PlanIssue[] = []

  // Title: one non-empty line, within the configured length.
  if (typeof input.title !== 'string' || input.title.trim().length === 0) {
    issues.push({ code: 'title_empty', message: '任务书题目不能为空' })
  } else {
    if (/[\r\n]/.test(input.title)) issues.push({ code: 'title_multiline', message: '任务书题目不能包含换行' })
    const length = charCount(input.title)
    if (length < PLAN_LIMITS.titleMin || length > PLAN_LIMITS.titleMax) {
      issues.push({ code: 'title_length', message: `任务书题目需要在 ${PLAN_LIMITS.titleMin}–${PLAN_LIMITS.titleMax} 字之间，当前 ${length} 字` })
    }
  }

  // Workdir: absolute, existing directory inside a git work tree. `createPlan`
  // has already attempted automatic initialization when it is enabled, so a
  // non-git directory reaching this check is a final refusal, not a trigger.
  if (typeof input.workdir !== 'string' || input.workdir.trim().length === 0) {
    issues.push({ code: 'workdir_empty', message: '任务书落地文件夹不能为空' })
  } else {
    if (!env.isAbsolute(input.workdir)) issues.push({ code: 'workdir_relative', message: `落地文件夹必须是绝对路径：${input.workdir}` })
    if (!env.exists(input.workdir)) issues.push({ code: 'workdir_missing', message: `落地文件夹不存在：${input.workdir}` })
    else if (!env.isDirectory(input.workdir)) issues.push({ code: 'workdir_not_directory', message: `落地文件夹不是目录：${input.workdir}` })
    else if (env.repoRootOf(input.workdir) === undefined) issues.push({ code: 'workdir_not_git', message: `落地文件夹不在 git 仓库内：${input.workdir}` })
  }

  // Body: headings, order, length, and section-specific rules.
  const sections = parseSections(input.body ?? '', issues)
  for (const section of PLAN_SECTIONS) {
    const text = sections[section]
    if (text === undefined) {
      issues.push({ code: 'missing_section', message: `缺少小节：## ${section}`, section })
      continue
    }
    if (charCount(text) === 0) {
      issues.push({ code: 'empty_section', message: `小节“${section}”不能为空`, section })
      continue
    }
    // The deliverables section is a one-line-per-item list; its length comes
    // from the items, so no section-wide minimum applies.
    if (section === '交付物') continue
    const min = section === '约束' ? PLAN_LIMITS.constraintsMin : PLAN_LIMITS.sectionMin
    if (charCount(text) < min) {
      issues.push({ code: 'section_too_short', message: `小节“${section}”至少 ${min} 字，当前 ${charCount(text)} 字`, section })
    }
  }

  const deliverables = sections['交付物'] === undefined ? [] : parseDeliverables(sections['交付物'], issues)
  const checklist = sections['验收标准'] === undefined ? [] : parseChecklist(sections['验收标准'], issues)
  if (sections['范围'] !== undefined) checkScopeBoundary(sections['范围'], issues)
  checkPlaceholders(input.body ?? '', issues)
  checkForbiddenTerms(input.body ?? '', issues)

  // Attachments: absolute, existing files.
  const attachments = input.attachments ?? []
  for (const attachment of attachments) {
    if (!env.isAbsolute(attachment)) issues.push({ code: 'attachment_relative', message: `附件必须是绝对路径：${attachment}` })
    else if (!env.exists(attachment)) issues.push({ code: 'attachment_missing', message: `附件不存在：${attachment}` })
  }

  if (issues.length > 0) return { ok: false, issues }
  return {
    ok: true,
    plan: {
      sections: sections as Record<PlanSection, string>,
      deliverables,
      checklist,
    },
  }
}

/** Whether a parsed plan requires at least one commit and a merge. */
export function planNeedsCommit(plan: ParsedPlan): boolean {
  return plan.deliverables.some(deliverable => deliverable.kind === 'code')
}

/** Render the assembled plan file (frontmatter + H1 + body + attachments). */
export function renderPlanFile(input: {
  readonly id: string
  readonly title: string
  readonly status: string
  readonly createdAt: string
  readonly workdir: string
  readonly repoRoot: string
  readonly model: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string; readonly contextBudget?: number }
  readonly body: string
  readonly attachments: readonly { readonly name: string; readonly path: string }[]
}): string {
  const frontmatter = [
    '---',
    `id: ${input.id}`,
    `title: ${JSON.stringify(input.title)}`,
    `status: ${input.status}`,
    `created_at: ${input.createdAt}`,
    `workdir: ${JSON.stringify(input.workdir)}`,
    `repo_root: ${JSON.stringify(input.repoRoot)}`,
    `provider: ${JSON.stringify(input.model.provider)}`,
    `model: ${JSON.stringify(input.model.model)}`,
    ...(input.model.reasoningEffort === undefined ? [] : [`reasoning_effort: ${JSON.stringify(input.model.reasoningEffort)}`]),
    ...(input.model.contextBudget === undefined ? [] : [`context_budget: ${input.model.contextBudget}`]),
    '---',
  ].join('\n')
  const attachmentSection = input.attachments.length === 0
    ? ''
    : `\n\n## 附件\n${input.attachments.map(item => `- [${item.name}](${item.path})`).join('\n')}`
  // Fixed executor rules live in the file, not only in the dispatch message, so a
  // resumed, re-briefed, or read-only worker still sees the completion contract.
  const executorRules = [
    '\n\n## 执行者须知（系统自动追加）',
    '',
    '- 完成任务后，**必须**调用 `report_task(kind="done")` 提交汇报；只发聊天消息不算完成，任务不会进入验收。',
    '- `done` 汇报要写清交付物（`artifacts`）、验证命令与结果（`verification`）、变更文件或 commit。',
    '- 未完成、阻塞或失败时，也要调用 `report_task`（`blocked` / `failed`）；需要用户决策时用 `ask_main`，不要静默停住。',
    '- 进度更新用 `report_task(kind="progress")`，不要等到最后才汇报。',
  ].join('\n')
  return `${frontmatter}\n# ${input.id} ${input.title}\n\n${input.body.trim()}${attachmentSection}${executorRules}\n`
}
