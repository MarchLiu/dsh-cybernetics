/**
 * The cybernetics controller: the between-rounds state machine. The durable
 * goal lives in the SESSION (dsh-goal service), not in a file; each round is
 * one `ctx.workflowEngine.start()` run executing the round script. The
 * controller folds the structured result into the round audit log and decides
 * continue / pause / escalate. It never marks a goal complete on its own —
 * user confirmation is a separate act, and goal revisions are the calling
 * model's act (user calibrates through conversation).
 */

import { readFile, writeFile, mkdir, rm, readdir, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WorkflowEngine } from '@deepseek-ai/dsh-workflow'
import type { SmartSelectionAudit } from './modelSelection.ts'
import type { AgentModelAudit, AgentsModelAudit, GoalModelsMirror } from './schemas.ts'
export type { AgentModelAudit, AgentsModelAudit, GoalModelsMirror } from './schemas.ts'

/** Directory holding per-round audit logs, relative to the workspace root. */
export const STATE_DIR = '.cybernetics'

/**
 * One call-level model fallback within a round (v0.8): a role's configured
 * model override failed to be called (availability failure) and the role's
 * sub-agent was re-run on the session agent's model (no provider/model opts).
 */
export interface RoleFallback {
  /** Role whose override was bypassed ('default'/named task role, 'verify', 'triage'). */
  role: string
  /** The configured override that failed. */
  from: { provider?: string; model?: string }
  /**
   * Signal layer (workflow runtime agent() hook, @deepseek-ai/dsh-workflow-ptc):
   * 'availability-error' = the hook THREW a WorkflowError whose code/message
   * matches an availability failure (AGENT_START always; AGENT_RESULT or
   * uncoded errors on quota/rate-limit/auth/5xx/network/provider patterns);
   * 'null-result' = the hook returned null (the runtime flattens a child run
   * that ends stopReason ≠ 'completed' — e.g. a mid-run LLM call failure via
   * dsh-subagent agent/error — into null without the cause), retried only
   * because an override was in effect.
   */
  trigger: 'availability-error' | 'null-result'
  /** Human-readable reason (first line of the runtime error, or the null semantics). */
  reason: string
}

/** One executed round, as returned by the workflow run. */
export interface RoundResult {
  round: number
  report?: unknown
  verdict?: unknown
  triage?: unknown
  failed?: string
  /** Call-level model fallbacks that occurred in this round (v0.8 audit). */
  fallbacks?: RoleFallback[]
  /** Execution substrate used for this round (v0.6 audit; v0.33 adds 'direct'). */
  executor?: 'ephemeral' | 'persistent' | 'direct'
  /**
   * v0.16 smart-selection audit (only when `smartAgentModelSelection` was on
   * at launch): the round's task classification, input summary, catalog size
   * and the per-role model decision trail. The round script echoes it from
   * its workflow args verbatim — the decision is made at launch time (see
   * src/modelSelection.ts), the script only carries it into the record.
   */
  smartSelection?: SmartSelectionAudit
  /**
   * v0.21: per-role actually-effective LLM target for this round (task role
   * key / 'verify' / 'triage'), written by the round script (workflows/
   * round.js `agents`). When the script did not supply it (an old script or a
   * failed run) `foldRound` synthesizes it from `config.roles` + `fallbacks`
   * via `buildAgentAudit`, so the round record always carries the audit.
   */
  agents?: AgentsModelAudit
  /**
   * v0.36 durability audit: true when folding this round also removed the
   * launch-time round journal (`.cybernetics/round-<goalId>-<N>.journal.json`).
   * Absent on rounds that never had a journal (sync rounds, pre-v0.36 folds).
   */
  journalArchived?: boolean
  /**
   * v0.38 session-plan audit: the pinned plan this round actually launched
   * with. `lostUsePin` is present when the launch fell back to a global
   * snapshot after evidence of an earlier non-snapshot `use` pin — the round
   * record must name that degradation instead of silently looking intentional.
   */
  sessionPlan?: {
    preset: string
    label: string
    snapshot?: boolean
    lostUsePin?: { preset: string; label: string; appliedAt?: string }
  }
}

/** LLM target overrides for one sub-agent role; workflow `agent()` opts subset. */
export interface RoleSpec {
  provider?: string
  model?: string
  /**
   * v0.15: reasoning effort level id (e.g. 'high') passed through the workflow
   * agent() seam as `reasoningEffort`. Absent = model default (nothing sent).
   * Validity is model-dependent and cannot be checked here — the round script's
   * call-level fallback (v0.15 availability pattern) retries on the session
   * default when a provider rejects the level.
   */
  reasoningEffort?: string
  /**
   * v0.33 (direct executor only): output-token ceiling passed through
   * `startActivation`'s agentOptions. The workflow path cannot carry it (the
   * agent() whitelist drops it), so an ephemeral round silently ignores the
   * field — same as it always has for reasoningEffort before v0.15.
   */
  maxTokens?: number
  /**
   * v0.33 (direct executor only): independent agent-preset id (tool whitelist
   * / persona isolation) passed through `startActivation`. Requires the
   * backend's agentPreset capability; a missing capability fails the round
   * LOUDLY at preflight, never silently drops the preset.
   */
  agentPreset?: string
  /**
   * v0.34 (direct executor only): absolute delegation-depth cap for the child,
   * passed through `startActivation`'s `maxDepth` field. Requires the backend's
   * depthLimit capability; a missing capability fails the round LOUDLY at
   * preflight. The workflow path has no equivalent field.
   */
  maxDepth?: number
}

/**
 * Parse a flat agent-model field ("provider/model" or a bare "model" name)
 * into a workflow `agent()` override. Empty/whitespace/undefined → undefined,
 * which the caller must treat as「与 session agent 一致」(no override handed
 * to the round script — the workflow inherits the calling model).
 */
