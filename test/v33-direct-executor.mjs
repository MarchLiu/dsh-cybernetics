// Offline harness test for dsh-cybernetics v0.33 step 2: the direct executor
// (src/direct-executor.ts) — host-side startActivation orchestration of
// task→verify→triage that bypasses the workflow agent() whitelist. Coverage:
//   1. three-role spec pass-through (provider/model/reasoningEffort/maxTokens/
//      agentPreset/outputSchema verbatim) + strict serial ordering;
//   2. control flow: task failure → failed round, verify failure → failed round
//      with the report preserved, verify met=false + triage human → same
//      controller-consumable shape as the workflow path;
//   3. cancellation: cancel() aborts the round signal (in-flight activation
//      settles 'aborted'), result settles 'cancelled', dispose is idempotent
//      and leaks nothing;
//   4. fallback audit: availability-error (thrown) and null-result (settled)
//      triggers — same fallbacks/agents shape round.js produces, PLUS the
//      direct-only diagnostic enrichment in the reason text;
//   5. prompt/schema sync: workflows/round.js runs in the AsyncFunction VM
//      harness and every captured prompt string + schema object is compared
//      verbatim against src/round-prompts.ts — the anti-drift pin;
//   6. quick depth: task only, derived verdict, empty triage;
//   7. index.ts interchange: a goal with executor 'direct' drives activations
//      through the tool's own execute path, and a missing subagents service
//      fails LOUDLY (never a silent workflow fallback);
//   7b. v0.35 default flip: NO executor arg → the direct path (engine
//      untouched, round record + board list say 'direct'), while an explicit
//      executor 'ephemeral' still drives the workflow escape hatch verbatim.
// Run: node --import ./test/shims/register.mjs test/v33-direct-executor.mjs

import assert from 'node:assert/strict'
import { readFile, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDirectRound, directExecutorUnavailableError } from '../src/direct-executor.ts'
import {
  buildTaskPrompt, buildVerifyPrompt, buildTriagePrompt, deriveQuickVerdict, emptyTriage,
  taskReportOutputSchema, verdictOutputSchema, triageOutputSchema,
} from '../src/round-prompts.ts'
import { apply } from '../src/index.ts'

// --- mock host subagents service (same shape as test/v32-direct-probe.mjs) ---
function mockSubagents(providers = { spawn: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } }) {
  const specs = []
  const activations = []
  const service = {
    specs,
    activations,
    getProvider(name) {
      const capabilities = providers[name]
      return capabilities === undefined ? undefined : { name, capabilities, inheritsParentContext: false }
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
        if (spec.signal.aborted) {
          settle({ output: [], stopReason: 'aborted', diagnostic: 'signal already aborted' })
        } else {
          spec.signal.addEventListener('abort', () => {
            settle({ output: [], stopReason: 'aborted', diagnostic: 'cancelled through the request signal' })
          }, { once: true })
        }
      }
      activations.push(activation)
      return activation
    },
  }
  return service
}

const parent = { session: { id: 'sess-v33' } }
const ctxOf = (service) => ({
  reflect: { get: (name) => (name === 'subagents' ? service : undefined) },
})

const REPORT = { summary: '实现完成', done: true, artifacts: ['src/x.ts'], evidence: '测试全绿', nextStepThoughts: ['补文档', '做 live 验证'] }
const VERDICT = { met: true, criteria: [], gaps: [], goalItselfQuestionable: false }
const TRIAGE = { auto: [{ step: '补文档', rationale: '低风险' }], defer: [], reject: [], human: [] }

const loopOf = (over = {}) => ({
  goalId: 'cyb-v33test', objective: '目标O', round: 0, doneSummary: '', subgoal: '子目标S',
  brief: '委托书B', depth: 'full', role: 'default', status: 'running',
  ...over,
})
const configOf = (over = {}) => ({ roundScriptPath: '/nonexistent/round.js', roles: {}, ...over })

/** Settle the nth activation (0-based) with a structured completed result. */
function complete(service, index, structured) {
  service.activations[index].settle({ output: [{ type: 'text', text: JSON.stringify(structured) }], structured, stopReason: 'completed' })
}

