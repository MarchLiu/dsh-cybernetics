# Cybernetics 工作协议 v0.7（设计稿）

目标-行动-测量-校准的迭代回路，构建在 DSH 的 `dsh-workflow` 控制回路与 `dsh-goal` 持久目标之上。

## v0.29 设计：把 goal 停在人类动作上（wait）与空转看门狗

### 现场故障（2026-11-17）

一个宿主 goal 的工作已完成、只等用户「重启 DSH + 硬刷新浏览器」验收：agent 每轮只回
「仍在等待你的重启 + 硬刷新验证；保持静默」，既不调用工具也不改 goal 状态。dsh-goal-round-driver
看到 goal 仍是 `active` 且 armed，就每 2–6 秒再开一轮——实测同一会话连续 **120 轮**同样的
一句话；事后只能靠翻 goal 板才知道当初等的是什么。根因不是 v0.26 的 ④（disarm）失效，而是
`ctx.goals.disarm()` **只撤销进程内续跑授权、不改 durable phase**：只要 phase 还是 `active`，
下一次 idle 就重新 arm/续轮；而 agent 纯文本回复时根本没有任何 pause 路径被触发。

### 两个刹车

1. **`wait` 动作（agent 主动）**：`cybernetics { action:'wait', goalId, reason?, note }`
   - 板上 `status='paused'`、`paused={reason, note}`（`note` = 用户具体要做什么），落盘快照；
   - `ctx.goals.pause(agent, ref)` 把宿主 goal 的 durable phase 翻成 `paused`（顺带 disarm）；
   - 返回 `{ waiting, hostGoalPaused, resume }`，`resume` 写明恢复方式；
   - 与 pause 类决策同一语义：`met` 也走暂停（等用户确认完成）。
   指引（隐式段 + ALL-GOALS 的 RULE 6）要求：只要需要用户动作（重启/刷新/决定/提供信息/
   确认完成），就用 `wait` 收尾，禁止用「保持静默」的纯文本回复继续轮转。
2. **空转看门狗（插件兜底）**：`agent/inbox/inserted` 上观察 driver 的 goal 轮。
   - goal 已在板上 parked（met / cancelled / superseded / `paused` 且带 reason）→ 该轮是陈旧
     唤醒，立即 `pause`（并 `disarm`）后再投一条 `<cybernetics_stall>` 通知；
   - 连续 `GOAL_STALL_LIMIT = 2` 个 goal 轮没有任何 cybernetics 活动 → 判定空转，同样暂停 +
     一条通知。`cybernetics` 工具任何一次调用、任何用户输入、以及"有轮在飞"（`activeRounds`）
     都会清零计数——后台轮运行期间的唤醒是正常推进，不误杀。

### 可追溯性

- `<cybernetics_stall>` 通知携带 `source.kind = 'cybernetics-stall'`，正文含 B 目标标题 +
  目标原文摘要 + 连续轮数 + 恢复命令；
- pause 通知（v0.26 的 `<cybernetics_round notice="cybernetics-round-notice">`）新增
  `目标原文:` 与 `恢复方式:` 两行；
- `cyberneticsGoals` 投影新增 `pausedReason` / `pausedNote`，「目标」tab 在「当前子目标」下方
  渲染一行「等待中：<note>」——错过几小时后打开目标页也能立刻知道在等什么。

## v0.26 设计：按决策分级通知（noticePolicy）与 GUI 折叠协议

### 通知策略 noticePolicy（volatile，缺省 `insert` 保持向后兼容）

- `insert`（旧版，v0.13 引入，**当前默认**）：每个后台轮结算都向 session agent 发一条
  `<cybernetics_round>` 收集通知（running → steer 插入当前回合，idle → followup 唤醒），
  session agent 逐轮 `collect`。GUI 会随轮数反复铺陈"继续执行目标/已完成/等待反馈"消息。
- `decision`（v0.26 新增，**推荐**）：后台路径直接 `foldRound` + `applyDecision` 并自行续轮——
  `continue` 决策**静默**启动下一轮，零通知、零 session-agent 往返（终止条件是 `decide()` 的
  round-cap：同一子目标迭代满 `roundsPerSubgoal` 轮即 pause）；只有 pause 类决策
  （human-input / met / failed / round-cap / goal-questionable）发**一条**通知。
  迁移：设置面板把 `insert` 改为 `decision` 即切换，随时可改回 `insert` 恢复 v0.13 行为。
