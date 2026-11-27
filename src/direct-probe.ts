/**
 * Direct-executor probe seam (v0.32 step 1): the minimal host-side calling
 * code a future `direct` executor will use to start task/verify/triage
 * children through `ctx.subagents.startActivation` — bypassing the
 * workflow-ptc `agent()` option whitelist, so `reasoningEffort`,
 * `maxTokens`, `agentPreset` and `outputSchema` reach the host natively.
 *
 * This module is probe scope only: it is NOT wired into the round
 * orchestration. It exists so the offline probe test (test/v32-direct-probe.mjs)
 * can pin the exact call shape against the host contract
 * (@deepseek-ai/dsh-subagent types.d.ts):
 *
 *   startActivation({
 *     provider: 'spawn',           // backend registry name, NOT the LLM provider
 *     label, delivery: 'caller',   // caller delivery: result returns here, no parent notification
 *     signal,                      // canonical cancellation channel, pre- AND post-startup
 *     cwd, prompt: [{type:'text',text}], parent,
 *     outputSchema?,               // object-rooted JSON schema (enforced subset)
 *     agentOptions?,               // {provider?, model?, reasoningEffort?, maxTokens?}
 *     agentPreset?,                // independent preset id (needs capability)
 *     maxDepth?,                   // absolute delegation-depth cap (needs capability)
 *   }) → activation { childId, name, result: Promise<SubagentResult>, dispose() }
 *
 * SubagentResult = { output: ContentBlock[], structured?, diagnostic?, stopReason } —
 * `stopReason !== 'completed'` means output may be partial; `structured` is only
 * present when a requested outputSchema was satisfied (a schema request does NOT
 * guarantee presence — the child can fail or finish without a valid capture).
 *
 * Service access mirrors the soft-integration precedent in executor.ts
 * (`agentTeamsOf`): read through `ctx.reflect.get` first (inject-free,
 * returns undefined when absent), fall back to a guarded property read —
 * Cordis' context proxy THROWS on an un-injected service, and a probe must
 * degrade to a pointed structured error, never to a proxy exception.
 * @module dsh-cybernetics/direct-probe
 */

/** The subset of the host SubagentActivation shape the probe consumes. */
export interface DirectActivation {
  readonly childId: string
  readonly name?: string
  readonly messageId?: string
  readonly result: Promise<DirectResult>
  dispose(): Promise<void>
}

/** Mirrors the host SubagentResult (types.d.ts:243-269), structurally typed. */
export interface DirectResult {
  readonly output: readonly { type?: string; text?: string }[]
  readonly structured?: unknown
  readonly diagnostic?: string
  readonly stopReason: string
}

/** Everything one direct child start needs, executor-facing. */
export interface DirectStartSpec {
  /** Backend registry name ('spawn' fresh, 'fork' seeded); default 'spawn'. */
  backend?: string
  /** Display label persisted with the child (default derived from roleKey). */
  label?: string
  /** Model-facing unique child name (1-32 lower-case/digits/hyphen, not 'lead'). */
  name?: string
  /** Absolute child cwd; omission inherits the parent's current directory. */
  cwd?: string
  /** The child user message text (wrapped as one text ContentBlock). */
  prompt: string
  /** The spawning agent (exec.agent) — lineage, delegation depth, default cwd. */
  parent: unknown
  /** Canonical cancellation channel; aborting it cancels pre- and post-startup. */
  signal?: AbortSignal
  /** Object-rooted JSON schema within the enforced subset. */
  outputSchema?: Record<string, unknown>
  /** Host Agent option overrides, all optional and independently pass-through. */
  agentOptions?: {
    provider?: string
    model?: string
    reasoningEffort?: string
    maxTokens?: number
  }
  /** Independent preset id (tool whitelist/persona isolation). */
  agentPreset?: string
  /** Absolute delegation-depth cap for the child. */
  maxDepth?: number
}

/** Capabilities one backend must have for the options a spec carries. */
export interface DirectCapabilities {
  agentOptions: boolean
  agentPreset: boolean
  outputSchema: boolean
  depthLimit: boolean
}

/**
 * Read the subagents service without tripping Cordis' proxy guard — same
 * two-seam rule as `agentTeamsOf` (executor.ts): reflection first, guarded
 * property read as the compatibility fallback. `any` on purpose: the service
 * shape is the host's, the probe validates the two methods it needs.
 */
export function subagentsOf(ctx: unknown): any {
  try {
    const reflect = (ctx as { reflect?: { get?: (name: string) => unknown } } | undefined)?.reflect
    if (reflect !== undefined && reflect !== null && typeof reflect.get === 'function') {
      const reflected = reflect.get('subagents')
      if (reflected !== undefined) return reflected
    }
  } catch {
    // Un-audited reflection implementation: fall through to the property seam.
  }
  try {
    return (ctx as { subagents?: unknown } | undefined)?.subagents
  } catch {
    // Un-injected service: Cordis threw. Reported as unavailable by the caller.
    return undefined
  }
}

