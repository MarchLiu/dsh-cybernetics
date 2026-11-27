// Offline harness test for dsh-cybernetics v0.34 step: the direct-executor
// error-classification rewrite (src/direct-executor.ts). Where the workflow
// runtime flattens every child failure into bare null/text, the direct path
// settles with structured codes + stopReason + provider diagnostic — this file
// pins the classification matrix and the end-to-end behavior on every class:
//   A. classifyDirectStartError: every exported code set (engine-capability /
//      invalid-effort / availability), HTTP_4xx/5xx codes, error-chain shapes
//      (cause, RemoteError details.reason, AggregateError errors), code-beats-
//      message priority, message-regex fallback (incl. the tightened effort
//      regex), non-availability default;
//   B. classifyDirectSettlement: stopReason as the primary signal ('aborted' →
//      cancelled, 'max-tokens'/'refusal'/'completed'/unknown → null-result,
//      'error' → diagnostic inspection with coded-token extraction), no
//      diagnostic at all, unknown CAPS tokens never decide;
//   C. truth tables: directFallbackWorthwhile / directFailureIsTerminal /
//      isDirectAvailabilityError;
//   D. end-to-end: loud terminal failure (invalid-effort code thrown by
//      startActivation, override in effect → failed ROUND naming code+class,
//      no retry), terminal settlement, availability-by-code retry on the
//      session model, null-result (max-tokens) retry trigger 'null-result',
//      external signal abort without cancel() (failed round, no retry),
//      activation.result rejection (stopReason 'error' + honest failed chip +
//      dispose in finally), round-level timeout (pointed failed value, child
//      aborted, no retry, timer cleared), maxDepth pass-through + depthLimit
//      capability gap, workflow-run progress panel event shapes;
//   D10-D12 (v0.35): the retry-on-session-model path no longer swallows a
//      TERMINAL class into null — a terminal throw OR terminal settlement on
//      the retry surfaces a loud DirectRoundTerminalError (failed round,
//      "(session-inherited route)" spec), while an ordinary availability
//      failure on the retry still degrades to null (round.js fidelity kept);
//   E. index.ts: directRoundTimeoutMs wiring end-to-end through the tool, and
//      the crash guard — a board snapshot restored with a stale 'running' row
//      is marked paused with a pointed restart note (honest chip, drivable);
//   E3 (v0.35): the blocking round path registers in the running map — a
//      parallel round for the same goal gets the pointed "already has a round
//      in flight" error, list shows running:true mid-flight, and the guard
//      clears after settlement (a follow-up round starts normally).
// Run: node --import ./test/shims/register.mjs test/v34-direct-errors.mjs

import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  startDirectRound,
  classifyDirectStartError,
  classifyDirectSettlement,
  directFallbackWorthwhile,
  directFailureIsTerminal,
  isDirectAvailabilityError,
  ENGINE_CAPABILITY_CODES,
  INVALID_EFFORT_CODES,
  AVAILABILITY_CODES,
} from '../src/direct-executor.ts'
import { apply, loadBoardFile, BOARD_FILE_VERSION } from '../src/index.ts'

// --- helpers ------------------------------------------------------------------

const coded = (code, message = 'synthetic failure', extra = {}) =>
  Object.assign(new Error(message), { name: 'SubagentError', code, ...extra })

/** Mock host subagents service (same shape as v33), with failure injection. */
function mockSubagents(providers = { spawn: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true } }) {
  const specs = []
  const activations = []
  let startCalls = 0
  const service = {
    specs,
    activations,
    get startCalls() { return startCalls },
    getProvider(name) {
      const capabilities = providers[name]
      return capabilities === undefined ? undefined : { name, capabilities, inheritsParentContext: false }
    },
    async startActivation(spec) {
      startCalls += 1
      if (service.throwOnCall === startCalls) {
        throw coded(service.throwCode ?? 'UNKNOWN', service.throwMessage ?? 'start rejected')
      }
      specs.push(spec)
      let settle
      let fail
      const result = new Promise((resolve, reject) => { settle = resolve; fail = reject })
      let disposed = false
      const activation = {
        childId: `child-${specs.length}`,
        name: spec.name ?? `agent-${specs.length}`,
        result,
        settle(value) { settle(value) },
        fail(error) { fail(error) },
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

/** Session double that records workflow-run progress events (panel channel). */
function recordingSession(id) {
  const events = []
  return {
    id,
    events,
    append(type, data) { events.push({ type, data }) },
  }
}

const parentOf = (session) => ({ session })
const ctxOf = (service) => ({
  reflect: { get: (name) => (name === 'subagents' ? service : undefined) },
})

const REPORT = { summary: '实现完成', done: true, artifacts: ['src/x.ts'], evidence: '测试全绿', nextStepThoughts: [] }

const loopOf = (over = {}) => ({
  goalId: 'cyb-v34test', objective: '目标O', round: 0, doneSummary: '', subgoal: '子目标S',
  brief: '委托书B', depth: 'full', role: 'default', status: 'running',
  ...over,
})
const configOf = (over = {}) => ({ roundScriptPath: '/nonexistent/round.js', roles: {}, ...over })

/** Settle the nth activation (0-based) with a structured completed result. */
function complete(service, index, structured) {
  service.activations[index].settle({ output: [{ type: 'text', text: JSON.stringify(structured) }], structured, stopReason: 'completed' })
}

async function waitFor(cond, service, n = 50) {
  for (let i = 0; i < n && !cond(); i++) await new Promise((r) => setImmediate(r))
}

/** Race a promise against a hard deadline so a regression fails, not hangs. */
function withDeadline(promise, ms = 5000) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('v34: awaited past the hard deadline')), ms) }),
  ]).finally(() => clearTimeout(timer))
}

