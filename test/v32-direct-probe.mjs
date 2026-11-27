// Offline harness test for dsh-cybernetics v0.32 step 1: the direct-executor
// probe seam (src/direct-probe.ts). Pins the host contract of
// `ctx.subagents.startActivation` (@deepseek-ai/dsh-subagent types.d.ts) with a
// mock service of the same shape, across four dimensions:
//   1. spec pass-through: provider/model/reasoningEffort/maxTokens/agentPreset/
//      outputSchema/cwd/name/maxDepth all land in the startActivation argument,
//      with `provider` ('spawn') kept distinct from the LLM provider override;
//   2. structured output reading: result.structured present (stopReason
//      'completed') vs absent (schema requested but child finished without a
//      valid capture) — both reachable, never confused;
//   3. cancellation semantics: the request signal is forwarded as the canonical
//      channel, and activation.dispose() is the ownership-exact release — both
//      paths settle the run with stopReason 'aborted';
//   4. capability probe: typeof startActivation + per-backend capabilities are
//      checked BEFORE the start, and every gap fails LOUDLY (pointed error,
//      never a silent drop of reasoningEffort/agentPreset).
// Run: node --import ./test/shims/register.mjs test/v32-direct-probe.mjs

import assert from 'node:assert/strict'
import { subagentsOf, probeDirectCapabilities, startDirectActivation, directUnavailableError } from '../src/direct-probe.ts'

const TASK_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'done'],
  properties: { summary: { type: 'string' }, done: { type: 'boolean' } },
}

// --- mock host subagents service (same shape as types.d.ts) -------------------
// startActivation records its spec, returns an activation whose result settles
// when the test says so; aborting the spec's signal or calling dispose() both
// settle the result with stopReason 'aborted' — the two cancellation channels
// the host documents as equivalent for the caller.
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
        messageId: `msg-${specs.length}`,
        result,
        settle(value) { settle(value) },
        async dispose() {
          if (disposed) return
          disposed = true
          settle({ output: [], stopReason: 'aborted', diagnostic: 'cancelled through disposal' })
        },
        get disposed() { return disposed },
      }
      // The canonical cancellation channel: spec.signal fires both before and
      // after startup — an abort settles the run as 'aborted'.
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

const parent = { session: { id: 'sess-parent' } }
const ctxOf = (service) => ({
  reflect: { get: (name) => (name === 'subagents' ? service : undefined) },
})

// === 1. spec pass-through =====================================================
{
  const service = mockSubagents()
  const ctx = ctxOf(service)
  const controller = new AbortController()
  const activation = await startDirectActivation(ctx, {
    label: 'task:default',
    name: 'cyb-probe',
    cwd: '/tmp/cyb-probe',
    prompt: '工作委托书正文',
    parent,
    signal: controller.signal,
    outputSchema: TASK_SCHEMA,
    agentOptions: { provider: 'ihainan-swe', model: 'devin/swe-2-1', reasoningEffort: 'high', maxTokens: 8192 },
    agentPreset: 'readonly-verify',
    maxDepth: 1,
  })
  assert.equal(service.specs.length, 1, 'exactly one startActivation call')
  const spec = service.specs[0]
  assert.equal(spec.provider, 'spawn', 'backend registry name, NOT the LLM provider')
  assert.equal(spec.delivery, 'caller', 'caller delivery: result returns to the executor, no parent notification')
  assert.equal(spec.label, 'task:default')
  assert.equal(spec.name, 'cyb-probe')
  assert.equal(spec.cwd, '/tmp/cyb-probe')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: '工作委托书正文' }])
  assert.equal(spec.parent, parent, 'the spawning Agent passes through verbatim')
  assert.equal(spec.signal, controller.signal, 'the caller signal is the canonical cancellation channel')
  assert.deepEqual(spec.outputSchema, TASK_SCHEMA)
  assert.equal(spec.agentPreset, 'readonly-verify', 'agentPreset reaches the host natively (workflow path cannot do this)')
  assert.equal(spec.maxDepth, 1)
  assert.deepEqual(
    spec.agentOptions,
    { provider: 'ihainan-swe', model: 'devin/swe-2-1', reasoningEffort: 'high', maxTokens: 8192 },
    'provider/model/reasoningEffort/maxTokens all pass through — the workflow agent() whitelist drop is bypassed',
  )
  assert.equal(typeof activation.dispose, 'function')
  assert.ok(activation.result instanceof Promise)
  controller.abort()
  await activation.result // drain — no unhandled settlement
  console.log('✓ 1 spec pass-through: backend/label/cwd/prompt/parent/signal/schema/preset/maxDepth/agentOptions all verbatim')
}