/** The pointed, structured error when the seam or a capability is absent. */
export function directUnavailableError(detail: string): Error {
  return new Error(
    `cybernetics: direct executor probe cannot start children — ${detail}; ` +
    'this is a loud probe failure, NOT a silent fallback: fix the host integration or use executor "ephemeral"',
  )
}

/**
 * Capability probe: the service must expose `startActivation` as a function
 * AND the selected backend must support every option the spec carries.
 * Failures are LOUD (a pointed Error) — the direct path must never silently
 * drop a caller-requested reasoningEffort/agentPreset the way the workflow
 * whitelist did. Returns the resolved provider entry for inspection.
 */
export function probeDirectCapabilities(
  subagents: unknown,
  spec: Pick<DirectStartSpec, 'backend' | 'outputSchema' | 'agentOptions' | 'agentPreset' | 'maxDepth'>,
): { providerName: string; capabilities: DirectCapabilities } {
  if (subagents === undefined || subagents === null || typeof (subagents as { startActivation?: unknown }).startActivation !== 'function') {
    throw directUnavailableError('ctx.subagents.startActivation is not a function (service absent or sealed)')
  }
  const providerName = spec.backend ?? 'spawn'
  const getProvider = (subagents as { getProvider?: (name: string) => unknown }).getProvider
  const entry = typeof getProvider === 'function' ? getProvider.call(subagents, providerName) : undefined
  if (entry === undefined || entry === null) {
    throw directUnavailableError(`no subagent backend registered under "${providerName}"`)
  }
  const capabilities = (entry as { capabilities?: Partial<DirectCapabilities> }).capabilities ?? {}
  const resolved: DirectCapabilities = {
    agentOptions: capabilities.agentOptions === true,
    agentPreset: capabilities.agentPreset === true,
    outputSchema: capabilities.outputSchema === true,
    depthLimit: capabilities.depthLimit === true,
  }
  if (spec.agentOptions !== undefined && !resolved.agentOptions) {
    throw directUnavailableError(`backend "${providerName}" lacks the agentOptions capability (provider/model/reasoningEffort/maxTokens would be dropped)`)
  }
  if (spec.agentPreset !== undefined && !resolved.agentPreset) {
    throw directUnavailableError(`backend "${providerName}" lacks the agentPreset capability`)
  }
  if (spec.outputSchema !== undefined && !resolved.outputSchema) {
    throw directUnavailableError(`backend "${providerName}" lacks the outputSchema capability`)
  }
  if (spec.maxDepth !== undefined && !resolved.depthLimit) {
    throw directUnavailableError(`backend "${providerName}" lacks the depthLimit capability`)
  }
  return { providerName, capabilities: resolved }
}

/**
 * Start one direct child activation. Every spec field is passed through
 * verbatim — the probe's whole point is that NOTHING is filtered by an
 * intermediate whitelist. `undefined` fields are omitted from the spec
 * object (host-side validators reject undefined-valued keys in some seams,
 * and an absent key is the canonical "no override" signal).
 */
export async function startDirectActivation(ctx: unknown, spec: DirectStartSpec): Promise<DirectActivation> {
  const subagents = subagentsOf(ctx)
  probeDirectCapabilities(subagents, spec)
  const request: Record<string, unknown> = {
    provider: spec.backend ?? 'spawn',
    label: spec.label ?? 'cybernetics direct child',
    delivery: 'caller',
    prompt: [{ type: 'text', text: spec.prompt }],
    parent: spec.parent,
    signal: spec.signal ?? new AbortController().signal,
  }
  if (spec.name !== undefined) request.name = spec.name
  if (spec.cwd !== undefined) request.cwd = spec.cwd
  if (spec.outputSchema !== undefined) request.outputSchema = spec.outputSchema
  if (spec.agentPreset !== undefined) request.agentPreset = spec.agentPreset
  if (spec.maxDepth !== undefined) request.maxDepth = spec.maxDepth
  if (spec.agentOptions !== undefined) {
    const options: Record<string, unknown> = {}
    if (spec.agentOptions.provider !== undefined) options.provider = spec.agentOptions.provider
    if (spec.agentOptions.model !== undefined) options.model = spec.agentOptions.model
    if (spec.agentOptions.reasoningEffort !== undefined) options.reasoningEffort = spec.agentOptions.reasoningEffort
    if (spec.agentOptions.maxTokens !== undefined) options.maxTokens = spec.agentOptions.maxTokens
    if (Object.keys(options).length > 0) request.agentOptions = options
  }
  const activation = await subagents.startActivation(request)
  return activation as DirectActivation
}
