// Offline harness test for dsh-cybernetics v0.37 durability slice 3: the
// instanceEpoch/active-instance ZOMBIE-INSTANCE guard. The pre-v0.37 hole
// (confirmed in the v0.36 live audit): a hot reload re-imports the plugin
// module inside the SAME host process; the old module instance's in-flight
// round-settle continuations keep running as zombies while the new instance
// reconciles and restarts the interrupted rounds. Under noticePolicy
// 'decision' the zombie then folded straight through the corrected state —
// writing round-*.json, deleting the salvage journal, overwriting the
// corrected board snapshot, and launching a parallel round N+1. Coverage:
//   1. decision-path zombie settle writes NOTHING: no round record, journal
//      preserved byte-identical, board snapshot byte-identical, no N+1
//      round launched; exactly one fallback notice still goes out;
//   2. the new instance's interrupted reconciliation + journal salvage
//      information survives the zombie settle (not overwritten);
//   3. the live instance keeps driving after the zombie settle: restart at
//      round 2 folds normally, round-1 journal stays as audit debris;
//   4. healthy decision-path chain unchanged (silent continue relaunch,
//      journal lifecycle, pause fold) — zero regression on the normal path;
//   5. insert-policy zombie settle: no disk mutation either (regression
//      pin — the insert path never wrote disk, now verified);
//   5b. insert-policy collect reaching the zombie: the fold downgrades to
//       pure memory — no round record, journal retention, or board overwrite;
//   5c. zombie revise is hard-refused at launch and cannot append revision
//       audit lines or successor journals;
//   6. backward compat: a workspace without active-instance.json is claimed
//      on first touch with a well-formed record;
//   7. cancel path: the cancelled round still folds on the live instance and
//      a later reload sees no false interrupted marker;
//   8. module-instance isolation: a query-string re-import is a distinct
//      instance (INSTANCE_TOKEN differs) — the reload primitive itself;
//   11. concurrent first claims in the same process settle on the newer
//       incarnation, never on whichever older write happened to land last.
// Run: node --import ./test/shims/register.mjs test/v36-zombie-instance-guard.mjs

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, INSTANCE_EPOCH, INSTANCE_SEQUENCE, INSTANCE_TOKEN, isZombieForRoot } from '../src/index.ts'
import { roundJournalPath, roundLogPath, activeInstancePath, readActiveInstance, writeActiveInstance, findInterruptedJournals } from '../src/controller.ts'

// --- fake workflow engine (same shape as v35) --------------------------------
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

/** One fake host. `applyFn` selects WHICH module instance wires the plugin
 *  (a re-imported fresh instance simulates the hot reload); `config` feeds
 *  the plugin Config object (noticePolicy matters here). */
function fakeHost(engine, { sessionId, root, applyFn = apply, config = {} }) {
  const tools = []
  const steered = []
  const followups = []
  const parent = {
    session: { id: sessionId },
    followup(m) { followups.push(m) },
    steer(m) { steered.push(m) },
  }
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null, disarm() {} },
    workingDirectory: { get: () => root },
    agentPresets: { serviceFor: (_a, name) => (name === 'workflowEngine' ? engine : undefined) },
  }
  applyFn(ctx, config)
  return { tools, parent, ctx, steered, followups, exec: { agent: parent, signal: undefined } }
}

/** Settle-side drain for assertions about COMPLETED fire-and-forget chains:
 *  at least `ms` real milliseconds AND 50 event-loop rounds. A pure tick count
 *  can elapse in single-digit ms on an idle loop, which is meaningless as a
 *  "the chain had time to finish" budget on a loaded host. */
async function drain(rounds = 50, ms = 100) {
  const deadline = Date.now() + ms
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r))
  while (Date.now() < deadline) await new Promise((r) => setImmediate(r))
}

const tick = () => new Promise((r) => setImmediate(r))

/** Poll a predicate to true — deterministic-signal waits instead of fixed-tick
 *  drains. Time-bounded (real milliseconds): the decision-path fold chain is
 *  15+ sequential fs operations whose wall-clock cost varies with host load,
 *  while a pure setImmediate countdown can elapse in single-digit milliseconds
 *  on an idle loop — tick-counted budgets are what made this suite flaky. */
async function waitUntil(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await tick()
  }
  return fn()
}

async function waitFor(file, timeoutMs = 5000) {
  const ok = await waitUntil(() => existsSync(file), timeoutMs)
  return ok
}

