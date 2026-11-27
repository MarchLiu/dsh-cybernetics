/**
 * Canonical round prompts + output schemas (v0.33): the pure data the
 * task/verify/triage agents are driven with, extracted verbatim from
 * `workflows/round.js` so the DIRECT executor (src/direct-executor.ts) and
 * the workflow VM script can never drift apart in semantics.
 *
 * Why not an import in round.js: the workflow runtime executes round.js as a
 * self-contained script string inside its VM (`new AsyncFunction('agent',
 * 'phase', 'args', 'log', code)` shape) — it has no module system and no
 * filesystem. round.js therefore keeps its own inline copies, and
 * `test/v33-direct-executor.mjs` pins byte-level sync by RUNNING round.js in
 * the same AsyncFunction harness and comparing every captured prompt string
 * and schema object against these builders. A drift in either direction
 * fails the test loudly instead of silently diverging the two executors.
 *
 * Coverage: the NORMAL path only (task prompt, verify prompt, triage prompt,
 * plus the quick-depth derived verdict). The taskReport short-circuit path
 * (round.js:173-243) is the persistent substrate's seam — verify/triage for a
 * persistent teammate intentionally stay on the workflow engine, so the
 * direct executor never consumes those variants and they are not
 * canonicalized here.
 *
 * The schema objects are the exact literals round.js passes to agent() —
 * including its internal inconsistencies, which are faithfully preserved:
 * the normal-path triage schema reuses `stepsItem` (auto/defer/reject/human
 * all accept an optional `question`), and no $ref/$defs anywhere (the
 * enforced schema subset rejects them).
 * @module dsh-cybernetics/round-prompts
 */

/** Inputs every prompt builder shares (the workflow args subset). */
export interface RoundPromptInput {
  /** The durable goal objective. */
  objective: string
  /** This round's bounded subgoal. */
  subgoal: string
  /** Per-round detailed work order; falls back to the objective. */
  brief?: string
  /** Carried context: what previous rounds verifiably finished. */
  doneSummary: string
}

/** One triaged step; shared by the four triage buckets (plain data, no $ref). */
export const stepsItem = {
  type: 'object', additionalProperties: false,
  required: ['step', 'rationale'],
  properties: { step: { type: 'string' }, rationale: { type: 'string' }, question: { type: 'string' } },
} as const

/** Output schema of the task agent's report (round.js:276-285 verbatim). */
export const taskReportOutputSchema = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'done', 'artifacts', 'evidence', 'nextStepThoughts'],
  properties: {
    summary: { type: 'string' }, done: { type: 'boolean' },
    artifacts: { type: 'array', items: { type: 'string' } },
    evidence: { type: 'string' },
    nextStepThoughts: { type: 'array', items: { type: 'string' } },
  },
} as const

/** Output schema of the verify agent's verdict (round.js:326-339 verbatim). */
export const verdictOutputSchema = {
  type: 'object', additionalProperties: false,
  required: ['met', 'criteria', 'gaps', 'goalItselfQuestionable'],
  properties: {
    met: { type: 'boolean' },
    criteria: { type: 'array', items: {
      type: 'object', additionalProperties: false,
      required: ['criterion', 'pass', 'evidence'],
      properties: { criterion: { type: 'string' }, pass: { type: 'boolean' }, evidence: { type: 'string' } },
    } },
    gaps: { type: 'array', items: { type: 'string' } },
    goalItselfQuestionable: { type: 'boolean' },
  },
} as const

/** Output schema of the triage agent (round.js:363-374 verbatim, stepsItem inlined). */
export const triageOutputSchema = {
  type: 'object', additionalProperties: false,
  required: ['auto', 'defer', 'reject', 'human'],
  properties: {
    // NOTE: no $ref/$defs — the engine's enforced schema subset rejects them; inline instead.
    auto: { type: 'array', items: stepsItem },
    defer: { type: 'array', items: stepsItem },
    reject: { type: 'array', items: stepsItem },
    human: { type: 'array', items: stepsItem },
  },
} as const

/**
 * The task agent's work-order prompt (round.js:253-275 verbatim).
 * `workOrder` resolution is part of the template contract: brief wins when
 * non-blank, otherwise the durable objective.
 */