// === 1. spec pass-through + strict serial orchestration =======================
{
  const service = mockSubagents()
  const config = configOf({
    roles: {
      default: { provider: 'ihainan-swe', model: 'devin/swe-2-1', reasoningEffort: 'high', maxTokens: 8192 },
      verify: { reasoningEffort: 'low' },
      triage: { provider: 'zai', model: 'glm-5.3', agentPreset: 'readonly-triage' },
    },
  })
  const handle = await startDirectRound(ctxOf(service), parent, loopOf(), config)
  assert.equal(handle.round, 1)
  assert.equal(typeof handle.cancel, 'function')
  assert.equal(typeof handle.dispose, 'function')

  // Only the task activation exists so far — strict serial ordering.
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  assert.equal(service.activations.length, 1, 'task starts first, alone')
  const taskSpec = service.specs[0]
  assert.equal(taskSpec.label, 'task:default')
  assert.equal(taskSpec.provider, 'spawn', 'backend registry name stays spawn — never the LLM provider')
  assert.equal(taskSpec.delivery, 'caller')
  assert.deepEqual(taskSpec.agentOptions, { provider: 'ihainan-swe', model: 'devin/swe-2-1', reasoningEffort: 'high', maxTokens: 8192 },
    'task spec passes provider/model/reasoningEffort/maxTokens through verbatim — the whole point of the direct path')
  assert.deepEqual(taskSpec.outputSchema, taskReportOutputSchema, 'task schema is the canonical round-prompts object')
  assert.equal('agentPreset' in taskSpec, false, 'no preset configured → key omitted')

  complete(service, 0, REPORT)
  for (let i = 0; i < 50 && service.activations.length < 2; i++) await new Promise((r) => setImmediate(r))
  assert.equal(service.activations.length, 2, 'verify starts only after task settled+disposed')
  assert.equal(service.activations[0].disposed, true, 'task activation disposed before verify starts (zero-leak serial)')
  const verifySpec = service.specs[1]
  assert.equal(verifySpec.label, 'verify')
  assert.deepEqual(verifySpec.agentOptions, { reasoningEffort: 'low' }, 'effort-only override: session model kept, effort pinned')
  assert.deepEqual(verifySpec.outputSchema, verdictOutputSchema)
  // verify prompt carries the task report verbatim
  const verifyPrompt = verifySpec.prompt[0].text
  assert.ok(verifyPrompt.includes(JSON.stringify(REPORT, null, 2)), 'verify prompt embeds the task report JSON')

  complete(service, 1, VERDICT)
  for (let i = 0; i < 50 && service.activations.length < 3; i++) await new Promise((r) => setImmediate(r))
  assert.equal(service.activations.length, 3, 'triage starts last')
  const triageSpec = service.specs[2]
  assert.equal(triageSpec.label, 'triage')
  assert.deepEqual(triageSpec.agentOptions, { provider: 'zai', model: 'glm-5.3' }, 'triage provider/model pass through')
  assert.equal(triageSpec.agentPreset, 'readonly-triage', 'agentPreset reaches the host — impossible on the workflow path')
  assert.deepEqual(triageSpec.outputSchema, triageOutputSchema)
  const triagePrompt = triageSpec.prompt[0].text
  assert.ok(triagePrompt.includes('1. 补文档'), 'triage prompt enumerates nextStepThoughts')
  assert.ok(triagePrompt.includes('verify 结果：已达成'), 'triage prompt carries the verdict summary line')

  complete(service, 2, TRIAGE)
  const settled = await handle.result
  assert.equal(settled.stopReason, 'completed')
  const value = settled.value
  assert.equal(value.round, 1)
  assert.deepEqual(value.report, REPORT)
  assert.deepEqual(value.verdict, VERDICT)
  assert.deepEqual(value.triage, TRIAGE)
  assert.deepEqual(value.fallbacks, [], 'no fallbacks on the happy path')
  // audit rows: every role named with its config-derived override
  assert.deepEqual(value.agents.default, { source: 'config', provider: 'ihainan-swe', model: 'devin/swe-2-1', reasoningEffort: 'high' })
  assert.deepEqual(value.agents.verify, { source: 'config', reasoningEffort: 'low' })
  assert.deepEqual(value.agents.triage, { source: 'config', provider: 'zai', model: 'glm-5.3' })
  await handle.dispose()
  assert.ok(service.activations.every((a) => a.disposed), 'every activation disposed — zero leak')
  console.log('✓ 1 spec pass-through + serial orchestration: task→verify→triage, audit rows name every override')
}

