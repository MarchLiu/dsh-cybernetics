// v0.29 offline harness: the per-session preset-plan projection + client hint
// bar resolution.
//
// Covers the v0.28 defect chain 「/cybernetics use <id> 后横幅仍显示全局方案」:
//   1. cyberneticsSessionPlanProjection folds `plugin:cybernetics/roles`
//      whole-value records (apply / clear / garbage heals to null).
//   2. sessionPlanLabel prefers the session override's label over the global
//      presetPlan the settings card writes, and returns null without one.
import assert from 'node:assert/strict'
import { cyberneticsSessionPlanProjection, ROLES_EVENT_TYPE, ROLES_PROJECTION_KEY } from '../src/sessionRoles.ts'

// ModuleLoader harness, same shape test/v25-hint-plan-label.mjs uses.
globalThis.window = globalThis.window || {}
let client
globalThis.window.__ModuleLoader__ = {
  load(def) {
    const require = (id) => {
      if (id === 'react') return { useState: () => [undefined, () => {}], useEffect: () => {}, useSyncExternalStore: () => undefined }
      if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: null }
      throw new Error('unexpected require: ' + id)
    }
    client = def.factory(require)
  },
}
await import('../lib/client.js')

// --- 1. projection fold ------------------------------------------------------
const p = cyberneticsSessionPlanProjection()
assert.equal(p.key, ROLES_PROJECTION_KEY, 'projection key')
let state = p.init({}, 0)
assert.deepEqual(state, { override: null }, 'init = no override')

state = p.apply(state, { type: ROLES_EVENT_TYPE, data: { override: { preset: 'builtin-deepseek-fast', label: 'deepseek 快速', roles: { task: { provider: 'deepseek-official', model: 'deepseek-fia' } }, appliedAt: '2026-11-17T00:00:00Z' } } })
assert.equal(state.override?.label, 'deepseek 快速', 'apply folds the override')
assert.equal(state.override?.roles.task.model, 'deepseek-fia', 'roles carried through')

// Last write wins: a clear resets to null (session falls back to global).
state = p.apply(state, { type: ROLES_EVENT_TYPE, data: { override: null } })
assert.equal(state.override, null, 'use off clears the projection')

// Foreign events never touch the state; garbage heals to null.
state = p.apply(state, { type: 'plugin:cybernetics/mode', data: { enabled: true } })
assert.equal(state.override, null, 'foreign event ignored')
state = p.apply({ override: null }, { type: ROLES_EVENT_TYPE, data: { override: 'garbage' } })
assert.equal(state.override, null, 'garbage payload heals to no override')

// Wire view is identity (shape-tolerant host contract).
assert.equal(p.wire.view(state), state, 'wire view identity')

// --- 2. client hint-bar label resolution -------------------------------------
const t = (key, vars) => {
  const dict = {
    'mode.plan.unnamed': '未命名',
    'mode.plan.session': '{plan}（会话覆盖）',
  }
  return (dict[key] ?? key).replace('{plan}', vars?.plan ?? '')
}

assert.equal(typeof client.sessionPlanLabel, 'function', 'sessionPlanLabel exported')
assert.equal(client.sessionPlanLabel(undefined, t), null, 'no face → null (global decides)')
assert.equal(client.sessionPlanLabel({}, t), null, 'empty face → null')
assert.equal(client.sessionPlanLabel({ override: null }, t), null, 'cleared override → global decides')
assert.equal(
  client.sessionPlanLabel({ override: { label: 'deepseek 快速' } }, t),
  'deepseek 快速（会话覆盖）',
  'session override label wins with the session marker',
)
assert.equal(client.sessionPlanLabel({ override: { label: '  ' } }, t), null, 'blank label → global decides')

// resolvePlanName stays the global fallback (unchanged contract).
assert.equal(client.resolvePlanName({ status: 'ready', value: {} }, t), '未命名', 'global fallback intact')

console.log('v29-session-plan: all assertions passed')