- `queue`（v0.13）：恢复原生 next-turn 排队投递。

### 等待卡片（decision 档，②）

pause 决策 reason 为 human-input / met / failed 时，通知文本内嵌渲染指令：要求 session agent
渲染一张结构化 dsh-ui 等待卡片（```dsh-ui 围栏，`"panel": true`，choices/按钮，用户点选结果作为
resume 输入），并在本回合**不自动续轮**。指令就在文本里：宿主不支持 dsh-ui 时由 session agent
自然降级为纯文本转述——插件侧零分支、零新依赖。round-cap / goal-questionable 保持纯文本。

### GUI 折叠协议（③，Web 侧待实现）

每条插件合成的轮通知都携带稳定 `source` 元数据：

| 字段 | 旧通知（insert/queue） | 新通知（decision 档） |
| --- | --- | --- |
| `source.kind` | `cybernetics` | `cybernetics-round-notice` |
| `source.goalId` / `source.round` | 有 | 有 |
| `source.notice` | 无 | `cybernetics-round-notice` |
| `source.decision` | 无 | `{ action, reason }` |

Web 客户端折叠约定：把同一会话中**连续**的 `source.kind === 'cybernetics'`（旧）或
`source.kind === 'cybernetics-round-notice'`（新）消息渲染为一条可展开的分组条
「目标轮次推进 ×N，最新：<首行摘要>」，展开可见逐条原文。**注意：本仓库是插件侧，GUI 折叠的
实现位置在 DSH Web 会话渲染层**（对 `source.kind` 的消息列表做分组），不在本仓库内。

### 司机停机（④）

任何 pause 决策（collect 路径、阻塞 round 路径、decision 档后台路径）都会调用
`ctx.goals.disarm(parent)` 撤销 dsh-goal-round-driver 的自动续跑授权——session agent 收到
human-input 暂停后仅文本回复、未真正暂停时，driver 也不会再自动开轮；恢复需用户显式
resume（update_goal resume）或新的 round 指令。superseded goal 的轮结算不发
任何通知并释放句柄；cancelled goal（`cancel` 后的轮结算）在 decision 档下**静默折叠**——决策落盘、
零通知、不续轮，句柄保留以维持 cancel → collect 的修正中断路径。

## v0.7 已实现：全量 goal 模式（allGoalsMode）

配置项 `allGoalsMode`（默认 **false**——关闭时注入的提示段、revise 行为与 v0.6 完全一致）。
开启后在隐式触发段后追加「ALL-GOALS MODE ACTIVE」路由协议，四条路由规则：

> 配置入口（v0.7.1）：插件导出 schemastery `Config` schema，`allGoalsMode` 为 volatile 字段——
> 在 DSH Web 编辑器 Settings → Plugins 的本插件条目面板上直接切换，保存后 loader 把新值
> 提交进运行实例（不 remount），提示段即时重挂。无需再手改 profile JSON。

1. **全量进 goal**：任何用户请求（问题、检索、分析、改动）一律先建 goal（action `'start'` +
   title/brief）再由 task agent 执行；session agent 禁止用读工具就地完成任务——哪怕单文件
   查询或一次计算也走回路。硬门关闭时协议同样禁止就地改动：必须委派。
2. **简单只读请求 → depth `'quick'`**：单 task agent 一轮，跳过 verify/triage，结果直接反馈
   （有界查询、单文件读取、小型统计）。
3. **复杂分析 / 写任务 → depth `'full'` 多轮渐进**：action `'start'` 异步启动，逐轮 `'collect'`
   收敛，controller 按轮推进 subgoal（task → verify → triage）。分析型 = 取数落盘、数据集、
   统计、多步查询规划；写任务额外依赖硬门——session agent 永不亲自执行改动，goal 回路是
   唯一路径，改动再小也一样。
4. **revise 自动决策树**：修订仍是 append-only（新 goal + `parentGoalId`，旧 goal 置
   `superseded`，`'revise'` 是唯一目标变更动词），但 `abortPrevious` 缺省时按旧 task agent
   状态自动决策（数据来自现有 goal 板 running 状态，不新增控制机制）：
   - (a) 旧轮**在跑**且修订改写目标本身（传入 `objective`，或 `depth` 变化）→ 目标矛盾/
     写域冲突 → **自动中止旧轮**（复用 cancel 路径），等价 `abortPrevious: true`；
   - (b) 旧轮**在跑**但目标不变（仅 brief/title/role 修正），旧工作仍可复用/可并行 →
     **等待旧轮自然结束**，等价 `abortPrevious: false`；
   - (c) 旧 task agent **已结束**（goal 板上该 goal 非 running）→ **直接启动新 goal**，
     不做任何中止动作。
   显式传 `abortPrevious: true/false` 保持 v0.6 人工控制语义（决策树让位）。每次修订的
   `.cybernetics/revisions-<新goalId>.jsonl` 审计行新增 `abort` 字段
   `{abort, mode: 'auto'|'explicit', basis}`，记录选择的分支与依据；`revise` 返回值同样携带。

实现落点：`src/controller.ts` 的纯函数 `decideAbort`（决策树 + basis 文案）；
`src/index.ts` 的 `ALL_GOALS_GUIDANCE` 提示段与 revise 路径接线。`src/` 改动需宿主重载生效。

## v0.6 设计：与 Agent Teams 集成

2026-11-02 与用户逐条定稿的设计决策。第 0 步验证实验已完成（见文末）；执行者适配层
`executor: 'ephemeral' | 'persistent'` 已实现（见下方「已实现」小节）。

1. **双层修正回路**。内环（行动修正）：本轮 subgoal / 委托书，由 session agent 依据 verdict
   自动调整，每轮记账（现有）。外环（目标修正）：goal 的 objective / 范围，**agent 只能提案，
   用户确认后才生效**——与 dsh-goal「edit 需直接人类输入」的权柄设计一致；修订记录版本号、
   原因、前后对比、触发轮次。多轮迭代中 goal 保持稳定身份，迭代细化的是 subgoal；
   仅当反馈证明目标本身错误时才走外环。目标被悄悄改写会摧毁「经 goal 跟踪 agent」的价值。
   （2026-11-02 追加定稿：外环改为 **append-only**——修订创建新 goal 并取代旧 goal，不再原地
   改 objective、不再用版本号记账；见下文「v0.6 已实现：只新增目标模型」。）
2. **委托书修订协议**（持久执行者的消息语义）：`send_message` 只允许投递**委托书修订**
   （新增约束 / 验收标准变化 / 范围收窄），禁止开放式对话；每条修订同样进入 round 日志。
3. **控制页签合并，不替换**：保留 goal 板作为控制面——外环入口（对某 goal 提交修订意见 →
   提案 + 确认）与内环观察面（每轮 subgoal 变化与 verdict）。执行者作为 goal 下的行展示
   （状态 running / 静默 / persistent），数据源为 Lead 会话日志的 `team/member` 事件；
   团队面板是执行者视角，两者互补。
4. **上下文不变量（核心）**：所有二级上下文都是**被配给**的，不是被继承的——
   task agent 只拿委托书；verify agent 只拿 goal + 任务报告 + 证据（绝不拿 task agent 的叙述，
   否则验证被污染）；triage 只拿 verdict；持久队员必须 `context: 'fresh'` 投生、消息只许携带
   委托书修订。**cybernetics 永远不使用 `context: 'fork'`**。持久的是身份和 goal 边界，不是会话历史。
5. **执行者基质二选一**（`executor: 'ephemeral' | 'persistent'`，与 depth 正交）：
   一次性/变更类 goal → workflow 临时 agent（schema 校验报告、最省、已验证）；
   迭代型（多轮分析）goal → 持久 teammate（记忆是特性），verify 仍每轮临时、独立。
6. **软集成**：运行时优先用 Cordis 的无注入反射读 **`ctx.reflect.get('agentTeams')`**（返回服务值或
   `undefined`，不需要 `inject`，因此既不让 boot pend 也不抛代理异常）；没有反射缝的宿主/测试替身
   回退到 **try/catch 安全访问器**读 `ctx.agentTeams`（Cordis 的 context 代理在读取未注入的服务属性时
   会直接抛错，不能当成「服务不存在」）。两者都取不到则回退 workflow（不硬绑实验包）。
   `spawnTeammate` 仅 Team Lead 可调——cybernetics 作为 Lead 的工具调用天然满足；
   goal 板保持唯一真相，不双写 team task 板；每 goal 至多一个执行者；
   goal 完成/cancel 时 `interrupt` + 清理常驻队员。
7. **分步**：第 0 步（验证）：allowlist 加入 `spawn_teammate`/`send_message`/`interrupt_agent`，
   手工养一名分析师跑真实多轮知识库分析，验证协作形态；通过后再实现 Executor 适配层
   （`LoopState.executor` + 外环 revision 记账 + 控制页签执行者行）。

### v0.6 已实现：执行者适配层（Executor）

- `executor: 'ephemeral' | 'persistent'`（与 depth 正交）：ephemeral 仍是 v0.5 的 workflow
  临时 agent；persistent 用 Agent Teams 的持久 teammate 执行 task 工作。
- `src/executor.ts` 的 `startTeamRound`：首轮 `spawnTeammate(context:'fresh')`，后续轮
  `sendMessage` 投递「委托书修订」；用宿主 `subagent/end` 事件（info.id = 子会话 id，
  info.output = ContentBlock[]）捕获每轮最终输出；被取消的轮会先摘除自己的等待者，
  不会抢走后继轮的 settle 事件。
- quick：由 teammate 输出派发 verdict（输出契约要求最后一行
  `{"done": bool, "summary": "...", "evidence": "..."}`，缺失标记即视为未完成）。
- full：teammate 的文本报告按 task 报告结构交给 `workflows/round.js` 的 `args.taskReport`，
  task agent 被跳过，verify/triage 仍以临时 agent 独立运行——验证不继承任务叙述。
- 软集成：运行时探测用 `agentTeamsOf()`——优先 `ctx.reflect.get('agentTeams')`（Cordis 的无注入反射读，
  取不到返回 `undefined`，不抛错、不需 `inject`），再回退 try/catch 读 `ctx.agentTeams`（旧宿主/测试
  替身；Cordis 未注入时会抛错，安全访问器把它折叠成 `undefined`）。任何一路都取不到即回退；因此
  persistent 报的是结构化错误（`needs Agent Teams … fall back to executor "ephemeral"`），
  不是 Cordis 代理异常。
- 审计：round 日志记录 `executor`；goal 板记录 `memberName`（跨轮复用同一 teammate）。

### v0.6 已实现：多 goal 投影与页签

dsh-goal 的 `goal` 投影每 session 只有一个焦点槽，`cyb-*` 多 goal 板在「目标」页签里不可见。
本版新增插件自有 session 投影 `cyberneticsGoals`：每个写点（goal 创建、轮次启动、轮次结算决策、
cancel）把该 session **全部 goal 的整值快照** append 成一条 `cybernetics/goals` 事件，
projection 纯折叠后由宿主把整值推给客户端，页签按**两段顺序**渲染每个 goal
（未完成组在前、已完成组在后，组内 `updatedAt` 倒序；见下节「只新增目标模型」）
（标题 / 状态徽标 / 第 N 轮 / 当前 subgoal / depth、executor 小标签）并就地更新；
空板回退到原有单 goal `goal` 投影渲染。`GoalView` 已预留 `executor` 与 `revisions` 字段（当前
固定 ephemeral / 空数组）：`executor` 待 Executor 适配层接入，`revisions` 在下面的 append-only
模型下仅作兼容占位。

已知边界：goal 板是**进程内存态**（`boards`），所以每个写点同时把整板快照到
`<workspace>/.cybernetics/board-<sessionId>.json`，首次触碰空板时再 rehydrate（见下节
「板持久化与 rehydrate」）；重启后「目标」页签与 controller 板由此重新一致。

### v0.6 已实现：板持久化与 rehydrate

问题：`boards` 是进程内存态，而 projection 只能重放**某个进程写过**的
`plugin:cybernetics/goals` 事件。宿主重启后（尤其旧进程从未写过事件时）controller 板为空、
页签也没有历史，用户无法再「分别跟踪」各 goal。

- **快照文件**：`<workspace>/.cybernetics/board-<sessionId>.json`，每 session 一份，JSON 为
  `{ version, sessionId, savedAt, goals: LoopState[] }`，`version` 当前为 `1`。
  `sessionId` 取 `exec.agent.session.id`；文件名只保留 `[A-Za-z0-9._-]`（其余替换为 `_`），
  避免任何路径逃逸。`LoopState` 的 `goalId`/`title`/`objective`/`round`/`doneSummary`/
  `subgoal`/`role`/`depth`/`executor`/`memberName`/`status`/`paused`/`parentGoalId`/
  `supersededBy`/`revisions`（以及 `brief`）都随快照保存。
- **写点**：所有 board 变更（goal 创建、adopt dsh-goal 焦点 goal、`revise`/`supersede`、
  `cancel`、`round`/`start` 启动前、`collect`/阻塞轮结算决策后）都经过
  `publishBoard()`：先推 projection 事件，再原子落盘（同目录临时文件 + `rename`，
  读方永远看不到半截 JSON）。落盘失败只吞掉（`try/catch`），只读工作区照样能跑轮次。
- **读点**：工具 `execute` 首次拿到某个 session 的空内存板时，从快照恢复；文件不存在 /
  非法 JSON / `version` 不符 / sessionId 不符 / goal 记录不可用 → 一律视为空板，绝不抛错
  （半手改或半写入的快照只丢坏记录）。恢复成功后立即 `publishBoard()` 一次，把整板作为一条
  `plugin:cybernetics/goals` 事件写回——页签不用等下一轮就显示历史 goal。
- 边界：快照是**当前状态**，不是事件日志（事件日志仍在 session 里）；`updatedAt` 不持久化，
  恢复后按本次 publish 重新计时，因此跨进程的组内排序在时间戳相同时按 `goalId` 兜底。
  中途被杀死的轮会以 `status: 'running'` 恢复但已无运行句柄（`list` 的 `running` 为 false），
  下一次 `round`/`start` 会正常重新启动。

### v0.6 已实现：控制页签执行者行

「控制 / Control」页签保留原有的 agent 树（主控 + subagent catalog 的运行状态与各自
dsh-goal 视图），并在顶部新增 **goal 执行者行**：每个 goal 显示 状态徽标 + 标题 +
执行者（临时/持久）+ 持久 teammate 名称（`GoalView.memberName`，仅 `executor: 'persistent'`
且已投生时出现）+ 第 N 轮。顺序与「目标」页签同一规则：未完成组在前、已完成组
（met/cancelled/superseded）在后；组内保持服务端投影顺序，客户端只做一次稳定分组、
不重排。数据源就是同一份 `cyberneticsGoals` 整值投影（实时推送），没有第二套状态。
`GoalView.memberName` 为可选字段，投影 `normalizeGoal` 折叠时保留，无成员时不出现在
wire 上。

### v0.6 已实现：只新增目标模型（append-only goals）

2026-11-02 用户定稿，替代设计稿第 1 条中「多轮迭代 goal 保持稳定身份、修订记录版本号」的做法：
**goal 一旦存在就不再被原地修改**。目标变了就换一个新 goal，旧 goal 保留其最终状态。身份与历史
由 goal 链表达，而不是由同一 goal 的可变字段表达。

- **修订 = 新建**。`cybernetics { action:'revise', goalId, reason, objective?, title?, depth?,
  executor?, abortPrevious? }`：新 goal 继承旧 goal 的 `depth`/`executor`/`role`/`objective`
  （`objective`/`title`/`depth`/`executor` 可用参数覆盖），写入 `parentGoalId = 旧goalId`，
  状态 `running` 并**立即启动第 1 轮**（后台语义，返回值 `goalId` 为新 goal，`started: true`）；
  旧 goal 状态置 `superseded`、写 `supersededBy = 新goalId`，此后不再是可驱动的 goal。
  对**已完成（met/cancelled）的 goal 修正是同一条路径**——同样生成新 goal，旧 goal 被取代。
- **`revise` 是唯一的改目标动词**，只有 session agent 在用户确认后调用；`reason` 必填。
  工具不会原地改写 objective；被取代的 goal 再次 revise 会被拒绝（`already superseded`），
  以免谱系分叉。
- **旧轮是否中止由 session agent 裁定**：`abortPrevious: true` 时复用 cancel 路径中止旧 goal
  在跑的 task agent 轮并释放句柄，`false`（默认）时让旧轮跑完——它结算后不再产生 collect
  通知（该 goal 已被取代），句柄由结算回调清理。
- **审计**：每次修订追加一行到 `<workspace>/.cybernetics/revisions-<新goalId>.jsonl`：
  `{from, to, reason, at}`。旧 goal 的 per-round 日志（`round-<旧goalId>-<N>.json`）原样保留，
  谱系两侧都能追溯。写审计失败不影响修订（只读工作区也不阻断）。
- **页签排序（两段）**：未完成组（running/paused/pending/failed）在前，已完成组
  （met/cancelled/superseded）在后；组内按 `updatedAt` 降序，`goalId` 兜底打破同毫秒平局。
  排序在服务端 `goalsFromBoard` 完成，客户端按投影顺序渲染、不重排。
- **派生的展示关系**：goal 有 `supersededBy` 时显示「已被 <新标题> 取代」小字；有
  `parentGoalId` 时显示「修订自 <旧标题>」。`GoalView` 的 `parentGoalId`/`supersededBy` 是可
  选字段（无谱系时不出现），`GoalStatus` 增加 `'superseded'`，投影 `stateVersion` 升到 2。
- **`revisions` 字段**：保留在 `LoopState`/`GoalView` 作兼容占位，append-only 模型下不再写入
  （修订历史在 goal 链 + revisions jsonl 里）。

已知边界：`superseded` 只发生在插件自有 goal 板上；dsh-goal 的单槽焦点 goal 不会随之迁移
（新建普通 goal 时的焦点同步逻辑未改），焦点槽里的旧 goal 需由 session agent 另行处理。

## v0.5 变化：双档轮次（depth）——分析任务分级

分析/查询类任务按复杂度分两级进入 goal 体系（用户 2026-11-02 定稿）：

- **琐碎只读问答**（读工具一步可答的事实，无计算）→ session agent 直接答，不建 goal。
- **轻量分析**（边界清晰、无需多步规划的查询）→ 建 goal，`depth: 'quick'`：
  只跑 task agent 单 agent，一轮出结果直接反馈；跳过 verify/triage，成本约 1/3。
  verdict 由 task report 派生（done → met），controller 决策逻辑不变。
- **复杂分析与一切变更**（取数到本地、数据集统计、多步查询规划、任何状态改变）→
  建 goal，`depth: 'full'`（默认）：完整 工作→验证→分诊 循环，验收通过才交付。
  指导段明令禁止用 quick 轮抄近路做变更或复杂分析。

实现：round.js 按 `args.depth` 分支（热生效）；`LoopState.depth` 逐轮可覆盖；
工具参数 `depth` 枚举 quick/full。

## v0.4 变化：硬门（hard gate）——控制从劝告变成结构

v0.3 及以前，「session agent 不亲自执行」是系统提示里的劝告，模型可自行判断绕过
（琐碎任务直接内联完成）。v0.4 增加可选的**硬门**（`hardGate: true`）：

- 实现：插件注册 `system-prompt/assemble` waterfall 监听器（dsh-system-prompt 的官方扩展点，
  每个模型步触发，可变 assembly、返回值权威），在装配期把执行类工具
  （默认 `bash`/`edit`/`write`，可用 `gatedTools` 覆盖）从**顶层 session agent** 的
  工具清单中物理移除——模型根本看不到这些工具，无法调用。
- 判定顶层 agent 用 `ctx.agents.roots()`（与 dsh-tool-goal 同一 API）；
  workflow 子 agent（task/verify/triage）与 team 成员从不在 roots() 里，
  它们的装配原样通过，保留全部工具——执行能力只属于被控制的执行者。
- 配套提示段追加 HARD GATE ACTIVE 声明，防止模型把「没有 bash」误读为环境故障。
- 默认关闭，部署侧通过 `cordis.patch.yml` 的 `config.hardGate: true` 开启。
- 设计动机（用户 2026-11-02）：思考与行动分离；人类经 goal 跟踪/解释 agent 行为；
  每个 task agent 在有限 goal 上紧凑运行；修正任务（cancel/重启）更自由。
- 已知边界：门在装配层（模型看不见工具），不在执行层（无公开拦截缝）；
  `subagent`/`workflow` 等其他派发工具默认不在门禁清单，如需收口加入 `gatedTools`。

### v0.4.1：allowlist 模式（denylist 的覆盖缺口修复）

实机暴露的缺口：denylist 默认只挡 bash/edit/write，session agent 用 `farm_unregister`
直接删了服务而未建 goal——变更类工具是长尾（farm_*/taskboard_*/knowledge_save/schedule_*/uno_*…），
逐名封堵永远补不完。`gateMode: 'allowlist'` 反转语义：顶层 agent 只保留
**读 + 对话 + 展示 + goal/控制动词**（内置 DEFAULT_GATE_ALLOWLIST，可 `gateAllowlist` 覆盖），
cybernetics 工具自身始终豁免。语义随之明确：**只读问答无需 goal 直接答；
任何「改变世界」的请求——无论多小——都是委派信号**（找不到工具即硬门在起作用）。
本部署 cordis.patch.yml 已启用 allowlist 模式。

## v0.3 变化：多 goal + 控制者 session agent

- **同一 session 支持多个并发 goal**：插件维护自己的 goal 板（`boards: session -> goalId -> loop`）。
  dsh-goal 仍是每 session 单槽，降级为**焦点 goal**（GUI 页签 + goal-round-driver 自动续跑）；
  新建 registry goal 时若 dsh-goal 空槽则尽力同步进去。
- **session agent 是控制者，从不亲自执行任务**：它识别用户输入、提取工作委托书（brief）、
  启动/收取/取消 task agent 轮、向用户转述反馈。
- **异步轮**：`action: 'start'` 后台启动一轮并立即返回；轮结束时插件经 `agent.followup()`
  向 session agent 收件箱排队一条完成通知（与 dsh-goal-round-driver 同一机制），
  session agent 随后 `action: 'collect'` 折叠结果得到 continue/pause 决策。
- **修正路径**：用户对已有任务的修正由 session agent 裁决——`cancel`（中止在跑的轮，
  底层 `WorkflowRun.cancel()`）后带修正 brief 重启一轮，或等 `collect` 后开修正轮。
- v0.2 的单 goal 阻塞调用保持兼容：无 `action`/`goalId`/`title` 时驱动当前 dsh-goal 焦点 goal。

## v0.2 变化：goal 回到 session

- **goal 是 session agent 的思考产物**，通过 dsh-goal 服务持久化（create/edit 是模型动词）。
  用户不精确编辑任何目标文件——**用户通过对话校准 agent，agent 修订 goal**。
- 同一工作区的每个 session 可有自己的 goal（dsh-goal 每 session 单槽）。
- 未来多 goal：按 super-agent 模式（DeepSeek Harness《Super-agent 设计探索》，2026-11-01，
  开源原型 dsh-superagent-prototype），super agent session 持有各 sub agent 的 goal 并据此调度；
  每条 sub goal 下沉到 sub session 各自的 dsh-goal。v0.2 先做单 session 单 goal。

## 角色

| 角色 | 实现 | 职责 |
|---|---|---|
| Session Agent | 调用方 | **控制者**：识别输入（新任务/修正/反馈），维护 goal 板，启动/收取/取消轮，向用户转述；从不亲自执行任务 |
| Controller | `src/controller.ts` | 轮间状态机：`startRound`/`foldRound`/`runRound`，推进/暂停/终止，维护轮审计日志 |
| Task Agent | workflow `agent()` | 独立 sub agent（无对话历史），面向工作委托书（brief）实际执行，产出结构化交付报告 |
| Verify Agent | workflow `agent()` | 把总目标拆成可判定方面逐条验收，产出结构化 verdict |
| Triage Agent | workflow `agent()` | 对后续线索四分拣：auto / defer / reject / human |
| 用户 | 外环 | 对话校准（goal 修订由 session agent 执行）、裁定 human 类目、确认完成 |

## 输入分类协议（session agent 职责）

1. **新任务** → `cybernetics { action:'start', title, brief }` 建 goal 并后台启动 task agent；
   `brief` 是完整工作委托书（背景、路径、约束、验收标准），详细到 subagent 无需对话历史即可完成。
2. **已有任务的修正** → `revise`（append-only）：`{ action:'revise', goalId, reason, objective?,
   brief?, title?, depth?, executor?, abortPrevious? }` 创建新 goal（`parentGoalId`=旧）并立即启动
   第 1 轮，旧 goal 置 `superseded`；`abortPrevious` 由 session agent 裁定是否中止旧轮（默认 false）。
   仅想中止当前轮而不改目标时用 `cancel`，再对同一 goal 开修正轮。
3. **反馈到达**（`round` 的返回值，或异步轮完成通知后的 `collect`）→ 三选一或组合：
   向用户总结；启动验证轮；以缺口为 brief 启动修正轮。

## 隐式触发

插件注入 system prompt 段（`implicitTrigger: false` 可关）：session agent 按上述分类协议
对每个实质性用户输入建 goal / 启动 task agent / 处理反馈，**不等显式要求**。
无任何可解析 goal（无 goalId、无 title、无活跃焦点 goal）时调用工具会报错并提示。

## 结构化判定

- Task 报告：`{summary, done, artifacts, evidence, nextStepThoughts}`
- Verdict：`{met, criteria:[{criterion,pass,evidence}], gaps, goalItselfQuestionable}` —
  `goalItselfQuestionable=true` 时回路禁止自动迭代，回对话重新校准（session agent 修订 goal）。
- Triage：`{auto, defer, reject, human:[{step,rationale,question}]}` — 方向性改动宁可多给 human。

## 回路终止条件

1. `met=true` → 报告完成，**等用户确认**；controller 不自行宣告、不代改 goal phase。
2. `goalItselfQuestionable=true` 或存在 human 类目 → 暂停，回对话。
3. 连续迭代上限（默认 3 轮/子目标，总轮数由 dsh-goal round cap 兜底）→ 暂停并汇报。
4. goal 被修订取代（`superseded`）是 dsh-goal 视角之外的终态：该 goal 不再被驱动、不再收轮，
   后续工作属于 `supersededBy` 指向的新 goal。

## 角色化 sub agent

Config `roles` 表把角色名映射到 `{provider, model}` 覆盖，round 脚本按 `role` 参数取用：
`default`/`verify`/`triage` 固定槽位 + 任意命名任务角色（如 `frontend`/`backend`/`writer`）。

```yaml
- id: dsh-cybernetics
  config:
    roles:
      default: { provider: zai-coding-cn, model: glm-5.3 }
      verify:  { provider: zai-coding-cn, model: glm-5.3 }
      frontend: { provider: zai-coding-cn, model: glm-5.3 }
      writer:  { provider: zai-coding-cn, model: glm-5-turbo }