// === 2a. task failure → failed round, no verify/triage started ================
{
  const service = mockSubagents()
  const handle = await startDirectRound(ctxOf(service), parent, loopOf(), configOf())
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  // No override configured → null-class settlement stays null (no retry possible).
  service.activations[0].settle({ output: [], stopReason: 'error', diagnostic: 'provider exploded' })
  const settled = await handle.result
  assert.equal(settled.stopReason, 'completed', 'child failure is a failed ROUND, not a run error — foldRound consumes it')
  assert.equal(settled.value.failed, 'task agent 失败，本轮无结果')
  assert.equal(service.activations.length, 1, 'verify/triage never started')
  await handle.dispose()
  console.log('✓ 2a task failure: failed round, verify/triage never start')
}

// === 2b. verify failure → failed round WITH the report preserved ==============
{
  const service = mockSubagents()
  const handle = await startDirectRound(ctxOf(service), parent, loopOf(), configOf())
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  complete(service, 0, REPORT)
  for (let i = 0; i < 50 && service.activations.length < 2; i++) await new Promise((r) => setImmediate(r))
  service.activations[1].settle({ output: [], stopReason: 'max-tokens', diagnostic: 'ceiling hit' })
  const settled = await handle.result
  assert.equal(settled.value.failed, 'verify agent 失败，本轮无结果')
  assert.deepEqual(settled.value.report, REPORT, 'the task report survives the verify failure (round.js:343 fidelity)')
  assert.equal(service.activations.length, 2, 'triage never started')
  await handle.dispose()
  console.log('✓ 2b verify failure: failed round carries the report; triage never starts')
}

// === 2c. verify met=false + triage null → triage empty shape ==================
{
  const service = mockSubagents()
  const handle = await startDirectRound(ctxOf(service), parent, loopOf(), configOf())
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  complete(service, 0, REPORT)
  for (let i = 0; i < 50 && service.activations.length < 2; i++) await new Promise((r) => setImmediate(r))
  const unmetVerdict = { met: false, criteria: [], gaps: ['缺口甲'], goalItselfQuestionable: false }
  complete(service, 1, unmetVerdict)
  for (let i = 0; i < 50 && service.activations.length < 3; i++) await new Promise((r) => setImmediate(r))
  const triagePrompt = service.specs[2].prompt[0].text
  assert.ok(triagePrompt.includes('verify 结果：未达成，缺口：缺口甲'), 'unmet verdict folds gaps into the triage prompt')
  // triage settles completed but WITHOUT structured → null → emptyTriage fallback (round.js:376)
  service.activations[2].settle({ output: [{ type: 'text', text: '没按契约回答' }], stopReason: 'completed' })
  const settled = await handle.result
  assert.equal(settled.stopReason, 'completed')
  assert.deepEqual(settled.value.verdict, unmetVerdict)
  assert.deepEqual(settled.value.triage, emptyTriage(), 'null triage degrades to the empty buckets, never fails the round')
  await handle.dispose()
  console.log('✓ 2c unmet verdict + null triage: empty triage fallback, round completes')
}

// === 3. cancellation ==========================================================
{
  const service = mockSubagents()
  const handle = await startDirectRound(ctxOf(service), parent, loopOf(), configOf())
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  handle.cancel('test cancel')
  const settled = await handle.result
  assert.equal(settled.stopReason, 'cancelled', 'cancel() settles the handle result as cancelled')
  const taskResult = await service.activations[0].result
  assert.equal(taskResult.stopReason, 'aborted', 'in-flight activation settles aborted through the round signal — the canonical channel')
  assert.equal(service.activations.length, 1, 'no further activations start after cancel')
  await handle.dispose()
  await handle.dispose()
  console.log('✓ 3a cancel mid-task: signal abort settles in-flight activation, result cancelled, no retries spawn')

  // 3b. cancel exactly at the null-class settlement: no fallback retry may
  // spawn (the retry guard reads roundSignal.aborted).
  const service2 = mockSubagents()
  const config = configOf({ roles: { default: { provider: 'p1', model: 'm1' } } })
  const handle2 = await startDirectRound(ctxOf(service2), parent, loopOf(), config)
  for (let i = 0; i < 50 && service2.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  handle2.cancel('cancel before settlement lands')
  const settled2 = await handle2.result
  assert.equal(settled2.stopReason, 'cancelled')
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r))
  assert.equal(service2.activations.length, 1, 'no fallback retry spawned after cancel — the aborted settlement is not a model signal')
  await handle2.dispose()
  console.log('✓ 3b cancel before settlement: fallback retry suppressed by the round-signal guard')
}

