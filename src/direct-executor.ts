/**
 * Direct round executor (v0.33): the third execution substrate. Where the
 * ephemeral substrate runs `workflows/round.js` inside the workflow VM (whose
 * `agent()` option whitelist silently drops reasoningEffort/maxTokens/
 * agentPreset), the direct substrate orchestrates task→verify→triage itself
 * through `ctx.subagents.startActivation` (src/direct-probe.ts) — every
 * per-role override reaches the host natively, and a missing capability
 * fails LOUDLY at round start instead of degrading in silence.
 *
 * Control-flow fidelity: the orchestration mirrors round.js step for step —
 * same prompts and output schemas (src/round-prompts.ts, the canonical pure
 * data; test/v33-direct-executor.mjs pins byte-level sync), same call-level
 * model fallback semantics (availability-error / null-result, one retry on
 * the session model), same `fallbacks`/`agents`/`smartSelection` audit
 * shape, so `controller.foldRound` consumes the result unchanged.
 *
 * Direct-path observability gain: where the workflow runtime flattens every
 * child failure into a bare null, a direct activation settles with a real
 * `stopReason` + provider-authored `diagnostic`. The fallback trigger is
 * still recorded with the round.js vocabulary ('null-result' covers every
 * non-completed or unstructured settlement — the workflow-equivalent class),
 * but the audit reason quotes the diagnostic, so the round file says WHY.
 *
 * Honest limitations (docs/direct-executor-probe-and-design.md §2.5): no
 * workflow/phase or workflow/agent-start|end event stream (goal-agent
 * tracking records each child explicitly instead), no maxTotalAgents engine
 * gate (a round starts at most 3 serial children — structurally below the
 * gate), and the seam is a host-internal service method whose signature can
 * drift on upgrades (probeDirectCapabilities is the loud mitigation).
 * @module dsh-cybernetics/direct-executor
 */

import type { ControllerConfig, LoopState, RoleFallback, RoleSpec, RoundResult } from './controller.ts'
import type { TeamRunHandle } from './executor.ts'
import { probeDirectCapabilities, startDirectActivation, subagentsOf } from './direct-probe.ts'
import type { DirectActivation, DirectStartSpec } from './direct-probe.ts'
import {
  buildTaskPrompt, buildTriagePrompt, buildVerifyPrompt, deriveQuickVerdict, emptyTriage,
  taskReportOutputSchema, triageOutputSchema, verdictOutputSchema,
} from './round-prompts.ts'
import { noteDirectAgent } from './agents.ts'

/** The pointed, structured error for a direct round without the subagents seam. */
export function directExecutorUnavailableError(detail: string): Error {
  return new Error(
    `cybernetics: executor "direct" cannot start this round — ${detail}; ` +
    'this is a loud failure, NOT a silent fallback: fix the host integration, ' +
    'or drive this goal with executor "ephemeral" (workflow) / "persistent"',
  )
}

/**
 * Read the per-role override for the direct path. Same semantics as round.js
 * `specFor` (an effort WITHOUT provider/model is valid — the child keeps the
 * session model and only pins the effort level), extended with the fields
 * only the direct path can carry: maxTokens and agentPreset. `direct` roles
 * config entries are plain data; unknown extra keys are ignored here exactly
 * like the workflow path ignores them.
 */
function specFor(config: ControllerConfig, key: string): RoleSpec {
  const s = (config.roles ?? {})[key]
  if (s === undefined || s === null) return {}
  const spec: RoleSpec = {}
  if (s.provider) spec.provider = s.provider
  if (s.model) spec.model = s.model
  if (s.reasoningEffort) spec.reasoningEffort = s.reasoningEffort
  if (typeof s.maxTokens === 'number' && Number.isFinite(s.maxTokens) && s.maxTokens > 0) spec.maxTokens = s.maxTokens
  if (typeof s.agentPreset === 'string' && s.agentPreset.length > 0) spec.agentPreset = s.agentPreset
  // v0.34: absolute delegation-depth cap — a positive safe integer, or dropped
  // (a corrupt value degrades to "no cap" rather than poisoning the request).
  if (typeof s.maxDepth === 'number' && Number.isSafeInteger(s.maxDepth) && s.maxDepth > 0) spec.maxDepth = s.maxDepth
  return spec
}

/** A spec counts as an override when ANY pass-through field is set. */
function isOverridden(spec: RoleSpec): boolean {
  return !!(spec.provider || spec.model || spec.reasoningEffort || spec.maxTokens || spec.agentPreset || spec.maxDepth)
}

