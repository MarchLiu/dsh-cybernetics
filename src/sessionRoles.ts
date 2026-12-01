/**
 * Per-session preset-plan role override (v0.25.5, user ruling 2026-11-11):
 * the durable-free `/cybernetics use <id>` target. Unlike the settings-card
 * dropdown path (which writes the six global role fields through the settings
 * service), `use` resolves a plan (built-in PRESET_IDS id or `custom:<id>`,
 * or auto via the preset_recommend tool) into task/verify/triage
 * {provider, model, reasoningEffort} picks and stores them HERE — an
 * in-memory, per-session map. Zero settings.mutate calls anywhere on the use
 * path: the host's write-gate defect (docs/CHANGELOG.md v0.7.10, dsh-app-boot
 * dual-module instance → WeakMap miss) becomes irrelevant for `use`, and the
 * global configuration is never touched.
 *
 * Lifecycle: the map lives in module scope of the plugin entry — it is not
 * persisted anywhere and dies with the host process, i.e. exactly the
 * "session-only" semantics the ruling requires (a session restart falls back
 * to the global fields). `use off` (or the status line's instruction) clears
 * the override and the session falls back to the global fields immediately.
 *
 * Resolution rule consumed by the round-dispatch read point (src/index.ts,
 * where the flat taskAgentModel/… fields fold into `roles`): SESSION OVERRIDE
 * > GLOBAL FIELDS. Uncovered roles and uncovered fields fall through to the
 * global value / session-agent inheritance, so a session without `use`
 * behaves byte-for-byte as before.
 *
 * @module dsh-cybernetics/sessionRoles
 */

/** One role's override spec (same shape as RolesConfig rows). */
export interface SessionRoleSpec {
  provider?: string
  model?: string
  reasoningEffort?: string
}

/** What `use <id>` stores for one session. */
export interface SessionRolesOverride {
  preset: string
  label: string
  roles: Partial<Record<'task' | 'verify' | 'triage', SessionRoleSpec>>
  appliedAt: string
  /**
   * v0.38 pinned smart-selection flag: the session's own copy of the global
   * `smartAgentModelSelection` toggle at pin time (undefined = off). Later
   * global toggles never reach a pinned session.
   */
  smart?: boolean
  /**
   * v0.38 snapshot marker: true only for pins synthesized by
   * `snapshotGlobalRoles` (entry-time / last-resort global snapshots). `use`
   * pins never carry it. Legacy snapshot records predate the field and are
   * recognized by their label prefix instead.
   */
  snapshot?: boolean
}

/** Canonical session key: the session log id, falling back to the agent id. */
export function sessionRolesKeyOf(agent: unknown): string | undefined {
  const a = agent as { session?: { header?: { id?: unknown } }; id?: unknown } | undefined
  const id = a?.session?.header?.id
  if (typeof id === 'string' && id.length > 0) return id
  if (typeof a?.id === 'string' && a.id.length > 0) return a.id
  return undefined
}

const store = new Map<string, SessionRolesOverride>()
/** Sessions with a pending `use auto` handoff (the tool's second hop lands here). */
const autoPending = new Map<string, string>()

/** Record (or replace — repeated `use` switches) the override for one session. */
export function setSessionRolesOverride(key: string | undefined, override: SessionRolesOverride): void {
  if (key === undefined) return
  store.set(key, override)
}

/** Read the override; undefined = no override, the session follows global. */
export function getSessionRolesOverride(key: string | undefined): SessionRolesOverride | undefined {
  if (key === undefined) return undefined
  return store.get(key)
}

/** Clear the override; the session returns to the global fields. */
export function clearSessionRolesOverride(key: string | undefined): boolean {
  if (key === undefined) return false
  autoPending.delete(key)
  return store.delete(key)
}

/** Mark a session as waiting for the `use auto` recommendation (tool hop 2). */
export function setSessionAutoPending(key: string | undefined, preset = 'auto'): void {
  autoPending.set(key!, preset)
}

/** Whether this session's preset_recommend hop 2 must land as a session override. */
export function takeSessionAutoPending(key: string | undefined): boolean {
  if (key === undefined) return false
  const pending = autoPending.get(key)
  if (pending === undefined) return false
  autoPending.delete(key)
  return true
}

/** Non-consuming check (status rendering). */
export function peekSessionAutoPending(key: string | undefined): boolean {
  if (key === undefined) return false
  return autoPending.has(key)
}

/**
 * The pure merge the round-dispatch read point applies AFTER folding the
 * global fields: session override rows win per role, per field — a role the
 * override does not mention, and fields the row does not set, keep the global
 * (or inherited) value. Returns a NEW object; inputs are never mutated.
 */
