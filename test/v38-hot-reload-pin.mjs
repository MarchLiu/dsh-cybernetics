// v0.38 end-to-end session-plan pinning tests:
//   (1) `use` → simulated hot reload (the in-memory store is cleared) → the
//       next round re-reads the replayed cyberneticsSessionPlan projection and
//       still launches on the use pin;
//   (2) a background decision continuation chain re-resolves the pin at every
//       launch — `use` executed between round N and N+1 affects round N+1;
//   (3) when resolution can only fall back to a global snapshot while session
//       history proves a non-snapshot use pin existed, the round record and the
//       completion notification both carry the「原 use pin 丢失」warning.
// Run: node --import ./test/shims/register.mjs test/v38-hot-reload-pin.mjs

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.ts'
import { setRecordAppender } from '../src/projection.ts'
import {
  ROLES_EVENT_TYPE, ROLES_PROJECTION_KEY, clearSessionRolesOverride, getSessionRolesOverride,
  sessionRolesKeyOf,
} from '../src/sessionRoles.ts'

const REPORT_DONE = { summary: '完成', done: true, artifacts: [], evidence: 'ok', nextStepThoughts: [] }
const REPORT_UNDONE = { ...REPORT_DONE, done: false, summary: '尚有缺口' }

async function waitFor(cond, timeoutMs = 10000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 >= timeoutMs) break
    await new Promise((r) => setTimeout(r, 5))
  }
}

function mockSubagents() {
  const specs = []
  const activations = []
  return {
    specs,
    activations,
    getProvider(name) {
      return name === 'spawn'
        ? { name, capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true }, inheritsParentContext: false }
        : undefined
    },
    async startActivation(spec) {
      specs.push(spec)
      let settle
      const result = new Promise((resolve) => { settle = resolve })
      let disposed = false
      const activation = {
        childId: `child-${specs.length}`,
        name: spec.name ?? `agent-${specs.length}`,
        result,
        settle(value) { settle(value) },
        async dispose() {
          if (disposed) return
          disposed = true
          settle({ output: [], stopReason: 'aborted', diagnostic: 'cancelled through disposal' })
        },
        get disposed() { return disposed },
      }
      if (spec.signal) {
        if (spec.signal.aborted) settle({ output: [], stopReason: 'aborted', diagnostic: 'signal already aborted' })
        else spec.signal.addEventListener('abort', () => settle({ output: [], stopReason: 'aborted', diagnostic: 'cancelled through the request signal' }), { once: true })
      }
      activations.push(activation)
      return activation
    },
  }
}

function complete(service, index, structured) {
  service.activations[index].settle({ output: [{ type: 'text', text: JSON.stringify(structured) }], structured, stopReason: 'completed' })
}

const refOf = (initial) => ({ value: initial, get() { return this.value } })
let hostSeq = 0

/**
 * Combined command+tool harness. `projectionMode:'live'` folds roles records
 * exactly like the host registry; `'stale'` simulates a hot-reload window in
 * which the projection face is still empty even though the session event log
 * already contains the use pin.
 */
async function mkHost({ customPresets = '', noticePolicy = 'insert', projectionMode = 'live', initialEvents = [], config: extraConfig = {} } = {}) {
  const commands = []
  const tools = []
  const inbox = []
  const root = await mkdtemp(join(tmpdir(), 'cyb-v38e2e-'))
  const events = [...initialEvents]
  let planDef
  let planState
  const id = ++hostSeq
  const session = {
    id: `sess-v38e2e-${id}`,
    append() {},
    snapshotEvents() { return Object.freeze([...events]) },
  }
  const agent = {
    id: `agent-v38e2e-${id}`,
    session,
    status: 'idle',
    followup(message) { inbox.push({ channel: 'followup', message }) },
    steer(message) { inbox.push({ channel: 'steer', message }) },
  }
  const service = mockSubagents()
  const engine = { start() { throw new Error('workflow engine must not run on the direct path') } }
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? engine : undefined) },
    agents: { roots: () => [agent] },
    llm: { listProviders: async () => [{ id: 'prov-x' }], listModels: async () => [{ id: 'm1', name: 'Model One', provider: 'prov-x' }] },
    reflect: { get: (name) => (name === 'subagents' ? service : undefined) },
    sessionProjections: {
      register(def) {
        if (def?.key === ROLES_PROJECTION_KEY) {
          planDef = def
          planState = def.init()
          // Live mode models the host's eager replay of the existing log.
          if (projectionMode === 'live') {
            for (const event of events) planState = def.apply(planState, event)
          }
        }
        return () => {}
      },
      stateOf(_session, key) {
        if (key !== ROLES_PROJECTION_KEY) return undefined
        return projectionMode === 'live' ? planState : { override: null }
      },
    },
    get: () => undefined,
    logger: { warn: () => {} },
    on: () => () => {},
    inject(names, cb) { cb({ ...ctx, commands: { register: (d) => { commands.push(d); return () => {} } } }) },
  }
  setRecordAppender((_session, type, data) => {
    const event = { type, data, seq: events.length, time: Date.now(), ignorable: true }
    events.push(event)
    if (type === ROLES_EVENT_TYPE && planDef && projectionMode === 'live') {
      planState = planDef.apply(planState, event)
    }
    return event.seq
  })
  apply(ctx, {
    presetPlan: refOf(''),
    customPresets: refOf(customPresets),
    taskAgentModel: refOf(extraConfig.taskAgentModel ?? ''),
    verifyAgentModel: refOf(extraConfig.verifyAgentModel ?? ''),
    triageAgentModel: refOf(extraConfig.triageAgentModel ?? ''),
    smartAgentModelSelection: refOf(extraConfig.smart ?? false),
    noticePolicy,
  })
  const command = commands.at(-1)
  const tool = tools.find((t) => t.name === 'cybernetics')
  assert.ok(command, 'cybernetics command registered')
  assert.ok(tool, 'cybernetics tool registered')
  return {
    root,
    agent,
    session,
    service,
    inbox,
    events,
    key: sessionRolesKeyOf(agent),
    runCommand: (rawInput) => command.handler({ agent, rawInput }),
    execute: (args) => tool.execute(args, { agent, signal: undefined }),
  }
}