// --- direct failure classification (v0.34) -----------------------------------
// The workflow-path classifier is message-regex only because workflow-ptc
// flattens child failures into WorkflowError text/null. The direct path has
// richer signals and classifies in strict priority order:
//   1. structured codes on the thrown error chain (`error.code`, including
//      RemoteError `details.reason` and nested `cause`s);
//   2. the settled activation's structured `stopReason` (local activations
//      often carry no diagnostic at all — stopReason is the reliable channel);
//   3. provider/subagent error names are retained as evidence but never decide
//      availability by themselves;
//   4. message regexes, with the over-broad round.js effort regex tightened —
//      "mentions reasoningEffort" is not evidence that the provider rejected
//      the level.
//
// Semantic contract:
//   - engine-capability / invalid-effort are TERMINAL LOUD failures. The
//     direct executor must never drop a requested capability or effort and
//     retry as if the user had not asked for it;
//   - availability and null-result may use the legacy one-retry-on-session-
//     model semantics when (and only when) an override was in effect; a
//     v0.35 refinement: a TERMINAL class surfacing on that retry itself
//     (even the session-inherited route fails with engine-capability /
//     invalid-effort) is a loud DirectRoundTerminalError, not a silent null;
//   - cancelled and non-availability never justify a model fallback.
export type DirectFailureKind =
  | 'cancelled'
  | 'engine-capability'
  | 'invalid-effort'
  | 'availability'
  | 'null-result'
  | 'non-availability'

export interface DirectFailureClassification {
  kind: DirectFailureKind
  /** First-line human detail quoted into the round audit. */
  reason: string
  /** The structured code that decided the classification, when one existed. */
  code?: string
  /** The settled stopReason that decided the classification, when applicable. */
  stopReason?: string
  /** Error constructor names seen on the chain (diagnostic evidence only). */
  names?: string[]
}

/** Codes whose meaning is "the host/engine cannot supply the requested capability". */
export const ENGINE_CAPABILITY_CODES = new Set([
  'UNSUPPORTED_CAPABILITY',
  'NO_PROVIDER',
  'CONTINUATION_UNAVAILABLE',
  'PROVIDER_CHANGED',
  'UNAUTHORIZED',
  'INVALID_AGENT_NAME',
  'DUPLICATE_AGENT_NAME',
  'UNSUPPORTED_SCHEMA',
  'UNSUPPORTED_OPTION',
  'INVALID_ARGUMENT',
  'INVALID_PREPARED_CALL',
])

/** The one invalid-user-effort signal: never retried by dropping the effort. */
export const INVALID_EFFORT_CODES = new Set(['UNSUPPORTED_REASONING_EFFORT'])

/** Route/provider failures for which the legacy session-model retry is meaningful. */
export const AVAILABILITY_CODES = new Set([
  'AGENT_START', // workflow-era wrapper; harmless compatibility, never emitted by startActivation itself
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
  'MODEL_UNSUPPORTED',
  'DISCOVERY_FAILED',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'NO_CREDENTIAL_STORE',
  'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'QUOTA',
  'ACCOUNT_QUOTA',
  'RATE_LIMIT',
  'SERVER',
  'TRANSPORT',
  'TIMEOUT',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  'PI_AI_ERROR',
  // Adapter-side model metadata is broken: the exact override route is not
  // callable, while a different session route may be. This is NOT the user's
  // effort id being invalid, so it stays in the availability class.
  'INVALID_MODEL_REASONING',
  'INVALID_MODEL_INFO',
])

const INVALID_EFFORT_PATTERNS: RegExp[] = [
  /does not support (?:the )?(?:reasoning|thinking)[ -]?effort/i,
  /unsupported (?:reasoning|thinking)[ -]?effort/i,
  /(?:reasoning|thinking)[ -]?effort (?:is )?not supported/i,
  /invalid (?:reasoning |thinking )?effort/i,
  /unknown (?:reasoning |thinking )?effort/i,
]

