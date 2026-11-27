# Direct executor：live 探针方案 + 接口设计草案（v0.32 step 1 产物）

> 状态：探针离线验证已完成（`test/v32-direct-probe.mjs` 全绿，17 项断言覆盖 spec 透传 / structured 两态 / 取消语义 / 能力探针四个维度）。本文档是后续轮次的工作底稿：**live 探针方案**（§1，下一轮执行，需要用户配合）与 **direct executor 接口设计草案**（§2，再下一轮实现）。实现轮次开始时应先重读本文件并核对宿主版本是否漂移。
>
> 证据基线：宿主契约来自 `@deepseek-ai/dsh-subagent` 的 `lib/types/types.d.ts` 与 `lib/types/index.d.ts`（0.2.2-rc.5 装机版）；离线调用面固定在 `src/direct-probe.ts`。

---

## §1 Live 探针方案（端到端验证，下一轮执行）

### 1.1 目标

在真实 DSH web 宿主里验证 `ctx.subagents.startActivation` 从插件上下文调用的真实行为，确认离线 mock 固定的四个行为维度在 live 环境全部成立。任何一项不符，direct executor 设计必须按实测修正。

### 1.2 前置条件（需要用户配合的动作）

1. 插件源码已含 `src/direct-probe.ts`（本轮已落地；宿主 watch 会热重载 src——**不需要**重新打包/重装）。
2. 用户确认宿主已重载插件（或手动在 Web GUI 触发一次会话内 cybernetics 调用以确认插件存活）。
3. 探针执行本身只读、零副作用：起一个随即结束的子会话（prompt 要求它立即返回一个微小 JSON），观察链路然后让它消亡。

### 1.3 触发方式（三选一，按侵入性排序）

- **方案 A（首选，零新增代码）**：复用 persistent executor 的调试路径不可行（它走 Agent Teams）。改为在仓库写一个**临时调试脚本** `scripts/live-probe.mjs`，由用户（或经用户许可的会话 agent）在 DSH 宿主进程内以 `--import` 方式注入执行不可行——插件跑在宿主进程里，外部脚本进不去。**因此实际可行路径是方案 B**。
- **方案 B（推荐）**：在插件里加一个**临时的、配置门控的调试入口**——例如复用现有 `cybernetics` 工具的一个隐藏参数（或一个独立的 `cyberneticsProbe` 调试工具，仅在 `config.directProbe === true` 时注册），调用它以最小 spec 执行一次 `startDirectActivation`，把返回的 `{childId, name, result}` 关键字段写进 `.cybernetics/probe-live-<ts>.json`。探针代码本身已在 `src/direct-probe.ts`，入口只是薄薄一层接线；探针完成后该入口可以保留为永久诊断能力（默认关闭）。
- **方案 C（最重）**：用一次真实的 quick 轮做探针——但 quick 轮走的是 workflow 路径，验证不了 direct 调用面，**不满足探针目的**，仅可作对照组。

### 1.4 探针 spec（最小但覆盖全部维度）

```
prompt: 立即用单行 JSON 回答 {"probe":"ok"}，不要做任何其他事
outputSchema: { type:'object', required:['probe'], additionalProperties:false, properties:{ probe:{type:'string'} } }
agentOptions: { reasoningEffort: 'low' }   // 用最低档位，省钱；改用 high 可对照 effort 差异
agentPreset: 不设置（第一轮）；第二轮可加一个只读 preset 验证隔离
backend: 'spawn', delivery: 'caller'
label: 'cyb-live-probe'
```

### 1.5 验收检查清单（live 执行时逐项核对）