export function mergeSessionRolesOverride(
  roles: Record<string, SessionRoleSpec | undefined>,
  override: SessionRolesOverride | undefined,
): Record<string, SessionRoleSpec | undefined> {
  if (override === undefined) return roles
  const merged: Record<string, SessionRoleSpec | undefined> = { ...roles }
  // The override's task role maps onto the canonical 'default' dispatch key.
  const pairs: Array<['default' | 'verify' | 'triage', SessionRoleSpec | undefined]> = [
    ['default', override.roles.task],
    ['verify', override.roles.verify],
    ['triage', override.roles.triage],
  ]
  for (const [key, spec] of pairs) {
    if (!spec) continue
    merged[key] = { ...merged[key], ...spec }
  }
  return merged
}

/** Render the override's picks as `task=a/b(effort), …` for receipts/status. */
export function formatSessionRolesOverride(override: SessionRolesOverride): string {
  return (['task', 'verify', 'triage'] as const)
    .map((roleKey) => {
      const spec = override.roles[roleKey]
      if (!spec) return `${roleKey}=（未指定，跟随全局）`
      const target = [spec.provider, spec.model].filter(Boolean).join('/') || '（未指定）'
      return spec.reasoningEffort ? `${roleKey}=${target}(${spec.reasoningEffort})` : `${roleKey}=${target}`
    })
    .join(' ')
}

// --- v0.28.0 session-plan projection -----------------------------------------
//
// Defect this closes: `/cybernetics use <id>` (v0.25.5) stored the override in
// the in-memory `store` Map above, which NOTHING outside the host process can
// see — so the client hint bar / pill kept resolving its plan label from the
// GLOBAL `presetPlan` config field, and the user's session-level switch was
// invisible (「横幅仍显示全局默认方案」). Mirroring src/sessionMode.ts: the
// apply/clear paths append one ignorable plugin record
// (`plugin:cybernetics/roles`, whole-value write) and this projection folds it
// into a session-projections face (`cyberneticsSessionPlan`) the browser half
// reads via `projections.faceOf(...)`. Display + replay only: the DISPATCH
// read point keeps using the in-memory store (already populated by the same
// command that appends the record), so this stays v0.25.5-compliant —
// session-scoped, zero settings writes.

/** Session log event type carrying the per-session plan override. */
export const ROLES_EVENT_TYPE = 'plugin:cybernetics/roles'

/** Projection registry key for the folded session-plan state. */
export const ROLES_PROJECTION_KEY = 'cyberneticsSessionPlan'

/** Evidence that a snapshot replaced an earlier non-snapshot (`use`) pin. */
export interface SessionPlanLossEvidence {
  preset: string
  label: string
  appliedAt?: string
}

/**
 * Folded projection state: the CURRENT override, or null = follow global.
 * `lostUsePin` is transition evidence retained across the whole-value writes:
 * when a global snapshot overwrite lands after a non-snapshot use pin, the
 * overwritten pin is remembered here so later rounds can say honestly that
 * the session fell back to global because the original use pin was lost.
 */
export interface SessionPlanState {
  override: SessionRolesOverride | null
  lostUsePin?: SessionPlanLossEvidence
}

/** Duck-typed Zod stand-in (see src/sessionMode.ts for the rationale). */
interface SchemaLike<T> {
  parse(value: unknown): T
}

const passThrough = <T>(): SchemaLike<T> => ({ parse: (value) => value as T })

export interface SessionPlanProjectionDefinitionLike {
  key: typeof ROLES_PROJECTION_KEY
  stateSchema: SchemaLike<SessionPlanState>
  init(header: unknown, inheritedEventCount: number): SessionPlanState
  apply(state: SessionPlanState, event: { type: string; data?: unknown }): SessionPlanState
  wire: {
    viewSchema: SchemaLike<SessionPlanState>
    view(state: SessionPlanState): SessionPlanState
  }
  stateVersion: number
}

/** True for a pin synthesized from the global configuration, never for `use`. */
export function isSnapshotOverride(override: SessionRolesOverride | null | undefined): boolean {
  if (override === null || override === undefined) return false
  return override.snapshot === true || override.label.startsWith('进入时全局快照')
}

/** Normalize one override payload (garbage heals to undefined). */
function normalizeOverride(candidate: unknown): SessionRolesOverride | undefined {
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') return undefined
  const c = candidate as Record<string, unknown>
  if (typeof c.preset !== 'string' || typeof c.label !== 'string') return undefined
  return {
    preset: c.preset,
    label: c.label,
    roles: (c.roles !== null && typeof c.roles === 'object' ? c.roles : {}) as SessionRolesOverride['roles'],
    appliedAt: typeof c.appliedAt === 'string' ? c.appliedAt : '',
    ...(c.smart === true ? { smart: true } : {}),
    ...(c.snapshot === true ? { snapshot: true } : {}),
  }
}