export function parseAgentModelSpec(value?: string): RoleSpec | undefined {
  const raw = (value ?? '').trim()
  if (!raw) return undefined
  const slash = raw.indexOf('/')
  if (slash > 0 && slash < raw.length - 1) {
    const provider = raw.slice(0, slash).trim()
    const model = raw.slice(slash + 1).trim()
    if (provider && model) return { provider, model }
  }
  return { model: raw }
}

/**
 * v0.15: sanitize a stored reasoning-effort id before it reaches the round
 * script. A non-string / blank / oversized / non-token value is DROPPED
 * (undefined = send nothing = the model's default effort applies) instead of
 * being forwarded — a corrupted stored id must degrade to the default, never
 * poison the request. Token shape: letters/digits/._- up to 64 chars (ids the
 * model catalogs emit all match; anything looser is treated as corrupt).
 */
export function sanitizeReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (!raw || raw.length > 64 || !/^[A-Za-z0-9._-]+$/.test(raw)) return undefined
  return raw
}

/** Per-role sub-agent configuration: 'default'/'verify'/'triage' plus named task roles. */
export interface RolesConfig {
  default?: RoleSpec
  verify?: RoleSpec
  triage?: RoleSpec
  [role: string]: RoleSpec | undefined
}

/** Controller configuration; deployment-varying values are caller-supplied, never hardcoded here. */
export interface ControllerConfig {
  /** Consecutive iterations allowed per subgoal before the loop pauses (default 3). */
  roundsPerSubgoal?: number
  /** Absolute path of the workflow round script (the bundled `workflows/round.js`). */
  roundScriptPath: string
  /** Per-role model/provider overrides handed to the round script. */
  roles?: RolesConfig
  /**
   * v0.34 (direct executor only): round-level wall-clock timeout in
   * milliseconds. When set (> 0), the round arms a timer at start; on expiry
   * the round's AbortController fires (in-flight activations settle
   * 'aborted') and the round folds to a pointed `failed` value naming the
   * knob. 0/undefined (the default) = no timeout — the pre-v0.34 behavior.
   */
  roundTimeoutMs?: number
  /**
   * v0.16: this round's smart-selection audit (present only when the
   * `smartAgentModelSelection` toggle was on and the selection ran). Passed
   * through to the round script as a workflow arg so the round record
   * (.cybernetics/round-*.json) carries WHY each role ran on its model —
   * the same observability pattern as `fallbacks`. Per-round: the caller
   * recomputes it at every launch, so a settings-panel toggle governs the
   * very next round.
   */
  smartSelection?: SmartSelectionAudit
  /**
   * v0.38 launch-time pinned session-plan audit. Copied into the round record
   * by foldRound; especially important when `lostUsePin` marks a fallback
   * from a lost `use` pin to the global snapshot.
   */
  sessionPlan?: RoundResult['sessionPlan']
}

/** What the controller decided after folding one round. */
export type ControllerDecision =
  | { action: 'continue'; subgoal: string; note: string }
  | { action: 'pause'; reason: 'met' | 'goal-questionable' | 'human-input' | 'round-cap' | 'failed' | 'no-goal'; note: string }

/** Reason a paused loop can resume: never `met` — completion needs user confirmation, not a resume. */
/**
 * Why a goal is parked. `met` (v0.29.0) is the "verify passed, waiting for the
 * user's confirmation" park: the status is `met`, and the note records what
 * the human must confirm, so a goal found later explains itself.
 */
export type ResumableReason = 'goal-questionable' | 'human-input' | 'round-cap' | 'failed' | 'no-goal' | 'met' | 'interrupted'

/** One child agent a goal's rounds spawned (v0.14 goal-agent tracking). */
export interface GoalAgentRecord {
  /** The child agent's session id (workflow childId / teammate member id). */
  id: string
  /** Role identifier: 'task' | 'verify' | 'triage' (round.js agent labels). */
  role: string
  /** The workflow agent() label the round script passed (display). */
  label: string
  /** Epoch ms of the first observed start for this child. */
  startedAt: number
  /** How the child settled (workflow/agent-end); absent while running. */
  outcome?: 'completed' | 'failed' | 'cancelled'
  /** Epoch ms of the settlement. */
  endedAt?: number
}