/** Poll until the workspace claim names `token` (the execute-time claim is
 *  fire-and-forget, so a fixed-tick drain cannot prove the write landed). */
async function waitForClaim(root, token, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const claim = await readActiveInstance(root)
    if (claim !== undefined && claim.instanceToken === token) return claim
    await tick()
  }
  return undefined
}

const REPORT = { summary: '完成', done: false, artifacts: [], evidence: 'e', nextStepThoughts: [] }
const CONTINUE_RESULT = {
  round: 1,
  report: REPORT,
  verdict: { met: false, criteria: [], gaps: ['缺口甲'], goalItselfQuestionable: false },
  triage: { auto: [], defer: [], reject: [], human: [] },
}

// === 8 (first — the primitive everything else builds on): module isolation ===
{
  const fresh = await import('../src/index.ts?v36probe')
  assert.notEqual(fresh.INSTANCE_TOKEN, INSTANCE_TOKEN, 're-import: distinct INSTANCE_TOKEN (reload = new identity)')
  assert.ok(fresh.INSTANCE_SEQUENCE > INSTANCE_SEQUENCE, 'same-process re-import: incarnation sequence strictly increases (same-ms tiebreak)')
  assert.equal(typeof INSTANCE_TOKEN, 'string')
  assert.ok(INSTANCE_TOKEN.length >= 32, 'token is collision-free (uuid-sized)')
  console.log('✓ 8 module re-import yields a distinct INSTANCE_TOKEN + strictly newer INSTANCE_SEQUENCE (the reload primitive)')
}

