import { describe, expect, it } from 'vitest'
import { validatePlan, type PlanEnvironment } from '../src/shared/plan.ts'

/** A permissive environment that pretends every path is a git work tree. */
const env: PlanEnvironment = {
  isAbsolute: path => /^[A-Za-z]:[\\/]/.test(path),
  exists: () => true,
  isDirectory: () => true,
  repoRootOf: () => 'D:\\repo',
}

const body = `## 目标
实现一个自动变色功能，让界面颜色随当前主题自动切换，并保持可配置。

## 范围
- 做：新增主题监听与颜色切换逻辑，覆盖主要界面区域。
- 不做：不改动现有布局、路由和既有主题配置。

## 交付物
- [代码] 新增功能-自动变色

## 验收标准
- [ ] 切换主题后界面颜色自动变化
- [ ] 原有布局与路由不受影响
- [ ] 构建与类型检查全部通过

## 约束
不得引入新的第三方依赖。`

describe('validatePlan', () => {
  it('accepts a compliant plan', () => {
    const result = validatePlan({ title: '自动变色功能', workdir: 'D:\\repo', body }, env)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.plan.deliverables).toEqual([{ kind: 'code', text: '新增功能-自动变色' }])
      expect(result.plan.checklist).toHaveLength(3)
    }
  })

  it('rejects a missing section', () => {
    const result = validatePlan({ title: '自动变色功能', workdir: 'D:\\repo', body: body.replace('## 约束', '## 其他') }, env)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues.some(issue => issue.code === 'missing_section')).toBe(true)
  })

  it('rejects a wrong section order', () => {
    const swapped = body.replace('## 范围', '## TEMP').replace('## 交付物', '## 范围').replace('## TEMP', '## 交付物')
    const result = validatePlan({ title: '自动变色功能', workdir: 'D:\\repo', body: swapped }, env)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues.some(issue => issue.code === 'section_order')).toBe(true)
  })

  it('rejects a deliverable without a kind prefix', () => {
    const result = validatePlan({ title: '自动变色功能', workdir: 'D:\\repo', body: body.replace('- [代码] 新增功能-自动变色', '- 新增功能-自动变色') }, env)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues.some(issue => issue.code === 'deliverable_format')).toBe(true)
  })

  it('rejects fewer than three checklist items', () => {
    const result = validatePlan({ title: '自动变色功能', workdir: 'D:\\repo', body: body.replace('- [ ] 构建与类型检查全部通过\n', '') }, env)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues.some(issue => issue.code === 'checklist_missing')).toBe(true)
  })

  it('rejects forbidden placeholder terms', () => {
    const result = validatePlan({ title: '自动变色功能', workdir: 'D:\\repo', body: body.replace('不得引入新的第三方依赖。', '约束待定。') }, env)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues.some(issue => issue.code === 'forbidden_term')).toBe(true)
  })

  it('rejects a workdir outside git', () => {
    const result = validatePlan({ title: '自动变色功能', workdir: 'D:\\repo', body }, { ...env, repoRootOf: () => undefined })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues.some(issue => issue.code === 'workdir_not_git')).toBe(true)
  })
})