const ENGINE_CAPABILITY_PATTERNS: RegExp[] = [
  /does not support the ["'`][\w-]+["'`] capability/i,
  /unsupported capability/i,
  /no subagent provider registered/i,
  /backend ["'`][\w-]+["'`] lacks the [\w-]+ capability/i,
]

// Message fallback vocabulary carried over from round.js, WITHOUT its broad
// reasoning-effort regex. That regex misclassified engine-side "unknown option"
// validation as provider availability and caused exactly the silent-spec-drop
// retry this rewrite exists to prevent.
const AVAILABILITY_PATTERNS: RegExp[] = [
  /could not start a child/i,
  /model not found|no such model|unknown model|invalid model|not subscribed|model .*not (?:available|enabled|found)/i,
  /rate.?limit|\b429\b|too many requests/i,
  /quota|insufficient|额度|余额|配额/i,
  /\b401\b|\b403\b|unauthorized|forbidden|invalid api key|authentication/i,
  /overloaded|service unavailable|temporarily unavailable|\b502\b|\b503\b|\b529\b/i,
  /ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket hang up|fetch failed|network/i,
]

function errorTextOf(err: unknown): string {
  try { return String((err as { stack?: unknown; message?: unknown } | null)?.stack ?? (err as { message?: unknown } | null)?.message ?? err) } catch { return '' }
}

function firstLine(text: string, fallback = 'unknown failure'): string {
  const line = text.split('\n').find((part) => part.trim().length > 0)?.trim()
  return (line ?? fallback).slice(0, 300)
}

interface ErrorChainFacts {
  codes: string[]
  names: string[]
  text: string
}

/**
 * Collect structured facts across an error chain. Cordis/Typert remoting can
 * wrap the business error in a RemoteError whose `details.reason` is the real
 * code; provider failures can also be nested in `cause` or AggregateError.
 * Walking both preserves the host-native signal instead of reducing it to text.
 */
function errorChainFacts(err: unknown): ErrorChainFacts {
  const codes: string[] = []
  const names: string[] = []
  const seen = new Set<unknown>()
  const pushCode = (value: unknown): void => {
    if (typeof value === 'string' && value.length > 0 && !codes.includes(value)) codes.push(value)
  }
  const visit = (value: unknown, depth: number): void => {
    if (value === undefined || value === null || typeof value !== 'object' || seen.has(value) || depth > 8) return
    seen.add(value)
    const row = value as {
      code?: unknown
      name?: unknown
      reason?: unknown
      details?: { reason?: unknown; code?: unknown }
      cause?: unknown
      errors?: unknown
    }
    pushCode(row.code)
    pushCode(row.reason)
    pushCode(row.details?.reason)
    pushCode(row.details?.code)
    if (typeof row.name === 'string' && row.name.length > 0 && !names.includes(row.name)) names.push(row.name)
    visit(row.cause, depth + 1)
    if (Array.isArray(row.errors)) for (const inner of row.errors) visit(inner, depth + 1)
  }
  visit(err, 0)
  return { codes, names, text: errorTextOf(err) }
}

function codeKind(code: string): DirectFailureKind | undefined {
  if (code === 'CANCELLED' || code === 'ABORTED') return 'cancelled'
  if (INVALID_EFFORT_CODES.has(code)) return 'invalid-effort'
  if (ENGINE_CAPABILITY_CODES.has(code)) return 'engine-capability'
  if (AVAILABILITY_CODES.has(code)) return 'availability'
  if (/^HTTP_(?:401|403|429|5\d\d)$/.test(code)) return 'availability'
  return undefined
}

/** True when the legacy one-retry-on-session-model semantics apply. */
export function directFallbackWorthwhile(kind: DirectFailureKind): boolean {
  return kind === 'availability' || kind === 'null-result'
}

/** True for classes that must fail loudly rather than drop requested options. */
export function directFailureIsTerminal(kind: DirectFailureKind): boolean {
  return kind === 'engine-capability' || kind === 'invalid-effort'
}

/**
 * Classify a THROWN startActivation failure. Structured codes win over text;
 * message regexes are only the last-resort compatibility layer.
 */
export function classifyDirectStartError(err: unknown): DirectFailureClassification {
  const facts = errorChainFacts(err)
  const reason = firstLine(facts.text)
  for (const code of facts.codes) {
    const kind = codeKind(code)
    if (kind !== undefined) return { kind, reason, code, names: facts.names }
  }
  if (INVALID_EFFORT_PATTERNS.some((re) => re.test(facts.text))) {
    return { kind: 'invalid-effort', reason, names: facts.names }
  }
  if (ENGINE_CAPABILITY_PATTERNS.some((re) => re.test(facts.text))) {
    return { kind: 'engine-capability', reason, names: facts.names }
  }
  if (AVAILABILITY_PATTERNS.some((re) => re.test(facts.text))) {
    return { kind: 'availability', reason, names: facts.names }
  }
  return { kind: 'non-availability', reason, names: facts.names }
}

/** Extract a known structured code accidentally embedded in provider diagnostic text. */
function knownCodeInText(text: string): { kind: DirectFailureKind; code: string } | undefined {
  const tokens = text.match(/\b[A-Z][A-Z0-9_]{3,}\b/g) ?? []
  for (const token of tokens) {
    const kind = codeKind(token)
    if (kind !== undefined) return { kind, code: token }
  }
  const http = text.match(/\bHTTP_(?:401|403|429|5\d\d)\b/)?.[0]
  if (http !== undefined) return { kind: 'availability', code: http }
  return undefined
}

/**
 * Classify a SETTLED activation that did not deliver its structured output.
 * stopReason is the primary structured signal: 'aborted' is cancellation and
 * 'max-tokens'/'refusal' are ordinary null-result settlements, never provider
 * availability. Only 'error' inspects the provider-authored diagnostic; output
 * text is deliberately never inspected because it is the child's own prose.
 */
export function classifyDirectSettlement(result: { stopReason: string; diagnostic?: string }): DirectFailureClassification {
  const stopReason = result.stopReason
  if (stopReason === 'aborted') {
    return { kind: 'cancelled', reason: result.diagnostic ?? 'cancelled through the request signal', stopReason }
  }
  if (stopReason === 'max-tokens' || stopReason === 'refusal' || stopReason === 'completed') {
    return {
      kind: 'null-result',
      reason: result.diagnostic ?? `settled ${stopReason} without the required structured output`,
      stopReason,
    }
  }
  if (stopReason !== 'error') {
    return { kind: 'null-result', reason: result.diagnostic ?? `unknown stopReason ${stopReason}`, stopReason }
  }
  const diagnostic = result.diagnostic ?? ''
  const reason = firstLine(diagnostic, 'child run failed without a provider diagnostic')
  const coded = knownCodeInText(diagnostic)
  if (coded !== undefined) return { kind: coded.kind, reason, code: coded.code, stopReason }
  if (INVALID_EFFORT_PATTERNS.some((re) => re.test(diagnostic))) {
    return { kind: 'invalid-effort', reason, stopReason }
  }
  if (ENGINE_CAPABILITY_PATTERNS.some((re) => re.test(diagnostic))) {
    return { kind: 'engine-capability', reason, stopReason }
  }
  if (AVAILABILITY_PATTERNS.some((re) => re.test(diagnostic))) {
    return { kind: 'availability', reason, stopReason }
  }
  return { kind: 'null-result', reason, stopReason }
}

/** Backward-compatible predicate retained for existing callers/tests. */
export function isDirectAvailabilityError(err: unknown): boolean {
  return classifyDirectStartError(err).kind === 'availability'
}

/** A terminal configuration/capability failure that must become a failed ROUND. */
export class DirectRoundTerminalError extends Error {
  readonly classification: DirectFailureClassification
  readonly roleKey: string
  constructor(roleKey: string, spec: RoleSpec, classification: DirectFailureClassification) {
    const specText = [spec.provider, spec.model, spec.reasoningEffort].filter(Boolean).join('/') || '(session-inherited route)'
    const code = classification.code !== undefined ? ` [${classification.code}]` : ''
    super(
      `cybernetics: direct round stopped loudly — role "${roleKey}" cannot be started as configured ` +
      `(${specText}, class ${classification.kind}${code}): ${classification.reason}. ` +
      'Refusing to discard the requested provider/model/reasoningEffort/maxTokens/agentPreset override silently; ' +
      'fix the role configuration or run this goal with executor "ephemeral"/"persistent".',
    )
    this.name = 'DirectRoundTerminalError'
    this.roleKey = roleKey
    this.classification = classification
  }
}

/** The audit label round.js logs for one spec (provider/model/reasoningEffort). */
function specLabel(spec: RoleSpec): string {
  return [spec.provider, spec.model, spec.reasoningEffort].filter(Boolean).join('/')
}

/** Per-role call interface the orchestration consumes. */
interface DirectRoleCall {
  roleKey: string
  label: string
  prompt: string
  outputSchema: Record<string, unknown>
}

type DirectAgentOutcome = 'completed' | 'failed' | 'cancelled'

/**
 * Session-log progress recorder for the direct substrate. The chat-side
 * workflow-run panel consumes ONLY durable `tool-workflow/*` session events
 * (dsh-client-ui-workflow-run's match/start/update functions read exactly
 * these fields and never query the workflow engine), so emitting the same
 * field-level shapes gives direct rounds the native progress UI with zero
 * client changes. The recorder deliberately does NOT emit `workflow/*`
 * service events: those would make the goal tracker believe a real engine
 * run existed. Append failures are observability-only and never fail a round.
 */
interface DirectProgressRecorder {
  agentStart(seq: number, label: string, phase: string, childId: string): void
  agentEnd(seq: number, outcome: DirectAgentOutcome): void
  finish(stopReason: 'completed' | 'error' | 'cancelled'): void
}

function createDirectProgressRecorder(session: unknown, runId: string): DirectProgressRecorder {
  const appendable = typeof (session as { append?: unknown } | null)?.append === 'function'
    ? session as { append: (type: string, data: Record<string, unknown>) => unknown }
    : undefined
  let started = false
  let finished = false
  const append = (type: string, data: Record<string, unknown>): void => {
    if (appendable === undefined) return
    try { appendable.append(type, data) } catch { /* progress rendering must never break orchestration */ }
  }
  // Field-for-field copies of dsh-tool-workflow's createWorkflowRecorder():
  // run-start {runId,name}; agent-start {runId,seq,label,phase?,childId};
  // agent-end {runId,seq,outcome}; run-end {runId,stopReason}.
  append('tool-workflow/run-start', { runId, name: 'cybernetics-round' })
  started = true
  return {
    agentStart(seq, label, phase, childId) {
      if (!started || finished) return
      append('tool-workflow/agent-start', { runId, seq, label, phase, childId })
    },
    agentEnd(seq, outcome) {
      if (!started) return
      // Deliberately accepted after finish(): cancellation can close the run
      // boundary while the in-flight child's terminal outcome is still being
      // captured, and the panel needs that outcome to avoid a stuck chip.
      append('tool-workflow/agent-end', { runId, seq, outcome })
    },
    finish(stopReason) {
      if (!started || finished) return
      finished = true
      append('tool-workflow/run-end', { runId, stopReason })
    },
  }
}

let directProgressCounter = 0

/** Collision-free display id for one direct round's synthetic progress run. */
function directProgressRunId(goalId: string, round: number): string {
  directProgressCounter += 1
  return `direct-${goalId.replace(/[^A-Za-z0-9._-]/g, '-')}-${round}-${Date.now().toString(36)}-${directProgressCounter}`
}

/**
 * Start one round on the direct substrate. Returns the same run-like handle
 * the workflow and persistent executors expose, so the async/blocking/cancel
 * paths in index.ts stay substrate-agnostic.
 *
 * Round-level cancellation: one AbortController per round, chained from the
 * caller signal. `cancel()` aborts it (every in-flight activation settles
 * 'aborted' — the host documents the request signal as the canonical
 * cancellation channel both before and after startup) and best-effort
 * disposes the activation currently being awaited. `dispose()` releases any
 * activation that leaked the awaited path; it is idempotent and never throws.
 * `config.roundTimeoutMs` (> 0) additionally arms a wall-clock timer that
 * aborts the round signal on expiry and folds the round to a pointed failed
 * value naming the knob — the direct substrate's answer to a hung activation.
 */
export async function startDirectRound(
  ctx: any,
  parent: any,
  state: LoopState,
  config: ControllerConfig,
  signal?: AbortSignal,
): Promise<TeamRunHandle> {
  const round = state.round + 1
  const goalId = state.goalId ?? 'cyb'
  const input = {
    objective: state.objective ?? '',
    subgoal: state.subgoal,
    brief: state.brief,
    doneSummary: state.doneSummary,
  }
  const taskRoleKey = state.role ?? 'default'

  // --- preflight capability probe (fail loud BEFORE any child starts) -------
  // outputSchema is mandatory on every direct round (all three roles answer
  // structured); agentOptions is required exactly when at least one role
  // carries an override; agentPreset/depthLimit only when configured. The
  // probe result doubles as the loud-unavailable check for the seam itself.
  const subagents = subagentsOf(ctx)
  if (subagents === undefined || subagents === null || typeof subagents.startActivation !== 'function') {
    throw directExecutorUnavailableError('ctx.subagents.startActivation is not a function (service absent or sealed)')
  }
  const roleKeys = state.depth === 'quick' ? [taskRoleKey] : [taskRoleKey, 'verify', 'triage']
  const specs = new Map<string, RoleSpec>(roleKeys.map((key) => [key, specFor(config, key)]))
  const needsAgentOptions = [...specs.values()].some((spec) =>
    spec.provider !== undefined || spec.model !== undefined || spec.reasoningEffort !== undefined || spec.maxTokens !== undefined)
  const needsPreset = [...specs.values()].some((spec) => spec.agentPreset !== undefined)
  const needsDepth = [...specs.values()].some((spec) => spec.maxDepth !== undefined)
  try {
    probeDirectCapabilities(subagents, {
      outputSchema: verdictOutputSchema as Record<string, unknown>,
      ...(needsAgentOptions ? { agentOptions: { reasoningEffort: 'probe' } } : {}),
      ...(needsPreset ? { agentPreset: 'probe' } : {}),
      ...(needsDepth ? { maxDepth: 1 } : {}),
    })
  } catch (error) {
    throw directExecutorUnavailableError(error instanceof Error ? error.message : String(error))
  }

  const memberName = `direct-${goalId.replace(/^cyb-/, '')}`
  const session = (parent as { session?: unknown } | undefined)?.session ?? parent
  const progress = createDirectProgressRecorder(session, directProgressRunId(goalId, round))
  let progressSeq = 0

  // Round-level cancellation: the controller chained from the caller signal.
  const roundController = new AbortController()
  const roundSignal = roundController.signal
  if (signal !== undefined) {
    if (signal.aborted) roundController.abort()
    else signal.addEventListener('abort', () => roundController.abort(), { once: true })
  }

  let cancelled = false
  let resolveCancel: (() => void) | undefined
  const cancelGate = new Promise<void>((resolve) => { resolveCancel = resolve })

  // Round-level timeout (v0.34): an optional wall-clock cap on the WHOLE round
  // (the direct substrate has no engine-level watchdog — a hung activation
  // would otherwise await forever). On expiry the round's AbortController
  // fires: in-flight activations settle 'aborted' through the canonical
  // signal, no further children start, and the round folds to a pointed
  // `failed` value naming the knob (not a bare cancel). Default 0 = off.
  const roundTimeoutMs = typeof config.roundTimeoutMs === 'number' && Number.isFinite(config.roundTimeoutMs) && config.roundTimeoutMs > 0
    ? config.roundTimeoutMs
    : 0
  let timedOut = false
  let roundTimer: ReturnType<typeof setTimeout> | undefined
  if (roundTimeoutMs > 0) {
    roundTimer = setTimeout(() => {
      timedOut = true
      roundController.abort()
    }, roundTimeoutMs)
    // A timer must never keep the process alive by itself.
    roundTimer.unref?.()
  }

  // Every activation this round started — in-flight plus settled — so cancel
  // and dispose can never leak one. Entries are removed after a clean dispose.
  const activations = new Set<DirectActivation>()
  // The activation currently being awaited, for cancel()'s best-effort dispose.
  let inFlight: DirectActivation | undefined

  const audit: {
    fallbacks: RoleFallback[]
    agents: NonNullable<RoundResult['agents']>
  } = { fallbacks: [], agents: {} }

  const auditSpec = (roleKey: string, spec: RoleSpec): void => {
    audit.agents[roleKey] = {
      source: 'config',
      ...(spec.provider ? { provider: spec.provider } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.reasoningEffort ? { reasoningEffort: spec.reasoningEffort } : {}),
    }
  }

  const auditFallback = (roleKey: string, fb: RoleFallback): void => {
    const row = audit.agents[roleKey] ?? { source: 'config' as const }
    delete row.provider
    delete row.model
    delete row.reasoningEffort
    row.fallbackChain = [
      ...(row.fallbackChain ?? []),
      { from: { ...fb.from }, trigger: fb.trigger, reason: fb.reason },
    ]
    audit.agents[roleKey] = row
  }

  /**
   * One activation start+await+dispose cycle. Returns the structured value
   * when the run completed with a satisfied schema; null otherwise (the
   * workflow-equivalent class), with the settlement recorded for the caller's
   * fallback decision. Never throws for a settled failure — throws only when
   * startActivation itself rejects (the AGENT_START equivalent).
   */
  const runOnce = async (
    roleKey: string,
    call: DirectRoleCall,
    spec: RoleSpec,
  ): Promise<{ structured: unknown; settlement: { stopReason: string; diagnostic?: string } }> => {
    const startSpec: DirectStartSpec = {
      backend: 'spawn',
      label: call.label,
      prompt: call.prompt,
      parent,
      outputSchema: call.outputSchema,
      signal: roundSignal,
    }
    const agentOptions: NonNullable<DirectStartSpec['agentOptions']> = {}
    if (spec.provider !== undefined) agentOptions.provider = spec.provider
    if (spec.model !== undefined) agentOptions.model = spec.model
    if (spec.reasoningEffort !== undefined) agentOptions.reasoningEffort = spec.reasoningEffort
    if (spec.maxTokens !== undefined) agentOptions.maxTokens = spec.maxTokens
    if (Object.keys(agentOptions).length > 0) startSpec.agentOptions = agentOptions
    if (spec.agentPreset !== undefined) startSpec.agentPreset = spec.agentPreset
    if (spec.maxDepth !== undefined) startSpec.maxDepth = spec.maxDepth
    const activation = await startDirectActivation(ctx, startSpec)
    activations.add(activation)
    inFlight = activation
    progressSeq += 1
    const seq = progressSeq
    const phase = roleKey === taskRoleKey ? 'task' : roleKey
    const trackedChild = typeof activation.childId === 'string' && activation.childId.length > 0
      ? activation.childId
      : undefined
    // v0.14 goal-agent tracking, direct edition: direct children never pass
    // through the workflow engine, so the run-link seam cannot see them —
    // record each activation's child id explicitly with its role/label.
    if (trackedChild !== undefined) {
      noteDirectAgent(session, goalId, trackedChild, phase, call.label)
      progress.agentStart(seq, call.label, phase, trackedChild)
    }
    const writeOutcome = (outcome: DirectAgentOutcome): void => {
      if (trackedChild !== undefined) noteDirectAgent(session, goalId, trackedChild, phase, call.label, outcome)
      progress.agentEnd(seq, outcome)
    }
    try {
      const result = await activation.result
      // Same outcome vocabulary the workflow runtime emits: cancellation maps
      // to cancelled; every other non-completed/unstructured settlement is a
      // failed agent even though the ROUND may continue with a fallback.
      const outcome: DirectAgentOutcome = result.stopReason === 'aborted'
        ? 'cancelled'
        : result.stopReason === 'completed' && result.structured !== undefined
          ? 'completed'
          : 'failed'
      writeOutcome(outcome)
      return {
        structured: result.stopReason === 'completed' ? result.structured : undefined,
        settlement: { stopReason: result.stopReason, ...(result.diagnostic !== undefined ? { diagnostic: result.diagnostic } : {}) },
      }
    } catch (error) {
      // A result rejection is a capture/teardown failure, not model output:
      // record the terminal chip state honestly, then let the classifier at
      // the caller decide whether the throw is retryable.
      writeOutcome(roundSignal.aborted ? 'cancelled' : 'failed')
      throw error
    } finally {
      inFlight = undefined
      try { await activation.dispose() } catch { /* disposal is best-effort release */ }
      activations.delete(activation)
    }
  }

  /**
   * callRoleAgent's direct edition (round.js:134-160 faithful port): one
   * attempt on the configured override; on an availability throw or a
   * null-class settlement (non-completed stopReason, or completed without the
   * structured capture), ONE retry on the session model with every override
   * dropped — and only when an override was in effect. Non-availability
   * throws propagate; a failed retry degrades to null exactly like the
   * workflow path — EXCEPT a terminal class (v0.35): when even the
   * session-inherited route fails with engine-capability/invalid-effort
   * (thrown by startActivation, or settled 'error' with a terminal
   * diagnostic), the retry surfaces a loud DirectRoundTerminalError like the
   * main path instead of swallowing the engine failure into a bare null.
   * A round-level cancel suppresses the upgrade (the settlement was the
   * cancellation itself).
   */
  const callDirectRole = async (roleKey: string, call: DirectRoleCall): Promise<unknown> => {
    const spec = specs.get(roleKey) ?? {}
    const overridden = isOverridden(spec)
    auditSpec(roleKey, spec)
    const retryOnSessionModel = async (fb: RoleFallback): Promise<unknown> => {
      audit.fallbacks.push(fb)
      auditFallback(roleKey, fb)
      try {
        const retry = await runOnce(roleKey, call, {})
        if (retry.structured !== undefined && retry.structured !== null) return retry.structured
        if (!roundSignal.aborted) {
          const retrySettlement = classifyDirectSettlement(retry.settlement)
          if (directFailureIsTerminal(retrySettlement.kind)) {
            // The override was already dropped: the session-inherited route
            // itself cannot serve this role — retrying again is impossible and
            // a silent null would hide an engine failure.
            throw new DirectRoundTerminalError(roleKey, {}, retrySettlement)
          }
        }
        return null
      } catch (error) {
        if (error instanceof DirectRoundTerminalError) throw error
        if (!roundSignal.aborted) {
          const classification = classifyDirectStartError(error)
          if (directFailureIsTerminal(classification.kind)) {
            throw new DirectRoundTerminalError(roleKey, {}, classification)
          }
        }
        return null
      }
    }
    try {
      const first = await runOnce(roleKey, call, spec)
      if (first.structured !== undefined && first.structured !== null) return first.structured
      // v0.34 classification rewrite: stopReason/error codes decide before
      // text. Terminal classes never retry — retrying would mean dropping the
      // exact capability/effort the user configured and pretending that was
      // a successful fallback.
      const classification = classifyDirectSettlement(first.settlement)
      if (directFailureIsTerminal(classification.kind) && !roundSignal.aborted) {
        throw new DirectRoundTerminalError(roleKey, spec, classification)
      }
      // Null/availability settlement retry rule (round.js fidelity): only an
      // in-effect override justifies one session-model retry. A round-level
      // cancel never spawns it: the settlement was the cancellation itself,
      // and the retry child would start already-aborted anyway.
      if (overridden && !roundSignal.aborted && directFallbackWorthwhile(classification.kind)) {
        const detail = classification.reason
        const reason = classification.kind === 'availability'
          ? `子代理可用性失败（${first.settlement.stopReason}）：${String(detail).split('\n')[0].slice(0, 300)}`
          : `子代理未交付结构化产出（stopReason: ${first.settlement.stopReason}${first.settlement.diagnostic ? `，${first.settlement.diagnostic.split('\n')[0].slice(0, 200)}` : ''}），疑似覆盖模型不可调用`
        return await retryOnSessionModel({
          role: roleKey,
          from: { ...spec },
          trigger: classification.kind === 'availability' ? 'availability-error' : 'null-result',
          reason,
        })
      }
      return null
    } catch (error) {
      if (error instanceof DirectRoundTerminalError) throw error
      const classification = classifyDirectStartError(error)
      if (directFailureIsTerminal(classification.kind) && !roundSignal.aborted) {
        throw new DirectRoundTerminalError(roleKey, spec, classification)
      }
      if (overridden && !roundSignal.aborted && classification.kind === 'availability') {
        const fb: RoleFallback = { role: roleKey, from: { ...spec }, trigger: 'availability-error', reason: classification.reason }
        return await retryOnSessionModel(fb)
      }
      throw error
    }
  }

  const withAudits = (out: Record<string, unknown>): RoundResult => ({
    ...(config.smartSelection !== undefined ? { smartSelection: config.smartSelection } : {}),
    ...out,
    fallbacks: audit.fallbacks,
    agents: audit.agents,
  }) as RoundResult

  /** The pointed failed-round value a timed-out round folds to. */
  const timeoutFailedValue = (extra: Record<string, unknown> = {}): RoundResult => withAudits({
    round,
    failed: `direct round timed out after ${roundTimeoutMs} ms（roundTimeoutMs 轮级超时）：在跑子代理已通过轮信号中止，` +
      '后续子代理不再启动；需要更长轮时的 goal 请调大或移除该配置',
    ...extra,
  })

  const roundPromise = (async (): Promise<{ stopReason: string; value?: unknown; error?: unknown }> => {
    try {
      // --- task ------------------------------------------------------------
      const report = await callDirectRole(taskRoleKey, {
        roleKey: taskRoleKey,
        label: `task:${taskRoleKey}`,
        prompt: buildTaskPrompt(input),
        outputSchema: taskReportOutputSchema as Record<string, unknown>,
      })
      if (report === null || report === undefined) {
        if (timedOut) return { stopReason: 'completed', value: timeoutFailedValue() }
        return { stopReason: 'completed', value: withAudits({ round, failed: 'task agent 失败，本轮无结果' }) }
      }
      if (cancelled) return { stopReason: 'cancelled', error: 'interrupted by session agent' }

      // quick depth: one agent, verdict derived, empty triage (round.js:295-308).
      if (state.depth === 'quick') {
        return {
          stopReason: 'completed',
          value: withAudits({
            round,
            report,
            verdict: deriveQuickVerdict(report as { done?: unknown }),
            triage: emptyTriage(),
          }),
        }
      }

      // --- verify ----------------------------------------------------------
      const verdict = await callDirectRole('verify', {
        roleKey: 'verify',
        label: 'verify',
        prompt: buildVerifyPrompt(input, report),
        outputSchema: verdictOutputSchema as Record<string, unknown>,
      })
      if (verdict === null || verdict === undefined) {
        if (timedOut) return { stopReason: 'completed', value: timeoutFailedValue({ report }) }
        return { stopReason: 'completed', value: withAudits({ round, failed: 'verify agent 失败，本轮无结果', report }) }
      }
      if (cancelled) return { stopReason: 'cancelled', error: 'interrupted by session agent' }

      // --- triage ----------------------------------------------------------
      const triage = await callDirectRole('triage', {
        roleKey: 'triage',
        label: 'triage',
        prompt: buildTriagePrompt(input, report as { nextStepThoughts?: unknown }, verdict as { met?: unknown; gaps?: unknown }),
        outputSchema: triageOutputSchema as Record<string, unknown>,
      })
      return {
        stopReason: 'completed',
        value: withAudits({
          round,
          report,
          verdict,
          triage: triage ?? emptyTriage(),
        }),
      }
    } catch (error) {
      // Terminal configuration/capability failures are still a COMPLETED run
      // carrying a failed round value: foldRound then writes the pointed reason
      // plus the fallbacks/agents audit into .cybernetics/round-*.json instead
      // of reducing the failure to an opaque infrastructure error string.
      if (error instanceof DirectRoundTerminalError) {
        return { stopReason: 'completed', value: withAudits({ round, failed: error.message }) }
      }
      // A round that expired while an activation was rejecting/aborting folds
      // to the pointed timeout value, not to an opaque abort error text.
      if (timedOut) return { stopReason: 'completed', value: timeoutFailedValue() }
      return { stopReason: 'error', error: error instanceof Error ? error.message : String(error) }
    } finally {
      if (roundTimer !== undefined) clearTimeout(roundTimer)
    }
  })()

  // Exactly-once run-end boundary for the chat progress panel. Cancellation
  // finishes the synthetic run immediately; natural settlement uses the same
  // stopReason vocabulary the workflow recorder writes.
  void roundPromise.then((settled) => {
    progress.finish(settled.stopReason === 'cancelled' ? 'cancelled' : settled.stopReason === 'error' ? 'error' : 'completed')
  })

  const result = Promise.race([
    roundPromise,
    cancelGate.then(() => ({ stopReason: 'cancelled', error: 'interrupted by session agent' })),
  ])

  return {
    round,
    memberName,
    result,
    cancel(_reason?: string) {
      cancelled = true
      roundController.abort()
      // Do NOT close the progress run here: the in-flight activation's
      // cancelled outcome is written first, and roundPromise's settlement
      // closes the run-end boundary in workflow-recorder order.
      // Best-effort dispose of the awaited activation — the signal abort is
      // the canonical channel, disposal only hurries the release along.
      if (inFlight !== undefined) {
        const flying = inFlight
        void flying.dispose().catch(() => { /* best effort */ })
      }
      resolveCancel?.()
    },
    async dispose() {
      // Idempotent sweep: activations on the happy path dispose themselves in
      // the finally of runOnce; this catches only the leaked ones (a cancel
      // racing an in-flight await, or a throw between start and await).
      for (const activation of [...activations]) {
        try { await activation.dispose() } catch { /* best effort */ }
        activations.delete(activation)
      }
    },
  }
}