// === 1+2. decision-path zombie settle: zero disk mutation, salvage survives ==
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36a-'))
  const sessionId = 'sess-v36a'
  // generation A: launch a background round under noticePolicy 'decision'
  const genA = fakeHost(fakeEngine(), { sessionId, root, config: { noticePolicy: 'decision' } })
  const started = await genA.tools[0].execute({
    action: 'start', title: '僵尸守卫任务', brief: '委托书Z', depth: 'quick', executor: 'ephemeral',
  }, genA.exec)
  assert.equal(started.round, 1)
  const journalPath = roundJournalPath(root, started.goalId, 1)
  assert.ok(await waitFor(journalPath), 'round-1 journal written at launch')
  // the launch ALSO claimed the workspace for generation A
  const claimA = await waitForClaim(root, INSTANCE_TOKEN)
  assert.ok(claimA !== undefined, 'active-instance.json written at first touch')
  assert.equal(claimA.instanceToken, INSTANCE_TOKEN, 'generation A owns the claim')

  // generation B: the hot reload — a genuinely fresh module instance
  const fresh = await import('../src/index.ts?v36genB')
  assert.notEqual(fresh.INSTANCE_TOKEN, INSTANCE_TOKEN)
  const genB = fakeHost(fakeEngine(), { sessionId, root, applyFn: fresh.apply, config: { noticePolicy: 'decision' } })
  const list = await genB.tools[0].execute({ action: 'list' }, genB.exec)
  const row = list.board.find((g) => g.goalId === started.goalId)
  assert.equal(row.status, 'paused', 'generation B reconciles the fake running to paused')
  assert.equal(row.interrupted, true, 'interrupted marker present')
  assert.match(row.pausedNote, /journal\.json/, 'salvage note names the journal path')
  // generation B now owns the claim — poll: the execute-time claim write is
  // fire-and-forget and MUST have landed before the zombie is allowed to
  // settle below (otherwise the test would measure the pre-claim window,
  // not the fence).
  const claimB = await waitForClaim(root, fresh.INSTANCE_TOKEN)
  assert.ok(claimB !== undefined, 'generation B owns the claim after its first touch')
  assert.notEqual(claimB.instanceToken, INSTANCE_TOKEN, 'claim switched instances')

  // Snapshot the disk state the zombie must not touch.
  const journalBefore = await readFile(journalPath, 'utf8')
  const boardFile = join(root, '.cybernetics', `board-${sessionId}.json`)
  const boardBefore = await readFile(boardFile, 'utf8')
  assert.ok(boardBefore.includes('"interrupted"'), 'board snapshot carries the interruption')
  const runsBefore = genA.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs.length

  // THE ZOMBIE WAKES: generation A's round settles NOW (after the reload).
  genA.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs[0].settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  await drain()

  // 1. zero disk mutation by the zombie
  assert.ok(!existsSync(roundLogPath(root, started.goalId, 1)), 'zombie fold wrote NO round record')
  assert.ok(existsSync(journalPath), 'zombie did NOT delete the salvage journal')
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore, 'journal byte-identical after the zombie settle')
  assert.equal(await readFile(boardFile, 'utf8'), boardBefore, 'board snapshot byte-identical — zombie publishBoard suppressed')
  assert.equal(
    genA.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs.length,
    runsBefore,
    'zombie did NOT launch a parallel round N+1 (decision continue chain suppressed)',
  )
  // the zombie noticed: exactly one fallback notice went out on genA's parent
  assert.equal(genA.steered.length + genA.followups.length, 1, 'zombie still sends ONE notice (allowed: memory/notice only)')
  const notice = genA.steered[0] ?? genA.followups[0]
  assert.match(notice.content[0].text, /collect/, 'the notice nudges the session agent to collect')
  console.log('✓ 1 decision-path zombie settle: no round record, journal+board byte-identical, no N+1 launch, one fallback notice')

  // the zombie KNOWS it is a zombie now (negative cache); the live instance does not
  assert.equal(isZombieForRoot(root), true, 'generation A (this module) diagnosed itself as the zombie')
  assert.equal(fresh.isZombieForRoot(root), false, 'generation B is not a zombie')

  // 2. the new instance's salvage surface survives the zombie settle
  const list2 = await genB.tools[0].execute({ action: 'list' }, genB.exec)
  const row2 = list2.board.find((g) => g.goalId === started.goalId)
  assert.equal(row2.status, 'paused')
  assert.equal(row2.interrupted, true, 'B still reports the interruption after the zombie settle')
  assert.match(row2.pausedNote, /journal\.json/, 'salvage pointer intact')
  assert.equal((await findInterruptedJournals(root, started.goalId)).length, 1, 'reconciliation scan still finds the interrupted round')
  await assert.rejects(
    () => genB.tools[0].execute({ action: 'collect', goalId: started.goalId }, genB.exec),
    (err) => {
      assert.match(err.message, /热重载\/宿主重启时中断/, 'collect on the live instance names the interruption')
      assert.match(err.message, /journal\.json/, 'collect carries the journal path')
      return true
    },
  )
  console.log('✓ 2 generation B interrupted state + journal salvage survive the zombie settle (collect error pointed)')

  // 3. the live instance keeps driving: restart folds normally afterwards
  const restarted = await genB.tools[0].execute({ action: 'start', goalId: started.goalId }, genB.exec)
  assert.equal(restarted.round, 2, 'B restarts the interrupted goal at round 2')
  const journal2Path = roundJournalPath(root, started.goalId, 2)
  assert.ok(await waitFor(journal2Path), 'round-2 journal written by the live instance')
  genB.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs.at(-1).settle({
    stopReason: 'completed',
    value: { ...CONTINUE_RESULT, round: 2 },
  })
  await drain()
  // noticePolicy 'decision': the background path folds silently — round-2
  // record lands without any collect round trip, journal 2 is retired,
  // round-1 journal stays as audit debris, and a round 3 auto-launched.
  assert.ok(await waitFor(roundLogPath(root, started.goalId, 2)), 'live instance folds round 2 normally')
  assert.ok(await waitUntil(() => !existsSync(journal2Path)), 'round-2 journal retired by the live fold')
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore, 'round-1 journal STILL untouched (audit debris)')
  console.log('✓ 3 live instance unaffected by the zombie: round 2 folds, journals lifecycle correct, debris preserved')
}