// === 4a. fallback: availability throw → retry on session model ================
{
  const service = mockSubagents()
  let starts = 0
  const failing = {
    ...service,
    specs: service.specs,
    activations: service.activations,
    getProvider: service.getProvider,
    async startActivation(spec) {
      starts += 1
      if (starts === 1) throw new Error('429 too many requests: rate limit exceeded')
      return service.startActivation(spec)
    },
  }
  const config = configOf({ roles: { default: { provider: 'dead-provider', model: 'dead-model', reasoningEffort: 'high' } } })
  const handle = await startDirectRound(ctxOf(failing), parent, loopOf({ depth: 'quick' }), config)
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  assert.equal(service.activations.length, 1, 'the retry starts exactly one more activation')
  const retrySpec = service.specs[0]
  assert.equal('agentOptions' in retrySpec, false, 'the retry drops EVERY override — session model inheritance, same as round.js')
  complete(service, 0, REPORT)
  const settled = await handle.result
  assert.equal(settled.stopReason, 'completed')
  assert.equal(settled.value.fallbacks.length, 1)
  const fb = settled.value.fallbacks[0]
  assert.equal(fb.role, 'default')
  assert.equal(fb.trigger, 'availability-error')
  assert.deepEqual(fb.from, { provider: 'dead-provider', model: 'dead-model', reasoningEffort: 'high' })
  assert.match(fb.reason, /429|rate limit/i)
  // audit row: override fields omitted, fallbackChain preserves the bypassed spec
  const row = settled.value.agents.default
  assert.equal(row.provider, undefined)
  assert.equal(row.model, undefined)
  assert.equal(row.reasoningEffort, undefined)
  assert.equal(row.fallbackChain.length, 1)
  assert.deepEqual(row.fallbackChain[0].from, { provider: 'dead-provider', model: 'dead-model', reasoningEffort: 'high' })
  assert.equal(row.fallbackChain[0].trigger, 'availability-error')
  await handle.dispose()
  console.log('✓ 4a availability throw: one retry on session model, fallbacks + fallbackChain audit shape matches round.js')
}

// === 4b. fallback: null-class settlement with diagnostic enrichment ===========
{
  const service = mockSubagents()
  const config = configOf({ roles: { verify: { provider: 'p1', model: 'm1' } } })
  const handle = await startDirectRound(ctxOf(service), parent, loopOf(), config)
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  complete(service, 0, REPORT)
  for (let i = 0; i < 50 && service.activations.length < 2; i++) await new Promise((r) => setImmediate(r))
  // verify's first attempt: error settlement with a quota diagnostic — the
  // direct-only enrichment (workflow could not even SEE this reason).
  service.activations[1].settle({ output: [], stopReason: 'error', diagnostic: 'insufficient quota on account' })
  for (let i = 0; i < 50 && service.activations.length < 3; i++) await new Promise((r) => setImmediate(r))
  assert.equal(service.activations.length, 3, 'verify retry spawned (null-class + override in effect)')
  assert.equal('agentOptions' in service.specs[2], false, 'verify retry drops the override')
  complete(service, 2, VERDICT)
  for (let i = 0; i < 50 && service.activations.length < 4; i++) await new Promise((r) => setImmediate(r))
  complete(service, 3, TRIAGE)
  const settled = await handle.result
  assert.equal(settled.stopReason, 'completed')
  const fb = settled.value.fallbacks.find((f) => f.role === 'verify')
  assert.ok(fb, 'verify fallback recorded')
  assert.equal(fb.trigger, 'availability-error', 'error stopReason + quota diagnostic classifies as availability — the stopReason-first upgrade')
  assert.match(fb.reason, /insufficient quota/, 'the reason quotes the provider diagnostic — observability the workflow path never had')
  assert.equal(service.activations.length, 4, 'task + verify×2 + triage = 4 activations')
  await handle.dispose()
  console.log('✓ 4b null-class settlement: diagnostic quoted in audit, availability classification from stopReason+diagnostic')
}