| # | 检查项 | 验证方法 | 通过标准 |
|---|--------|----------|----------|
| L1 | `startActivation` 可从插件 ctx 解析 | `subagentsOf(ctx)` 非 undefined 且 typeof startActivation==='function' | 不抛 directUnavailableError |
| L2 | spawn 后端能力全 true | `getProvider('spawn').capabilities` | agentOptions/agentPreset/outputSchema/depthLimit 全 true |
| L3 | 子会话真实创建 | `activation.childId` 非空；在 GUI 会话列表可见子会话 | childId 出现在宿主 sessions 列表 |
| L4 | reasoningEffort 落盘持久化 | 读子会话 descriptor（dsh-subagent descriptor 机制 / 子会话 meta） | `agentReasoningEffort === 'low'`（或所用档位） |
| L5 | structured 输出返回 | `await activation.result` | `stopReason==='completed'` 且 `structured.probe==='ok'` |
| L6 | lastAssistantMessage 事件 | 宿主 `subagent/end` 事件载荷 | info.id===childId 且带 lastAssistantMessage（goal board 追踪依赖此） |
| L7 | outputSchema 失败态 | 第二轮探针：prompt 故意要求「不要输出 JSON」 | `stopReason==='error'` 或 structured 缺失 + diagnostic 存在，**结构化缺失不崩宿主** |
| L8 | 取消语义 | 第三轮探针：长任务 prompt + 启动后 2s abort signal | result 以 `stopReason:'aborted'` 结算；dispose 幂等无泄漏 |
| L9 | approval relay 兼容 | 探针子代理请求一个越权工具（若环境允许） | 审批透传链路（index.ts 的 relay）对 direct 子会话同样生效——child 的父链解析不依赖 workflow |
| L10 | goal 关联追踪 | direct child 不出现在 workflow agent-start/end 流里 | 需确认 `linkRunToGoal` 对 direct 路径的替代机制（subagent/start 事件的 parentSessionId 关联）——这是 executor 实现轮的关键输入 |
| L11 | maxTokens 透传 | 第四轮探针：`agentOptions.maxTokens: 64` | 子会话确实在 64 token 处截断（stopReason 'max-tokens'） |
| L12 | agentPreset 隔离 | 第五轮探针：指定一个工具白名单 preset | 子会话按 preset 组合工具而非继承会话 agent |

### 1.6 风险与回退

- 探针子会话会在用户的会话列表留下痕迹（少量垃圾会话）——接受，label 明确命名 `cyb-live-probe` 便于识别清理。
- 若 L1/L2 失败：说明宿主版本已漂移或 reflect 缝不可达——direct executor 路线需要重估，回退到 workflow+补丁并上报。
- 若 L4 失败：reasoningEffort 未持久化——说明 direct 路径虽有契约但宿主链路有断点，需定位到 `resolveChildAgentOptions`/`childSessionMeta` 的哪一环。
- 探针全程**不修改** workflow-ptc / effort-patch，不触碰 node_modules。

---

## §2 Direct executor 接口设计草案

### 2.1 定位

第三个执行基质 `executor: 'direct'`：与 `ephemeral`（workflow）、`persistent`（Agent Teams）并列。task/verify/triage 全部改为插件宿主侧直接编排的 `startActivation` 子代理——不再有 workflow VM、不再有 agent() 白名单、不再有 round.js 的 VM 序列化边界。提示词模板与 schema 从 round.js 平移（纯数据复用）。

### 2.2 TeamRunHandle 契约在 direct 路径下的形状

现有契约（`src/executor.ts:56-62`）：

```ts
interface TeamRunHandle {
  round: number
  memberName: string
  result: Promise<{ stopReason: string; value?: unknown; error?: unknown }>
  cancel(reason?: string): void
  dispose(): Promise<void>
}
```

direct 路径的映射：

- **`result`**:direct executor 内部编排 task→verify→triage 三个 activation,最终 resolve 出与 workflow 路径**同形**的 `{stopReason:'completed', value: RoundResult}`——`RoundResult = {round, report, verdict, triage, fallbacks, agents, smartSelection?}`。controller.ts 的 `foldRound` 因此**零改动**（它只消费这个形状)。
- **`cancel(reason)`**:abort 内部的 round-level AbortController(派生自启动信号)——宿主语义保证 signal abort 即取消所有在跑 activation(类型契约 types.d.ts:152-157:「canonical cancellation channel both before and after startup」)。对在飞的 activation 再 best-effort 调 `dispose()`。
- **`dispose()`**:轮结束后的资源释放——所有 activation 已在 await 后逐个 dispose(workflow-ptc 先例:agent() 的 finally 里 `await run.dispose()`),此处幂等 no-op;若有泄漏的 activation(异常路径),此处兜底 dispose。
- **`memberName`**:direct 路径没有持久成员——填 `direct-<goalId>-<round>` 仅作显示。