```

## 审计与可视化

- 每轮结构化结果落 `<workspace>/.cybernetics/round-<goalId>-<N>.json`（追加式审计日志；
  goalId 进文件名，防止多 goal 各自从 1 计轮互相覆盖——v0.3 实机实测发现并修复）。
- v0.6 追加式目标模型：每次修订落 `<workspace>/.cybernetics/revisions-<新goalId>.jsonl`，
  一行 `{from, to, reason, at}`；旧 goal 的 round 日志保持不变，修订前后都可追溯。
- v0.6 板持久化：每个 session 的 goal 板整值快照落
  `<workspace>/.cybernetics/board-<sessionId>.json`（`{version, sessionId, savedAt, goals}`），
  重启后首次工具调用即 rehydrate 并重推 projection（见「板持久化与 rehydrate」）。
- goal 状态由 dsh-goal 的 session projection（`goal` 投影）承载，客户端「目标 / Goal」页签
  （`lib/client.js`，conversation.view slot）实时读取渲染：objective 文本 + phase + rounds。
  v0.2 为纯文本渲染；后续演进：任务分解、状态跟踪、verdict 历史可视化（参照 dsh-context 范式）。
- v0.6 起该页签优先读插件自有投影 `cyberneticsGoals`：一个 session 的全部 goal（含 `cyb-*`）
  逐条展示并就地更新（被取代的 goal 标注后继标题，修订来的 goal 标注来源标题）；
  `goal` 投影保留为无多 goal 数据时的回退渲染。

## 第 0 步实验记录（2026-11-02）

配置：teammate `analyst`，`context: 'fresh'`，provider `spawn`；两轮真实知识库分析：
首轮委托书（talent_portrait/profile 数据质量评估），次轮委托书修订（423 份 11-01 后刷新批次的
delta 对比 + 压缩为 3 条决策要点）。

观察：
1. **持久记忆生效**：次轮引用了首轮自身结论（「陈志波 92 vs 24」不一致案例、student/researcher
   分面基线），未重做首轮工作；次轮墙钟约为首轮一半。持久身份 + goal 边界成立，
   会话历史只在本队员内累积，符合上下文不变量。
2. **委托书修订语义可行**：只收到增量要求，按约定三段式（分布表/对比结论/3 条要点）交付，
   无开放式对话漂移。
3. **自主分析质量超出委托书要求**：自行发现 PII 入正文、markdown↔JSON 漂移、4% null 维度、
   测试与规范节点混入、1.71 节点/人等——fresh 上下文 + 详细委托书足以支撑高质量领域判断。
4. **只读约束被遵守**：仅写 `.cybernetics/tmp/probe.json`；报告明确说明 401 后未去读取凭据。
5. 成本未精确计量；墙钟首轮约 4 分钟、次轮约 3 分钟。

结论：支持 v0.6 `executor: 'persistent'` 方向。下一步：Executor 适配层（workflow/team 两种传输）
+ 外环 revision 记账 + 控制页签执行者行。