// 1b. minimal spec: no overrides → no agentOptions key at all (absent = inherit)
{
  const service = mockSubagents()
  await startDirectActivation(ctxOf(service), { prompt: 'minimal', parent })
  const spec = service.specs[0]
  assert.equal('agentOptions' in spec, false, 'no overrides → the key is omitted, never undefined-valued')
  assert.equal('outputSchema' in spec, false)
  assert.equal('agentPreset' in spec, false)
  assert.equal('maxDepth' in spec, false)
  assert.equal('cwd' in spec, false)
  assert.equal('name' in spec, false)
  assert.equal(spec.provider, 'spawn', 'default backend is spawn (fresh child, zero parent context)')
  assert.ok(spec.signal instanceof AbortSignal, 'a signal is always supplied (fresh controller when the caller passes none)')
  console.log('✓ 1b minimal spec: undefined overrides omitted — absent key is the canonical no-override signal')
}

// 1c. effort-only override (no provider/model): valid per round.js specFor semantics
{
  const service = mockSubagents()
  await startDirectActivation(ctxOf(service), { prompt: 'p', parent, agentOptions: { reasoningEffort: 'low' } })
  assert.deepEqual(service.specs[0].agentOptions, { reasoningEffort: 'low' }, 'effort without provider/model still passes through')
  console.log('✓ 1c effort-only override passes through (session model kept, effort pinned)')
}

// === 2. structured output reading =============================================
{
  const service = mockSubagents()
  const ctx = ctxOf(service)

  // 2a. schema satisfied: structured present, stopReason 'completed'
  const a1 = await startDirectActivation(ctx, { prompt: 'p', parent, outputSchema: TASK_SCHEMA })
  service.activations.at(-1).settle({
    output: [{ type: 'text', text: '{"summary":"完成","done":true}' }],
    structured: { summary: '完成', done: true },
    stopReason: 'completed',
  })
  const r1 = await a1.result
  assert.equal(r1.stopReason, 'completed')
  assert.deepEqual(r1.structured, { summary: '完成', done: true }, 'structured carries the schema-validated object')
  console.log('✓ 2a structured output present on a satisfied schema capture')

  // 2b. schema requested but child finished without a valid capture:
  // stopReason 'error' + diagnostic, structured ABSENT — the consumer must not
  // treat this as a shape error of its own making.
  const a2 = await startDirectActivation(ctx, { prompt: 'p', parent, outputSchema: TASK_SCHEMA })
  service.activations.at(-1).settle({
    output: [{ type: 'text', text: '我没有按结构化输出契约回答' }],
    diagnostic: 'child finished without satisfying the output schema',
    stopReason: 'error',
  })
  const r2 = await a2.result
  assert.equal(r2.stopReason, 'error')
  assert.equal(r2.structured, undefined, 'structured absent — presence is never guaranteed by requesting a schema')
  assert.equal(typeof r2.diagnostic, 'string', 'provider-authored failure detail rides diagnostic, separate from output')
  console.log('✓ 2b structured absent + diagnostic on a failed capture (error stopReason)')

  // 2c. non-completed stop reasons enumerate the failure vocabulary
  for (const stopReason of ['max-tokens', 'refusal']) {
    const a3 = await startDirectActivation(ctx, { prompt: 'p', parent, outputSchema: TASK_SCHEMA })
    service.activations.at(-1).settle({ output: [{ type: 'text', text: 'partial' }], stopReason })
    const r3 = await a3.result
    assert.equal(r3.stopReason, stopReason)
    assert.equal(r3.structured, undefined)
  }
  console.log('✓ 2c max-tokens/refusal: output may be partial, structured absent')
}

// === 3. cancellation semantics ================================================
{
  const service = mockSubagents()
  const ctx = ctxOf(service)

  // 3a. signal abort settles the run 'aborted' — the canonical channel
  const c1 = new AbortController()
  const a1 = await startDirectActivation(ctx, { prompt: 'p', parent, signal: c1.signal })
  c1.abort()
  const r1 = await a1.result
  assert.equal(r1.stopReason, 'aborted', 'signal abort cancels the published run')
  assert.match(r1.diagnostic, /request signal/)
  console.log('✓ 3a signal abort → stopReason aborted (canonical channel, post-startup)')

  // 3b. activation.dispose() settles equivalently — ownership-exact release
  const a2 = await startDirectActivation(ctx, { prompt: 'p', parent })
  await a2.dispose()
  const r2 = await a2.result
  assert.equal(r2.stopReason, 'aborted', 'dispose() cancels remaining work and releases resources')
  console.log('✓ 3b dispose() → equivalent cancellation, idempotent release')

  // 3c. already-aborted signal at start time: settles immediately, no hang
  const c3 = new AbortController()
  c3.abort()
  const a3 = await startDirectActivation(ctx, { prompt: 'p', parent, signal: c3.signal })
  const r3 = await a3.result
  assert.equal(r3.stopReason, 'aborted', 'pre-startup abort never runs the child')
  console.log('✓ 3c pre-startup abort: run settles aborted, no partial work escapes')

  // 3d. double dispose is idempotent (host contract: "Idempotent")
  const a4 = await startDirectActivation(ctx, { prompt: 'p', parent })
  await a4.dispose()
  await a4.dispose()
  assert.equal(service.activations.at(-1).disposed, true)
  console.log('✓ 3d dispose() is idempotent')
}