### 2.3 编排控制流伪码

```
async function orchestrateDirectRound(ctx, parent, input, config, signal):
  children = []                        // 本轮全部 activation,兜底 dispose 用
  modelAudit = {}; fallbacks = []
  roundSignal = derivedController(signal)   // 轮级 abort controller

  // —— task ——
  spec = roles[input.role] ?? {}
  report = await callDirectRole(ctx, parent, {
    roleKey: input.role,                 // 'default' 或命名角色
    label: `task:${input.role}`,
    prompt: taskPrompt(input),           // 从 round.js:253-285 平移,纯文本拼接
    outputSchema: TASK_REPORT_SCHEMA,    // round.js:276-285 同一对象
    agentOptions: { provider?, model?, reasoningEffort?, maxTokens? },  // 全量原生透传
    phase: 'task',
  })
  if report === null: return { round, failed: 'task agent 失败,本轮无结果', fallbacks, agents: modelAudit }

  // quick depth:同 round.js:295-308 的派生 verdict,无 verify/triage
  if input.depth === 'quick': return { round, report, verdict: derivedQuick(report), triage: empty, ... }

  // —— verify ——(拿到 report 之后才启动,顺序编排,无并发)
  verdict = await callDirectRole(ctx, parent, {
    roleKey: 'verify', label: 'verify',
    prompt: verifyPrompt(input, report),  // round.js:312-325 平移
    outputSchema: VERDICT_SCHEMA,         // round.js:326-339
    agentOptions: roles.verify 覆盖,
  })
  if verdict === null: return { round, failed: 'verify agent 失败', report, ... }

  // —— triage ——
  triage = await callDirectRole(ctx, parent, {
    roleKey: 'triage', label: 'triage',
    prompt: triagePrompt(input, report, verdict),  // round.js:348-362 平移
    outputSchema: TRIAGE_SCHEMA,                   // round.js:363-374(stepsItem 内联)
    agentOptions: roles.triage 覆盖,
  })
  return { round, report, verdict, triage: triage ?? empty, fallbacks, agents: modelAudit, smartSelection? }

// —— 单角色调用(callRoleAgent 的 direct 版)——
async function callDirectRole(ctx, parent, { roleKey, label, prompt, outputSchema, agentOptions }):
  spec audit 记录(同 round.js auditSpec)
  try:
    activation = await startDirectActivation(ctx, {
      backend: 'spawn', label, prompt, parent, outputSchema,
      agentOptions, signal: roundSignal,
    })
    children.push(activation)
    result = await activation.result
    await activation.dispose()              // finally 语义,参照 workflow-ptc agent()
    if result.stopReason === 'completed' && result.structured !== undefined:
      return result.structured              // schema 路径的直接等价物
    if result.stopReason === 'completed' && result.structured === undefined:
      → 等价于 workflow 的 null 返回(schema 未满足)→ 走 null-result 回退判定
    // stopReason error/max-tokens/refusal/aborted:
    → 等价于 workflow 的 null 返回(stopReason ≠ 'completed')
      且此时 diagnostic/stopReason 是 workflow 路径拿不到的额外信息——
      direct 路径可以把失败原因写进 fallbacks/audit,这是 direct 的 observability 收益
    → null-result 回退:若该角色有覆盖,撤覆盖重试一次(同 round.js:140-148)
  catch err:  // startActivation 本身抛错 = AGENT_START 等价物
    if isAvailabilityFailure(err) && 有覆盖: 回退重试一次
    else throw

  // 取消竞速:roundPromise vs cancelGate(同 startTeamRound:419-422)
  // cancel() → roundSignal.abort() + 在飞 activation best-effort dispose
```

关键设计决策:

