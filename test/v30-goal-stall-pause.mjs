// Offline harness test for dsh-cybernetics v0.29.0: goal parking + stall brake.
//
// Field report (2026-11-17, screenshot + session log): a host goal whose work
// was done but whose verification ("restart DSH + hard-refresh the browser")
// was pending stayed phase 'active', so dsh-goal-round-driver re-issued
// `<goal_round>` ~120 times and the session agent answered the same one-liner
// ("仍在等待你的重启 + 硬刷新验证；保持静默") over and over. Asking "what goal was
// this?" hours later had no answer from the transcript.
//
// Covers:
//   (1) action 'wait' parks the goal: board status/paused reason+note, the
//       HOST goal is paused (goals.pause with the exact ref), disarmed, and
//       the「目标」tab projection carries pausedNote,
//   (2) a pause-class round decision pauses the host goal too (not only the
//       process-local disarm that v0.26 stopped at),
//   (3) the stall watchdog: a goal already parked on the board is stopped on
//       the next driver round (pause + ONE notice naming goal + objective),
//   (4) the stall watchdog: two consecutive driver rounds without any
//       cybernetics activity park the goal; a single one does not,
//   (5) stallNoticeText is self-describing (goal id, title, objective).
//
// Run: node test/v30-goal-stall-pause.mjs

import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, stallNoticeText } from '../src/index.ts'
import { EVENT_TYPE, cyberneticsGoalsProjection } from '../src/projection.ts'

const settleMicrotasks = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10)) }

// Verdict helpers (same shapes as test/v27).
const HUMAN_ROUND = (round, question) => ({
  round,
  report: { summary: 's', done: false, artifacts: [], evidence: 'e', nextStepThoughts: [] },
  verdict: { met: false, criteria: [], gaps: [], goalItselfQuestionable: false },
  triage: { auto: [], defer: [], reject: [], human: [{ question }] },
})

/** Fake host with a settable goal view + a recording goals service. */
function harness({ noticePolicy = 'insert', goalView } = {}) {
  const tools = []
  const listeners = []
  const followups = []
  const pauseCalls = []
  const disarmCalls = []
  const engine = {
    runs: [],
    start() {
      let settle
      const result = new Promise((resolve) => { settle = resolve })
      this.runs.push({ result, settle: (v) => settle(v) })
      return { result, cancel: () => {}, dispose: async () => {} }
    },
  }
  const session = { id: 's30-' + Math.random().toString(36).slice(2, 8), header: { parentSession: undefined } }
  const agent = {
    id: 'agent-30',
    session,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [], remove: () => true },
    steer: () => {},
    followup: (m) => followups.push(m),
  }
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
    goals: {
      get: () => (goalView === undefined ? undefined : goalView.value),
      create: () => ({ id: 'goal-focused' }),
      pause: (a, ref) => { pauseCalls.push({ agent: a, ref }); return undefined },
      disarm: (a) => { disarmCalls.push(a); return undefined },
    },
    workingDirectory: { get: () => goalView?.root },
    agentPresets: { serviceFor: (_a, n) => (n === 'workflowEngine' ? engine : undefined) },
    agents: { roots: () => [] },
    sessionProjections: { register: () => () => {} },
    on: (event, fn) => { listeners.push({ event, fn }); return () => {} },
  }
  apply(ctx, { noticePolicy, allGoalsMode: true })
  return { tool: tools[0], listener: listeners.find((l) => l.event === 'agent/inbox/inserted'), engine, agent, session, pauseCalls, disarmCalls, followups }
}

/** Create one board goal through the tool and return its id. */
async function createGoal(tool, agent, title = '验证横幅', objective = '重启宿主 + 硬刷新浏览器后确认横幅显示会话方案') {
  const res = await tool.execute({ action: 'start', title, brief: objective, executor: 'ephemeral' }, { agent })
  return res.goalId
}