/** Normalize one record payload into a whole-value state write (garbage heals to null). */
function planStateOf(data: unknown): SessionPlanState {
  if (data === null || typeof data !== 'object') return { override: null }
  return { override: normalizeOverride((data as { override?: unknown }).override) ?? null }
}

/** Normalize the folded state itself (stateVersion 2 carries lostUsePin). */
function normalizePlanState(value: unknown): SessionPlanState {
  const base = planStateOf(value)
  if (value === null || typeof value !== 'object') return base
  const rawLoss = (value as { lostUsePin?: unknown }).lostUsePin
  if (rawLoss === null || rawLoss === undefined || typeof rawLoss !== 'object') return base
  const loss = rawLoss as Record<string, unknown>
  if (typeof loss.preset !== 'string' || typeof loss.label !== 'string') return base
  return {
    ...base,
    lostUsePin: {
      preset: loss.preset,
      label: loss.label,
      ...(typeof loss.appliedAt === 'string' ? { appliedAt: loss.appliedAt } : {}),
    },
  }
}

/** Compact evidence object for a use pin overwritten by a global snapshot. */
function lossEvidenceOf(override: SessionRolesOverride): SessionPlanLossEvidence {
  return {
    preset: override.preset,
    label: override.label,
    ...(override.appliedAt ? { appliedAt: override.appliedAt } : {}),
  }
}

/**
 * Fold one whole-value roles record. Besides the last-write-wins override,
 * preserve the transition evidence `use pin -> global snapshot`: that transition
 * is exactly the silent failure shape of the v0.38 incident (the in-memory use
 * pin vanished and a later fallback snapshot became the session's durable pin).
 * A fresh non-snapshot use pin or an explicit clear resets the evidence.
 */
function foldPlanRecord(state: SessionPlanState, data: unknown): SessionPlanState {
  const next = planStateOf(data)
  if (next.override !== null && !isSnapshotOverride(next.override)) {
    return { override: next.override }
  }
  if (next.override === null) return { override: null }
  // Snapshot write: preserve older loss evidence, or create it when the write
  // directly replaces a non-snapshot use pin in the replayed history.
  const lostUsePin = state.override !== null && !isSnapshotOverride(state.override)
    ? lossEvidenceOf(state.override)
    : state.lostUsePin
  return {
    override: next.override,
    ...(lostUsePin !== undefined ? { lostUsePin } : {}),
  }
}

/**
 * The projection definition for `ctx.sessionProjections.register()`. Every
 * `plugin:cybernetics/roles` event is a whole-value write ({ override: … |
 * null }); last write wins — append-only history, no delta merge. stateVersion
 * 2 adds the lost-use-pin transition evidence, forcing persisted-cache
 * invalidation and a clean replay of existing session logs.
 */
export function cyberneticsSessionPlanProjection(): SessionPlanProjectionDefinitionLike {
  return {
    key: ROLES_PROJECTION_KEY,
    stateSchema: passThrough<SessionPlanState>(),
    init: () => ({ override: null }),
    apply(state, event) {
      if (event?.type !== ROLES_EVENT_TYPE) return state
      // A fresh object per owned event: the host republishes only when the
      // view reference changes (same convention as sessionMode.ts).
      return foldPlanRecord(state, event.data)
    },
    wire: {
      viewSchema: passThrough<SessionPlanState>(),
      view: (state) => state,
    },
    stateVersion: 2,
  }
}

// --- v0.38 session plan pinning ----------------------------------------------
//
// Defect this closes: the override itself lived only in the in-memory `store`
// — a host reload/new module instance dropped it and the session silently fell
// back to the GLOBAL plan (the「claude-connect 无产出」symptom for a session
// that had run `use ihainan-swe`). Invariant now: the first round of a session
// pins a plan (the `use` pick, or a snapshot of the global defaults at entry),
// persisted as a `plugin:cybernetics/roles` record; the pinned rows win, while
// uncovered roles/fields deliberately keep the documented v0.25.5 fallthrough
// to the folded global configuration (see `pinnedRoles`). `use` remains the
// only way to change the pinned rows.

/** Read the replayed projection state (survives host reloads). */
export function projectedSessionPlan(ctx: unknown, session: unknown): SessionPlanState | undefined {
  const projections = (ctx as { sessionProjections?: { stateOf?(s: unknown, k: string): unknown } })?.sessionProjections
  if (session == null || typeof projections?.stateOf !== 'function') return undefined
  try {
    return normalizePlanState(projections.stateOf(session, ROLES_PROJECTION_KEY))
  } catch {
    return undefined
  }
}