// === A1. every ENGINE_CAPABILITY_CODES member → engine-capability, loud =======
{
  assert.ok(ENGINE_CAPABILITY_CODES.size >= 10, 'the engine-capability set is populated')
  for (const code of ENGINE_CAPABILITY_CODES) {
    const c = classifyDirectStartError(coded(code, `host rejected: ${code}`))
    assert.equal(c.kind, 'engine-capability', `code ${code} classifies as engine-capability`)
    assert.equal(c.code, code)
    assert.equal(directFailureIsTerminal(c.kind), true, `${code} is terminal (loud)`)
    assert.equal(directFallbackWorthwhile(c.kind), false, `${code} never justifies a model fallback`)
  }
  const c = classifyDirectStartError(coded('UNSUPPORTED_CAPABILITY', 'backend "spawn" does not support the "agentPreset" capability'))
  assert.match(c.reason, /agentPreset/, 'the reason carries the message first line')
  assert.deepEqual(c.names, ['SubagentError'], 'error-chain names retained as evidence')
  console.log(`✓ A1 ENGINE_CAPABILITY_CODES (${ENGINE_CAPABILITY_CODES.size} codes) → engine-capability, terminal, never a fallback`)
}

// === A2. UNSUPPORTED_REASONING_EFFORT → invalid-effort terminal ================
{
  assert.deepEqual([...INVALID_EFFORT_CODES], ['UNSUPPORTED_REASONING_EFFORT'], 'the invalid-effort set is exactly one code (pin against drift)')
  const c = classifyDirectStartError(coded('UNSUPPORTED_REASONING_EFFORT', 'model swe-2-1 does not accept reasoning effort "ultra"'))
  assert.equal(c.kind, 'invalid-effort')
  assert.equal(c.code, 'UNSUPPORTED_REASONING_EFFORT')
  assert.equal(directFailureIsTerminal(c.kind), true, 'invalid effort is TERMINAL — never retried by dropping the effort')
  assert.equal(directFallbackWorthwhile(c.kind), false)
  // …even when the message simultaneously smells like availability:
  const mixed = classifyDirectStartError(coded('UNSUPPORTED_REASONING_EFFORT', 'rate limit hit while validating the effort'))
  assert.equal(mixed.kind, 'invalid-effort', 'structured code beats the message vocabulary')
  console.log('✓ A2 UNSUPPORTED_REASONING_EFFORT → invalid-effort terminal, code beats message')
}

// === A3. every AVAILABILITY_CODES member → availability ========================
{
  assert.ok(AVAILABILITY_CODES.size >= 15, 'the availability set is populated')
  for (const code of AVAILABILITY_CODES) {
    const c = classifyDirectStartError(coded(code, `route failure: ${code}`))
    assert.equal(c.kind, 'availability', `code ${code} classifies as availability`)
    assert.equal(directFallbackWorthwhile(c.kind), true, `${code} may use the session-model retry`)
    assert.equal(directFailureIsTerminal(c.kind), false, `${code} is not terminal`)
  }
  // INVALID_MODEL_REASONING is adapter metadata breakage — deliberately NOT
  // invalid-effort (the user's effort id was fine; the route is broken).
  assert.ok(AVAILABILITY_CODES.has('INVALID_MODEL_REASONING'))
  assert.equal(classifyDirectStartError(coded('INVALID_MODEL_REASONING')).kind, 'availability')
  console.log(`✓ A3 AVAILABILITY_CODES (${AVAILABILITY_CODES.size} codes) → availability, retry-eligible`)
}