// === 4. healthy decision chain: zero regression on the normal path ============
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36b-'))
  const host = fakeHost(fakeEngine(), { sessionId: 'sess-v36b', root, config: { noticePolicy: 'decision' } })
  const engine = host.ctx.agentPresets.serviceFor(undefined, 'workflowEngine')
  const started = await host.tools[0].execute({ action: 'start', title: '健康链', brief: 'b', depth: 'quick', executor: 'ephemeral' }, host.exec)
  const j1 = roundJournalPath(root, started.goalId, 1)
  assert.ok(await waitFor(j1), 'round-1 journal at launch')
  // round 1 continues → silent relaunch, same as v0.26/v0.36 behavior
  engine.runs[0].settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  assert.ok(await waitUntil(() => engine.runs.length === 2), 'continue decision silently launched round 2 (healthy chain)')
  assert.ok(await waitFor(roundLogPath(root, started.goalId, 1)), 'round-1 record written by the healthy fold')
  assert.ok(await waitUntil(() => !existsSync(j1)), 'round-1 journal retired by the healthy fold')
  const record1 = JSON.parse(await readFile(roundLogPath(root, started.goalId, 1), 'utf8'))
  assert.equal(record1.journalArchived, true, 'journalArchived audit flag intact')
  // the healthy instance is NEVER a zombie for its own workspace
  assert.equal(isZombieForRoot(root), false, 'healthy instance never self-marks as zombie')
  // round 2 pauses (human-input): folded silently with ONE pause notice
  engine.runs[1].settle({
    stopReason: 'completed',
    value: {
      round: 2, report: REPORT,
      verdict: { met: false, criteria: [], gaps: [], goalItselfQuestionable: false },
      triage: { auto: [], defer: [], reject: [], human: [{ question: '部署窗口？' }] },
    },
  })
  assert.ok(await waitFor(roundLogPath(root, started.goalId, 2)), 'round-2 record written')
  assert.ok(await waitUntil(() => host.steered.length + host.followups.length === 1), 'exactly one pause notice on the healthy chain')
  assert.equal(host.steered.length + host.followups.length, 1, 'exactly one pause notice')
  assert.equal(engine.runs.length, 2, 'pause decision: no further auto rounds')
  console.log('✓ 4 healthy decision chain unchanged: silent continue, journal lifecycle, pause fold + one notice')
}

// === 5. insert-policy zombie: no disk mutation either =========================
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36c-'))
  const sessionId = 'sess-v36c'
  const genA = fakeHost(fakeEngine(), { sessionId, root }) // default noticePolicy 'insert'
  const started = await genA.tools[0].execute({ action: 'start', title: '插入策略僵尸', brief: 'b', depth: 'quick', executor: 'ephemeral' }, genA.exec)
  const journalPath = roundJournalPath(root, started.goalId, 1)
  assert.ok(await waitFor(journalPath))
  const fresh = await import('../src/index.ts?v36genC')
  const genB = fakeHost(fakeEngine(), { sessionId, root, applyFn: fresh.apply })
  await genB.tools[0].execute({ action: 'list' }, genB.exec) // claims + reconciles
  const journalBefore = await readFile(journalPath, 'utf8')
  const boardFile = join(root, '.cybernetics', `board-${sessionId}.json`)
  const boardBefore = await readFile(boardFile, 'utf8')

  genA.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs[0].settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  await drain()
  assert.ok(!existsSync(roundLogPath(root, started.goalId, 1)), 'insert-path zombie wrote no round record')
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore, 'journal untouched')
  assert.equal(await readFile(boardFile, 'utf8'), boardBefore, 'board snapshot untouched')
  // the legacy notice DOES go out (insert policy sends it regardless — memory-only, allowed)
  assert.equal(genA.steered.length + genA.followups.length, 1, 'insert-path zombie: legacy collect notice still sent')
  console.log('✓ 5 insert-policy zombie settle: zero disk mutation, legacy notice preserved')
}

// === 5b. insert-policy collect reaching the zombie: pure-memory fold, zero disk =
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36c2-'))
  const sessionId = 'sess-v36c2'
  const genA = fakeHost(fakeEngine(), { sessionId, root }) // default noticePolicy 'insert'
  const started = await genA.tools[0].execute({ action: 'start', title: '僵尸 collect', brief: 'b', depth: 'quick', executor: 'ephemeral' }, genA.exec)
  const journalPath = roundJournalPath(root, started.goalId, 1)
  assert.ok(await waitFor(journalPath))
  const fresh = await import('../src/index.ts?v36genC2')
  const genB = fakeHost(fakeEngine(), { sessionId, root, applyFn: fresh.apply })
  await genB.tools[0].execute({ action: 'list' }, genB.exec) // claims + reconciles
  const journalBefore = await readFile(journalPath, 'utf8')
  const boardFile = join(root, '.cybernetics', `board-${sessionId}.json`)
  const boardBefore = await readFile(boardFile, 'utf8')

  genA.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs[0].settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  await drain()
  assert.equal(genA.steered.length + genA.followups.length, 1, 'the insert-policy settle notice went out')
  // The stale registration is still callable and the handle is still in the
  // zombie module's memory map. collect must therefore remain useful as a
  // pure-memory readback while every durable write is fenced off.
  const collected = await genA.tools[0].execute({ action: 'collect', goalId: started.goalId }, genA.exec)
  assert.equal(collected.decision.action, 'continue', 'zombie collect still computes the in-memory decision')
  assert.ok(!existsSync(roundLogPath(root, started.goalId, 1)), 'zombie collect wrote no round record')
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore, 'zombie collect did not retire the salvage journal')
  assert.equal(await readFile(boardFile, 'utf8'), boardBefore, 'zombie collect did not overwrite the reconciled board')
  assert.equal(genA.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs.length, 1, 'zombie collect launched no extra round')
  assert.equal(genA.steered.length + genA.followups.length, 1, 'zombie collect itself sends no additional notice')
  console.log('✓ 5b insert-policy zombie collect: memory-only decision, no round/journal/board mutation')
}