export function buildTaskPrompt(input: RoundPromptInput): string {
  const workOrder = (input.brief && input.brief.trim()) || input.objective
  return [
    `你是一个独立的 task agent：不继承任何对话历史，从零开始工作。`,
    `下面这份工作委托书是你可以获得的全部任务信息，它被要求详细到足以让你独立完成当前工作；`,
    `如委托书与现实不符，以工作区/代码/工具的真实状态为准，并把偏差写进报告。`,
    ``,
    `【工作委托书】`,
    workOrder,
    ``,
    `【本轮子目标（在委托书范围内的本轮边界）】`,
    input.subgoal || '（未单独给出：以委托书的下一步未完成项为准）',
    ``,
    `【已完成的既往工作摘要（不要重做，但可依赖其产物）】`,
    input.doneSummary || '（无，这是第一轮）',
    ``,
    `【执行纪律】`,
    `- 你不是在写计划：必须实际调用工具完成工作（读写代码、运行命令、执行测试），产出真实的磁盘/服务状态变化。`,
    `- 完成的判定是可验证的：每项交付都要有可复现证据（命令输出、测试结果、文件路径），不接受"应该可以了"。`,
    `- 被环境阻塞（依赖缺失、权限不足、需要人类决策）时如实停止并在 nextStepThoughts/human 线索中写明阻塞点，不要伪装完成。`,
    ``,
    `完成后交付：summary、done、artifacts、evidence、nextStepThoughts。`,
    `nextStepThoughts 只记录"值得做但超出本轮子目标"的后续工作线索，不要执行它们。`,
  ].join('\n')
}

/**
 * The verify agent's prompt (round.js:312-325 verbatim). Note the template
 * interpolations are part of the contract: the objective/brief/subgoal lines
 * carry their values INLINE (not as sections), and the brief line collapses
 * to an empty string when there is no work order.
 */
export function buildVerifyPrompt(input: RoundPromptInput, report: unknown): string {
  return [
    `你是 verify agent，独立验收 task agent 的交付。你只对照目标判定达成度，把目标拆成可判定的方面逐条列出并判定，每个判断必须给出证据；`,
    `不重做工作，不接受"大概完成了"。`,
    ``,
    `总目标：${input.objective}`,
    input.brief ? `本轮工作委托书：${input.brief}` : '',
    `本轮子目标：${input.subgoal}`,
    ``,
    `task agent 交付报告：`,
    JSON.stringify(report, null, 2),
    ``,
    `若你认为是目标本身有问题（而非执行缺口），置 goalItselfQuestionable=true。`,
  ].join('\n')
}

/**
 * The triage agent's prompt (round.js:348-362 verbatim). Interpolations are
 * part of the contract: the verdict line is a one-line met/gaps summary and
 * the numbered thought list comes from the task report's nextStepThoughts.
 */
export function buildTriagePrompt(
  input: RoundPromptInput,
  report: { nextStepThoughts?: unknown },
  verdict: { met?: unknown; gaps?: unknown },
): string {
  const gaps = Array.isArray(verdict.gaps) ? verdict.gaps : []
  const thoughts = Array.isArray(report.nextStepThoughts) ? report.nextStepThoughts : []
  return [
    `你是 goal agent。对 task agent 提出的后续工作线索做三分拣：`,
    `- auto：目标内、低风险、可自动执行的下一步工作`,
    `- defer：可能值得做但需要更多信息或更好时机，排入队列`,
    `- reject：与目标无关或明显不值得，驳回并说明理由`,
    `- human：影响目标方向、超出授权范围、或需要用户裁量的事项，写出具体问题`,
    `分拣纪律：宁可多给 human，不许把方向性改动归入 auto。`,
    ``,
    `总目标：${input.objective}`,
    `verify 结果：${verdict.met ? '已达成' : `未达成，缺口：${gaps.join('；')}`}`,
    ``,
    `待分拣线索：`,
    ...thoughts.map((s, i) => `${i + 1}. ${String(s)}`),
  ].join('\n')
}

/**
 * The quick-depth derived verdict (round.js:295-308 verbatim): no verify
 * agent runs, so the verdict is derived from the task report alone and the
 * triage buckets are empty.
 */
export function deriveQuickVerdict(report: { done?: unknown }) {
  return {
    met: report.done === true,
    quick: true,
    criteria: [],
    gaps: report.done === true ? [] : ['task agent 报告 done=false（quick 轮无 verify，详见 report）'],
    goalItselfQuestionable: false,
  }
}

/** The empty triage shape quick rounds and null-triage fallbacks carry (round.js verbatim). */
export function emptyTriage() {
  return { auto: [], defer: [], reject: [], human: [] }
}
