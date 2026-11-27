// v0.38 session plan pinning: once a session pins a plan (via `use` or an
// entry-time snapshot), later global setting changes never reach it; only
// `use` (setSessionRolesOverride) changes the pin. Run: node test/v38-session-plan-pin.mjs
import assert from 'node:assert/strict'
import {
  ROLES_EVENT_TYPE, cyberneticsSessionPlanProjection, getSessionRolesOverride, pinnedRoles,
  projectedSessionRolesOverride, setSessionRolesOverride, snapshotGlobalRoles,
} from '../src/sessionRoles.ts'

const ihainan = {
  preset: 'custom:umwxcajjj1xz3j', label: 'ihainan-swe', appliedAt: 'x',
  roles: {
    task: { provider: 'ihainan-swe', model: 'devin/swe-2-1', reasoningEffort: 'high' },
    verify: { provider: 'ihainan-swe', model: 'devin/swe-2-flash', reasoningEffort: 'medium' },
    triage: { provider: 'ihainan-swe', model: 'devin/swe-2-flash', reasoningEffort: 'low' },
  },
}
// Mirrors the dispatch fold in src/index.ts: global fields → roles; pin wins wholesale.
const resolve = (key, globals) => {
  const pin = getSessionRolesOverride(key) ?? snapshotGlobalRoles(globals.roles, globals.smart, globals.presetPlan)
  setSessionRolesOverride(key, pin)
  return { roles: pinnedRoles(globals.roles, pin), smart: pin.smart === true }
}
const claude = { presetPlan: 'custom:claude', smart: true, roles: {
  default: { provider: 'claude-connect', model: 'claude-sonnet-5-5' },
  verify: { provider: 'claude-connect', model: 'claude-haiku-5-5' },
  triage: { provider: 'claude-connect', model: 'claude-haiku-5-5' },
  frontend: { provider: 'x', model: 'y' },
} }

// (1) use ihainan-swe, then the global presetPlan/fields/smart change → still ihainan-swe
setSessionRolesOverride('s1', ihainan)
let r = resolve('s1', claude)
assert.equal(r.roles.default.provider, 'ihainan-swe')
assert.equal(r.roles.verify.model, 'devin/swe-2-flash')
assert.equal(r.roles.triage.reasoningEffort, 'low')
assert.equal(r.smart, false, 'global smart toggle does not reach a pinned session')
assert.deepEqual(r.roles.frontend, { provider: 'x', model: 'y' }, 'non-canonical rows kept')
console.log('✓ (1) pinned ihainan-swe survives a global presetPlan switch')

// (2) a partial pin does NOT fall through to global fields for uncovered roles
setSessionRolesOverride('s2', { preset: 'p', label: 'p', appliedAt: '', roles: { task: { provider: 'a', model: 'b' } } })
r = resolve('s2', claude)
assert.equal(r.roles.verify, undefined, 'uncovered role inherits session agent, not global')
console.log('✓ (2) uncovered roles never track the global fields')

// (3) new session: entry snapshot of globals; later global edits ignored
r = resolve('s3', claude)
assert.equal(r.roles.default.provider, 'claude-connect')
assert.equal(r.smart, true)
const changed = { presetPlan: 'custom:other', smart: false, roles: { default: { provider: 'zz', model: 'zz' } } }
r = resolve('s3', changed)
assert.equal(r.roles.default.provider, 'claude-connect', 'snapshot taken at entry')
assert.equal(r.smart, true)
console.log('✓ (3) entry-time snapshot is immune to later global changes')

// (4) `use` switches the pin
setSessionRolesOverride('s3', ihainan)
r = resolve('s3', claude)
assert.equal(r.roles.default.provider, 'ihainan-swe')
console.log('✓ (4) use switches the pinned plan')

// (5) projection replay restores the pin (host reload) incl. smart flag
const proj = cyberneticsSessionPlanProjection()
const state = proj.apply(proj.init(), { type: ROLES_EVENT_TYPE, data: { override: { ...ihainan, smart: true } } })
const ctx = { sessionProjections: { stateOf: (_s, k) => (k === proj.key ? state : undefined) } }
const replayed = projectedSessionRolesOverride(ctx, {})
assert.equal(replayed.roles.task.provider, 'ihainan-swe')
assert.equal(replayed.smart, true)
assert.equal(projectedSessionRolesOverride({}, {}), undefined)
console.log('✓ (5) projection replay restores the pin after reload')