// === 5c. zombie revise: no revision audit, no successor journal/launch =========
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36c3-'))
  const sessionId = 'sess-v36c3'
  const genA = fakeHost(fakeEngine(), { sessionId, root, config: { noticePolicy: 'decision' } })
  const started = await genA.tools[0].execute({ action: 'start', title: '僵尸 revise', brief: 'b', depth: 'quick', executor: 'ephemeral' }, genA.exec)
  const journalPath = roundJournalPath(root, started.goalId, 1)
  assert.ok(await waitFor(journalPath))
  const fresh = await import('../src/index.ts?v36genC3')
  const genB = fakeHost(fakeEngine(), { sessionId, root, applyFn: fresh.apply, config: { noticePolicy: 'decision' } })
  await genB.tools[0].execute({ action: 'list' }, genB.exec) // claims + reconciles
  const boardFile = join(root, '.cybernetics', `board-${sessionId}.json`)
  const boardBefore = await readFile(boardFile, 'utf8')
  const journalBefore = await readFile(journalPath, 'utf8')
  const journalsBefore = (await readdir(join(root, '.cybernetics'))).filter((name) => name.endsWith('.journal.json'))

  await assert.rejects(
    () => genA.tools[0].execute({
      action: 'revise', goalId: started.goalId, reason: '热重载后修正目标', brief: '新的委托书', abortPrevious: false,
    }, genA.exec),
    (err) => {
      assert.match(err.message, /no longer the active instance/, 'zombie revise is hard-refused at the launch fence')
      return true
    },
  )
  const namesAfter = await readdir(join(root, '.cybernetics'))
  assert.ok(!namesAfter.some((name) => name.startsWith('revisions-')), 'zombie revise wrote no revision audit line')
  assert.deepEqual(
    namesAfter.filter((name) => name.endsWith('.journal.json')).sort(),
    journalsBefore.sort(),
    'zombie revise wrote no successor launch journal',
  )
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore, 'original salvage journal untouched')
  assert.equal(await readFile(boardFile, 'utf8'), boardBefore, 'reconciled board untouched')
  assert.equal((await readActiveInstance(root)).instanceToken, fresh.INSTANCE_TOKEN, 'claim still owned by the live instance')
  console.log('✓ 5c zombie revise: launch hard-refused; revision audit/journal/board/claim untouched')
}

// === 6. backward compat: no active-instance file → claimed on first touch =====
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36d-'))
  assert.ok(!existsSync(activeInstancePath(root)), 'legacy workspace: no claim file initially')
  const host = fakeHost(fakeEngine(), { sessionId: 'sess-v36d', root })
  // even a no-op 'list' establishes the claim (execute-time claim)
  await host.tools[0].execute({ action: 'list' }, host.exec)
  const claim = await waitForClaim(root, INSTANCE_TOKEN)
  assert.ok(claim !== undefined, 'claim file created on first touch')
  assert.equal(claim.version, 1)
  assert.equal(claim.instanceToken, INSTANCE_TOKEN, 'claim carries this instance token')
  assert.equal(claim.epoch, INSTANCE_EPOCH, 'claim carries the instance epoch')
  assert.equal(claim.instanceSeq, INSTANCE_SEQUENCE, 'claim carries the same-process incarnation sequence')
  assert.equal(claim.pid, process.pid, 'claim carries the pid')
  assert.ok(typeof claim.claimedAt === 'number' && claim.claimedAt > 0, 'claim carries claimedAt')
  // corrupt claim file → fail-open (writes still allowed, no zombie verdict)
  await writeFile(activeInstancePath(root), '{not json', 'utf8')
  assert.equal(isZombieForRoot(root), false, 'corrupt claim file never yields a zombie verdict (fail-open)')
  console.log('✓ 6 legacy workspace initializes the claim on first touch; corrupt claim fails open')
}