// === 4c. no override → null-class settlement stays null (no retry) ============
{
  const service = mockSubagents()
  const handle = await startDirectRound(ctxOf(service), parent, loopOf({ depth: 'quick' }), configOf())
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  service.activations[0].settle({ output: [], stopReason: 'refusal' })
  const settled = await handle.result
  assert.equal(settled.value.failed, 'task agent 失败，本轮无结果')
  assert.equal(settled.value.fallbacks.length, 0, 'no fallback without an override — nowhere to fall back TO (round.js fidelity)')
  assert.equal(service.activations.length, 1, 'exactly one attempt')
  await handle.dispose()
  console.log('✓ 4c refusal without override: no retry, failed round')
}

// === 5. prompt/schema sync: round.js VM capture vs round-prompts.ts ===========
{
  const code = await readFile(new URL('../workflows/round.js', import.meta.url), 'utf8')
  const captured = []
  const agent = async (prompt, opts) => {
    captured.push({ prompt, label: opts?.label, schema: opts?.schema })
    if (captured.length === 1) return { ...REPORT }
    if (captured.length === 2) return { ...VERDICT }
    return { auto: [], defer: [], reject: [], human: [] }
  }
  const fn = new (async function () {}.constructor)('agent', 'phase', 'args', 'log', code)
  const input = { objective: '目标O', subgoal: '子目标S', brief: '委托书B', doneSummary: '既往摘要D' }
  await fn(agent, async () => {}, {
    goal: { objective: input.objective }, state: { round: 1, doneSummary: input.doneSummary },
    subgoal: input.subgoal, brief: input.brief, roles: {},
  }, () => {})
  assert.equal(captured.length, 3, 'round.js full path runs three agent() calls')

  // task prompt byte-equality
  assert.equal(captured[0].label, 'task:default')
  assert.equal(captured[0].prompt, buildTaskPrompt(input), 'task prompt byte-identical to the canonical builder')
  assert.deepEqual(captured[0].schema, JSON.parse(JSON.stringify(taskReportOutputSchema)), 'task schema structurally identical')

  // verify prompt byte-equality (note: round.js passes `subgoal` raw, brief raw)
  assert.equal(captured[1].label, 'verify')
  assert.equal(captured[1].prompt, buildVerifyPrompt(input, REPORT), 'verify prompt byte-identical for the same report')
  assert.deepEqual(captured[1].schema, JSON.parse(JSON.stringify(verdictOutputSchema)), 'verify schema structurally identical')

  // triage prompt byte-equality
  assert.equal(captured[2].label, 'triage')
  assert.equal(captured[2].prompt, buildTriagePrompt(input, REPORT, VERDICT), 'triage prompt byte-identical for the same inputs')
  assert.deepEqual(captured[2].schema, JSON.parse(JSON.stringify(triageOutputSchema)), 'triage schema structurally identical')
  console.log('✓ 5a prompt/schema sync: round.js VM capture byte-identical to round-prompts builders')

  // 5b. no-brief edge: brief undefined collapses the verify brief line to ''
  const captured2 = []
  const agent2 = async (prompt, opts) => {
    captured2.push({ prompt, label: opts?.label })
    if (captured2.length === 1) return { ...REPORT }
    if (captured2.length === 2) return { ...VERDICT }
    return { auto: [], defer: [], reject: [], human: [] }
  }
  const fn2 = new (async function () {}.constructor)('agent', 'phase', 'args', 'log', code)
  const input2 = { objective: '目标O', subgoal: '', brief: undefined, doneSummary: '' }
  await fn2(agent2, async () => {}, {
    goal: { objective: input2.objective }, state: { round: 1, doneSummary: '' },
    subgoal: '', roles: {},
  }, () => {})
  assert.equal(captured2[0].prompt, buildTaskPrompt(input2), 'empty subgoal/brief edge: task prompt byte-identical')
  assert.equal(captured2[1].prompt, buildVerifyPrompt(input2, REPORT), 'no-brief edge: verify prompt byte-identical')
  assert.equal(captured2[2].prompt, buildTriagePrompt(input2, REPORT, VERDICT), 'triage prompt byte-identical at the edge')
  console.log('✓ 5b edge inputs (no brief, empty subgoal/doneSummary): byte-identical')

  // 5c. quick verdict derivation matches round.js: run quick depth both ways
  const captured3 = []
  const agent3 = async (prompt, opts) => {
    captured3.push(opts?.label)
    return { ...REPORT, done: false }
  }
  const fn3 = new (async function () {}.constructor)('agent', 'phase', 'args', 'log', code)
  const out = await fn3(agent3, async () => {}, {
    goal: { objective: 'O' }, state: { round: 1, doneSummary: '' }, subgoal: 'S', depth: 'quick', roles: {},
  }, () => {})
  assert.deepEqual(captured3, ['task:default'], 'quick: only the task agent')
  const derived = deriveQuickVerdict({ done: false })
  assert.deepEqual(out.verdict, derived, 'quick verdict shape identical (done=false branch)')
  assert.deepEqual(deriveQuickVerdict({ done: true }), { met: true, quick: true, criteria: [], gaps: [], goalItselfQuestionable: false })
  console.log('✓ 5c quick-depth derived verdict identical in both paths')
}

