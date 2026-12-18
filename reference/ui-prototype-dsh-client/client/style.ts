/**
 * Workbench client stylesheet. The sheet is injected once per document as a
 * plugin-owned `<style>` tag, so the bundle carries its own styling without a
 * build-time CSS pipeline. Every color, shadow, and radius comes from the DSH
 * design tokens (`--dsw-alias-*`, `--dsw-elevation-*`, `--dsw-radius-*`), so
 * the workbench follows the active light/dark theme.
 *
 * @module dsh-workstation/client/style
 */

/** Data attribute that identifies the injected stylesheet. */
const STYLE_ATTRIBUTE = 'data-dsh-workbench'

/** Marker value of {@link STYLE_ATTRIBUTE}. */
const STYLE_ID = 'workbench'

/** Stylesheet text; class names are prefixed with `wb-` and never styled globally. */
export const WORKBENCH_CSS = `
.wb-page { box-sizing: border-box; display: flex; flex-direction: column; min-height: 0; height: 100%; overflow: hidden; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }
.wb-head { display: flex; flex-direction: column; gap: 10px; padding: 18px 24px 12px; flex: none; }
.wb-head-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.wb-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; }
.wb-sub { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); }
.wb-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wb-kpis { display: flex; gap: 10px; flex-wrap: wrap; }
.wb-kpi { display: flex; flex-direction: column; gap: 2px; min-width: 92px; padding: 8px 12px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.wb-kpi-value { font-size: 18px; line-height: 24px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.wb-kpi-label { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-caption); }
.wb-input, .wb-select, .wb-textarea { box-sizing: border-box; height: 30px; padding: 0 10px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; }
.wb-textarea { height: auto; min-height: 88px; padding: 8px 10px; line-height: 20px; resize: vertical; }
.wb-input:focus-visible, .wb-select:focus-visible, .wb-textarea:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.wb-input::placeholder { color: var(--dsw-alias-label-caption); }
.wb-button { box-sizing: border-box; height: 30px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-button-elevated-fill); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; }
.wb-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.wb-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.wb-button:disabled { opacity: 0.45; cursor: not-allowed; }
.wb-button.primary { background: var(--dsw-alias-button-primary-fill); border-color: transparent; color: var(--dsw-alias-label-on-color); }
.wb-button.primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); color: var(--dsw-alias-label-on-color); }
.wb-button.danger { color: var(--dsw-alias-state-error-primary); }
.wb-chip { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; white-space: nowrap; }
.wb-chip.active { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); }
.wb-chip.state-running { color: var(--dsw-alias-state-business-primary); }
.wb-chip.state-blocked { color: var(--dsw-alias-state-warn-label); }
.wb-chip.state-done { color: var(--dsw-alias-state-success-primary); }
.wb-chip.state-failed { color: var(--dsw-alias-state-error-primary); }
.wb-error { margin: 0 24px 8px; padding: 6px 10px; border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.wb-empty { padding: 24px; color: var(--dsw-alias-label-caption); font-size: 12px; text-align: center; }

/* Board columns */
.wb-board { flex: 1; min-height: 0; display: grid; grid-auto-flow: column; grid-auto-columns: minmax(232px, 1fr); gap: 10px; overflow-x: auto; overflow-y: hidden; padding: 0 24px 18px; }
.wb-column { display: flex; flex-direction: column; min-height: 0; min-width: 0; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); }
.wb-column-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); flex: none; }
.wb-column-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.wb-column-count { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-caption); font-variant-numeric: tabular-nums; }
.wb-cards { display: flex; flex-direction: column; gap: 8px; padding: 8px; overflow-y: auto; min-height: 0; }
.wb-card { display: flex; flex-direction: column; gap: 6px; width: 100%; padding: 10px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); color: inherit; text-align: left; cursor: pointer; }
.wb-card:hover { background: var(--dsw-alias-card-fill-hover); }
.wb-card:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.wb-card.selected { border-color: var(--dsw-alias-border-selected); }
.wb-card-id { font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--dsw-alias-label-caption); }
.wb-card-title { font-size: 13px; line-height: 19px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.wb-card-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-caption); }
.wb-card-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }

/* Detail drawer */
.wb-drawer-scrim { position: fixed; inset: 0; z-index: 60; background: var(--dsw-alias-bg-mask-1); border: 0; padding: 0; }
.wb-drawer { position: fixed; top: 0; right: 0; bottom: 0; z-index: 61; width: min(440px, 92vw); display: flex; flex-direction: column; border-left: 0.5px solid var(--dsw-alias-border-l3); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); }
.wb-drawer-head { display: flex; align-items: flex-start; gap: 8px; padding: 14px 16px 10px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); flex: none; }
.wb-drawer-title { margin: 0; font-size: 14px; line-height: 20px; font-weight: 600; }
.wb-drawer-body { flex: 1; min-height: 0; overflow-y: auto; padding: 12px 16px 16px; display: flex; flex-direction: column; gap: 14px; }
.wb-drawer-foot { display: flex; gap: 8px; flex-wrap: wrap; padding: 10px 16px 14px; border-top: 0.5px solid var(--dsw-alias-border-l2); flex: none; }
.wb-close { margin-left: auto; }
.wb-section { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.wb-section-title { margin: 0; font-size: 12px; line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.wb-kv { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: 4px 10px; font-size: 12px; line-height: 18px; }
.wb-kv dt { color: var(--dsw-alias-label-caption); }
.wb-kv dd { margin: 0; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.wb-pre { margin: 0; padding: 8px 10px; max-height: 180px; overflow: auto; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.wb-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.wb-list-item { padding: 8px 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); display: flex; flex-direction: column; gap: 3px; }
.wb-list-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-caption); }
.wb-muted { color: var(--dsw-alias-label-caption); font-size: 12px; margin: 0; }

/* State machine */
.wb-machine { flex: 1; min-height: 0; overflow: auto; padding: 0 24px 24px; }
.wb-machine-canvas { position: relative; width: 1080px; height: 460px; }
.wb-machine-edges { position: absolute; inset: 0; overflow: visible; color: var(--dsw-alias-border-l4); }
.wb-node { position: absolute; width: 132px; min-height: 46px; box-sizing: border-box; padding: 5px 8px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); color: var(--dsw-alias-label-primary); cursor: pointer; }
.wb-node:hover { background: var(--dsw-alias-card-fill-hover); border-color: var(--dsw-alias-border-selected); }
.wb-node:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.wb-node-label { font-size: 12px; line-height: 16px; font-weight: 600; }
.wb-node-state { font-size: 10px; line-height: 14px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--dsw-alias-label-caption); }
.wb-node-count { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.wb-legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-caption); padding: 0 0 10px; }

/* Settings */
.wb-settings { flex: 1; min-height: 0; overflow-y: auto; padding: 0 24px 28px; }
.wb-settings-list { display: flex; flex-direction: column; gap: 12px; max-width: 880px; }
.wb-group { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-card-fill); }
.wb-group-head { display: flex; flex-direction: column; gap: 2px; }
.wb-group-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; }
.wb-group-hint { margin: 0; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-caption); }
.wb-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.wb-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.wb-field > span { color: var(--dsw-alias-label-caption); font-size: 11px; }
.wb-role { display: grid; grid-template-columns: 72px minmax(0, 1fr) minmax(0, 1fr) 88px 104px; gap: 8px; align-items: end; }
.wb-role-name { padding-bottom: 7px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.wb-savebar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 0 0; }
.wb-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.wb-state-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(96px, 1fr)); gap: 6px; }
.wb-state-cell { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; padding: 4px 8px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); font-size: 11px; }

/* Sidebar primary navigation rows */
.wb-nav { display: flex; flex-direction: column; gap: 2px; padding: 2px 0 8px; }
.wb-nav-row { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: calc(100% - 8px); height: 32px; margin: 0 4px; padding: 0 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; cursor: pointer; text-align: left; }
.wb-nav-row:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.wb-nav-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.wb-nav-row[aria-current='page'] { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); font-weight: 500; }
.wb-nav-row.rail { width: 32px; margin: 0 auto; padding: 0; justify-content: center; }
.wb-nav-icon { display: inline-flex; flex: none; }
.wb-nav-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Chat decorations: reset-context button and the first-run guide */
.wb-reset { height: 26px; padding: 0 8px; font-size: 12px; }
.wb-setup { position: fixed; right: 20px; bottom: 20px; z-index: 55; width: min(360px, calc(100vw - 32px)); display: flex; flex-direction: column; gap: 10px; padding: 14px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-primary); }
.wb-setup-head { display: flex; align-items: flex-start; gap: 8px; }
.wb-setup-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; }
.wb-setup-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-caption); }
.wb-setup-role { display: grid; grid-template-columns: 56px minmax(0, 1fr) minmax(0, 1fr) 96px; gap: 6px; align-items: center; font-size: 12px; }
.wb-setup-actions { display: flex; gap: 8px; justify-content: flex-end; }
`

/**
 * Install the workbench stylesheet, once per document.
 * @returns disposer removing the stylesheet this call owns.
 */
export function installWorkbenchStyles(): () => void {
  const selector = `style[${STYLE_ATTRIBUTE}="${STYLE_ID}"]`
  const existing = document.querySelector<HTMLStyleElement>(selector)
  if (existing !== null) {
    // Another instance (a reloaded bundle) already installed the same sheet.
    return () => {}
  }
  const tag = document.createElement('style')
  tag.setAttribute(STYLE_ATTRIBUTE, STYLE_ID)
  tag.textContent = WORKBENCH_CSS
  document.head.append(tag)
  return () => { tag.remove() }
}