// === 7. cancel path on the live instance: no false interrupted after reload ===
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36e-'))
  const sessionId = 'sess-v36e'
  const host = fakeHost(fakeEngine(), { sessionId, root })
  const started = await host.tools[0].execute({ action: 'start', title: '将被取消', brief: 'b', depth: 'quick', executor: 'ephemeral' }, host.exec)
  const journalPath = roundJournalPath(root, started.goalId, 1)
  assert.ok(await waitFor(journalPath))
  await host.tools[0].execute({ action: 'cancel', goalId: started.goalId }, host.exec)
  await drain()
  const collected = await host.tools[0].execute({ action: 'collect', goalId: started.goalId }, host.exec)
  assert.equal(collected.decision.reason, 'failed', 'cancelled round folds as failed on the live instance')
  assert.ok(!existsSync(journalPath), 'journal retired — the fold owned the write (guard passed trivially)')
  assert.ok(existsSync(roundLogPath(root, started.goalId, 1)), 'round record written for the cancelled fold')
  // reload: the cancelled-and-folded goal must NOT come back as interrupted
  const fresh = await import('../src/index.ts?v36genE')
  const gen2 = fakeHost(fakeEngine(), { sessionId, root, applyFn: fresh.apply })
  const list = await gen2.tools[0].execute({ action: 'list' }, gen2.exec)
  const row = list.board.find((g) => g.goalId === started.goalId)
  assert.ok(row, 'goal restored')
  assert.equal(row.interrupted, undefined, 'no false interrupted marker after a clean cancel+fold')
  assert.notEqual(row.status, 'running', 'never a fake running')
  console.log('✓ 7 cancel path: live fold retires journal; reload sees no false interruption')
}

// === 9. write-once invariant: the zombie can never steal the claim back =======
{
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36f-'))
  const sessionId = 'sess-v36f'
  const genA = fakeHost(fakeEngine(), { sessionId, root })
  await genA.tools[0].execute({ action: 'list' }, genA.exec) // genA claims
  assert.ok((await waitForClaim(root, INSTANCE_TOKEN)) !== undefined, 'generation A claim landed')
  const fresh = await import('../src/index.ts?v36genF')
  const genB = fakeHost(fakeEngine(), { sessionId, root, applyFn: fresh.apply })
  await genB.tools[0].execute({ action: 'list' }, genB.exec) // genB claims (newer instance wins)
  const claimNow = await waitForClaim(root, fresh.INSTANCE_TOKEN)
  assert.ok(claimNow !== undefined, 'the newer instance owns the claim')
  // genA executes again (stale registration reaching the zombie): its token
  // must NOT reappear in the claim file — the write-once invariant holds even
  // when the zombie keeps receiving calls.
  await genA.tools[0].execute({ action: 'list' }, genA.exec)
  const claimAfter = await readActiveInstance(root)
  assert.equal(claimAfter.instanceToken, fresh.INSTANCE_TOKEN, 'zombie re-execution never steals the claim back')
  // and a zombie 'start' is hard-refused before any agent or journal exists —
  // the anti-parasite stop for user-driven paths that survive on stale
  // registrations.
  await assert.rejects(
    () => genA.tools[0].execute({ action: 'start', title: '僵尸启动', brief: 'b', depth: 'quick', executor: 'ephemeral' }, genA.exec),
    (err) => {
      assert.match(err.message, /no longer the active instance/, 'zombie launch hard-refused with a pointed error')
      return true
    },
  )
  assert.equal((await readActiveInstance(root)).instanceToken, fresh.INSTANCE_TOKEN, 'claim still owned by the live instance')
  assert.equal(isZombieForRoot(root), true, 'the zombie self-diagnosed on its guarded publish/launch path')
  console.log('✓ 9 write-once invariant: zombie never steals the claim back; zombie launch hard-refused')
}