// === 6. quick depth through the direct executor ===============================
{
  const service = mockSubagents()
  const handle = await startDirectRound(ctxOf(service), parent, loopOf({ depth: 'quick' }), configOf())
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  complete(service, 0, { ...REPORT, done: false })
  const settled = await handle.result
  assert.equal(service.activations.length, 1, 'quick: exactly one activation')
  assert.deepEqual(settled.value.verdict, deriveQuickVerdict({ done: false }))
  assert.deepEqual(settled.value.triage, emptyTriage())
  await handle.dispose()
  console.log('✓ 6 quick depth: single task activation, derived verdict, empty triage')
}

// === 7. preflight loud failure: missing service / capability gaps =============
{
  // 7a. no subagents service at all
  await assert.rejects(
    () => startDirectRound({}, parent, loopOf(), configOf()),
    (err) => {
      assert.match(err.message, /executor "direct" cannot start/)
      assert.match(err.message, /startActivation is not a function/)
      assert.match(err.message, /executor "ephemeral"/, 'the error names the fallback explicitly')
      return true
    },
  )
  console.log('✓ 7a absent service: loud pointed error naming the ephemeral fallback')

  // 7b. backend without outputSchema capability — always required
  const noSchema = mockSubagents({ spawn: { agentOptions: true, agentPreset: true, outputSchema: false, depthLimit: true } })
  await assert.rejects(
    () => startDirectRound(ctxOf(noSchema), parent, loopOf(), configOf()),
    (err) => /lacks the outputSchema capability/.test(err.message),
  )
  assert.equal(noSchema.activations.length, 0, 'preflight fails BEFORE any child starts — no wasted work')
  console.log('✓ 7b outputSchema gap: preflight failure, zero activations started')

  // 7c. backend without agentOptions + a role override configured
  const noOpts = mockSubagents({ spawn: { agentOptions: false, agentPreset: true, outputSchema: true, depthLimit: true } })
  await assert.rejects(
    () => startDirectRound(ctxOf(noOpts), parent, loopOf(), configOf({ roles: { default: { reasoningEffort: 'high' } } })),
    (err) => /lacks the agentOptions capability/.test(err.message),
  )
  // same backend WITHOUT overrides → passes preflight (nothing to drop)
  const handle = await startDirectRound(ctxOf(noOpts), parent, loopOf({ depth: 'quick' }), configOf())
  for (let i = 0; i < 50 && noOpts.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  complete(noOpts, 0, REPORT)
  const settled = await handle.result
  assert.equal(settled.stopReason, 'completed', 'no overrides → agentOptions capability not needed')
  await handle.dispose()
  console.log('✓ 7c agentOptions gap: loud only when an override would be dropped; override-free rounds pass')

  // 7d. agentPreset gap with a configured preset
  const noPreset = mockSubagents({ spawn: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true } })
  await assert.rejects(
    () => startDirectRound(ctxOf(noPreset), parent, loopOf(), configOf({ roles: { triage: { agentPreset: 'x' } } })),
    (err) => /lacks the agentPreset capability/.test(err.message),
  )
  console.log('✓ 7d agentPreset gap: loud preflight failure, never a silent preset drop')
}

// === 8. smartSelection audit echo =============================================
{
  const service = mockSubagents()
  const smartSelection = { enabled: true, taskClass: 'standard', inputChars: 10, inputPreview: 'x', catalogSize: 3, catalogStatus: 'ok', roles: [] }
  const handle = await startDirectRound(ctxOf(service), parent, loopOf({ depth: 'quick' }), configOf({ smartSelection }))
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  complete(service, 0, REPORT)
  const settled = await handle.result
  assert.deepEqual(settled.value.smartSelection, smartSelection, 'smart-selection audit echoes verbatim into the round record')
  await handle.dispose()
  console.log('✓ 8 smartSelection audit echo verbatim')
}