// === 4. capability probe =======================================================
{
  // 4a. service absent entirely → loud pointed error, never a Cordis-style proxy throw
  assert.throws(() => probeDirectCapabilities(undefined, {}), (err) => {
    assert.ok(err instanceof Error)
    assert.match(err.message, /startActivation is not a function/)
    assert.match(err.message, /loud probe failure/)
    assert.match(err.message, /executor "ephemeral"/)
    return true
  })
  console.log('✓ 4a absent service: pointed loud error naming the ephemeral fallback')

  // 4b. backend not registered
  assert.throws(
    () => probeDirectCapabilities(mockSubagents({}), {}),
    (err) => /no subagent backend registered under "spawn"/.test(err.message),
  )
  console.log('✓ 4b unregistered backend: loud error naming the backend')

  // 4c. capability gaps per option: agentOptions / agentPreset / outputSchema / depthLimit
  const gaps = [
    [{ agentOptions: { reasoningEffort: 'high' } }, { agentOptions: false, agentPreset: true, outputSchema: true, depthLimit: true }, /lacks the agentOptions capability/],
    [{ agentPreset: 'x' }, { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true }, /lacks the agentPreset capability/],
    [{ outputSchema: TASK_SCHEMA }, { agentOptions: true, agentPreset: true, outputSchema: false, depthLimit: true }, /lacks the outputSchema capability/],
    [{ maxDepth: 1 }, { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: false }, /lacks the depthLimit capability/],
  ]
  for (const [spec, caps, pattern] of gaps) {
    assert.throws(
      () => probeDirectCapabilities(mockSubagents({ spawn: caps }), spec),
      (err) => pattern.test(err.message) && /never a silent drop|loud probe failure/.test(err.message),
      `capability gap for ${JSON.stringify(spec)}`,
    )
  }
  console.log('✓ 4c every capability gap fails loudly — reasoningEffort is never silently dropped')

  // 4d. full capabilities → probe passes and names the provider
  const ok = probeDirectCapabilities(mockSubagents(), { agentOptions: { reasoningEffort: 'high' }, agentPreset: 'x', outputSchema: TASK_SCHEMA, maxDepth: 1 })
  assert.equal(ok.providerName, 'spawn')
  assert.deepEqual(ok.capabilities, { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true })
  console.log('✓ 4d all-capable backend passes the probe with resolved capabilities')

  // 4e. custom backend name honored ('fork')
  const forked = probeDirectCapabilities(mockSubagents({ fork: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } }), { backend: 'fork' })
  assert.equal(forked.providerName, 'fork')
  console.log('✓ 4e backend selection honored')
}

// === 4f. service resolution seams ==============================================
{
  // reflect seam wins
  const service = mockSubagents()
  assert.equal(subagentsOf({ reflect: { get: (n) => (n === 'subagents' ? service : undefined) } }), service)
  // property fallback when no reflect seam exists (hand-built test contexts, older hosts)
  assert.equal(subagentsOf({ subagents: service }), service)
  // throwing property read (Cordis proxy guard on an un-injected service) → undefined, not a proxy error
  const guarded = {}
  Object.defineProperty(guarded, 'subagents', { get() { throw new Error('cannot get property "subagents" without inject') } })
  assert.equal(subagentsOf(guarded), undefined, 'Cordis proxy throw degrades to unavailable, never escapes')
  // throwing reflect seam → falls through to property read
  assert.equal(subagentsOf({ reflect: { get() { throw new Error('broken') } }, subagents: service }), service)
  console.log('✓ 4f resolution seams: reflect first, guarded property fallback, proxy throws contained')
}

// === 5. directUnavailableError shape ===========================================
{
  const err = directUnavailableError('test detail')
  assert.match(err.message, /test detail/)
  assert.match(err.message, /loud probe failure/)
  console.log('✓ 5 directUnavailableError: pointed + actionable')
}

console.log('\nv32 direct probe: all assertions passed (4 dimensions + seams)')