// === A4. HTTP_4xx/5xx codes → availability; HTTP_4xx outside the set → not ====
{
  for (const code of ['HTTP_401', 'HTTP_403', 'HTTP_429', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_529']) {
    const c = classifyDirectStartError(coded(code, `unclassified provider status ${code}`))
    assert.equal(c.kind, 'availability', `${code} → availability`)
    assert.equal(c.code, code)
  }
  const c400 = classifyDirectStartError(coded('HTTP_400', 'HTTP_400 bad request'))
  assert.equal(c400.kind, 'non-availability', 'HTTP_400 (outside 401/403/429/5xx) is NOT availability — no silent retry for caller bugs')
  console.log('✓ A4 HTTP_401/403/429/5xx → availability; HTTP_400 stays non-availability')
}

// === A5. error-chain shapes: cause / details.reason / errors[] =================
{
  // RemoteError-style remoting wrapper: top code unknown, details.reason is real.
  const remote = Object.assign(new Error('remote call failed'), {
    name: 'RemoteError', code: 'REMOTE_INVOCATION', details: { reason: 'QUOTA' },
  })
  const cRemote = classifyDirectStartError(remote)
  assert.equal(cRemote.kind, 'availability')
  assert.equal(cRemote.code, 'QUOTA', 'details.reason is picked up as the deciding code')
  assert.ok(cRemote.names.includes('RemoteError'))

  // nested cause chain
  const nested = new Error('wrapper', { cause: coded('MISSING_CREDENTIAL', 'inner') })
  assert.equal(classifyDirectStartError(nested).kind, 'availability')
  assert.equal(classifyDirectStartError(nested).code, 'MISSING_CREDENTIAL')

  // AggregateError-style errors array (first known code wins)
  const agg = new AggregateError([coded('NO_ADAPTER'), coded('SERVER')], 'both children failed')
  assert.equal(classifyDirectStartError(agg).kind, 'availability')

  // cancelled codes
  assert.equal(classifyDirectStartError(coded('CANCELLED')).kind, 'cancelled')
  assert.equal(classifyDirectStartError(coded('ABORTED')).kind, 'cancelled')
  const cc = classifyDirectStartError(coded('CANCELLED'))
  assert.equal(directFailureIsTerminal(cc.kind), false)
  assert.equal(directFallbackWorthwhile(cc.kind), false, 'a cancelled start never justifies a model fallback')
  console.log('✓ A5 error chains: details.reason / cause / errors[] / cancelled codes all classified structurally')
}

// === A6. message-regex fallback (error.code missing) ===========================
{
  const availabilityMsgs = [
    '429 too many requests: rate limit exceeded',
    'insufficient quota on account 额度不足',
    '401 unauthorized: invalid api key',
    'connect ECONNREFUSED 127.0.0.1:443',
    'service unavailable (503) upstream overloaded',
    'model not found: dead-model',
    'could not start a child session',
  ]
  for (const message of availabilityMsgs) {
    const c = classifyDirectStartError(new Error(message))
    assert.equal(c.kind, 'availability', `message fallback classifies availability: ${message}`)
    assert.equal(c.code, undefined, 'message-only classification has no code')
  }
  const effortMsgs = [
    'provider p1 does not support reasoning effort "mega"',
    'unsupported thinking-effort level high',
    'reasoning effort is not supported by this model',
    'invalid effort id',
    'unknown reasoning effort: mega',
  ]
  for (const message of effortMsgs) {
    const c = classifyDirectStartError(new Error(message))
    assert.equal(c.kind, 'invalid-effort', `tightened effort regex still catches: ${message}`)
  }
  // The over-broad round.js regex is GONE: mentioning reasoningEffort is not
  // evidence the provider rejected the level.
  const mentionedOnly = classifyDirectStartError(new Error('cannot validate reasoningEffort right now: registry sealed'))
  assert.equal(mentionedOnly.kind, 'non-availability', 'effort-mention without a rejection is no longer misclassified')
  const capabilityMsgs = [
    'provider "spawn" does not support the "agentPreset" capability',
    'unsupported capability requested',
    'no subagent provider registered under "spawn"',
    'backend "spawn" lacks the agentOptions capability',
  ]
  for (const message of capabilityMsgs) {
    assert.equal(classifyDirectStartError(new Error(message)).kind, 'engine-capability', `capability regex: ${message}`)
  }
  assert.equal(classifyDirectStartError(new Error('something utterly unexpected')).kind, 'non-availability')
  assert.equal(isDirectAvailabilityError(new Error('quota exhausted')), true, 'back-compat predicate still answers availability')
  assert.equal(isDirectAvailabilityError(coded('UNSUPPORTED_CAPABILITY')), false)
  console.log('✓ A6 message fallback: availability/invalid-effort/capability regexes, over-broad effort regex gone, default non-availability')
}

// === A7. codes decide before text (priority pin) ===============================
{
  const c = classifyDirectStartError(coded('RATE_LIMIT', 'backend "spawn" does not support the "agentPreset" capability'))
  assert.equal(c.kind, 'availability', 'a structured code beats a capability-sounding message')
  const c2 = classifyDirectStartError(new Error('quota exhausted', { cause: coded('UNSUPPORTED_CAPABILITY') }))
  assert.equal(c2.kind, 'engine-capability', 'a coded cause beats the outer message vocabulary')
  console.log('✓ A7 priority: codes (anywhere on the chain) decide before message regexes')
}

// === B1. classifyDirectSettlement: stopReason-first matrix =====================
{
  // aborted → cancelled, never a fallback, with/without diagnostic
  const a1 = classifyDirectSettlement({ stopReason: 'aborted', diagnostic: 'user pressed stop' })
  assert.equal(a1.kind, 'cancelled')
  assert.equal(a1.reason, 'user pressed stop')
  assert.equal(a1.stopReason, 'aborted')
  const a2 = classifyDirectSettlement({ stopReason: 'aborted' })
  assert.equal(a2.kind, 'cancelled')
  assert.equal(a2.reason, 'cancelled through the request signal')
  assert.equal(directFallbackWorthwhile(a2.kind), false)

  // ordinary null-result settlements
  for (const [stopReason, expected] of [
    ['max-tokens', 'settled max-tokens without the required structured output'],
    ['refusal', 'settled refusal without the required structured output'],
    ['completed', 'settled completed without the required structured output'],
    ['crashed-oddly', 'unknown stopReason crashed-oddly'],
  ]) {
    const c = classifyDirectSettlement({ stopReason })
    assert.equal(c.kind, 'null-result', `${stopReason} without structured → null-result`)
    assert.equal(c.reason, expected)
    assert.equal(c.stopReason, stopReason)
  }
  assert.equal(directFallbackWorthwhile('null-result'), true, 'null-result is the workflow-equivalent retry class')

  // 'error' + a coded diagnostic → coded availability (token extraction)
  const e1 = classifyDirectSettlement({ stopReason: 'error', diagnostic: 'attempt 2 failed upstream: RATE_LIMIT exhausted' })
  assert.equal(e1.kind, 'availability')
  assert.equal(e1.code, 'RATE_LIMIT')
  assert.equal(e1.stopReason, 'error')
  const e2 = classifyDirectSettlement({ stopReason: 'error', diagnostic: 'gateway returned HTTP_503 while streaming' })
  assert.equal(e2.kind, 'availability')
  assert.equal(e2.code, 'HTTP_503')

  // 'error' + effort/capability/availability diagnostics
  assert.equal(classifyDirectSettlement({ stopReason: 'error', diagnostic: 'model does not support reasoning effort high' }).kind, 'invalid-effort')
  assert.equal(classifyDirectSettlement({ stopReason: 'error', diagnostic: 'provider does not support the "outputSchema" capability' }).kind, 'engine-capability')
  assert.equal(classifyDirectSettlement({ stopReason: 'error', diagnostic: 'connect ETIMEDOUT after 30s' }).kind, 'availability')

  // 'error' without a diagnostic at all → null-result (honest fallback text)
  const e3 = classifyDirectSettlement({ stopReason: 'error' })
  assert.equal(e3.kind, 'null-result')
  assert.equal(e3.reason, 'child run failed without a provider diagnostic')

  // 'error' + unrelated diagnostic → null-result; unknown CAPS tokens NEVER decide
  const e4 = classifyDirectSettlement({ stopReason: 'error', diagnostic: 'MODELX crashed upstream while rendering' })
  assert.equal(e4.kind, 'null-result', 'an unknown CAPS token is not a code')
  assert.equal(e4.code, undefined)
  // …but output text is deliberately never inspected (only diagnostics).
  console.log('✓ B1 settlement matrix: aborted→cancelled; max-tokens/refusal/completed/unknown→null-result; error→coded diagnostic inspection; no diagnostic→null-result')
}

// === C. truth tables ===========================================================
{
  for (const kind of ['availability', 'null-result']) assert.equal(directFallbackWorthwhile(kind), true, `${kind} is fallback-worthy`)
  for (const kind of ['cancelled', 'engine-capability', 'invalid-effort', 'non-availability']) {
    assert.equal(directFallbackWorthwhile(kind), false, `${kind} is never fallback-worthy`)
  }
  for (const kind of ['engine-capability', 'invalid-effort']) assert.equal(directFailureIsTerminal(kind), true, `${kind} is terminal`)
  for (const kind of ['cancelled', 'availability', 'null-result', 'non-availability']) {
    assert.equal(directFailureIsTerminal(kind), false, `${kind} is not terminal`)
  }
  console.log('✓ C truth tables: fallback = {availability, null-result}; terminal = {engine-capability, invalid-effort}')
}

// === D1. e2e loud start failure: invalid-effort code, override in effect ======
{
  const service = mockSubagents()
  service.throwOnCall = 1
  service.throwCode = 'UNSUPPORTED_REASONING_EFFORT'
  service.throwMessage = 'model swe-2-1 does not accept reasoning effort "ultra"'
  const config = configOf({ roles: { default: { provider: 'p1', model: 'm1', reasoningEffort: 'ultra' } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s1')), loopOf({ depth: 'quick' }), config)
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed', 'terminal configuration failure is a failed ROUND value, not a run error')
  assert.match(settled.value.failed, /direct round stopped loudly/)
  assert.match(settled.value.failed, /UNSUPPORTED_REASONING_EFFORT/, 'the deciding code is quoted')
  assert.match(settled.value.failed, /invalid-effort/, 'the classification class is quoted')
  assert.match(settled.value.failed, /ephemeral/, 'the error names the workflow fallback explicitly')
  assert.deepEqual(settled.value.fallbacks, [], 'terminal failures never spawn a fallback')
  assert.equal(service.startCalls, 1, 'exactly one attempt — no retry could preserve the effort')
  assert.equal(service.activations.length, 0, 'the failed start left no activation behind')
  await handle.dispose()
  await handle.dispose()
  console.log('✓ D1 invalid-effort start code: loud failed round (code+class quoted), zero retries, zero leaks')
}

// === D2. e2e loud SETTLEMENT failure: error + effort diagnostic ================
{
  const service = mockSubagents()
  const config = configOf({ roles: { default: { reasoningEffort: 'high' } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s2')), loopOf({ depth: 'quick' }), config)
  await waitFor(() => service.activations.length === 1, service)
  service.activations[0].settle({ output: [], stopReason: 'error', diagnostic: 'provider does not support reasoning effort high' })
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed')
  assert.match(settled.value.failed, /direct round stopped loudly/)
  assert.match(settled.value.failed, /invalid-effort/)
  assert.deepEqual(settled.value.fallbacks, [], 'a settlement-classified terminal failure never retries')
  assert.equal(service.startCalls, 1)
  assert.ok(service.activations[0].disposed, 'the settled activation was disposed in the finally')
  await handle.dispose()
  console.log('✓ D2 error settlement with an effort-rejection diagnostic: terminal, no retry, disposed')
}

// === D3. e2e availability-by-CODE start failure → one session-model retry =====
{
  const service = mockSubagents()
  service.throwOnCall = 1
  service.throwCode = 'RATE_LIMIT'
  service.throwMessage = 'provider throttled the route'
  const config = configOf({ roles: { default: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s3')), loopOf({ depth: 'quick' }), config)
  await waitFor(() => service.specs.length === 1, service)
  const retrySpec = service.specs[0]
  assert.equal('agentOptions' in retrySpec, false, 'the retry drops every override — session model inheritance')
  complete(service, 0, REPORT)
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed')
  assert.deepEqual(settled.value.report, REPORT)
  assert.equal(settled.value.fallbacks.length, 1)
  assert.equal(settled.value.fallbacks[0].trigger, 'availability-error')
  assert.match(settled.value.fallbacks[0].reason, /throttled/)
  assert.deepEqual(settled.value.agents.default.fallbackChain[0].from, { provider: 'p1', model: 'm1', reasoningEffort: 'high' })
  await handle.dispose()
  console.log('✓ D3 RATE_LIMIT start code + override: exactly one override-free retry, audit shape intact')
}

// === D4. e2e null-result settlement (max-tokens) → retry trigger 'null-result' =
{
  const service = mockSubagents()
  const config = configOf({ roles: { default: { provider: 'p1', model: 'm1' } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s4')), loopOf({ depth: 'quick' }), config)
  await waitFor(() => service.activations.length === 1, service)
  service.activations[0].settle({ output: [], stopReason: 'max-tokens', diagnostic: 'ceiling hit mid-answer' })
  await waitFor(() => service.startCalls === 2, service)
  assert.equal('agentOptions' in service.specs[1], false, 'null-result retry also drops the override')
  complete(service, 1, REPORT)
  const settled = await withDeadline(handle.result)
  const fb = settled.value.fallbacks[0]
  assert.equal(fb.trigger, 'null-result', 'a max-tokens settlement is the null-result class, NOT availability-error')
  assert.match(fb.reason, /max-tokens/, 'the reason quotes the stopReason')
  assert.match(fb.reason, /ceiling hit/, 'and the diagnostic first line')
  await handle.dispose()
  console.log('✓ D4 max-tokens settlement + override: null-result retry with stopReason+diagnostic in the audit reason')
}

// === D5. e2e external signal abort (no cancel()): failed round, no retry ======
{
  const service = mockSubagents()
  const ac = new AbortController()
  const config = configOf({ roles: { default: { provider: 'p1', model: 'm1' } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s5')), loopOf({ depth: 'quick' }), config, ac.signal)
  await waitFor(() => service.activations.length === 1, service)
  ac.abort()
  const settled = await withDeadline(handle.result)
  assert.equal((await service.activations[0].result).stopReason, 'aborted', 'the in-flight child settles through the round signal')
  assert.equal(settled.stopReason, 'completed', 'without cancel() the run itself completes with a failed round value')
  assert.equal(settled.value.failed, 'task agent 失败，本轮无结果')
  assert.deepEqual(settled.value.fallbacks, [], 'an aborted settlement is cancellation — never a model fallback')
  assert.equal(service.startCalls, 1, 'no retry after an abort')
  assert.ok(service.activations[0].disposed)
  await handle.dispose()
  console.log('✓ D5 external abort without cancel(): aborted settlement → failed round, fallback suppressed')
}

// === D6. e2e activation.result REJECTION: run error + honest chip + dispose ===
{
  const service = mockSubagents()
  const session = recordingSession('s6')
  const handle = await startDirectRound(ctxOf(service), parentOf(session), loopOf({ depth: 'quick' }), configOf())
  await waitFor(() => service.activations.length === 1, service)
  service.activations[0].fail(new Error('capture failed'))
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'error', 'a result rejection is an infrastructure failure of the run')
  assert.equal(settled.error, 'capture failed')
  assert.ok(service.activations[0].disposed, 'the finally disposed the activation whose await threw')
  const types = session.events.map((e) => e.type)
  assert.deepEqual(types, ['tool-workflow/run-start', 'tool-workflow/agent-start', 'tool-workflow/agent-end', 'tool-workflow/run-end'])
  const agentEnd = session.events[2].data
  assert.equal(agentEnd.outcome, 'failed', 'the chip records the terminal outcome even when the await threw')
  assert.equal(session.events[3].data.stopReason, 'error')
  await handle.dispose()
  console.log('✓ D6 result rejection: stopReason error, chip outcome failed, activation disposed in finally')
}

// === D7. e2e round-level timeout: pointed failed value, child aborted =========
{
  const service = mockSubagents()
  const session = recordingSession('s7')
  const handle = await startDirectRound(
    ctxOf(service), parentOf(session), loopOf({ depth: 'quick' }),
    configOf({ roles: { default: { provider: 'p1', model: 'm1' } }, roundTimeoutMs: 30 }),
  )
  await waitFor(() => service.activations.length === 1, service)
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed')
  assert.match(settled.value.failed, /timed out after 30 ms/)
  assert.match(settled.value.failed, /roundTimeoutMs/, 'the failed value names the knob')
  assert.equal((await service.activations[0].result).stopReason, 'aborted', 'the timer aborted the round signal → child settles aborted')
  assert.ok(service.activations[0].disposed)
  assert.deepEqual(settled.value.fallbacks, [], 'a timeout is not a model fallback')
  assert.equal(service.startCalls, 1, 'no children start after the timeout')
  assert.equal(session.events.at(-1).data.stopReason, 'completed')
  await handle.dispose()
  console.log('✓ D7 roundTimeoutMs=30: hung child aborted, pointed failed round naming the knob, no retry')
}

// === D8. e2e maxDepth pass-through + depthLimit capability gap =================
{
  const service = mockSubagents()
  const config = configOf({ roles: { default: { maxDepth: 2 } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s8')), loopOf({ depth: 'quick' }), config)
  await waitFor(() => service.specs.length === 1, service)
  assert.equal(service.specs[0].maxDepth, 2, 'maxDepth reaches startActivation verbatim — the direct-only depth cap')
  complete(service, 0, { ...REPORT, done: false })
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed')
  await handle.dispose()

  // corrupt maxDepth values are dropped, not forwarded
  const service2 = mockSubagents({ spawn: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: false } })
  const handle2 = await startDirectRound(ctxOf(service2), parentOf(recordingSession('s8b')), loopOf({ depth: 'quick' }), configOf({ roles: { default: { maxDepth: 0 } } }))
  await waitFor(() => service2.specs.length === 1, service2)
  assert.equal('maxDepth' in service2.specs[0], false, 'maxDepth 0 degrades to "no cap" (dropped, not forwarded)')
  complete(service2, 0, { ...REPORT, done: true })
  await withDeadline(handle2.result)
  await handle2.dispose()

  // a real maxDepth on a depthLimit-less backend → loud preflight failure
  const noDepth = mockSubagents({ spawn: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: false } })
  await assert.rejects(
    () => startDirectRound(ctxOf(noDepth), parentOf(recordingSession('s8c')), loopOf({ depth: 'quick' }), configOf({ roles: { default: { maxDepth: 2 } } })),
    (err) => /lacks the depthLimit capability/.test(err.message),
  )
  assert.equal(noDepth.activations.length, 0, 'preflight fails before any child starts')
  console.log('✓ D8 maxDepth: verbatim pass-through, corrupt values dropped, missing depthLimit capability fails loudly preflight')
}

// === D9. progress panel event shapes (happy round) ============================
{
  const service = mockSubagents()
  const session = recordingSession('s9')
  const handle = await startDirectRound(ctxOf(service), parentOf(session), loopOf({ depth: 'quick' }), configOf())
  await waitFor(() => service.activations.length === 1, service)
  complete(service, 0, { ...REPORT, done: true })
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed')
  const [runStart, agentStart, agentEnd, runEnd] = session.events
  assert.equal(runStart.type, 'tool-workflow/run-start')
  assert.equal(runStart.data.name, 'cybernetics-round')
  const runId = runStart.data.runId
  assert.ok(runId.startsWith('direct-cyb-v34test-1-'), 'run id is the synthetic direct-<goal>-<round> shape')
  assert.deepEqual(agentStart.data, { runId, seq: 1, label: 'task:default', phase: 'task', childId: 'child-1' })
  assert.deepEqual(agentEnd.data, { runId, seq: 1, outcome: 'completed' })
  assert.deepEqual(runEnd.data, { runId, stopReason: 'completed' })
  await handle.dispose()
  console.log('✓ D9 progress events: run-start/agent-start/agent-end/run-end field-for-field with the workflow recorder shapes')
}

// === E1. index.ts wiring: directRoundTimeoutMs end-to-end through the tool =====
{
  const service = mockSubagents()
  const tools = []
  const parentAgent = { session: recordingSession('s10'), followup() {} }
  const root = await mkdtemp(join(tmpdir(), 'cyb-v34-'))
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? { start() { throw new Error('no workflow on the direct path') } } : undefined) },
    reflect: { get: (name) => (name === 'subagents' ? service : undefined) },
  }
  apply(ctx, { directRoundTimeoutMs: 40 })
  const exec = { agent: parentAgent, signal: undefined }
  // withDeadline doubles as the event-loop keeper here: the round's internal
  // timeout timer is unref'd (a timer must never hold a host process), so an
  // un-guarded await would let this test's loop drain before the 40 ms fire.
  const out = await withDeadline(tools[0].execute({ action: 'round', title: 'v34 超时', brief: '委托书', executor: 'direct' }, exec))
  assert.equal(out.decision.action, 'pause')
  assert.equal(out.decision.reason, 'failed')
  assert.match(out.decision.note, /timed out after 40 ms/, 'the settings value reached the executor and folded a pointed pause note')
  assert.match(out.decision.note, /roundTimeoutMs/)
  assert.equal(service.startCalls, 1, 'exactly one attempt before the timeout')
  console.log('✓ E1 directRoundTimeoutMs (settings → controllerConfig → executor) folds a pointed failed round through the tool path')
}

// === E2. crash guard: stale 'running' snapshot rows restore as paused =========
{
  const sessionId = 'v34-restore-sess'
  const root = await mkdtemp(join(tmpdir(), 'cyb-v34r-'))
  await mkdir(join(root, '.cybernetics'), { recursive: true })
  const staleRunning = {
    goalId: 'cyb-stale', title: '中断轮', objective: '目标O', round: 2, doneSummary: '', subgoal: 'S', role: 'default',
    status: 'running', executor: 'direct',
    agents: [{ id: 'child-9', role: 'task', label: 'task:default', startedAt: 123 }],
  }
  const normalPaused = {
    goalId: 'cyb-paused', title: '正常暂停', objective: '目标P', round: 1, doneSummary: '', subgoal: 'S', role: 'default',
    status: 'paused', paused: { reason: 'human-input', note: '等用户输入' },
  }
  await writeFile(
    join(root, '.cybernetics', `board-${sessionId}.json`),
    JSON.stringify({ version: BOARD_FILE_VERSION, sessionId, savedAt: Date.now(), goals: [staleRunning, normalPaused] }),
  )
  const tools = []
  const parentAgent = { session: { id: sessionId }, followup() {} }
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: () => undefined },
  }
  apply(ctx, {})
  const exec = { agent: parentAgent, signal: undefined }
  const list = await tools[0].execute({ action: 'list' }, exec)
  const stale = list.board.find((g) => g.goalId === 'cyb-stale')
  assert.ok(stale, 'the stale goal was restored')
  assert.equal(stale.status, 'paused', 'a restored row still marked running is by construction an interrupted round → paused')
  assert.equal(stale.running, false)
  const kept = list.board.find((g) => g.goalId === 'cyb-paused')
  assert.equal(kept.status, 'paused')
  // the marked rows are durable: the re-saved snapshot carries the pointed note,
  // and the untouched paused row keeps its own pause record verbatim
  const saved = JSON.parse(await readFile(join(root, '.cybernetics', `board-${sessionId}.json`), 'utf8'))
  const savedStale = saved.goals.find((g) => g.goalId === 'cyb-stale')
  assert.equal(savedStale.status, 'paused')
  assert.equal(savedStale.paused.reason, 'interrupted', 'v0.36: a stale running row marks as interrupted (no journal → the note says so)')
  assert.match(savedStale.paused.note, /宿主重启|插件重载/, 'the note explains the restart interruption and names the reopen path')
  assert.match(savedStale.paused.note, /无 journal 可 salvage/, 'no journal was written (pre-v0.36 round) → the note is honest about salvage')
  assert.ok(Array.isArray(savedStale.agents) && savedStale.agents[0].id === 'child-9', 'goal-agent records survive the marking')
  const savedKept = saved.goals.find((g) => g.goalId === 'cyb-paused')
  assert.deepEqual(savedKept.paused, { reason: 'human-input', note: '等用户输入' }, 'non-running rows are untouched')
  // and the goal stays drivable: loadBoardFile output feeds a fresh round as before
  const loaded = await loadBoardFile(root, sessionId)
  assert.equal(loaded.find((g) => g.goalId === 'cyb-stale').status, 'paused')
  console.log('✓ E2 crash guard: stale running row → paused + restart note (durable in the snapshot), other rows untouched, goal still drivable')
}

// === D10. v0.35 retry-path TERMINAL throw → loud, never a swallowed null ======
{
  const service = mockSubagents()
  const config = configOf({ roles: { default: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s11')), loopOf({ depth: 'quick' }), config)
  // attempt 1: availability settlement (override in effect → one session-model retry)
  await waitFor(() => service.activations.length === 1, service)
  // arm the terminal throw BEFORE the retry begins (the mock checks throwOnCall
  // at startActivation entry — setting it after the call started is too late)
  Object.assign(service, { throwOnCall: 2, throwCode: 'UNSUPPORTED_SCHEMA', throwMessage: 'backend cannot serve the requested schema' })
  service.activations[0].settle({ output: [], stopReason: 'error', diagnostic: 'RATE_LIMIT hit on the override route' })
  // attempt 2 (the retry, session model): startActivation THROWS a terminal capability code
  await waitFor(() => service.startCalls === 2, service)
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed', 'a terminal retry failure is a failed ROUND value, not a run error')
  assert.match(settled.value.failed, /direct round stopped loudly/, 'the retry no longer swallows terminal classes into null')
  assert.match(settled.value.failed, /UNSUPPORTED_SCHEMA/, 'the deciding code is quoted')
  assert.match(settled.value.failed, /engine-capability/)
  assert.match(settled.value.failed, /session-inherited route/, 'the retry failed with the override dropped — the audit says so')
  assert.equal(settled.value.fallbacks.length, 1, 'the availability fallback that triggered the retry is still recorded')
  assert.equal(settled.value.fallbacks[0].trigger, 'availability-error')
  assert.equal(service.startCalls, 2, 'exactly one retry — a terminal class never retries again')
  assert.ok(service.activations[0].disposed)
  await handle.dispose()
  console.log('✓ D10 terminal throw ON the session-model retry: loud DirectRoundTerminalError with "(session-inherited route)", no second retry')
}

// === D11. v0.35 retry-path TERMINAL SETTLEMENT → loud =========================
{
  const service = mockSubagents()
  const config = configOf({ roles: { default: { provider: 'p1', model: 'm1' } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s12')), loopOf({ depth: 'quick' }), config)
  await waitFor(() => service.activations.length === 1, service)
  service.activations[0].settle({ output: [], stopReason: 'max-tokens', diagnostic: 'ceiling hit' })
  await waitFor(() => service.startCalls === 2, service)
  // the retry settles 'error' with a terminal engine-capability diagnostic
  service.activations[1].settle({ output: [], stopReason: 'error', diagnostic: 'provider does not support the "outputSchema" capability' })
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed')
  assert.match(settled.value.failed, /direct round stopped loudly/)
  assert.match(settled.value.failed, /engine-capability/)
  assert.match(settled.value.failed, /outputSchema/)
  assert.equal(settled.value.fallbacks.length, 1, 'the null-result fallback row is recorded before the loud stop')
  assert.equal(settled.value.fallbacks[0].trigger, 'null-result')
  assert.equal(service.startCalls, 2)
  assert.ok(service.activations[1].disposed, 'the retry activation was disposed in its finally')
  await handle.dispose()
  console.log('✓ D11 terminal settlement ON the retry (engine-capability diagnostic): loud failed round, no silent null')
}

// === D12. retry-path ordinary AVAILABILITY failure still degrades to null =====
{
  const service = mockSubagents()
  const config = configOf({ roles: { default: { provider: 'p1', model: 'm1' } } })
  const handle = await startDirectRound(ctxOf(service), parentOf(recordingSession('s13')), loopOf({ depth: 'quick' }), config)
  await waitFor(() => service.activations.length === 1, service)
  service.activations[0].settle({ output: [], stopReason: 'max-tokens', diagnostic: 'ceiling hit' })
  await waitFor(() => service.startCalls === 2, service)
  service.activations[1].fail(coded('RATE_LIMIT', 'session route throttled too'))
  const settled = await withDeadline(handle.result)
  assert.equal(settled.stopReason, 'completed')
  assert.equal(settled.value.failed, 'task agent 失败，本轮无结果', 'a non-terminal retry failure keeps the round.js null fidelity')
  assert.doesNotMatch(settled.value.failed, /stopped loudly/, 'availability on the retry is NOT upgraded — only terminal classes are')
  assert.equal(settled.value.fallbacks.length, 1)
  assert.equal(service.startCalls, 2)
  assert.ok(service.activations[1].disposed)
  await handle.dispose()
  console.log('✓ D12 availability failure on the retry still folds to null (round.js fidelity) — only terminal classes upgraded')
}

// === E3. v0.35 blocking-round re-entry guard: running map covers sync rounds ==
{
  const service = mockSubagents()
  const tools = []
  const parentAgent = { session: recordingSession('s14'), followup() {} }
  const root = await mkdtemp(join(tmpdir(), 'cyb-v34e3-'))
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? { start() { throw new Error('no workflow here') } } : undefined) },
    reflect: { get: (name) => (name === 'subagents' ? service : undefined) },
  }
  apply(ctx, {})
  const exec = { agent: parentAgent, signal: undefined }
  // 1. a blocking round in flight (default executor → direct substrate).
  // The pre-start chain does several sequential board-file writes before
  // startActivation, so the wait bound must be generous — waitFor exits
  // silently at its bound, and a small one flakes under load.
  const p1 = withDeadline(tools[0].execute({ action: 'round', title: '阻塞重入', brief: '委托书', depth: 'quick' }, exec), 5000)
  await waitFor(() => service.activations.length === 1, service, 5000)
  // 2. the board lists it as running, and the guard carries the goalId
  const listMid = await tools[0].execute({ action: 'list' }, exec)
  const rowMid = listMid.board.find((g) => g.title === '阻塞重入')
  assert.ok(rowMid, 'the in-flight goal is on the board')
  assert.equal(rowMid.running, true, 'the blocking round IS visible in the running map now')
  assert.equal(rowMid.executor, 'direct', 'the default executor surfaces as direct')
  // 3. a parallel round for the SAME goal gets the pointed re-entry error
  await assert.rejects(
    () => tools[0].execute({ action: 'round', goalId: rowMid.goalId }, exec),
    (err) => /already has a round in flight/.test(String(err?.message ?? err)),
    'the re-entry guard fires for a parallel blocking round on the same goal',
  )
  // 4. a DIFFERENT goal is untouched by the guard (fresh title → starts fine);
  //    cancel it right away to keep the fixture small
  const pOther = tools[0].execute({ action: 'start', title: '另一个目标不受影响', brief: 'b', depth: 'quick' }, exec)
  await waitFor(() => service.activations.length === 2, service, 5000)
  const startedOther = await pOther
  assert.ok(startedOther.started, 'another goal starts while goal A is blocked in flight')
  await tools[0].execute({ action: 'cancel', goalId: startedOther.goalId }, exec)
  // 5. settle goal A; the blocking call folds normally and the guard clears
  complete(service, 0, { ...REPORT, done: true })
  const out1 = await p1
  assert.equal(out1.decision.reason, 'met')
  const listAfter = await tools[0].execute({ action: 'list' }, exec)
  assert.equal(listAfter.board.find((g) => g.goalId === out1.goalId).running, false, 'the guard cleared after settlement')
  // 6. the same goal can start a NEW round — no stale re-entry error
  const record1 = JSON.parse(await readFile(out1.roundFile.path, 'utf8'))
  assert.equal(record1.executor, 'direct')
  const p2 = tools[0].execute({ action: 'round', goalId: out1.goalId, depth: 'quick' }, exec)
  await waitFor(() => service.startCalls >= 3, service, 5000)
  complete(service, 2, { ...REPORT, summary: '第二轮完成' })
  const out2 = await p2
  assert.equal(out2.round, 2, 'the follow-up round started normally after the guard cleared')
  console.log('✓ E3 blocking round re-entry guard: running map covers sync rounds, pointed parallel-round error, guard clears on settle')
}

console.log('\nv34 direct error classification: all assertions passed (code sets, chains, settlement matrix, truth tables, e2e loud/fallback/cancel/timeout/depth, retry-terminal-loud, tool wiring, crash guard, blocking re-entry guard)')