/** Read the replayed projection override (survives host reloads). */
export function projectedSessionRolesOverride(ctx: unknown, session: unknown): SessionRolesOverride | undefined {
  return projectedSessionPlan(ctx, session)?.override ?? undefined
}

/**
 * Best-effort forensic scan of the session log for plan-pin loss evidence.
 *
 * The projection is the canonical replay face. This scan exists for the narrow
 * incident window in which that face is unavailable/stale (hot reload ordering,
 * a persisted pre-v0.38 cache, or a test double without a projection registry):
 * the events themselves still show whether a non-snapshot `use` pin was later
 * overwritten by a snapshot. It is read-only, defensive, and never substitutes
 * for the projection override itself. Hosts whose Session hides the legacy
 * synchronous snapshot API simply yield no evidence.
 */
export function inspectSessionPlanHistory(session: unknown): { current?: SessionRolesOverride | null; lostUsePin?: SessionPlanLossEvidence } {
  const snapshotEvents = (session as { snapshotEvents?: unknown } | null | undefined)?.snapshotEvents
  if (typeof snapshotEvents !== 'function') return {}
  let events: unknown
  try {
    events = (snapshotEvents as () => unknown).call(session)
  } catch {
    return {}
  }
  if (!Array.isArray(events)) return {}
  let current: SessionRolesOverride | null | undefined
  let lostUsePin: SessionPlanLossEvidence | undefined
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const e = event as { type?: unknown; data?: unknown }
    if (e.type !== ROLES_EVENT_TYPE) continue
    const next = planStateOf(e.data).override
    if (next !== null && !isSnapshotOverride(next)) {
      current = next
      lostUsePin = undefined
      continue
    }
    if (next === null) {
      current = null
      lostUsePin = undefined
      continue
    }
    if (current !== null && current !== undefined && !isSnapshotOverride(current)) {
      lostUsePin = lossEvidenceOf(current)
    }
    current = next
  }
  return {
    ...(current !== undefined ? { current } : {}),
    ...(lostUsePin !== undefined ? { lostUsePin } : {}),
  }
}

/** Build a pin from folded global rows (default/verify/triage keys). */
export function snapshotGlobalRoles(
  globalRoles: Record<string, SessionRoleSpec | undefined>,
  smart: boolean,
  preset: string,
): SessionRolesOverride {
  const pick = (spec: SessionRoleSpec | undefined): SessionRoleSpec | undefined => {
    if (!spec) return undefined
    const out: SessionRoleSpec = {}
    if (spec.provider) out.provider = spec.provider
    if (spec.model) out.model = spec.model
    if (spec.reasoningEffort) out.reasoningEffort = spec.reasoningEffort
    return Object.keys(out).length > 0 ? out : undefined
  }
  const roles: SessionRolesOverride['roles'] = {}
  const task = pick(globalRoles.default); if (task) roles.task = task
  const verify = pick(globalRoles.verify); if (verify) roles.verify = verify
  const triage = pick(globalRoles.triage); if (triage) roles.triage = triage
  return {
    preset: preset || 'global',
    label: `进入时全局快照${preset ? `（${preset}）` : ''}`,
    roles,
    appliedAt: new Date().toISOString(),
    ...(smart ? { smart: true } : {}),
    snapshot: true,
  }
}

/**
 * Pinned dispatch roles (v0.38 semantics, restoring the documented v0.25.5
 * rule): pin rows win over the folded global rows per role AND per field;
 * roles or fields the pin does not cover fall back to the global configuration,
 * and only a role/field absent there inherits the session agent. Rationale:
 * `/cybernetics use` is a partial-session override in the user's mental model
 * ("I only changed task; the other roles stay as they were"), not a wholesale
 * amnesia of the global card. Non-canonical rows (e.g. `frontend`) pass
 * through untouched.
 */
export function pinnedRoles(
  base: Record<string, SessionRoleSpec | undefined>,
  pin: SessionRolesOverride,
): Record<string, SessionRoleSpec | undefined> {
  const out: Record<string, SessionRoleSpec | undefined> = { ...base }
  const pairs: Array<['default' | 'verify' | 'triage', SessionRoleSpec | undefined]> = [
    ['default', pin.roles.task],
    ['verify', pin.roles.verify],
    ['triage', pin.roles.triage],
  ]
  for (const [key, spec] of pairs) {
    if (!spec) continue
    out[key] = { ...out[key], ...spec }
  }
  return out
}
