/**
 * Browser entry of the dsh-workstation bundle. Registers the workbench pages
 * (chat stays the host conversation; board, state machine, and settings are
 * main panels), the sidebar's primary navigation, the workbench settings page
 * inside the shell's Settings dialog, the chat-page first-run guide, and the
 * conversation header's reset-context action.
 *
 * @module dsh-workstation/client
 */
import type { ReactElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId, UsePanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
// The built ui-sidebar declarations do not carry the primary-navigation slot
// until that package is rebuilt, so the slot contract is read from the source
// that declares it. The import is type-only and erased from the bundle.
import type {} from '../../../packages/client/ui-sidebar/src/client/contract/slots.ts'
// Slot contracts of the conversation header and the Session standard props:
// workstation does not depend on those packages at runtime, only on the
// declaration they merge into this program. Their published declaration files
// are used because these packages' source trees are not part of this program
// (workstation resolves every DSH peer through its installed declarations).
import type {} from '../../../packages/client/ui-conversation/lib/types/client/contract/slots.js'
import type {} from '../../../packages/client/ui-session/lib/types/client/index.js'
import type { TaskState } from '../shared/types.ts'
import { BoardPage } from './board.tsx'
import { MachinePage } from './machine.tsx'
import { WorkbenchSettings } from './settings.tsx'
import type { SettingsInjected } from './settings.tsx'
import { ChatResetButton, SetupCard } from './setup.tsx'
import type { ResetOutcome } from './setup.tsx'
import { installWorkbenchStyles } from './style.ts'

/** Main panel of the task board. */
const BOARD_ID = 'workbench.board' as MainPanelId
/** Main panel of the read-only state machine. */
const MACHINE_ID = 'workbench.machine' as MainPanelId
/** Main panel that hosts the workbench settings page. */
const SETTINGS_ID = 'workbench.settings' as MainPanelId
/** Section id of the workbench page inside the shell's Settings dialog. */
const SETTINGS_SECTION_ID = 'workbench'

/** Services the workbench UI needs; the layout and Session services own navigation and the chat action. */
export const inject = ['slots', 'locale', 'layout', 'sessions']

/** Icon key of one primary navigation row. */
type NavIconKey = 'chat' | 'board' | 'machine' | 'settings'

/** Business face of one primary navigation row. */
interface NavRowInjected {
  readonly label: string
  /** Target panel; null returns to the Conversation. */
  readonly target: MainPanelId | null
  readonly icon: NavIconKey
  /**
   * Select the row's target panel.
   * @param id - registered main panel, or null for the Conversation.
   */
  readonly select: (id: MainPanelId | null) => void
}

/** Props of a navigation row: the column state, the injected face, and the panel hook. */
type NavRowProps = { wide: boolean; usePanelInfo: UsePanelInfo } & NavRowInjected

/** Chat glyph of the primary navigation. */
function ChatIcon(props: { size: number }): ReactElement {
  return (
    <svg width={props.size} height={props.size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 5.5h16v11H9l-5 4z" />
      <path d="M8.5 10h7M8.5 13h4" />
    </svg>
  )
}

/** Board glyph of the primary navigation. */
function BoardIcon(props: { size: number }): ReactElement {
  return (
    <svg width={props.size} height={props.size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="5" height="15" rx="1.4" />
      <rect x="9.75" y="4.5" width="5" height="10" rx="1.4" />
      <rect x="16" y="4.5" width="4.5" height="13" rx="1.4" />
    </svg>
  )
}

/** State machine glyph of the primary navigation. */
function MachineIcon(props: { size: number }): ReactElement {
  return (
    <svg width={props.size} height={props.size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="6" height="5" rx="1.2" />
      <rect x="15" y="4" width="6" height="5" rx="1.2" />
      <rect x="9" y="15" width="6" height="5" rx="1.2" />
      <path d="M9 6.5h6M6 9v3.5h12V9M12 12.5V15" />
    </svg>
  )
}

/** Settings glyph of the primary navigation. */
function SettingsIcon(props: { size: number }): ReactElement {
  return (
    <svg width={props.size} height={props.size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l1.6-1.2-1.8-3.1-1.9.8a7.4 7.4 0 0 0-2.6-1.5L14.4 3h-3.6l-.3 2.5a7.4 7.4 0 0 0-2.6 1.5l-1.9-.8L4.2 9.3l1.6 1.2a7.6 7.6 0 0 0 0 3l-1.6 1.2 1.8 3.1 1.9-.8a7.4 7.4 0 0 0 2.6 1.5l.3 2.5h3.6l.3-2.5a7.4 7.4 0 0 0 2.6-1.5l1.9.8 1.8-3.1z" />
    </svg>
  )
}

/** Icon lookup by key; a module-level table keeps component identities stable. */
const NAV_ICONS: Readonly<Record<NavIconKey, (props: { size: number }) => ReactElement>> = {
  chat: ChatIcon,
  board: BoardIcon,
  machine: MachineIcon,
  settings: SettingsIcon,
}

/** Primary navigation rows, in display order. */
const NAV_ITEMS: ReadonlyArray<{ readonly id: string; readonly label: string; readonly icon: NavIconKey; readonly target: MainPanelId | null }> = [
  { id: 'chat', label: '主聊天', icon: 'chat', target: null },
  { id: 'board', label: '任务看板', icon: 'board', target: BOARD_ID },
  { id: 'machine', label: '状态机', icon: 'machine', target: MACHINE_ID },
  { id: 'settings', label: '设置', icon: 'settings', target: SETTINGS_ID },
]

/**
 * Render one primary navigation row.
 * @param props - column width, injected label/target, and the panel hook.
 * @returns the row element.
 */
function NavRow(props: NavRowProps): ReactElement {
  const active = props.usePanelInfo(info => info.activePanelId === props.target)
  const Icon = NAV_ICONS[props.icon]
  return (
    <button
      type="button"
      className={`wb-nav-row${props.wide ? '' : ' rail'}`}
      aria-label={props.label}
      aria-current={active ? 'page' : undefined}
      title={props.wide ? undefined : props.label}
      onClick={() => { props.select(props.target) }}
    >
      <span className="wb-nav-icon"><Icon size={16} /></span>
      {props.wide && <span className="wb-nav-label">{props.label}</span>}
    </button>
  )
}

/**
 * The Client sessions service. Host and Client merges of the same Context
 * member land in one TypeScript program (the bundle and the Host share a
 * tsconfig), and the compiler keeps the Host face; the browser runtime always
 * provides the Client face, which this narrowing restores.
 * @param ctx - client plugin context.
 * @returns the browser sessions service.
 */
function clientSessions(ctx: Context): ISessions {
  return ctx.get('sessions') as unknown as ISessions
}

/**
 * Register the workbench UI.
 * @param ctx - client plugin context; every registration is disposed with it.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => installWorkbenchStyles(), 'dsh-workstation: styles')
  const sessions = clientSessions(ctx)

  // The board reads the filter requested by the state machine's node click and
  // clears it, so the next visit starts from the default filter.
  const pendingStates: { current: readonly TaskState[] | null } = { current: null }

  for (const item of NAV_ITEMS) {
    ctx.slots.inject('sidebar.nav.primary', () => ctx.slots.register({
      name: 'sidebar.nav.primary',
      id: item.id,
      inject: (): NavRowInjected => ({
        label: item.label,
        target: item.target,
        icon: item.icon,
        select: (id) => { ctx.layout.selectPanel(id) },
      }),
    }, NavRow))
  }

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: BOARD_ID,
    inject: () => ({
      takeRequestedStates: (): readonly TaskState[] | null => {
        const states = pendingStates.current
        pendingStates.current = null
        return states
      },
    }),
  }, BoardPage))

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: MACHINE_ID,
    inject: () => ({
      openBoard: (state: TaskState) => {
        pendingStates.current = [state]
        ctx.layout.selectPanel(BOARD_ID)
      },
    }),
  }, MachinePage))

  const settingsInjected = (): SettingsInjected => ({
    openBoard: () => { ctx.layout.selectPanel(BOARD_ID) },
    openMachine: () => { ctx.layout.selectPanel(MACHINE_ID) },
    openPlugins: () => {
      try {
        ctx.layout.selectPanel('plugins' as MainPanelId)
        return true
      } catch {
        // The panel id is only registered while the Plugins bundle is installed.
        return false
      }
    },
  })

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: SETTINGS_ID,
    inject: settingsInjected,
  }, WorkbenchSettings))

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: SETTINGS_SECTION_ID,
    order: 50,
    label: () => '工作台',
    inject: settingsInjected,
  }, WorkbenchSettings))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'workbench.setup',
    order: 10,
    inject: () => ({ openSettings: () => { ctx.layout.selectPanel(SETTINGS_ID) } }),
  }, SetupCard))

  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'workstation.reset-context',
    order: -1,
    inject: (sessionId) => ({
      compact: async (): Promise<ResetOutcome> => {
        const binding = sessions.binding(sessionId)
        if (binding === undefined) return { ok: false, message: '当前会话尚未绑定，无法执行 /compact' }
        const result = await binding.session.command('/compact')
        return result.ok ? { ok: true } : { ok: false, message: 'Host 未接受 /compact' }
      },
    }),
  }, ChatResetButton))
}
