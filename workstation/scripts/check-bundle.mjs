#!/usr/bin/env node
/**
 * Self-check for this bundle: parse `cordis.patch.yml` and `package.json`
 * without building or mounting anything, and prove the three agent presets say
 * exactly what the bundle promises.
 *
 * Checks:
 *   1. the patch file is a single `insert` list;
 *   2. the Host row exists, is named `dsh-workstation`, and carries no config
 *      (the profile must supply `dataDir`);
 *   3. the three preset rows have the documented ids, Chinese names, and
 *      orders 92/93/94;
 *   4. every preset plugin is a real workspace package or `cordis:group`;
 *   5. every `@deepseek-ai/dsh-*` package a preset mounts is declared in this
 *      package's `peerDependencies` (with `workspace:*`).
 *
 * Run from the repository root: node workstation/scripts/check-bundle.mjs
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'

const here = dirname(fileURLToPath(import.meta.url))
const bundleDir = resolve(here, '..')
const repoRoot = resolve(bundleDir, '..')

const failures = []
function check(condition, message) {
  if (!condition) failures.push(message)
}

// `!!js` is a Loader expression, not a YAML scalar type. Keep it as its source
// text so the check never evaluates composition expressions.
const jsType = new Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: text => ({ __jsExpr: text }),
})

const document = load(readFileSync(join(bundleDir, 'cordis.patch.yml'), 'utf8'), {
  schema: DEFAULT_SCHEMA.extend([jsType]),
})

// ---- 1. Top-level shape -----------------------------------------------------

check(Array.isArray(document), 'cordis.patch.yml: root must be a loader patch array')
const patch = Array.isArray(document) ? document[0] : undefined
check(patch !== undefined && Array.isArray(patch.insert), 'cordis.patch.yml: expected one `- insert:` list')
const rows = Array.isArray(patch?.insert) ? patch.insert : []

// Every plugin name a workspace package uses must exist in the workspace.
const workspacePackages = new Set()
for (const group of readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })) {
  if (!group.isDirectory()) continue
  for (const entry of readdirSync(join(repoRoot, 'packages', group.name), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    try {
      const manifest = JSON.parse(readFileSync(join(repoRoot, 'packages', group.name, entry.name, 'package.json'), 'utf8'))
      if (typeof manifest.name === 'string') workspacePackages.add(manifest.name)
    } catch {
      // A directory without a readable manifest is not a workspace package.
    }
  }
}

// ---- 2. Host row ------------------------------------------------------------

const hostRow = rows.find(row => row?.id === 'dsh-workstation')
check(hostRow !== undefined, 'missing Host row id `dsh-workstation`')
check(hostRow?.name === 'dsh-workstation', 'Host row must resolve the bundle itself (`name: dsh-workstation`)')
check(hostRow !== undefined && !Object.hasOwn(hostRow, 'config'),
  'Host row must stay config-less: the profile supplies `config.dataDir`')

// ---- 3. Presets -------------------------------------------------------------

const expectedPresets = new Map([
  ['dsh-workstation-main', { rowId: 'dsh-workstation-main-preset', order: 92 }],
  ['dsh-workstation-worker', { rowId: 'dsh-workstation-worker-preset', order: 93 }],
  ['dsh-workstation-reviewer', { rowId: 'dsh-workstation-reviewer-preset', order: 94 }],
])

const presets = new Map()
for (const row of rows) {
  if (row?.name !== '@deepseek-ai/dsh-agent-preset') continue
  const id = row?.config?.id
  check(typeof id === 'string', 'an agent-preset row has no config.id')
  check(typeof row?.config?.name === 'string' && /[\u4e00-\u9fff]/.test(row.config.name),
    'preset ' + String(id) + ': name must be Chinese')
  check(typeof row?.config?.description === 'string' && /[\u4e00-\u9fff]/.test(row.config.description),
    'preset ' + String(id) + ': description must be Chinese')
  presets.set(id, row)
}

check(presets.size === 3, 'expected exactly 3 agent presets, found ' + presets.size)
for (const [id, expected] of expectedPresets) {
  const row = presets.get(id)
  check(row !== undefined, 'missing preset ' + id)
  if (row === undefined) continue
  check(row.id === expected.rowId, 'preset ' + id + ': row id must be ' + expected.rowId)
  check(row.config.order === expected.order,
    'preset ' + id + ': order must be ' + expected.order + ', found ' + String(row.config.order))
  check(Array.isArray(row.config.plugins) && row.config.plugins.length > 0,
    'preset ' + id + ': plugins must be a non-empty list')
}

// ---- 4. Plugin references resolve ------------------------------------------

const mountedPackages = new Set()
function walkPlugins(plugins, presetId) {
  for (const plugin of plugins ?? []) {
    const name = plugin?.name
    if (typeof name !== 'string') {
      failures.push('preset ' + presetId + ': a plugin row has no name')
      continue
    }
    if (name === 'cordis:group') {
      check(Array.isArray(plugin.config), 'preset ' + presetId + ': group ' + String(plugin.id) + ' has no config list')
      walkPlugins(plugin.config, presetId)
      continue
    }
    if (!workspacePackages.has(name)) {
      failures.push('preset ' + presetId + ': ' + name + ' is not a workspace package in this fork')
    }
    mountedPackages.add(name)
  }
}
for (const [id, row] of presets) walkPlugins(row.config.plugins, id)

// ---- 5. peerDependencies cover every mounted package ------------------------

const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8'))
const peers = manifest.peerDependencies ?? {}
for (const name of [...mountedPackages].sort()) {
  if (!name.startsWith('@deepseek-ai/dsh-')) continue
  check(peers[name] === 'workspace:*',
    'package.json peerDependencies must declare ' + name + ' as workspace:*')
}
check(peers['@deepseek-ai/dsh-agent-preset'] === 'workspace:*',
  'package.json peerDependencies must declare @deepseek-ai/dsh-agent-preset')

// ---- Report ----------------------------------------------------------------

if (failures.length > 0) {
  console.error('check-bundle: ' + failures.length + ' problem(s):')
  for (const failure of failures) console.error('- ' + failure)
  process.exitCode = 1
} else {
  console.log('check-bundle: ok — ' + rows.length + ' rows, ' + presets.size + ' presets, '
    + mountedPackages.size + ' official packages, all resolved and declared')
}