/** Progress of one goal's loop in the calling session; multi-goal: one per goalId. */
export interface LoopState {
  /** Registry id of this goal (dsh-goal id when adopted, else `cyb-*`). */
  goalId?: string
  /** Short human title for the goal board. */
  title?: string
  /** The goal's durable work order (falls back to dsh-goal objective when adopted). */
  objective?: string
  round: number
  doneSummary: string
  subgoal: string
  role: string
  /** Detailed per-round work order extracted by the calling model; passed to the task agent verbatim. */
  brief?: string
  /** Round depth: 'quick' = task agent only (lightweight analysis); 'full' = task→verify→triage (default). */
  depth?: 'quick' | 'full'
  /**
   * Execution substrate. v0.35: 'direct' (host-side startActivation
   * orchestration) is the DEFAULT — an unset field resolves to 'direct' at
   * every dispatch/audit/display point, so nothing needs to write the key for
   * the common case. 'ephemeral' (workflow subagents) remains available as the
   * explicit escape hatch; 'persistent' (Agent Teams teammate) is unchanged.
   */
  executor?: 'ephemeral' | 'persistent' | 'direct'
  /** Persistent teammate name, set on the first persistent round and reused afterwards. */
  memberName?: string
  /**
   * Lifecycle: running (a round in flight) / paused / met (verify passed, awaits
   * user) / cancelled / superseded (a revision created a successor goal; this
   * goal keeps its final state and is never driven again).
   */
  status?: 'running' | 'paused' | 'met' | 'cancelled' | 'superseded'
  paused?: { reason: ResumableReason; note: string }
  /**
   * Append-only goal lineage (v0.6, user 2026-11-02): a revision never edits the
   * objective in place — it creates a NEW goal, and the old one keeps its final
   * state. `parentGoalId` = the goal this one was revised from.
   */
  parentGoalId?: string
  /** Set on a superseded goal: the id of the successor that replaced it. */
  supersededBy?: string
  /**
   * v0.27 (docs/message-reference-design.md): message-level origin of this
   * goal — the historical session message(s) the revise that created it
   * derived from. Set only on goals born from a revision that carried a
   * canonical `dsh-session:<id>#seq=<from>[-<to>]` reference (explicit
   * `source` arg or the same convention embedded in `reason`); persisted on
   * the board snapshot, shown on the「目标」tab and in `list` so any goal can
   * be traced back to its citing message without reading the audit JSONL.
   */
  source?: GoalRevisionSource
  /**
   * In-place revision log kept for wire compatibility (pre-append-only shape).
   * v0.6 append-only model: a revision creates a successor goal instead, so new
   * revisions are recorded as `parentGoalId`/`supersededBy` plus the
   * `.cybernetics/revisions-<newGoalId>.jsonl` audit line, and this stays empty.
   */
  revisions?: Array<{ version: number; reason: string; at: number }>
  /**
   * Every child agent this goal's rounds spawned (v0.14 goal-agent tracking,
   * src/agents.ts): task/verify/triage workflow children plus a persistent
   * teammate. Aggregated across rounds, deduped by child id; the「目标」tab
   * renders it as the goal's 关联智能体 line with live run state.
   */
  agents?: GoalAgentRecord[]
  /**
   * v0.21 board mirror: the most recent round's per-role model audit (see
   * {@link RoundResult.agents}). Lightweight by design — only the LATEST
   * round is mirrored (full history lives in the round-*.json audit files);
   * restored from the board snapshot so cross-round auditing survives a host
   * restart, absent on goals that have not run a round since v0.21.
   */
  models?: GoalModelsMirror
}

/** One `revise` transition as written to `.cybernetics/revisions-<newGoalId>.jsonl`. */
export interface GoalRevisionRecord {
  /** Superseded goal id. */
  from: string
  /** Newly created successor goal id. */
  to: string
  /** Why the goal changed (required on the `revise` action). */
  reason: string
  /** Epoch milliseconds of the revision. */
  at: number
  /**
   * v0.7: how the old goal's in-flight round was handled, and why. Present on
   * every revision so the audit trail records the decision basis, not just the
   * outcome — see `decideAbort` for the decision tree.
   */
  abort?: { abort: boolean; mode: 'auto' | 'explicit'; basis: string }
  /**
   * v0.27 (docs/message-reference-design.md Phase 1): structured anchor of the
   * historical session message this revision was derived from, when the
   * `reason` embeds the canonical message-level reference
   * `dsh-session:<base64url-id>#seq=<from>[-<to>]`. Absent when the revise
   * cites no message. `sessionId` is the verbatim base64url token from the
   * canonical URI (decode with base64url to recover the raw session id);
   * seqs address the append-only raw event log, so they stay valid across
   * compaction, resume and fork.
   */
  source?: GoalRevisionSource
}

/** Message-level session reference extracted from a revise `reason` (v0.27). */
export interface GoalRevisionSource {
  /** Verbatim base64url token from `dsh-session:<token>#seq=…` (not decoded). */
  sessionId: string
  /** First referenced raw-log event seq (inclusive). */
  fromSeq: number
  /** Last referenced seq (inclusive); absent = the single message `fromSeq`. */
  toSeq?: number
  /** Epoch ms when the anchor was extracted and recorded. Optional because a
   * board-snapshot row restored without one keeps "time unknown" rather than a
   * fabricated stamp; the revise handler always stamps fresh anchors. */
  capturedAt?: number
}

/** Matches the canonical message-level reference inside free text (v0.27). */
const SESSION_REF_RE = /dsh-session:([A-Za-z0-9_-]+)#seq=(\d+)(?:-(\d+))?/

/**
 * Extract the first canonical message-level session reference from a revise
 * `reason` (docs/message-reference-design.md §4.2 Phase 0 convention promoted
 * to a structured audit field in Phase 1). Pure: no I/O, no validation of
 * whether the session or seq actually exists — capture-time validation is the
 * session-reference service's job, not the audit writer's. Returns `undefined`
 * when the text carries no reference. An inverted window (`to < from`) is a
 * caller typo, not a reference: the whole match is rejected rather than
 * silently degraded to one of its endpoints.
 */
export function extractRevisionSource(text: string): GoalRevisionSource | undefined {
  const match = SESSION_REF_RE.exec(text)
  if (!match) return undefined
  const fromSeq = Number(match[2])
  if (match[3] !== undefined && Number(match[3]) < fromSeq) return undefined
  const toSeq = match[3] !== undefined ? Number(match[3]) : undefined
  return { sessionId: match[1], fromSeq, ...(toSeq !== undefined ? { toSeq } : {}) }
}

/**
 * Validate a caller-supplied message-level source anchor (the explicit revise
 * `source` arg, or a `source` field restored from a board snapshot). Pure and
 * total: anything malformed returns `undefined` instead of throwing, so a
 * corrupt snapshot row degrades to "no origin" rather than breaking board
 * rehydration. `toSeq < fromSeq` is rejected — same caller-typo rule as
 * {@link extractRevisionSource}. `capturedAt` passes through when it is a
 * finite number (board-snapshot round-trip fidelity) and stays absent
 * otherwise — the revise handler stamps fresh time on new anchors.
 */