// === 9. goal-agent tracking: noteDirectAgent records each child ===============
{
  // Wire a minimal board through the agents.ts seam (setBoardSource is
  // already wired by importing index.ts above; use the real apply() board).
  const service = mockSubagents()
  const { setBoardSource } = await import('../src/agents.ts')
  const boards = new Map()
  setBoardSource(() => boards)
  const sessionObj = parent.session
  const board = new Map()
  const loop = loopOf()
  board.set(loop.goalId, loop)
  boards.set(sessionObj, board)
  const handle = await startDirectRound(ctxOf(service), parent, loop, configOf())
  for (let i = 0; i < 50 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  complete(service, 0, REPORT)
  for (let i = 0; i < 50 && service.activations.length < 2; i++) await new Promise((r) => setImmediate(r))
  complete(service, 1, VERDICT)
  for (let i = 0; i < 50 && service.activations.length < 3; i++) await new Promise((r) => setImmediate(r))
  complete(service, 2, TRIAGE)
  await handle.result
  const agents = loop.agents ?? []
  assert.equal(agents.length, 3, 'every direct child recorded on the goal board')
  assert.deepEqual(agents.map((a) => a.role), ['task', 'verify', 'triage'])
  assert.deepEqual(agents.map((a) => a.label), ['task:default', 'verify', 'triage'])
  assert.deepEqual(agents.map((a) => a.id), ['child-1', 'child-2', 'child-3'], 'activation childIds recorded in order')
  await handle.dispose()
  // restore the real board source for the integration test below
  setBoardSource(undefined)
  console.log('✓ 9 goal-agent tracking: direct children recorded with role/label/childId — the run-link replacement')
}

// === 10. index.ts interchange: executor 'direct' through the tool =============
{
  const service = mockSubagents()
  const engine = {
    runs: [],
    start() { throw new Error('workflow engine must NOT be used on the direct path') },
  }
  const tools = []
  const parentAgent = { session: { id: 'sess-v33-integration' }, followup() {} }
  const root = await mkdtemp(join(tmpdir(), 'cyb-v33-'))
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? engine : undefined) },
    reflect: { get: (name) => (name === 'subagents' ? service : undefined) },
  }
  apply(ctx, {})
  const tool = tools[0]
  const exec = { agent: parentAgent, signal: undefined }

  const p = tool.execute({ action: 'round', title: 'direct 集成', brief: '委托书', executor: 'direct' }, exec)
  for (let i = 0; i < 100 && service.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  assert.equal(service.activations.length, 1, 'direct round started through the tool path, no workflow run')
  complete(service, 0, REPORT)
  for (let i = 0; i < 100 && service.activations.length < 2; i++) await new Promise((r) => setImmediate(r))
  complete(service, 1, VERDICT)
  for (let i = 0; i < 100 && service.activations.length < 3; i++) await new Promise((r) => setImmediate(r))
  complete(service, 2, TRIAGE)
  const out = await p
  assert.equal(out.decision.action, 'pause')
  assert.equal(out.decision.reason, 'met')
  // the round file records executor 'direct' — the audit trail names the substrate
  const record = JSON.parse(await readFile(out.roundFile.path, 'utf8'))
  assert.equal(record.executor, 'direct', 'round record names the direct substrate')
  assert.deepEqual(record.report, REPORT)
  // goal board shows executor direct in the list output
  const list = await tool.execute({ action: 'list' }, exec)
  const row = list.board.find((g) => g.goalId === out.goalId)
  assert.equal(row.executor, 'direct', 'board list surfaces the direct executor')
  console.log('✓ 10a tool integration: executor "direct" drives activations end-to-end, round file + board name the substrate')

  // 10b. loud failure through the tool path when the service is absent
  const ctx2 = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? engine : undefined) },
    // no reflect seam, no subagents property — the service is absent
  }
  const tools2 = []
  ctx2.tools = { register: (d) => { tools2.push(d); return () => {} } }
  apply(ctx2, {})
  await assert.rejects(
    () => tools2[0].execute({ action: 'round', title: 'direct 无服务', brief: '委托书', executor: 'direct' }, exec),
    (err) => {
      assert.match(String(err?.message ?? err), /executor "direct"/)
      assert.match(String(err?.message ?? err), /ephemeral/, 'the loud error points at the workflow fallback — never a silent downgrade')
      return true
    },
  )
  console.log('✓ 10b absent subagents service: tool call fails loudly naming executor "ephemeral" — zero silent fallback')

  // 10c. v0.35 default executor flip: NO executor arg → the DIRECT path
  // (the workflow engine must never be touched), and both the round record
  // and the board list name the substrate 'direct'.
  const serviceC = mockSubagents()
  const engineStrict = {
    runs: [],
    start() { throw new Error('workflow engine must NOT run for an unconfigured (default) goal') },
  }
  const ctxC = {
    tools: { register: (d) => { tools2.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? engineStrict : undefined) },
    reflect: { get: (name) => (name === 'subagents' ? serviceC : undefined) },
  }
  const toolsC = []
  ctxC.tools = { register: (d) => { toolsC.push(d); return () => {} } }
  apply(ctxC, {})
  const pC = toolsC[0].execute({ action: 'round', title: '默认路径直连', brief: '委托书' }, exec)
  for (let i = 0; i < 100 && serviceC.activations.length === 0; i++) await new Promise((r) => setImmediate(r))
  assert.equal(serviceC.activations.length, 1, 'unconfigured goal → direct activations start')
  assert.equal(engineStrict.runs.length, 0, 'unconfigured goal never touches the workflow engine')
  complete(serviceC, 0, REPORT)
  for (let i = 0; i < 100 && serviceC.activations.length < 2; i++) await new Promise((r) => setImmediate(r))
  complete(serviceC, 1, VERDICT)
  for (let i = 0; i < 100 && serviceC.activations.length < 3; i++) await new Promise((r) => setImmediate(r))
  complete(serviceC, 2, TRIAGE)
  const outC = await pC
  assert.equal(outC.decision.reason, 'met')
  const recordC = JSON.parse(await readFile(outC.roundFile.path, 'utf8'))
  assert.equal(recordC.executor, 'direct', 'default round file names the direct substrate (unset resolves direct)')
  const listC = await toolsC[0].execute({ action: 'list' }, exec)
  assert.equal(listC.board.find((g) => g.goalId === outC.goalId).executor, 'direct', 'board list resolves the unset executor to direct')
  console.log('✓ 10c default executor is direct: no executor arg → direct activations, engine untouched, audit + list say direct')

  // 10d. explicit executor 'ephemeral' → the WORKFLOW escape hatch (v0.35):
  // the workflow path is preserved verbatim and drives the engine, no
  // subagents service needed.
  const engineRuns = []
  const engineOk = {
    start(request) {
      let settle
      const result = new Promise((resolve) => { settle = resolve })
      const run = { request, result, settle(v) { settle(v) }, cancel() {}, async dispose() {} }
      engineRuns.push(run)
      return run
    },
  }
  const ctx3 = {
    tools: { register: (d) => { tools2.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? engineOk : undefined) },
  }
  const tools3 = []
  ctx3.tools = { register: (d) => { tools3.push(d); return () => {} } }
  apply(ctx3, {})
  const p3 = tools3[0].execute({ action: 'round', title: '显式临时通道', brief: '委托书', executor: 'ephemeral' }, exec)
  for (let i = 0; i < 100 && engineRuns.length === 0; i++) await new Promise((r) => setImmediate(r))
  assert.equal(engineRuns.length, 1, "explicit executor 'ephemeral' still starts a workflow run — the escape hatch works")
  engineRuns[0].settle({ stopReason: 'completed', value: { round: 1, failed: 'script-mock' } })
  await p3
  console.log("✓ 10d explicit 'ephemeral' escape hatch: workflow path intact (no subagents service involved)")
}

// === 11. directExecutorUnavailableError shape =================================
{
  const err = directExecutorUnavailableError('detail-x')
  assert.match(err.message, /detail-x/)
  assert.match(err.message, /loud failure/)
  assert.match(err.message, /ephemeral/)
  console.log('✓ 11 directExecutorUnavailableError: pointed + actionable')
}

console.log('\nv33 direct executor: all assertions passed (orchestration, control flow, cancellation, fallback audit, prompt sync, integration)')
