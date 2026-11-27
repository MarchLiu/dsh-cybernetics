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

/** Folded projection state: the override, or null = follow global. */
export interface SessionPlanState {
  override: SessionRolesOverride | null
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

/** Normalize one record payload into a whole-value state write (garbage heals to null). */
function planStateOf(data: unknown): SessionPlanState {
  if (data === null || typeof data !== 'object') return { override: null }
  const candidate = (data as { override?: unknown }).override
  if (candidate === null || candidate === undefined) return { override: null }
  if (typeof candidate !== 'object') return { override: null }
  const c = candidate as Record<string, unknown>
  if (typeof c.preset !== 'string' || typeof c.label !== 'string') return { override: null }
  return {
    override: {
      preset: c.preset,
      label: c.label,
      roles: (c.roles !== null && typeof c.roles === 'object' ? c.roles : {}) as SessionRolesOverride['roles'],
      appliedAt: typeof c.appliedAt === 'string' ? c.appliedAt : '',
      ...(c.smart === true ? { smart: true } : {}),
    },
  }
}

/**
 * The projection definition for `ctx.sessionProjections.register()`. Every
 * `plugin:cybernetics/roles` event is a whole-value write ({ override: … |
 * null }); last write wins — append-only history, no delta merge.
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
      return planStateOf(event.data)
    },
    wire: {
      viewSchema: passThrough<SessionPlanState>(),
      view: (state) => state,
    },
    stateVersion: 1,
  }
}

// --- v0.38 session plan pinning ----------------------------------------------
//
// Defect this closes: the dispatch read point folded the session override OVER
// the live global fields (taskAgentModel/… + smartAgentModelSelection), and the
// override itself lived only in the in-memory `store` — so (a) any role/field
// the session plan did not cover tracked the global settings card, (b) a host
// reload/new module instance dropped the in-memory store and the session
// silently fell back to the GLOBAL plan (the「claude-connect 无产出」symptom
// for a session that had run `use ihainan-swe`). Invariant now: the first
// round of a session pins a plan (the `use` pick, or a snapshot of the global
// defaults at entry), persisted as a `plugin:cybernetics/roles` record; the
// dispatch reads ONLY the pinned plan; `use` is the only way to change it.

/** Read the replayed projection override (survives host reloads). */
export function projectedSessionRolesOverride(ctx: unknown, session: unknown): SessionRolesOverride | undefined {
  const projections = (ctx as { sessionProjections?: { stateOf?(s: unknown, k: string): unknown } })?.sessionProjections
  if (session == null || typeof projections?.stateOf !== 'function') return undefined
  try {
    const state = projections.stateOf(session, ROLES_PROJECTION_KEY)
    const folded = planStateOf(state)
    return folded.override ?? undefined
  } catch {
    return undefined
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
  }
}

/**
 * Pinned dispatch roles: the base roles table keeps non-canonical role rows
 * (e.g. `frontend`), but default/verify/triage come ONLY from the pin — an
 * uncovered row means inherit the session agent, never the global field.
 */
export function pinnedRoles(
  base: Record<string, SessionRoleSpec | undefined>,
  pin: SessionRolesOverride,
): Record<string, SessionRoleSpec | undefined> {
  const out: Record<string, SessionRoleSpec | undefined> = { ...base }
  delete out.default; delete out.verify; delete out.triage
  if (pin.roles.task) out.default = { ...pin.roles.task }
  if (pin.roles.verify) out.verify = { ...pin.roles.verify }
  if (pin.roles.triage) out.triage = { ...pin.roles.triage }
  return out
}