export function normalizeRevisionSource(raw: unknown): GoalRevisionSource | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const s = raw as Record<string, unknown>
  if (typeof s.sessionId !== 'string' || s.sessionId.length === 0) return undefined
  if (typeof s.fromSeq !== 'number' || !Number.isFinite(s.fromSeq) || s.fromSeq < 0) return undefined
  const capturedAt = typeof s.capturedAt === 'number' && Number.isFinite(s.capturedAt) ? s.capturedAt : undefined
  if (s.toSeq === undefined) return { sessionId: s.sessionId, fromSeq: s.fromSeq, ...(capturedAt !== undefined ? { capturedAt } : {}) }
  if (typeof s.toSeq !== 'number' || !Number.isFinite(s.toSeq) || s.toSeq < s.fromSeq) return undefined
  return { sessionId: s.sessionId, fromSeq: s.fromSeq, toSeq: s.toSeq, ...(capturedAt !== undefined ? { capturedAt } : {}) }
}

/**
 * Whether `revise` aborts the old goal's in-flight task agent round, and on
 * what grounds. Pure — the caller supplies the "is a round in flight" fact
 * from its own `running` map (no new orchestration mechanism; this reads the
 * state the controller already maintains).
 *
 * Decision tree (v0.7 all-goals mode; `abortPrevious` explicitly passed keeps
 * the v0.6 manual semantics):
 * 1. `abortPrevious` given explicitly → honor it verbatim (mode 'explicit').
 * 2. Old goal has NO round in flight → no abort, start the successor directly.
 * 3. Old round in flight AND the revision rewrites the goal itself (a new
 *    `objective`, or a different `depth`) → the old round is working toward a
 *    target that no longer exists — contradictory goals / write-domain
 *    conflict → abort it (the cancel path) so it cannot interleave writes.
 * 4. Old round in flight, correction only (new brief / title / role on the
 *    same objective) → the old work is still valuable and its result can be
 *    reused → let the round finish naturally, no abort.
 */
export interface AbortDecision {
  abort: boolean
  mode: 'auto' | 'explicit'
  basis: string
}

export function decideAbort(
  previous: LoopState,
  roundInFlight: boolean,
  args: { abortPrevious?: boolean; objective?: string; depth?: 'quick' | 'full' },
): AbortDecision {
  if (args.abortPrevious !== undefined) {
    return {
      abort: args.abortPrevious,
      mode: 'explicit',
      basis: args.abortPrevious
        ? '调用方显式要求中止旧轮（abortPrevious: true，复用 cancel 路径）'
        : '调用方显式要求保留旧轮（abortPrevious: false，跑完自然结束）',
    }
  }
  if (!roundInFlight) {
    return { abort: false, mode: 'auto', basis: '旧 task agent 无在跑轮（查 goal 板 running 状态），直接启动新 goal，无需中止' }
  }
  const retargets = args.objective !== undefined || (args.depth !== undefined && args.depth !== (previous.depth ?? 'full'))
  if (retargets) {
    return {
      abort: true,
      mode: 'auto',
      basis: '旧轮在跑且修订改写了目标本身（objective/depth 变化，目标矛盾/写域冲突）——自动中止旧轮，避免旧任务继续写入已被取代的方向',
    }
  }
  return {
    abort: false,
    mode: 'auto',
    basis: '旧轮在跑但任务目标未变（仅 brief/title/role 修正，旧工作仍可复用/可并行）——等待旧轮自然结束，结果由新 goal 继承',
  }
}

/** Input for the append-only goal creation path. */
export interface GoalSeed {
  goalId: string
  title?: string
  /** Overrides the inherited objective when present. */
  objective?: string
  /** Goal this one was revised from (lineage link). */
  parentGoalId?: string
  depth?: 'quick' | 'full'
  /**
   * Execution substrate override. Absent = the successor inherits the old
   * goal's value; when NEITHER side carries one the unset field resolves to
   * 'direct' at dispatch (the v0.35 default substrate) — createGoal does not
   * fabricate the key.
   */
  executor?: 'ephemeral' | 'persistent' | 'direct'
  role?: string
  subgoal?: string
}

/**
 * v0.21: synthesize the per-role effective-model audit from the round's
 * call-level fallback records plus the configured role overrides. Pure; used
 * by `foldRound` when the round script did not carry `agents` (old script,
 * failed run, persistent-teammate path). Rows reflect the EFFECTIVE call:
 * a configured override that ran untouched keeps its fields (`source:
 * 'config'`); a role that fell back ends on the session model (override
 * fields omitted, the bypassed spec preserved in `fallbackChain`); a role
 * with no override inherits the session model (fields omitted, no chain).
 * Script-supplied rows always win — this is the fallback synthesis only.
 */
export function buildAgentAudit(
  config: ControllerConfig,
  state: Pick<LoopState, 'role'>,
  fallbacks: RoleFallback[] | undefined,
): AgentsModelAudit {
  const keys = [state.role ?? 'default', 'verify', 'triage']
  const audit: AgentsModelAudit = {}
  for (const key of new Set(keys)) {
    const spec = config.roles?.[key]
    const chain = (fallbacks ?? []).filter((f) => f.role === key).map((f) => ({
      from: { ...f.from },
      trigger: f.trigger,
      reason: f.reason,
    }))
    const fellBack = chain.length > 0
    audit[key] = {
      source: 'config',
      ...(spec?.provider && !fellBack ? { provider: spec.provider } : {}),
      ...(spec?.model && !fellBack ? { model: spec.model } : {}),
      ...(spec?.reasoningEffort && !fellBack ? { reasoningEffort: spec.reasoningEffort } : {}),
      ...(fellBack ? { fallbackChain: chain } : {}),
    }
  }
  return audit
}

