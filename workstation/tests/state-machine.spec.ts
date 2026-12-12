import { describe, expect, it } from 'vitest'
import { columnOf, mustEscalate, transition } from '../src/shared/state-machine.ts'

describe('task state machine', () => {
  it('moves draft through dispatch to queued', () => {
    expect(transition('draft', 'dispatch')).toEqual({ ok: true, from: 'draft', to: 'queued' })
  })

  it('refuses an illegal transition', () => {
    const result = transition('done', 'dispatch')
    expect(result.ok).toBe(false)
  })

  it('merges only after a pass', () => {
    expect(transition('passed', 'merge')).toEqual({ ok: true, from: 'passed', to: 'done' })
    expect(transition('reviewing', 'merge').ok).toBe(false)
  })

  it('escalates on the third rejection', () => {
    expect(mustEscalate(2)).toBe(false)
    expect(mustEscalate(3)).toBe(true)
  })

  it('maps states into eight visible columns', () => {
    expect(columnOf('reviewing')).toBe('submitted')
    expect(columnOf('escalated')).toBe('blocked')
    expect(columnOf('done')).toBe('done')
  })
})
