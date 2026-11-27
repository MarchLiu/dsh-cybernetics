// Offline harness test for dsh-cybernetics v0.31: collaboration-smoothness
// fixes for the sync-round / collect-misuse seam.
//   A. a blocking `action: "round"` result carries `roundFile` — the absolute
//      path of `.cybernetics/round-<goalId>-<N>.json` plus a trimmed
//      report.summary — and `render` surfaces both.
//   B. `collect` on a goal with no background round fails with an ACTIONABLE
//      error: names the action="start" pairing and points at the round file.
// Run: node test/v31-round-file-hint.mjs

import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'

// --- fake workflow engine (same shape as test/v03-offline.mjs) ---------------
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
        disposed: false,
        settle(value) { settle(value) },
        cancel(reason) { run.cancelled = true; settle({ stopReason: 'cancelled', error: reason }) },
        async dispose() { run.disposed = true },
      }
      runs.push(run)
      return run
    },
  }
}

function fakeHost(engine) {
  const tools = []
  const parent = { session: { id: 'sess-v31' }, followup() {} }
  const rootPromise = mkdtemp(join(tmpdir(), 'cyb-test-'))
  const ctx = {
    tools: { register: (d) => { tools.push(d); return () => {} } },
    systemPrompt: { section() {}, getSectionOrder: () => 0 },
    goals: { get: () => null },
    workingDirectory: { get: () => '__PENDING__' },
    agentPresets: { serviceFor: (_agent, name) => (name === 'workflowEngine' ? engine : undefined) },
  }
  return { ctx, tools, parent, rootPromise }
}

const engine = fakeEngine()
const { ctx, tools, parent, rootPromise } = fakeHost(engine)
const root = await rootPromise
ctx.workingDirectory = { get: () => root }
apply(ctx, {})
const tool = tools[0]
const exec = { agent: parent, signal: undefined }

// 1. blocking round on a fresh goal; settle met → pause(met)
const p = tool.execute({ action: 'round', title: '同步轮测试', brief: '委托书：验证 roundFile 暴露', executor: 'ephemeral' }, exec)
const before = engine.runs.length
for (let i = 0; i < 100 && engine.runs.length === before; i++) {
  await new Promise((r) => setImmediate(r))
}
const run = engine.runs.at(-1)
const goalId = run.request.args.goalId ?? null
run.settle({
  stopReason: 'completed',
  value: {
    round: 1,
    report: { summary: '全部验收通过：roundFile 路径与摘要均已暴露', done: true, artifacts: [], evidence: 'e', nextStepThoughts: [] },
    verdict: { met: true, criteria: [], gaps: [], goalItselfQuestionable: false },
    triage: { auto: [], defer: [], reject: [], human: [] },
  },
})
const out = await p
assert.equal(out.decision.action, 'pause')
assert.equal(out.decision.reason, 'met')
const gid = out.goalId

// 2. roundFile: absolute path of the round record + trimmed summary
{
  assert.ok(out.roundFile, 'sync round result carries roundFile')
  assert.equal(out.roundFile.path, join(root, '.cybernetics', `round-${gid}-1.json`))
  assert.ok(out.roundFile.path.startsWith('/'), 'path is absolute (or workspace-resolved)')
  assert.equal(out.roundFile.reportSummary, '全部验收通过：roundFile 路径与摘要均已暴露')
  const record = JSON.parse(await (await import('node:fs/promises')).readFile(out.roundFile.path, 'utf8'))
  assert.equal(record.round, 1, 'round record on disk is readable at the advertised path')
  console.log('✓ 1-2 blocking round: roundFile.path + reportSummary point at the on-disk record')
}

// 3. render surfaces the path and summary on top of the decision line
{
  const rendered = tool.output.render(null, out)
  const text = rendered.map((r) => r.text).join('\n')
  assert.match(text, /暂停（met）/)
  assert.match(text, new RegExp(out.roundFile.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'render names the round file path')
  assert.match(text, /task report 摘要/, 'render quotes the report summary')
  console.log('✓ 3 render: decision line + round file path + report summary')
}

// 4. collect misuse on that goal (no background round) → actionable error
{
  await assert.rejects(
    () => tool.execute({ action: 'collect', goalId: gid }, exec),
    (err) => {
      const msg = String(err?.message ?? err)
      assert.match(msg, /no background round to collect/)
      assert.match(msg, /action="start"/, 'error names the start pairing')
      assert.match(msg, /同步 action="round"/, 'error explains the sync path')
      assert.ok(msg.includes(`round-${gid}-1.json`), 'error points at the existing round file')
      return true
    },
  )
  console.log('✓ 4 collect misuse: actionable error names start pairing + round file')
}

// 5. collect misuse on a goal with NO round history → still actionable, no file hint
{
  const before = engine.runs.length
  const q = tool.execute({ action: 'round', title: '零轮目标', brief: '委托书C', executor: 'ephemeral' }, exec)
  for (let i = 0; i < 100 && engine.runs.length === before; i++) await new Promise((r) => setImmediate(r))
  engine.runs.at(-1).settle({ stopReason: 'failed', error: 'boom' })
  const failed = await q
  await assert.rejects(
    () => tool.execute({ action: 'collect', goalId: failed.goalId }, exec),
    (err) => {
      const msg = String(err?.message ?? err)
      assert.match(msg, /action="start"/)
      return true
    },
  )
  console.log('✓ 5 collect misuse (no round file): error stays actionable')
}

// 6. start + collect on a background round: the folded collect result carries
//    the same roundFile pointer (path + report summary) as the sync path
{
  const started = await tool.execute({ action: 'start', title: '后台轮', brief: '委托书D', executor: 'ephemeral' }, exec)
  const runBg = engine.runs.at(-1)
  runBg.settle({
    stopReason: 'completed',
    value: {
      round: 1,
      report: { summary: '后台轮摘要：collect 同样暴露 roundFile', done: true, artifacts: [], evidence: 'e', nextStepThoughts: [] },
      verdict: { met: true, criteria: [], gaps: [], goalItselfQuestionable: false },
      triage: { auto: [], defer: [], reject: [], human: [] },
    },
  })
  // wait for the settled flag to flip inside the background harness
  for (let i = 0; i < 200; i += 1) await new Promise((r) => setImmediate(r))
  const collected = await tool.execute({ action: 'collect', goalId: started.goalId }, exec)
  assert.equal(collected.decision.reason, 'met')
  assert.ok(collected.roundFile, 'collect result carries roundFile')
  assert.equal(collected.roundFile.path, join(root, '.cybernetics', `round-${started.goalId}-1.json`))
  assert.equal(collected.roundFile.reportSummary, '后台轮摘要：collect 同样暴露 roundFile')
  const rendered = tool.output.render(null, collected)
  const text = rendered.map((r) => r.text).join('\n')
  assert.match(text, /task report 摘要/, 'collect render also quotes the report summary')
  console.log('✓ 6 start+collect: folded background round carries roundFile path + summary')
}

console.log('\nAll v31 round-file-hint checks passed.')