/** Normalize one script-supplied audit row (tolerant: corrupt rows are dropped). */
function sanitizeAuditRow(raw: unknown): AgentModelAudit | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  if (r.source !== 'config' && r.source !== 'observed') return undefined
  const row: AgentModelAudit = { source: r.source }
  for (const field of ['provider', 'model', 'reasoningEffort'] as const) {
    if (typeof r[field] === 'string' && (r[field] as string).length > 0) row[field] = r[field] as string
  }
  if (Array.isArray(r.fallbackChain)) {
    const chain = r.fallbackChain.filter((e) => e !== null && typeof e === 'object').map((e) => {
      const f = e as Record<string, unknown>
      const from = (f.from ?? {}) as Record<string, unknown>
      return {
        from: {
          ...(typeof from.provider === 'string' ? { provider: from.provider } : {}),
          ...(typeof from.model === 'string' ? { model: from.model } : {}),
          ...(typeof from.reasoningEffort === 'string' ? { reasoningEffort: from.reasoningEffort } : {}),
        },
        ...(f.trigger === 'availability-error' || f.trigger === 'null-result' ? { trigger: f.trigger } : {}),
        ...(typeof f.reason === 'string' ? { reason: f.reason } : {}),
      }
    })
    if (chain.length > 0) row.fallbackChain = chain as AgentModelAudit['fallbackChain']
  }
  return row
}

/**
 * Merge the round's model audit: script-supplied `agents` rows win per role
 * (sanitized); missing roles are synthesized from config + fallbacks so the
 * round record always carries a complete task/verify/triage audit. Pure.
 */
export function mergeAgentAudit(
  config: ControllerConfig,
  state: Pick<LoopState, 'role'>,
  result: Pick<RoundResult, 'agents' | 'fallbacks'>,
): AgentsModelAudit {
  const base = buildAgentAudit(config, state, result.fallbacks)
  for (const [key, raw] of Object.entries(result.agents ?? {})) {
    const row = sanitizeAuditRow(raw)
    if (row !== undefined) base[key] = row
  }
  return base
}

/**
 * Absolute path of one round's JSON record (`.cybernetics/round-<slug>-<round>.json`).
 * Exported so the tool result (sync round) and the actionable collect error can
 * point the session agent at the full record without duplicating the slug rule.
 */
export function roundLogPath(root: string, goalId: string | undefined, round: number): string {
  const slug = (goalId ?? 'goal').replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(root, STATE_DIR, `round-${slug}-${round}.json`)
}

/** Append one round's structured result to the per-workspace audit log. */
async function writeRoundLog(root: string, goalId: string | undefined, round: number, result: unknown): Promise<void> {
  await mkdir(join(root, STATE_DIR), { recursive: true })
  // Multi-goal: several goals share the workspace log dir, and each numbers
  // its rounds from 1 — without the goalId in the name, concurrent goals
  // overwrite each other's audit trail (found in the v0.3 live test).
  await writeFile(roundLogPath(root, goalId, round), JSON.stringify(result, null, 2))
}

// --- v0.36 round journal (durability slice 1) --------------------------------
// A BACKGROUND round's handle lives only in the plugin instance's memory map
// (src/index.ts `running`); a hot reload or host restart evaporates it and the
// settled result becomes unreachable — the pre-v0.36 silent-loss incident. The
// journal is the round's launch-time durable trace: written immediately after
// the handle is installed, removed when the round is folded into the official
// record. Reconciliation at board-rehydrate time uses it to mark the goal
// 'interrupted' (and point at the journal) instead of a forever-fake 'running'.

/** Launch-time durable trace of one in-flight background round. */
export interface RoundJournal {
  goalId: string
  round: number
  /** Epoch milliseconds when the background round was launched. */
  startedAt: number
  /** Execution substrate the round was launched on (unset resolves 'direct'). */
  executor: 'ephemeral' | 'persistent' | 'direct'
  subgoal: string
  /** Work order, truncated to the first 500 characters (audit, not a replay). */
  brief?: string
  /** Per-role launch configuration (provider/model/reasoningEffort only). */
  config?: { roles?: Record<string, { provider?: string; model?: string; reasoningEffort?: string } | undefined> }
  /** Owning session id, when known. */
  sessionId?: string
  /** Epoch milliseconds of the plugin module instance that launched the round. */
  instanceEpoch: number
  /**
   * v0.37 zombie-instance guard: collision-free token of the plugin module
   * instance that launched the round (matches `active-instance.json`'s
   * `instanceToken`). Purely forensic here — the guard verdict is computed
   * against the active-instance file, not the journal.
   */
  instanceToken?: string
}

// --- v0.37 active-instance registry (durability slice 3, zombie guard) ------
// A hot reload re-imports the plugin module inside the SAME host process: the
// old module instance's in-flight closures (round-settle continuations,
// decision-path folds) keep running as ZOMBIES while the new instance
// reconciles the interrupted rounds and restarts them. Without a fence the
// zombie then folds into the same files the new instance owns — it writes
// round-*.json records, deletes the salvage journal, overwrites the corrected
// board snapshot, and even launches a parallel round N+1 that races the new
// instance's restart. The registry below is the fence: exactly one module
// instance per workspace claims `.cybernetics/active-instance.json`
// (write-once-per-instance, newest-instance-wins; same-process reloads order by
// the process-local incarnation counter, cross-process/restart claims by epoch),
// and every durability write path checks the claim before touching the disk —
// positive evidence of a NEWER owner means "I am the zombie: degrade to
// read-only, write NOTHING".

