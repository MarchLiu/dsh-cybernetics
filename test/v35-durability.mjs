// Offline harness test for dsh-cybernetics v0.36 durability slices 1+2
// (background-round journal + rehydrate reconciliation). The pre-v0.36 silent
// loss: a background round's handle lived only in the module-instance memory
// map, so a hot reload / host restart evaporated it and collect errored with a
// generic misuse message — the goal stayed fake-'running' forever. Coverage:
//   1. launch writes the journal immediately (fields complete: goalId/round/
//      startedAt/executor/subgoal/brief truncated at 500/config roles/
//      sessionId/instanceEpoch);
//   2. normal completion path: foldRound removes the journal and the round
//      record carries journalArchived: true;
//   3. simulated reload (genuinely fresh MODULE instance — ESM query-string
//      re-import, empty running/boards maps, same workspace+session): a goal
//      whose journal survived is
//      restored as paused with reason 'interrupted', the note names the
//      journal path, list output carries interrupted:true, and collect errors
//      with the reload-specific message + journal path (distinct from the
//      never-launched misuse error);
//   4. no-journal historical running goal: also marked interrupted, note
//      honest about the missing journal (backward compat for pre-v0.36 rows);
//   5. stale-debris tolerance: a journal whose round record ALREADY exists is
//      never reported as interrupted (the fold landed, only the removal
//      failed);
//   6. collect on a goal that never ran a background round keeps the v0.31
//      misuse wording (no regression on the ordinary path);
//   7. cancel path: a cancelled round's journal is still retired at fold.
// Run: node --import ./test/shims/register.mjs test/v35-durability.mjs

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, loadBoardFile, saveBoardFile, BOARD_FILE_VERSION, INSTANCE_EPOCH } from '../src/index.ts'
import { roundJournalPath, roundLogPath, findInterruptedJournals } from '../src/controller.ts'

// --- fake workflow engine (ephemeral substrate; the durability machinery is
//     substrate-agnostic and the workflow path is the lightest to drive) ------
function fakeEngine() {
  const runs = []
  return {
    runs,
    start(request) {
      let settle
      const result = new Promise((resolve) => { settle = resolve })
      const run = {
        request,
        result,
        cancelled: false,
        settle(value) { settle(value) },
        cancel(reason) {
          run.cancelled = true
          settle({ stopReason: 'cancelled', error: reason })
        },
        async dispose() {},
      }
      runs.push(run)
      return run
    },
  }
}

/** One fake host, optionally pointed at a fixed workspace root. `applyFn`
 *  selects WHICH module instance wires the plugin: a hot reload re-imports
 *  the module, so reload simulation passes the re-imported fresh instance's
 *  apply (its `running`/`boards` maps are empty, exactly like the real thing). */
function fakeHost(engine, { sessionId, root, applyFn = apply }) {
  const tools = []
  const parent = { session: { id: sessionId }, followup() {} }
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? engine : undefined) },
  }
  applyFn(ctx, {})
  return { tools, parent, ctx, exec: { agent: parent, signal: undefined } }
}

const REPORT = { summary: '完成', done: false, artifacts: [], evidence: 'e', nextStepThoughts: [] }
const CONTINUE_RESULT = {
  round: 1,
  report: REPORT,
  verdict: { met: false, criteria: [], gaps: ['缺口甲'], goalItselfQuestionable: false },
  triage: { auto: [], defer: [], reject: [], human: [] },
}