// --- (5) stallNoticeText is self-describing -----------------------------------
{
  const text = stallNoticeText('cyb-abc123', '验证横幅', '重启宿主 + 硬刷新浏览器后确认横幅显示会话方案', 2)
  assert.equal(text.startsWith('<cybernetics_stall'), true, 'stall notice opens with its own tag')
  assert.equal(text.includes('cyb-abc123'), true, 'stall notice names the goal id')
  assert.equal(text.includes('验证横幅'), true, 'stall notice names the goal title')
  assert.equal(text.includes('重启宿主 + 硬刷新浏览器'), true, 'stall notice quotes the objective (traceability)')
  assert.equal(text.includes('action: "round"'), true, 'stall notice says how to resume')
  assert.equal(text.trimEnd().endsWith('</cybernetics_stall>'), true, 'stall notice closes its tag')
  console.log('✓ 5 stallNoticeText: goal id + title + objective + resume path')
}

// --- (1) action 'wait': board parked + HOST goal paused ----------------------
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v30-wait-'))
  const goalView = { value: undefined, root }
  const h = harness({ goalView })
  const goalId = await createGoal(h.tool, h.agent)
  // The host focus now points at the goal this tool created (as after
  // goals.create on the real service).
  goalView.value = { id: goalId, revision: 7, phase: 'active', objective: '重启宿主 + 硬刷新浏览器后确认横幅显示会话方案' }
  const res = await h.tool.execute(
    { action: 'wait', goalId, reason: 'human-input', note: '重启 DSH 并硬刷新浏览器，然后确认横幅显示会话方案' },
    { agent: h.agent },
  )
  assert.equal(res.waiting.reason, 'human-input', 'wait records the reason')
  assert.equal(res.waiting.note.includes('硬刷新浏览器'), true, 'wait records what the human must do')
  assert.equal(res.hostGoalPaused, true, 'wait paused the HOST goal')
  assert.equal(h.pauseCalls.length, 1, 'exactly one goals.pause call')
  assert.deepEqual(h.pauseCalls[0].ref, { id: goalId, revision: 7 }, 'pause uses the live goal ref')
  assert.equal(h.disarmCalls.length >= 1, true, 'belt-and-braces disarm still happens')
  assert.equal(res.resume.includes('action: \\"round\\"') || res.resume.includes('action: "round"'), true, 'resume path is spelled out')
  // The「目标」tab projection now explains the wait (what was missing before).
  const unit = cyberneticsGoalsProjection()
  const state = unit.apply(unit.init(), { type: EVENT_TYPE, data: { goals: [{ goalId, title: '验证横幅', objective: 'x', status: 'paused', depth: 'full', executor: 'ephemeral', round: 0, pausedReason: 'human-input', pausedNote: res.waiting.note, revisions: [], updatedAt: 1 }] } })
  assert.equal(state.goals[0].pausedNote.includes('硬刷新浏览器'), true, 'goal view carries the waiting note')
  const render = h.tool.output.render({ action: 'wait' }, res)?.[0]?.text ?? ''
  assert.equal(render.includes('已停在人类动作上'), true, 'tool render says the goal is parked')
  assert.equal(render.includes('driver'), true, 'render names the driver stop')
  console.log('✓ 1 wait: host goal paused + board note + resumable, reason traceable in the tab')
}

// --- (2) pause-class decision pauses the HOST goal ----------------------------
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v30-round-'))
  const goalView = { value: { id: 'goal-host-1', revision: 2, phase: 'active', objective: '某目标' }, root }
  const h = harness({ goalView })
  // No title/goalId: the legacy path ADOPTS the active host goal (this is the
  // field shape — the looping goal never entered the cybernetics board).
  const started = h.tool.execute({ action: 'round', executor: 'ephemeral' }, { agent: h.agent })
  await settleMicrotasks()
  h.engine.runs.at(-1).settle(HUMAN_ROUND(1, '选择部署窗口'))
  const round = await started
  assert.equal(round.decision.action, 'pause', 'human-input round pauses')
  assert.equal(h.pauseCalls.length, 1, 'pause decision pauses the HOST goal (not only disarm)')
  assert.deepEqual(h.pauseCalls[0].ref, { id: 'goal-host-1', revision: 2 }, 'pause targets the adopted host goal ref')
  console.log('✓ 2 pause decision: durable host pause (the v0.26 disarm alone left phase active)')
}