/** On-disk claim record: which plugin instance currently owns the workspace's durability writes. */
export interface ActiveInstanceFile {
  version: number
  /** Collision-free per-module-instance identity token (randomUUID at module load). */
  instanceToken: string
  /** Display timestamp: epoch milliseconds when the owning module instance loaded. */
  epoch: number
  /**
   * Process-local module incarnation counter (v0.37 hardening). Meaningful
   * only while `pid` is the reader's own process: a hot reload re-imports the
   * module inside that process, and the strictly larger sequence is unambiguously
   * the newer instance even when both loads share one Date.now millisecond.
   */
  instanceSeq?: number
  /** Owning process id (a same-process reload SHARES the pid — inside one pid the sequence above is the ordering evidence). */
  pid: number
  /** Epoch milliseconds when this instance wrote its claim. */
  claimedAt: number
}

export const ACTIVE_INSTANCE_FILE_VERSION = 1

/** Absolute path of the workspace's active-instance claim file. */
export function activeInstancePath(root: string): string {
  return join(root, STATE_DIR, 'active-instance.json')
}

/**
 * Write this instance's claim on the workspace (temp file + rename, same
 * durability pattern as the board snapshot). Never throws — a read-only
 * workspace degrades the whole guard to fail-open, exactly like the journal
 * and snapshot writes degrade. Callers MUST invoke this at most once per
 * module instance per workspace (the write-once invariant in src/index.ts):
 * unconditional re-claims would let a zombie steal the claim back from the
 * live instance.
 */
export async function writeActiveInstance(root: string, claim: { instanceToken: string; epoch: number; instanceSeq?: number }): Promise<string | undefined> {
  const file = activeInstancePath(root)
  const payload: ActiveInstanceFile = {
    version: ACTIVE_INSTANCE_FILE_VERSION,
    instanceToken: claim.instanceToken,
    epoch: claim.epoch,
    ...(typeof claim.instanceSeq === 'number' && Number.isFinite(claim.instanceSeq) ? { instanceSeq: claim.instanceSeq } : {}),
    pid: process.pid,
    claimedAt: Date.now(),
  }
  const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await mkdir(join(root, STATE_DIR), { recursive: true })
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
    return file
  } catch {
    return undefined
  }
}

/**
 * Read the workspace's active-instance claim. Missing file, unreadable file,
 * invalid JSON, wrong version or a malformed payload all mean "no claim on
 * record" — the caller treats that as fail-open (never a zombie verdict on
 * absent evidence). Never throws.
 */
export async function readActiveInstance(root: string): Promise<ActiveInstanceFile | undefined> {
  let text: string
  try {
    text = await readFile(activeInstancePath(root), 'utf8')
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(text) as Partial<ActiveInstanceFile> | null
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (parsed.version !== ACTIVE_INSTANCE_FILE_VERSION) return undefined
    if (typeof parsed.instanceToken !== 'string' || parsed.instanceToken.length === 0) return undefined
    if (typeof parsed.epoch !== 'number' || !Number.isFinite(parsed.epoch)) return undefined
    return {
      version: ACTIVE_INSTANCE_FILE_VERSION,
      instanceToken: parsed.instanceToken,
      epoch: parsed.epoch,
      ...(typeof parsed.instanceSeq === 'number' && Number.isFinite(parsed.instanceSeq) ? { instanceSeq: parsed.instanceSeq } : {}),
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      claimedAt: typeof parsed.claimedAt === 'number' ? parsed.claimedAt : 0,
    }
  } catch {
    return undefined
  }
}

/** Absolute journal path of one round (`.cybernetics/round-<slug>-<N>.journal.json`). */
export function roundJournalPath(root: string, goalId: string | undefined, round: number): string {
  const slug = (goalId ?? 'goal').replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(root, STATE_DIR, `round-${slug}-${round}.journal.json`)
}

/**
 * Write the launch journal of one background round (temp file + rename, same
 * durability pattern as the board snapshot). Never throws — journal loss is
 * observability degradation, never a reason to fail the launch.
 */
