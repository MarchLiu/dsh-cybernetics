// v0.38 session plan pinning: once a session pins a plan (via `use` or an
// entry-time snapshot), later global setting changes never reach it; only
// `use` (setSessionRolesOverride) changes the pin. Run: node test/v38-session-plan-pin.mjs
import assert from 'node:assert/strict'
import {
  ROLES_EVENT_TYPE, cyberneticsSessionPlanProjection, getSessionRolesOverride, pinnedRoles,
  projectedSessionRolesOverride, setSessionRolesOverride, snapshotGlobalRoles, isSnapshotOverride,
} from '../src/sessionRoles.ts'

const ihainan = {
  preset: 'custom:umwxcajjj1xz3j', label: 'ihainan-swe', appliedAt: 'x',
  roles: {
    task: { provider: 'ihainan-swe', model: 'devin/swe-2-1', reasoningEffort: 'high' },
    verify: { provider: 'ihainan-swe', model: 'devin/swe-2-flash', reasoningEffort: 'medium' },
    triage: { provider: 'ihainan-swe', model: 'devin/swe-2-flash', reasoningEffort: 'low' },
  },
}
// Mirrors the dispatch fold in src/index.ts: global fields → roles; pin rows merge over them.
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

// (2) v0.38 partial-cover semantics: a role/field the pin covers wins, while
//     uncovered roles/fields fall back to the folded global configuration (the
//     documented v0.25.5 user intuition), never to a silently emptied row.
setSessionRolesOverride('s2', { preset: 'p', label: 'p', appliedAt: '', roles: { task: { provider: 'a', model: 'b' } } })
r = resolve('s2', claude)
assert.deepEqual(r.roles.default, { provider: 'a', model: 'b' }, 'covered task role comes from the pin')
assert.deepEqual(r.roles.verify, { provider: 'claude-connect', model: 'claude-haiku-5-5' }, 'uncovered verify falls back to global')
assert.deepEqual(r.roles.triage, { provider: 'claude-connect', model: 'claude-haiku-5-5' }, 'uncovered triage falls back to global')
console.log('✓ (2) partial pin merges over global per role/field')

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

// (5b) projection transition evidence: a later global snapshot overwriting a
//      non-snapshot use pin is retained as lostUsePin, even though the current
//      override itself is the snapshot. A fresh use pin / explicit clear resets it.
{
  const projection = cyberneticsSessionPlanProjection()
  const useState = projection.apply(projection.init(), { type: ROLES_EVENT_TYPE, data: { override: ihainan } })
  assert.equal(useState.lostUsePin, undefined)
  const snapshot = snapshotGlobalRoles({ default: { provider: 'g', model: 'gm' } }, false, '')
  assert.equal(isSnapshotOverride(snapshot), true, 'snapshot pins carry an explicit marker')
  const degraded = projection.apply(useState, { type: ROLES_EVENT_TYPE, data: { override: snapshot } })
  assert.equal(isSnapshotOverride(degraded.override), true)
  assert.deepEqual(degraded.lostUsePin, { preset: ihainan.preset, label: ihainan.label, appliedAt: ihainan.appliedAt })
  const healed = projection.apply(degraded, { type: ROLES_EVENT_TYPE, data: { override: ihainan } })
  assert.equal(healed.lostUsePin, undefined, 'a fresh use pin clears the degradation evidence')
  console.log('✓ (5b) projection preserves use→snapshot loss evidence')
}

// --- integration through apply(): the command handler -------------------------
// (6) `/cybernetics on` pins the CURRENT global snapshot immediately — a global
//     edit made after entry but before the first round can never leak in.
// (7) `use <id>` captures the smart toggle at pin time into the session pin.
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'
import { setRecordAppender } from '../src/projection.ts'
import { sessionRolesKeyOf } from '../src/sessionRoles.ts'

// Offline harness: plugin-record appends are stubbed (v23 pattern) — the real
// appender needs a genuine host Session instance.
const appendedRecords = []
setRecordAppender((session, type, data) => { appendedRecords.push({ type, data }) })