1. **顺序编排,无并发**:task→verify→triage 严格串行(依赖链决定了无法并行),每个 activation await+dispose 之后才启动下一个——泄漏面为零。
2. **失败语义比 workflow 更丰富**:workflow 的 agent() 把 `stopReason ≠ 'completed'` 压成 null(原因丢失);direct 路径直接拿到 stopReason+diagnostic——错误分类(round.js:75-97 的正则)可以升级为 **stopReason 优先 + error.code 次之 + 消息正则兜底**的三层判定,这是 direct 路线的独立收益,与 effort 透传无关。
3. **fallbacks/agents 审计字段保持同形**:controller.foldRound 和 board mirror(`mergeAgentAudit`)零改动。
4. **goal 关联追踪**:workflow 路径靠 `linkRunToGoal(run.id)` + workflow/agent-start|end 事件;direct 路径没有 workflow run id——需要改为监听宿主 `subagent/start` 事件(携带 parentSessionId+childId)或直接由 executor 显式 `noteTeamMember`/`linkRunToGoal` 等价物登记每个 activation 的 childId。**这是实现轮必须解决的最大接缝**,live 探针 L6/L10 就是为此采集证据。
5. **agentPreset 收益位**:verify/triage 可以在 direct 路径下原生使用只读 preset(工具白名单)——但这是方向性能力扩展,需要用户明确授权(前轮 triage.human 已记录),不属于默认实现。

### 2.4 与 WorkflowExecutor 的互换点(controller.ts/index.ts 最小改动)

现状(index.ts:2757-2782 `startAnyRound`):

```
if (target.executor === 'persistent') → startTeamRound(...)
否则 → startRound(engine, ...) // workflow 路径
```

direct 接入后:

```
if (target.executor === 'persistent') → startTeamRound(...)         // 不变
if (target.executor === 'direct')     → startDirectRound(...)       // 新增,src/direct-executor.ts
否则                                  → startRound(...)             // 不变
```

最小改动清单(实现轮的工作量预估):

| 位置 | 改动 | 量级 |
|------|------|------|
| `src/direct-executor.ts` | 新建:`startDirectRound` + 编排 + prompt/schema 平移 | ~300 行主体 |
| `src/controller.ts` | `executor` 联合类型加 `'direct'`(LoopState:197、GoalSeed:400、RoundResult:57 三处类型) | 3 行类型 |
| `src/index.ts` | `startAnyRound` 加 direct 分支 + goal 关联登记;schema/参数校验接受 `'direct'`(executor 枚举在 index.ts:2331 附近的 schema 定义) | ~20 行 |
| `src/agents.ts` | goal 关联:linkRunToGoal 的 direct 等价物(按 subagent/start 事件或显式登记) | 视 L10 探针结论 |
| `workflows/round.js` | **不改**——ephemeral 路径继续用它,direct 路径把 prompt/schema 平移进共享模块或直接内嵌在 direct-executor.ts | 0 行 |
| 提示词/schema 共享 | 前轮 triage 已 defer 此项;实现轮决定:抽到 `src/round-prompts.ts` 供两边复用,还是先内嵌副本后收敛 | 实现轮决策 |

### 2.5 已知的 direct 路径固有限制(诚实清单)

- **无 phase/log 事件流**:workflow 路径有 workflow/log、phase、agent-start/end 进度事件(GUI 可能消费);direct 路径要靠 subagent/start|end 宿主事件,粒度不同——若 GUI 的轮进度展示依赖 workflow 事件,需要适配层或接受降级。
- **无 maxTotalAgents/maxConcurrentAgents 闸**:workflow runtime 的总量/并发闸在 direct 路径不存在——但 cybernetics 一轮最多 3 个串行子代理,天然低于闸值,实际无影响;必须在文档中明示。
- **内部 API 漂移风险**:startActivation 是宿主服务方法而非公开工具面——宿主升级可能改签名;`probeDirectCapabilities` 的 loud 失败是缓解(启动即暴露,不会静默降级),每次宿主升级后应重跑 v32 离线测试+live 探针。
- **approval relay**:index.ts 的审批透传依赖父子会话链解析(L9 探针项),理论上与 workflow 无关,但必须实测。