// === 1+2. launch writes the journal; a normal fold removes it ================
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v35a-'))
  const host = fakeHost(fakeEngine(), { sessionId: 'sess-v35a', root })
  const started = await host.tools[0].execute({
    action: 'start', title: '耐久性任务', brief: '委托书B'.repeat(1), depth: 'quick', executor: 'ephemeral',
  }, host.exec)
  assert.equal(started.round, 1)

  const journalPath = roundJournalPath(root, started.goalId, 1)
  // the write is fire-and-forget — give the microtask queue a beat
  for (let i = 0; i < 200 && !existsSync(journalPath); i++) await new Promise((r) => setImmediate(r))
  assert.ok(existsSync(journalPath), 'journal file exists immediately after launch')
  const journal = JSON.parse(await readFile(journalPath, 'utf8'))
  assert.equal(journal.goalId, started.goalId)
  assert.equal(journal.round, 1)
  assert.equal(typeof journal.startedAt, 'number')
  assert.equal(journal.executor, 'ephemeral', 'journal records the explicit substrate')
  assert.equal(typeof journal.subgoal, 'string')
  assert.equal(journal.brief, '委托书B')
  assert.equal(journal.sessionId, 'sess-v35a')
  assert.equal(journal.instanceEpoch, INSTANCE_EPOCH, 'journal carries this instance epoch')
  assert.ok(journal.config && typeof journal.config === 'object' && journal.config.roles !== undefined, 'roles config present')
  console.log('✓ 1 launch writes .cybernetics/round-<goal>-<N>.journal.json with complete fields')

  // 1b. brief truncation at 500 chars
  const longBrief = '长'.repeat(800)
  const host1b = fakeHost(fakeEngine(), { sessionId: 'sess-v35a1b', root: await mkdtemp(join(tmpdir(), 'cyb-v35a1b-')) })
  const started1b = await host1b.tools[0].execute({ action: 'start', title: 't', brief: longBrief, depth: 'quick', executor: 'ephemeral' }, host1b.exec)
  const jp1b = roundJournalPath(host1b.ctx.workingDirectory.get(), started1b.goalId, 1)
  for (let i = 0; i < 200 && !existsSync(jp1b); i++) await new Promise((r) => setImmediate(r))
  const j1b = JSON.parse(await readFile(jp1b, 'utf8'))
  assert.equal(j1b.brief.length, 500, 'brief truncated at 500 chars')
  // cleanup: cancel so nothing leaks
  host1b.tools[0].execute({ action: 'cancel', goalId: started1b.goalId }, host1b.exec).catch(() => {})
  console.log('✓ 1b journal brief truncated at 500 chars')

  // 2. settle + collect → journal retired, round record audited
  host.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs[0].settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r))
  const collected = await host.tools[0].execute({ action: 'collect', goalId: started.goalId }, host.exec)
  assert.ok(collected.decision, 'collect folds normally')
  assert.ok(!existsSync(journalPath), 'journal removed after the official record landed')
  const record = JSON.parse(await readFile(roundLogPath(root, started.goalId, 1), 'utf8'))
  assert.equal(record.journalArchived, true, 'round record carries the journalArchived audit flag')
  console.log('✓ 2 normal fold removes the journal; round record carries journalArchived: true')
}

