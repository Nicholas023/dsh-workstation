/**
 * Task state machine: actions are code-defined, and a state can only move
 * through a legal transition. The board never drags a card; every mutation
 * carries the action that caused it so the ledger can audit the path.
 *
 * @module dsh-workstation/shared/state-machine
 */
import { BOARD_COLUMNS, TRANSITIONS, canTransition, type TaskAction, type TaskState } from './types.ts'

/** One transition attempt. */
export type TransitionResult =
  | { readonly ok: true; readonly from: TaskState; readonly to: TaskState }
  | { readonly ok: false; readonly from: TaskState; readonly action: TaskAction; readonly reason: string }

/** Apply `action` to `state`, returning the next state or a structured refusal. */
export function transition(state: TaskState, action: TaskAction): TransitionResult {
  if (!canTransition(state, action)) {
    const legal = TRANSITIONS[action].from
    return {
      ok: false,
      from: state,
      action,
      reason: legal.length === 0 ? `动作 ${action} 不能从任何状态发起` : `动作 ${action} 只能从 ${legal.join('、')} 发起，当前是 ${state}`,
    }
  }
  return { ok: true, from: state, to: TRANSITIONS[action].to }
}

/** The board column key a state belongs to. */
export function columnOf(state: TaskState): string {
  return BOARD_COLUMNS.find(column => column.states.includes(state))?.key ?? 'failed'
}

/** Whether the state is one of the unfinished states shown by default. */
export function isOpen(state: TaskState): boolean {
  return ['draft', 'queued', 'running', 'submitted', 'reviewing', 'rejected', 'blocked', 'escalated'].includes(state)
}

/** Whether a third rejection must stop automatic rework and escalate. */
export function mustEscalate(reviewRound: number): boolean {
  return reviewRound >= 3
}