// === 10. recency ordering: a NEWER foreign claim zombie-marks this instance ==
{
  // Simulates the anti-inversion window directly: the workspace claim names a
  // different token with a strictly newer epoch (a later reload whose claim
  // landed while this instance's own claim write failed/lost). The settle
  // continuation must self-mark zombie and write nothing — regardless of the
  // token tiebreak, because the epoch ordering alone decides.
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36g-'))
  const host = fakeHost(fakeEngine(), { sessionId: 'sess-v36g', root, config: { noticePolicy: 'decision' } })
  const started = await host.tools[0].execute({ action: 'start', title: '排序测试', brief: 'b', depth: 'quick', executor: 'ephemeral' }, host.exec)
  const journalPath = roundJournalPath(root, started.goalId, 1)
  assert.ok(await waitFor(journalPath))
  // overwrite the claim with a NEWER foreign instance (epoch strictly greater)
  await writeActiveInstance(root, { instanceToken: 'foreign-newer-instance-token', epoch: INSTANCE_EPOCH + 60_000 })
  const journalBefore = await readFile(journalPath, 'utf8')
  host.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs[0].settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  await drain()
  assert.ok(!existsSync(roundLogPath(root, started.goalId, 1)), 'a newer foreign claim suppresses the fold writes')
  assert.equal(await readFile(journalPath, 'utf8'), journalBefore, 'journal untouched under the foreign claim')
  assert.equal(isZombieForRoot(root), true, 'instance self-marks zombie against a newer foreign epoch')
  // and an OLDER foreign claim does NOT freeze this instance (transient-loss
  // window: fail-open for the rightful owner — the pre-v0.37 race at worst)
  const root2 = await mkdtemp(join(tmpdir(), 'cyb-v36h-'))
  const host2 = fakeHost(fakeEngine(), { sessionId: 'sess-v36h', root: root2, config: { noticePolicy: 'decision' } })
  const started2 = await host2.tools[0].execute({ action: 'start', title: '排序测试2', brief: 'b', depth: 'quick', executor: 'ephemeral' }, host2.exec)
  const journal2 = roundJournalPath(root2, started2.goalId, 1)
  assert.ok(await waitFor(journal2))
  await writeActiveInstance(root2, { instanceToken: 'foreign-older-instance-token', epoch: INSTANCE_EPOCH - 60_000 })
  host2.ctx.agentPresets.serviceFor(undefined, 'workflowEngine').runs[0].settle({ stopReason: 'completed', value: { ...CONTINUE_RESULT } })
  await drain()
  assert.ok(await waitFor(roundLogPath(root2, started2.goalId, 1)), 'an older foreign claim does NOT freeze the rightful owner (fold proceeds)')
  assert.equal(isZombieForRoot(root2), false, 'no zombie verdict against an older epoch')
  console.log('✓ 10 recency ordering: newer foreign epoch zombie-marks; older foreign epoch never freezes')
}

// === 11. concurrent first claims: the newer same-process instance owns the result =
{
  // The process-global claim mutex exists for the hot-reload race in which
  // BOTH generations touch the workspace before either first claim lands.
  // Even when the exact IO interleaving is scheduler-dependent, the terminal
  // ownership invariant is not: generation B must own the claim, never the
  // older generation that happened to write last.
  const root = await mkdtemp(join(tmpdir(), 'cyb-v36i-'))
  const sessionId = 'sess-v36i'
  const genA = fakeHost(fakeEngine(), { sessionId, root })
  const fresh = await import('../src/index.ts?v36genI')
  const genB = fakeHost(fakeEngine(), { sessionId, root, applyFn: fresh.apply })
  await Promise.all([
    genA.tools[0].execute({ action: 'list' }, genA.exec),
    genB.tools[0].execute({ action: 'list' }, genB.exec),
  ])
  const claim = await readActiveInstance(root)
  assert.equal(claim.instanceToken, fresh.INSTANCE_TOKEN, 'concurrent first claims settle on the newer same-process instance')
  assert.equal(claim.instanceSeq, fresh.INSTANCE_SEQUENCE, 'the winning claim carries the newer incarnation sequence')
  console.log('✓ 11 concurrent first claims: newer same-process instance owns the terminal claim')
}

console.log('\nv36 zombie-instance guard: all assertions passed (decision/insert zombie no-op, zombie collect memory-only, revision audit fenced, salvage preserved, healthy chain unchanged, backward compat, cancel path, write-once)')