export async function writeRoundJournal(root: string, journal: RoundJournal): Promise<string | undefined> {
  const file = roundJournalPath(root, journal.goalId, journal.round)
  const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await mkdir(join(root, STATE_DIR), { recursive: true })
    await writeFile(tmp, `${JSON.stringify(journal, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
    return file
  } catch {
    return undefined
  }
}

/**
 * Remove one round's journal after its official record landed. Returns true
 * when a journal file was actually removed — the caller records that on the
 * round JSON (`journalArchived`). Never throws.
 */
export async function removeRoundJournal(root: string, goalId: string | undefined, round: number): Promise<boolean> {
  const file = roundJournalPath(root, goalId, round)
  if (!existsSync(file)) return false
  try {
    await rm(file, { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Reconciliation scan (v0.36 durability slice 2): every journal file of one
 * goal whose round NEVER folded and that the goal has not already recovered
 * past — i.e. a round that was launched but never folded. Two kinds of
 * debris are excluded:
 *   - stale debris: a journal whose OWN round record exists (the fold landed,
 *     only the journal removal failed);
 *   - recovered-past debris: a journal whose round number does not exceed the
 *     goal's highest folded round record. After an interrupted goal restarts,
 *     the interrupted round number is retired (reconciliation bumps
 *     `loop.round`), so later rounds fold higher records — the orphaned
 *     journal then stays on disk purely as audit evidence and must NEVER
 *     re-report the goal as interrupted (otherwise every future collect
 *     would misread a healthy recovered goal as a lost round).
 * Never throws; an unreadable directory yields an empty list.
 */
export async function findInterruptedJournals(root: string, goalId: string): Promise<Array<{ round: number; journalPath: string; journal?: RoundJournal }>> {
  const slug = goalId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const prefix = `round-${slug}-`
  let names: string[]
  try {
    names = await readdir(join(root, STATE_DIR))
  } catch {
    return []
  }
  // Highest folded round of this goal in the same directory pass. Round
  // numbers are monotonic (v0.36 retirement), so a journal at or below this
  // mark can no longer represent the CURRENT in-flight round.
  let maxRecordRound = 0
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.json') || name.endsWith('.journal.json')) continue
    const n = Number(name.slice(prefix.length, -'.json'.length))
    if (Number.isFinite(n) && n > maxRecordRound) maxRecordRound = n
  }
  const out: Array<{ round: number; journalPath: string; journal?: RoundJournal }> = []
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.journal.json')) continue
    const round = Number(name.slice(prefix.length, -'.journal.json'.length))
    if (!Number.isFinite(round)) continue
    if (round <= maxRecordRound) continue // debris: folded (same round) or recovered past (later rounds)
    const journalPath = join(root, STATE_DIR, name)
    let journal: RoundJournal | undefined
    try {
      const parsed = JSON.parse(await readFile(journalPath, 'utf8')) as RoundJournal
      if (parsed !== null && typeof parsed === 'object') journal = parsed
    } catch {
      // A corrupt journal still counts as evidence — the path is the salvage pointer.
    }
    out.push({ round, journalPath, ...(journal !== undefined ? { journal } : {}) })
  }
  out.sort((a, b) => a.round - b.round)
  return out
}

/**
 * Append one revision line to `.cybernetics/revisions-<newGoalId>.jsonl`.
 * One line per transition, so a revision chain is readable (and greppable)
 * without reconstructing it from per-goal fields. The directory is created
 * lazily; the caller treats a write failure as non-fatal (see `revise`).
 */
export async function writeRevisionLog(root: string, newGoalId: string, record: GoalRevisionRecord): Promise<string> {
  await mkdir(join(root, STATE_DIR), { recursive: true })
  const slug = newGoalId.replace(/[^a-zA-Z0-9._-]/g, '_')
  const file = join(root, STATE_DIR, `revisions-${slug}.jsonl`)
  await writeFile(file, `${JSON.stringify(record)}\n`, { flag: 'a' })
  return file
}

/**
 * Build the successor goal of an append-only revision. Everything the old goal
 * owned that is not per-round state — title, objective, depth, executor, role —
 * is inherited unless a seed field overrides it (an executor absent on both
 * sides stays unset: it resolves to 'direct' at dispatch); the new goal starts
 * at round 0 and carries `parentGoalId`. Pure: it neither mutates nor
 * registers anything.
 */
export function createGoal(previous: LoopState | undefined, seed: GoalSeed): LoopState {
  const objective = seed.objective ?? previous?.objective ?? previous?.title ?? ''
  const title = seed.title ?? previous?.title ?? objective.split('\n')[0].slice(0, 60)
  const goal: LoopState = {
    goalId: seed.goalId,
    title,
    objective,
    round: 0,
    doneSummary: '',
    subgoal: seed.subgoal ?? (objective.length > 0 ? objective : title),
    role: seed.role ?? previous?.role ?? 'default',
    status: 'running',
  }
  const depth = seed.depth ?? previous?.depth
  if (depth !== undefined) goal.depth = depth
  const executor = seed.executor ?? previous?.executor
  if (executor !== undefined) goal.executor = executor
  const parentGoalId = seed.parentGoalId ?? previous?.goalId
  if (parentGoalId !== undefined) goal.parentGoalId = parentGoalId
  return goal
}

/**
 * Freeze a goal as superseded by a successor. Mutates the loop in place (the
 * registry holds the same object); the paused marker is dropped so the view
 * does not mix "awaiting human" with "replaced".
 */
export function supersedeGoal(previous: LoopState, newGoalId: string): LoopState {
  previous.status = 'superseded'
  previous.supersededBy = newGoalId
  previous.paused = undefined
  return previous
}

/**
 * Start one round's workflow run without awaiting it. Returns the round
 * number and the live run; the caller either awaits `run.result` itself
 * (blocking 'round' action) or stores the handle for later collection
 * (async 'start'/'collect'/'cancel' actions).
 */
export async function startRound(
  engine: WorkflowEngine,
  parent: Agent,
  root: string,
  state: LoopState,
  config: ControllerConfig,
  goal: { objective: string },
  signal?: AbortSignal,
): Promise<{ round: number; run: ReturnType<WorkflowEngine['start']> }> {
  const round = state.round + 1
  const run = engine.start({
    script: await readFile(config.roundScriptPath, 'utf8'),
    meta: { name: 'cybernetics-round', description: `cybernetics round ${round}: ${state.subgoal}` },
    args: {
      goal: { objective: goal.objective },
      state: { round, doneSummary: state.doneSummary },
      subgoal: state.subgoal,
      // Never hand the workflow binder an own property whose value is
      // undefined: structuredClone keeps it and the host-side json()
      // (snapshotJsonValue) rejects nested undefined — the round dies at
      // bind time. Omit the key entirely when the goal has no work order.
      ...(state.brief !== undefined ? { brief: state.brief } : {}),
      depth: state.depth ?? 'full',
      role: state.role,
      roles: config.roles ?? {},
      // v0.16 smart-selection audit: absent key when the feature is off (the
      // binder rejects undefined values the same way it does for brief).
      ...(config.smartSelection !== undefined ? { smartSelection: config.smartSelection } : {}),
    },
    parent,
    signal,
    // maxTotalAgents stays at the engine default; a round starts at most 3 children.
  })
  return { round, run }
}

/**
 * Fold a settled workflow run into the round result + controller decision:
 * normalize the outcome, append the audit log. Pure w.r.t. loop state —
 * the caller applies the decision to its LoopState.
 *
 * v0.37 zombie-instance guard: `options.diskWrite === false` downgrades the
 * fold to a PURE-MEMORY computation — no round record is written and the
 * launch journal is left in place (it is the salvage evidence the new
 * instance's reconciliation already pointed at). The result/decision are
 * still computed so the caller can report what WOULD have folded; nothing
 * durable changes. Absent/failed guard resolution must pass true (the
 * pre-v0.37 behavior, fail-open).
 */
export async function foldRound(
  root: string,
  round: number,
  settled: { stopReason: string; value?: unknown; error?: unknown },
  state: LoopState,
  config: ControllerConfig,
  options: { diskWrite?: boolean } = {},
): Promise<{ result: RoundResult; decision: ControllerDecision }> {
  let result: RoundResult
  if (settled.stopReason !== 'completed') {
    result = { round, failed: `workflow run ${settled.stopReason}${settled.error ? `: ${settled.error}` : ''}` }
  } else {
    result = settled.value as RoundResult
  }
  // v0.6 audit: record which substrate ran the round. v0.35: an unset
  // executor resolves to 'direct' — the round file must name the substrate
  // that actually ran, and unset now MEANS direct (the workflow substrate is
  // opt-in via an explicit executor 'ephemeral').
  const logged: RoundResult = {
    ...result,
    executor: state.executor ?? 'direct',
    // v0.38 audit: keep the launch-time pinned-plan degradation evidence on
    // the durable round record even when the round script knows nothing about
    // session-plan pinning (the workflow script is substrate-agnostic here).
    ...(config.sessionPlan !== undefined ? { sessionPlan: config.sessionPlan } : {}),
  }
  // v0.21 audit: per-role effective model target (script rows win, config +
  // fallbacks fill the gaps), so every round file names what ran on what.
  logged.agents = mergeAgentAudit(config, state, result)
  // v0.36 durability: retire the launch journal together with this fold. The
  // journal is removed only AFTER the round log write succeeded (a crash
  // mid-fold keeps the journal for reconciliation), so the audit flag is
  // decided by a pre-write existence check: true means "this fold retired the
  // journal". A removal failure leaves harmless stale debris — the
  // reconciliation scan treats a journal whose round record exists as debris,
  // never as an interrupted round.
  // v0.37 zombie guard: diskWrite === false skips BOTH writes. The journal
  // MUST survive a zombie fold — the live instance's collect/interrupted
  // error path reads it as the salvage pointer.
  if (options.diskWrite !== false) {
    const hadJournal = existsSync(roundJournalPath(root, state.goalId, round))
    if (hadJournal) logged.journalArchived = true
    await writeRoundLog(root, state.goalId, round, logged)
    if (hadJournal) await removeRoundJournal(root, state.goalId, round)
  }
  // Return the logged (audit-complete) result: callers mirror `agents` onto
  // the board via `loop.models` and the tool result reads from the same shape.
  return { result: logged, decision: decide(result, state, config) }
}

/**
 * Run one round end to end (blocking): start, await, fold, dispose.
 * Throws only on infrastructure failure — child-agent failure is a
 * `failed` decision, not a throw.
 */
export async function runRound(
  engine: WorkflowEngine,
  parent: Agent,
  root: string,
  state: LoopState,
  config: ControllerConfig,
  goal: { objective: string },
  signal?: AbortSignal,
): Promise<{ result: RoundResult; decision: ControllerDecision }> {
  const { round, run } = await startRound(engine, parent, root, state, config, goal, signal)
  try {
    const settled = await run.result
    return await foldRound(root, round, settled, state, config)
  } finally {
    await run.dispose()
  }
}

/**
 * v0.8 visibility: render the round's call-level model fallbacks as a decision
 * note suffix, so the tool result names every fallback (role, failed override,
 * trigger) instead of only living in the audit log.
 */
function fallbackSuffix(result: RoundResult): string {
  const fallbacks = result.fallbacks ?? []
  if (fallbacks.length === 0) return ''
  const items = fallbacks.map((f) => {
    const from = [f.from.provider, f.from.model].filter(Boolean).join('/') || '(inherit)'
    return `${f.role}(${from}→session 模型，${f.trigger === 'null-result' ? '无产出' : '调用失败'})`
  })
  return `；⚠ 模型回退 ${fallbacks.length} 次：${items.join('，')}`
}

/** Fold one round result into a continue/pause decision. Pure. */
function decide(result: RoundResult, state: LoopState, config: ControllerConfig): ControllerDecision {
  const fb = fallbackSuffix(result)
  if (result.failed) {
    return { action: 'pause', reason: 'failed', note: `第 ${result.round} 轮失败：${result.failed}${fb}` }
  }
  const verdict = result.verdict as { met?: boolean; goalItselfQuestionable?: boolean; gaps?: string[] } | undefined
  if (verdict && verdict.goalItselfQuestionable) {
    return { action: 'pause', reason: 'goal-questionable', note: `verify 判定目标本身可能有问题，需通过对话重新校准${fb}` }
  }
  if (verdict?.met) {
    return { action: 'pause', reason: 'met', note: `验收全部通过；等待用户确认完成${fb}` }
  }
  const triage = result.triage as { human?: { question?: string; step: string }[]; auto?: { step: string }[] } | undefined
  const human = triage?.human ?? []
  if (human.length > 0) {
    return { action: 'pause', reason: 'human-input', note: `待用户裁定：${human.map((h) => h.question ?? h.step).join('；')}${fb}` }
  }
  const cap = config.roundsPerSubgoal ?? 3
  if (state.round >= cap) {
    return { action: 'pause', reason: 'round-cap', note: `同一子目标已迭代 ${state.round} 轮仍未达成，升级用户${fb}` }
  }
  const gaps = verdict?.gaps ?? []
  const auto = triage?.auto ?? []
  const nextSubgoal = gaps.length > 0
    ? `修复缺口：${gaps.join('；')}`
    : auto.length > 0
      ? auto.map((s) => s.step).join('；')
      : state.subgoal
  return { action: 'continue', subgoal: nextSubgoal, note: `进入第 ${state.round + 1} 轮${fb}` }
}