const refOf = (initial) => ({ value: initial, get() { return this.value } })
async function mkPinHost(cfg = {}) {
  const commands = []
  const tools = []
  const root = await mkdtemp(join(tmpdir(), 'cyb-v38-'))
  const agent = { id: `agent-v38-${Math.random().toString(36).slice(2)}`, session: { append() {} } }
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: () => undefined },
    agents: { roots: () => [agent] },
    llm: { listProviders: async () => [{ id: 'prov-x' }], listModels: async () => [{ id: 'm1', name: 'Model One', provider: 'prov-x' }] },
    sessionProjections: { register: () => () => {} },
    get: () => undefined,
    logger: { warn: () => {} },
    on: () => () => {},
    inject(names, cb) { cb({ ...ctx, commands: { register: (d) => { commands.push(d); return () => {} } } }) },
  }
  apply(ctx, {
    presetPlan: refOf(cfg.presetPlan ?? ''),
    customPresets: refOf(cfg.customPresets ?? ''),
    taskAgentModel: refOf(cfg.taskAgentModel ?? ''),
    verifyAgentModel: refOf(cfg.verifyAgentModel ?? ''),
    triageAgentModel: refOf(cfg.triageAgentModel ?? ''),
    smartAgentModelSelection: refOf(cfg.smart ?? false),
  })
  const descriptor = commands.at(-1)
  return { run: (rawInput) => descriptor.handler({ agent, rawInput }), key: sessionRolesKeyOf(agent), descriptor }
}

// (6) entry-time pin at `/cybernetics on`
{
  const customPresets = JSON.stringify([{ id: 'claudeplan', name: 'claude-connect 方案', roles: {
    task: { provider: 'claude-connect', model: 'claude-sonnet-5-5' },
    verify: { provider: 'claude-connect', model: 'claude-haiku-5-5' },
    triage: { provider: 'claude-connect', model: 'claude-haiku-5-5' },
  } }])
  const host = await mkPinHost({ customPresets, taskAgentModel: 'claude-connect/claude-sonnet-5-5', smart: true })
  assert.equal(getSessionRolesOverride(host.key), undefined, 'no pin before entering cybernetics')
  const reply = host.run('on')
  assert.equal(reply.kind, 'success')
  const pin = getSessionRolesOverride(host.key)
  assert.ok(pin, 'entry pins a snapshot immediately')
  assert.equal(pin.roles.task.provider, 'claude-connect', 'pin carries the entry-time global task model')
  assert.equal(pin.smart, true, 'pin carries the entry-time smart toggle')
  console.log('✓ (6) /cybernetics on pins the global snapshot at entry time (models + smart)')
}

// (7) `use` captures the smart toggle at pin time; repeated entry never overwrites a use pin
{
  const customPresets = JSON.stringify([{ id: 'ihainan', name: 'ihainan-swe', roles: {
    task: { provider: 'ihainan-swe', model: 'devin/swe-2-1', reasoningEffort: 'high' },
    verify: { provider: 'ihainan-swe', model: 'devin/swe-2-flash', reasoningEffort: 'medium' },
    triage: { provider: 'ihainan-swe', model: 'devin/swe-2-flash', reasoningEffort: 'low' },
  } }])
  const host = await mkPinHost({ customPresets, smart: true })
  const reply = host.run('use custom:ihainan')
  assert.equal(reply.kind, 'success')
  const pin = getSessionRolesOverride(host.key)
  assert.equal(pin.preset, 'custom:ihainan')
  assert.equal(pin.roles.task.model, 'devin/swe-2-1')
  assert.equal(pin.smart, true, 'use captures the global smart toggle at pin time')
  // A later `/cybernetics on` must NOT overwrite the use pin with a global snapshot.
  host.run('on')
  const pinAfter = getSessionRolesOverride(host.key)
  assert.equal(pinAfter.preset, 'custom:ihainan', 'entry pin never clobbers an existing use pin')
  assert.equal(pinAfter.roles.task.provider, 'ihainan-swe')
  console.log('✓ (7) use captures smart at pin time; /cybernetics on never clobbers the use pin')
}

// (8) use projection-record append failure is loud in the command receipt (the
//     in-memory pin still applies, but the user learns that a reload would fall
//     back to the global plan).
{
  const customPresets = JSON.stringify([{ id: 'fragile', name: '脆弱方案', roles: {
    task: { provider: 'p', model: 'm' },
    verify: { provider: 'p', model: 'm' },
    triage: { provider: 'p', model: 'm' },
  } }])
  const host = await mkPinHost({ customPresets })
  setRecordAppender(() => { throw new Error('session brand mismatch') })
  const reply = host.run('use custom:fragile')
  assert.equal(reply.kind, 'success', 'record failure does not fail the use command itself')
  assert.match(reply.text, /会话记录写入失败，热重载后将回退全局方案/, 'receipt explicitly warns about the replay loss')
  assert.match(reply.text, /session brand mismatch/, 'receipt carries the concrete write error')
  assert.equal(getSessionRolesOverride(host.key)?.preset, 'custom:fragile', 'in-memory pin still lands')
  setRecordAppender((session, type, data) => { appendedRecords.push({ type, data }) })
  console.log('✓ (8) use record write failure is loud in the receipt')
}