// === 3. simulated reload: journal survived → interrupted + pointed collect ====
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v35b-'))
  const sessionId = 'sess-v35b'
  // generation 1: launch a background round and NEVER settle it (the reload hits mid-flight)
  const gen1 = fakeHost(fakeEngine(), { sessionId, root })
  const started = await gen1.tools[0].execute({ action: 'start', title: '中断任务', brief: '委托书X', depth: 'quick', executor: 'ephemeral' }, gen1.exec)
  const journalPath = roundJournalPath(root, started.goalId, 1)
  for (let i = 0; i < 200 && !existsSync(journalPath); i++) await new Promise((r) => setImmediate(r))
  assert.ok(existsSync(journalPath))
  // the board snapshot now carries status:'running' — exactly what the old
  // process left behind when the reload hit. generation 2: a genuinely fresh
  // plugin MODULE instance — ESM query-string cache busting re-imports
  // src/index.ts, so its `running`/`boards` maps are empty exactly as after a
  // real hot reload (the gen1 handle must NOT be visible to gen2).
  const fresh = await import('../src/index.ts?v35gen2')
  assert.notEqual(fresh.INSTANCE_EPOCH, INSTANCE_EPOCH, 'the re-import is a distinct module instance (the reload)')
  const gen2 = fakeHost(fakeEngine(), { sessionId, root, applyFn: fresh.apply })
  const list = await gen2.tools[0].execute({ action: 'list' }, gen2.exec)
  const row = list.board.find((g) => g.goalId === started.goalId)
  assert.ok(row, 'the goal restored from the snapshot')
  assert.equal(row.status, 'paused', 'fake running corrected to paused')
  assert.equal(row.interrupted, true, 'list output carries the ⚠️ interrupted marker')
  assert.equal(row.running, false)
  assert.match(row.pausedNote, /中断/, 'the note explains the interruption')
  assert.match(row.pausedNote, /journal\.json/, 'the note names the journal path')
  assert.match(row.pausedNote, /任务代理可能已完成但结果不可达/)

  // durable: the re-saved snapshot carries the interruption marker
  const saved = JSON.parse(await readFile(join(root, '.cybernetics', `board-${sessionId}.json`), 'utf8'))
  const savedGoal = saved.goals.find((g) => g.goalId === started.goalId)
  assert.equal(savedGoal.status, 'paused')
  assert.equal(savedGoal.paused.reason, 'interrupted')
  assert.match(savedGoal.paused.note, new RegExp(journalPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(-30)), 'the note carries the journal path')

  // collect on the reloaded instance: pointed error, distinct from misuse
  await assert.rejects(
    () => gen2.tools[0].execute({ action: 'collect', goalId: started.goalId }, gen2.exec),
    (err) => {
      assert.match(err.message, /热重载\/宿主重启时中断/, 'collect names the reload interruption')
      assert.match(err.message, /journal\.json/, 'collect error carries the journal path')
      assert.match(err.message, /结果不可恢复/, 'collect is honest about the loss')
      assert.ok(!/同步 action="round" 是阻塞路径/.test(err.message), 'NOT the never-launched misuse wording')
      return true
    },
  )
  console.log('✓ 3 reload reconciliation: journal-survived goal → paused/interrupted, list marker, pointed collect error')

  // the goal stays drivable: a new round starts at round 2 (the interrupted
  // round number is retired, so the new journal does NOT overwrite the
  // orphaned round-1 journal — the salvage evidence survives the restart)
  const round1JournalBefore = JSON.parse(await readFile(journalPath, 'utf8'))
  const restarted = await gen2.tools[0].execute({ action: 'start', goalId: started.goalId }, gen2.exec)
  assert.equal(restarted.round, 2, 'the recovered goal continues at the next round')
  const journal2Path = roundJournalPath(root, started.goalId, 2)
  for (let i = 0; i < 200 && !existsSync(journal2Path); i++) await new Promise((r) => setImmediate(r))
  assert.ok(existsSync(journal2Path), 'round-2 journal written for the new round')
  assert.deepEqual(JSON.parse(await readFile(journalPath, 'utf8')), round1JournalBefore, 'orphaned round-1 journal untouched by the restart')
  console.log('✓ 3b interrupted goal stays drivable (round 2 starts, round-1 journal survives as audit debris)')

  // 3c. recovered-past: once round 2 folds, the orphaned round-1 journal is
  // pure debris — collect on the healthy goal must NOT re-report an
  // interruption (it falls back to the ordinary misuse wording), and the
  // reconciliation scan stops listing round 1.
  const engine2 = gen2.ctx.agentPresets.serviceFor(undefined, 'workflowEngine')
  engine2.runs.at(-1).settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r))
  await gen2.tools[0].execute({ action: 'collect', goalId: started.goalId }, gen2.exec)
  assert.ok(existsSync(roundLogPath(root, started.goalId, 2)), 'round-2 record folded')
  assert.ok(existsSync(journalPath), 'round-1 journal still on disk (audit debris, not deleted)')
  assert.equal((await findInterruptedJournals(root, started.goalId)).length, 0, 'recovered-past debris no longer reported as interrupted')
  await assert.rejects(
    () => gen2.tools[0].execute({ action: 'collect', goalId: started.goalId }, gen2.exec),
    (err) => {
      assert.ok(!/热重载/.test(err.message), 'no false interruption after the goal recovered')
      assert.match(err.message, /collect 只配对 action="start" 启动的后台轮/, 'falls back to the ordinary misuse wording')
      return true
    },
  )
  console.log('✓ 3c recovered-past: round-1 debris journal never re-reports a healthy goal as interrupted')
}

// === 4. no-journal historical running goal: interrupted, honest note ==========
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v35c-'))
  const sessionId = 'sess-v35c'
  await mkdir(join(root, '.cybernetics'), { recursive: true })
  // hand-craft a pre-v0.36 snapshot: running, no journal anywhere
  await writeFile(
    join(root, '.cybernetics', `board-${sessionId}.json`),
    JSON.stringify({
      version: BOARD_FILE_VERSION, sessionId, savedAt: Date.now(),
      goals: [{
        goalId: 'cyb-legacy', title: '历史中断', objective: 'O', round: 2, doneSummary: '', subgoal: 'S', role: 'default',
        status: 'running', depth: 'full', executor: 'direct',
      }],
    }),
  )
  const host = fakeHost(fakeEngine(), { sessionId, root })
  const list = await host.tools[0].execute({ action: 'list' }, host.exec)
  const row = list.board.find((g) => g.goalId === 'cyb-legacy')
  assert.equal(row.status, 'paused')
  assert.equal(row.interrupted, true)
  assert.match(row.pausedNote, /无 journal 可 salvage/, 'honest about the missing journal')
  await assert.rejects(
    () => host.tools[0].execute({ action: 'collect', goalId: 'cyb-legacy' }, host.exec),
    (err) => {
      assert.match(err.message, /中断/, 'collect names the interruption even without a journal (paused reason)')
      assert.match(err.message, /无 journal 可 salvage/)
      return true
    },
  )
  console.log('✓ 4 no-journal historical running goal: interrupted + honest note + pointed collect')
}