// --- (3) parked goal + driver round → stop before it runs -------------------
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v30-parked-'))
  const goalView = { value: { id: 'goal-host-2', revision: 3, phase: 'active', objective: '完成后的验收等待' }, root }
  const h = harness({ goalView })
  await h.tool.execute({ action: 'wait', note: '等待用户确认' }, { agent: h.agent })
  const before = h.pauseCalls.length
  const message = { id: 'gr-1', role: 'user', source: { kind: 'goal', goalId: 'goal-host-2' } }
  h.agent.inbox.nextTurn = [message]
  h.listener.fn({ agent: h.agent, message })
  assert.equal(h.pauseCalls.length, before + 1, 'parked goal: the stale driver round pauses it again')
  assert.equal(h.followups.length, 1, 'exactly one stall notice')
  assert.equal(h.followups[0].source.kind, 'cybernetics-stall', 'stall notice carries its own source kind')
  assert.equal(h.followups[0].content[0].text.includes('完成后的验收等待'), true, 'notice quotes the objective')
  console.log('✓ 3 parked goal: stale driver round stopped, ONE self-describing notice')
}

// --- (4) 2 silent driver rounds park the goal; 1 does not -------------------
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v30-streak-'))
  const goalView = { value: { id: 'goal-host-3', revision: 5, phase: 'active', objective: '尚未入板的目标' }, root }
  const h = harness({ goalView })
  const insert = (id) => {
    const message = { id, role: 'user', source: { kind: 'goal', goalId: 'goal-host-3' } }
    h.agent.inbox.nextTurn = [message]
    h.listener.fn({ agent: h.agent, message })
  }
  insert('gr-a')
  assert.equal(h.pauseCalls.length, 0, 'first silent driver round: not parked yet')
  assert.equal(h.followups.length, 0, 'first silent driver round: no notice')
  insert('gr-b')
  assert.equal(h.pauseCalls.length, 1, 'second consecutive silent round parks the goal')
  assert.equal(h.followups.length, 1, 'and posts exactly ONE notice')
  assert.equal(h.followups[0].content[0].text.includes('尚未入板的目标'), true, 'notice quotes the objective')

  // A cybernetics call resets the streak (progress, not a stall).
  const h2 = harness({ goalView: { value: { id: 'goal-host-4', revision: 1, phase: 'active', objective: '目标四' }, root } })
  const ins = (id) => {
    const message = { id, role: 'user', source: { kind: 'goal', goalId: 'goal-host-4' } }
    h2.agent.inbox.nextTurn = [message]
    h2.listener.fn({ agent: h2.agent, message })
  }
  ins('gr-c')
  await h2.tool.execute({ action: 'list' }, { agent: h2.agent }) // any cybernetics call = activity
  ins('gr-d')
  assert.equal(h2.followups.length, 0, 'a cybernetics call resets the stall streak')
  console.log('✓ 4 stall streak: 2 silent rounds park, one does not, activity resets')
}

// --- (6) a goal with a round in flight is never mistaken for a stall --------
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v30-active-'))
  const goalView = { value: { id: 'goal-host-5', revision: 1, phase: 'active', objective: '后台轮仍在跑' }, root }
  const h = harness({ goalView })
  await h.tool.execute({ action: 'start', executor: 'ephemeral' }, { agent: h.agent }) // background round in flight
  const message = { id: 'gr-e', role: 'user', source: { kind: 'goal', goalId: 'goal-host-5' } }
  h.agent.inbox.nextTurn = [message]
  h.listener.fn({ agent: h.agent, message })
  assert.equal(h.followups.length, 0, 'in-flight round: the driver wake-up is not a stall')
  console.log('✓ 6 in-flight round: watchdog stays quiet')
}

// --- (7) client: the「目标」tab renders the waiting note ---------------------
{
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const zh = src.slice(0, src.indexOf("'Current subgoal'"))
  const en = src.slice(src.indexOf("'Current subgoal'"))
  assert.equal(zh.includes("'goal.waiting':"), true, 'zh locale carries goal.waiting')
  assert.equal(en.includes("'goal.waiting':"), true, 'en locale carries goal.waiting')
  assert.equal(src.includes('g.pausedNote'), true, 'GoalRow reads the projected waiting note')
  assert.equal(src.includes('goalWaiting:'), true, 'a waiting style exists next to goalSubgoal')
  console.log('✓ 7 client: waiting note has locale, render and style')
}

console.log('v30 goal-stall-pause: all sections passed')