const twoPlans = JSON.stringify([
  { id: 'oldplan', name: '旧方案', roles: {
    task: { provider: 'old-prov', model: 'old-model', reasoningEffort: 'low' },
    verify: { provider: 'old-prov', model: 'old-verify' },
    triage: { provider: 'old-prov', model: 'old-triage' },
  } },
  { id: 'newplan', name: '新方案', roles: {
    task: { provider: 'new-prov', model: 'new-model', reasoningEffort: 'high' },
    verify: { provider: 'new-prov', model: 'new-verify' },
    triage: { provider: 'new-prov', model: 'new-triage' },
  } },
])

// (1) use → simulated reload (memory store cleared) → replayed projection pin.
{
  const host = await mkHost({ customPresets: twoPlans })
  const reply = host.runCommand('use custom:newplan')
  assert.equal(reply.kind, 'success')
  assert.equal(getSessionRolesOverride(host.key)?.preset, 'custom:newplan')
  clearSessionRolesOverride(host.key)
  assert.equal(getSessionRolesOverride(host.key), undefined, 'memory pin is gone — the hot-reload shape')

  const p = host.execute({ action: 'round', title: '热重载后恢复 pin', brief: '委托书', depth: 'quick' })
  await waitFor(() => host.service.activations.length > 0)
  assert.equal(host.service.specs[0].agentOptions.provider, 'new-prov', 'round relaunches on the replayed use pin, not global')
  assert.equal(host.service.specs[0].agentOptions.model, 'new-model')
  assert.equal(getSessionRolesOverride(host.key)?.preset, 'custom:newplan', 'round resolution rehydrates the memory pin from replay')
  complete(host.service, 0, REPORT_DONE)
  const out = await p
  assert.equal(out.decision.reason, 'met')
  console.log('✓ (1) use pin survives simulated hot reload through projection replay')
}

// (2) continuation chain: `use` between N and N+1 is honored by round N+1.
{
  const host = await mkHost({ customPresets: twoPlans, noticePolicy: 'decision' })
  assert.equal(host.runCommand('use custom:oldplan').kind, 'success')
  const started = await host.execute({ action: 'start', title: '续轮读取新 pin', brief: '委托书', depth: 'quick' })
  assert.equal(started.started, true)
  await waitFor(() => host.service.activations.length === 1)
  assert.equal(host.service.specs[0].agentOptions.provider, 'old-prov', 'round 1 uses the original pin')

  complete(host.service, 0, REPORT_UNDONE)
  // The settle continuation is a microtask; this synchronous command lands first,
  // exactly modeling a user switching the session plan while the chain is alive.
  assert.equal(host.runCommand('use custom:newplan').kind, 'success')
  await waitFor(() => host.service.activations.length === 2)
  assert.equal(host.service.specs[1].agentOptions.provider, 'new-prov', 'round 2 re-resolved the pin instead of reusing the stale closure')
  assert.equal(host.service.specs[1].agentOptions.reasoningEffort, 'high')

  complete(host.service, 1, REPORT_DONE)
  await waitFor(() => host.inbox.length > 0)
  console.log('✓ (2) background continuation re-reads use pin at every launch')
}

// (3) fallback to global after evidence of a use pin: round record + notice warn.
{
  const lostPin = {
    preset: 'custom:lost', label: '丢失方案', appliedAt: '2026-12-01T00:00:00.000Z',
    roles: { task: { provider: 'lost-prov', model: 'lost-model' } },
  }
  const host = await mkHost({
    projectionMode: 'stale',
    noticePolicy: 'decision',
    initialEvents: [{ type: ROLES_EVENT_TYPE, data: { override: lostPin }, seq: 0, time: 1, ignorable: true }],
    config: { taskAgentModel: 'global-prov/global-model' },
  })
  assert.equal(getSessionRolesOverride(host.key), undefined, 'no memory pin after reload')

  const started = await host.execute({ action: 'start', title: '丢 pin 回退标注', brief: '委托书', depth: 'quick' })
  assert.equal(started.started, true)
  await waitFor(() => host.service.activations.length > 0)
  assert.equal(host.service.specs[0].agentOptions.provider, 'global-prov', 'the degraded round really uses the global fallback')
  complete(host.service, 0, REPORT_DONE)
  const recordPath = join(host.root, '.cybernetics', `round-${started.goalId}-1.json`)
  await waitFor(() => existsSync(recordPath))
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  assert.equal(record.sessionPlan.snapshot, true, 'round record marks the global snapshot')
  assert.deepEqual(record.sessionPlan.lostUsePin, {
    preset: 'custom:lost', label: '丢失方案', appliedAt: '2026-12-01T00:00:00.000Z',
  }, 'round record names the lost use pin')
  await waitFor(() => host.inbox.length > 0)
  const noticeText = host.inbox[0].message.content[0].text
  assert.match(noticeText, /原 use pin 丢失，已回退全局方案/, 'completion notification carries the explicit degradation warning')
  assert.match(noticeText, /丢失方案/, 'notification names the original plan')
  console.log('✓ (3) lost use pin fallback is explicit in round record and notification')
}

console.log('\nv38 hot-reload pin suite: all sections green')