// === 5. stale debris: journal WITH an existing round record is not interrupted =
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v35d-'))
  await mkdir(join(root, '.cybernetics'), { recursive: true })
  const goalId = 'cyb-debris'
  // round record exists (the fold landed) AND the journal removal failed
  await writeFile(roundLogPath(root, goalId, 1), JSON.stringify({ round: 1 }))
  await writeFile(roundJournalPath(root, goalId, 1), JSON.stringify({ goalId, round: 1, startedAt: 1, executor: 'direct', subgoal: 's', instanceEpoch: 1 }))
  const found = await findInterruptedJournals(root, goalId)
  assert.equal(found.length, 0, 'a journal whose round record exists is stale debris, never interrupted')
  // a genuine interrupted journal (round 2, no record) IS found
  await writeFile(roundJournalPath(root, goalId, 2), JSON.stringify({ goalId, round: 2, startedAt: 2, executor: 'direct', subgoal: 's', instanceEpoch: 1 }))
  const found2 = await findInterruptedJournals(root, goalId)
  assert.equal(found2.length, 1)
  assert.equal(found2[0].round, 2)
  assert.equal(found2[0].journal.goalId, goalId, 'journal payload parses')
  console.log('✓ 5 reconciliation scan: stale debris excluded, genuine interruption found with payload')
}

// === 6. never-launched goal: the v0.31 misuse wording is unchanged =============
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v35e-'))
  const host = fakeHost(fakeEngine(), { sessionId: 'sess-v35e', root })
  // create a goal via a quick SYNC round so it exists on the board with round 1 folded
  const engine = host.ctx.agentPresets.serviceFor(undefined, 'workflowEngine')
  const p = host.tools[0].execute({ action: 'round', title: '同步轮', brief: 'b', depth: 'quick', executor: 'ephemeral' }, host.exec)
  for (let i = 0; i < 200 && engine.runs.length === 0; i++) await new Promise((r) => setImmediate(r))
  engine.runs[0].settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  const out = await p
  await assert.rejects(
    () => host.tools[0].execute({ action: 'collect', goalId: out.goalId }, host.exec),
    (err) => {
      assert.match(err.message, /collect 只配对 action="start" 启动的后台轮/, 'never-interrupted goal keeps the misuse wording')
      assert.ok(!/热重载/.test(err.message), 'no false interruption claim')
      return true
    },
  )
  console.log('✓ 6 collect on a sync-round goal: v0.31 misuse wording unchanged (no false interruption)')
}

// === 7. cancel path: the cancelled round still folds → journal retired =========
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v35f-'))
  const host = fakeHost(fakeEngine(), { sessionId: 'sess-v35f', root })
  const started = await host.tools[0].execute({ action: 'start', title: '将被取消', brief: 'b', depth: 'quick', executor: 'ephemeral' }, host.exec)
  const journalPath = roundJournalPath(root, started.goalId, 1)
  for (let i = 0; i < 200 && !existsSync(journalPath); i++) await new Promise((r) => setImmediate(r))
  await host.tools[0].execute({ action: 'cancel', goalId: started.goalId }, host.exec)
  // the fake engine settles the cancel immediately; collect folds it
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r))
  const collected = await host.tools[0].execute({ action: 'collect', goalId: started.goalId }, host.exec)
  assert.equal(collected.decision.reason, 'failed', 'cancelled run folds as a failed round')
  assert.ok(!existsSync(journalPath), 'journal retired even on the cancel path — no false interrupted marker later')
  console.log('✓ 7 cancel path: journal retired at fold — a later reload sees no false interruption')
}

// === 8. regression: saveBoardFile/loadBoardFile tolerate the interrupted reason =
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v35g-'))
  const loop = {
    goalId: 'cyb-rt', title: 't', objective: 'o', round: 1, doneSummary: '', subgoal: 's', role: 'default',
    status: 'paused', depth: 'quick', executor: 'ephemeral',
    paused: { reason: 'interrupted', note: '宿主重启/插件重载：第 1 轮中断 journal 在 /x/y.journal.json' },
  }
  await saveBoardFile(root, 'sess-v35g', [loop])
  const loaded = await loadBoardFile(root, 'sess-v35g')
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].paused.reason, 'interrupted', 'interrupted survives the board round-trip')
  console.log('✓ 8 board round-trip: interrupted pause reason persists')
}

console.log('\nv35 durability: all assertions passed (journal write/cleanup, reload reconciliation, collect wording, backward compat)')
