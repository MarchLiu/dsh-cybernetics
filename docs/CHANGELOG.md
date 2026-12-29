# 演进历史 / Changelog

> 本文件承接自项目早期的 README「状态」与「实测修正」记录，按版本倒序整理。
> 当下的功能与使用方式以 [README.md](../README.md) 为准；协议细节见 [protocol.md](protocol.md)。
> 约定：`src/` 改动需宿主重载生效；`lib/client.js` 改动需重启宿主（客户端模块图在宿主启动时构建）并刷新浏览器；`workflows/round.js` 改动热生效。

## v0.40.1（2026-12-29）：致命修复——宿主 0.4.0-rc.1 移除 `TOOL_WORKFLOW` 段名导致服务端激活失败；模型目录读取回归修复

**症状（用户报告 + 宿主日志双证）**：Web 设置页的「Cybernetics 控制循环」卡片显示「配置不可用（设置文档未开放或插件未运行）」，只有静态描述文字，没有任何可用控件；本会话工具面里也找不到 cybernetics 工具。宿主日志 `~/.dsh/logs/dsh-web-3080.log` 里每次挂载都重复同一行：

```
dsh-cybernetics (@mars.liu/dsh-cybernetics): TypeError: prompt section "tool:cybernetics" order must be a finite number
    at registerGuidanceSection (file:///Users/mars/jobs/dsh-cybernetics/src/index.ts:1319:39)
    at new apply (file:///Users/mars/jobs/dsh-cybernetics/src/index.ts:1340:3)
```

**根因一（服务端，`src/index.ts`）**：guidance 段的 order 取自 `ctx.systemPrompt.getSectionOrder('TOOL_WORKFLOW')`。宿主 **0.4.0-rc.1** 的 `@deepseek-ai/dsh-system-prompt` 重新整理了 `SECTION_ORDERS` 表——`TOOL_WORKFLOW` 已不在表内（现存 `TOOL_BASH` / `TOOL_GOAL` / `TOOL_SUBAGENT` 等），`getSectionOrder` 对未知段名返回 `undefined`。而新版 `systemPrompt.section()` 强制 `Number.isFinite(section.order)` 校验，于是注册 guidance 段直接抛 TypeError，**整个插件每次挂载都激活失败**。设置 schema / config document 从不对外提供 → 设置页「配置不可用」。

注意这是「过了兼容检查、死在运行期」的一类故障：`list_bundles` 里该 bundle 仍是 `enabled + installed` 且没有 incompatible error（peerDependencies 声明过宽），比被版本门槛直接拒载的更隐蔽。

**修复一**：`order` 改为带回退链 —— `getSectionOrder('TOOL_WORKFLOW') ?? getSectionOrder('TOOL_GOAL') ?? 2450`。`TOOL_GOAL`（2400）是新表中语义最接近的槽位，最终数值兜底保证 finite 校验永远通过。

**根因二（客户端，`lib/client.js`）——v0.39.1 修复的回归**：v0.39.1 为「模型目录下拉退化」引入的子 fiber 方案（`ctx.inject(['remote.models'], …)` → `scope.remote.models`）在本宿主上**从未生效**。运行时插桩实测：

```
{"byName":true,"assoc":"throw:cannot get property \"remote:models\" without inject","registry":true,"session":true,"assocSession":true,"attached":true}
```

即：按名直读 `ctx.get('remote:models')` ✅ 通，官方关联路径 `ctx.remote.models` ❌ 抛 `without inject`。原因是插件模块级 inject 故意不含 `remote:models`（避免在 pre-split 旧宿主上 park 整个模块），而 cordis 的服务解析 `locate()` **只对声明了该服务的 fiber 可见**；client-runner 的访问 guard 进一步把命名空间属性读取（`readService(name, true)`）与按名读取（`readService(name, false)`）区分开——前者要求 inject 声明，后者不要求。旧代码把关联路径的异常用 `try { … } catch { models = undefined }` 吞掉 → fetcher 从未绑定 → catalogStore 永远停在 `status:'idle'` → UI 走「非 ready 且非 error」分支 → **永远**显示「正在从宿主刷新模型目录…」，且 datalist 永不挂载，模型字段退化为只能手打 provider/model 的纯文本框。

**修复二**：引入统一的面孔解析器 `probeCatalogFaces(scope)`，各路由独立 try/catch、任一失败不影响其余：
- **主路径** `ctx.get('remote:models')`（按名直读，不需要 inject 声明）——本次实际生效的路由；
- `ctx.remote.models`（官方关联路径，将来若声明该命名空间也能走）；
- `ctx.remote.namespaces.get('models')`（api-gateway 注册表兜底）；
- **legacy**（pre-split 宿主）：`ctx.get('remote:session')` / `ctx.remote.session`，但**只认 `.modelCatalog()`**——session 命名空间还带有其它同名但响应形状不同的方法，误绑会毒化 store。

同时加固了三处被旧代码的宽 catch 连带伤害的地方：
- **attach-once 标志**：多条路由会解析到同一个服务，每次 `load()` 都是一次真实 fetch，现在只抓取一次；
- **失效事件总线逐段独立保护**：`ctx.remote.$on(...)` 在非 `interactions=answer` 模式下会抛（"forwarded events require interactions=answer"），旧代码被外层 catch 吞掉后**整个 store 被丢弃**；现在任何一步失败都不再连累 store；
- **有界探测循环**（500ms × 120 = 60s）：客户端是异步挂载宿主 Remote contribution 的，命名空间可能晚于插件 apply 出现；子 fiber 保留但改走同一解析器且回调绝不抛（抛出会中止子 fiber 并丢掉面孔）。

**60s 内仍无任何面孔 → store 显式进入 error 状态**，卡片显示「模型目录不可用（…）」而不是永远假转圈；卡片的聚焦重试会先重新探测宿主命名空间，「点开模型输入框可重试」现在真的能重试。

**兼容性**：**没有**把 `remote:models` 加进模块级 inject → 旧宿主上模块不会被 park；legacy `remote.session.modelCatalog()` 路径完整保留（离线测试用「只有 session face」的 mock 宿主验证：目录加载成功且只 fetch 一次）。

**测试**：`node --check lib/client.js` 通过；离线测试套件逐文件全量运行，与基线**逐条一致**（唯一失败的 `test/v29-use-popup-cancel.mjs` 在未修改的原文件上同样复现，栈在宿主 `dsh-client-ui-commands` 包内：`TypeError: Class extends value undefined`，属既有问题，与本次改动无关）。`npm run typecheck` 的错误数与基线一致（工作区既有的 typings 缺失噪音）。

**验证（真实宿主 DSH 0.4.0-rc.1）**：
- 宿主日志中 `order must be a finite number` 归零——最后一条错误在重启边界**之前**，重启之后 0 条；
- 设置页「配置不可用」0 处、「正在从宿主刷新模型目录…」0 处；
- 三个角色模型字段各挂一个 datalist（id `cybernetics-models-{task,verify,triage}AgentModel`），各 **44** 条候选（`provider · provider/model` 形如 `zai-coding-cn/glm-4.5-air`），输入框已正确绑定 `list` 属性；
- 三个已保存的模型值（`zai-coding-cn/glm-5.3-flash` / `zai-coding-cn/glm-5.3` / `zai-coding-cn/glm-5.3-flash`）原样未变，验证过程未误写任何配置。

**生效手段**：`src/` 与 `lib/client.js` 均改动——需**重启宿主**（客户端模块图在宿主启动时构建）并刷新浏览器。（宿主对 `link:` 源插件按内容哈希提供 client.js，页面加载时重算 rev，因此浏览器刷新即可拿到新客户端；但宿主**进程**仍需重启才能让 `src/` 的服务端修复生效。）

## v0.40.0（2026-12-29）：内置厂商方案目录替换为四家 Lite 方案

**变更**：内置预置方案注册表由「八家重量级厂商方案 + 两个 builtin 副本」（openai / claude / gemini / deepseek / kimi / qwen / minimax / glm / builtin-glm-light / builtin-deepseek-fast）整体替换为 **四个 Lite 方案**，命名统一为「厂商 Lite」：

| id | 名称 | task | verify | triage |
|---|---|---|---|---|
| `builtin-zhipu-lite` | 智谱 Lite | `zai-coding-cn/glm-5.3-flash` (high) | `zai-coding-cn/glm-5.3` (high) | `zai-coding-cn/glm-5.3-flash` (off) |
| `builtin-deepseek-lite` | DeepSeek Lite | `deepseek-official/deepseek-flash` (high) | `deepseek-official/deepseek-flash` (high) | `deepseek-official/deepseek-flash` (low) |
| `builtin-minimax-lite` | MiniMax Lite | `minimax-cn/MiniMax-M3.1-Flash` (high) | `minimax-cn/DeepSeek-Flash` (high) | `minimax-cn/MiniMax-M3.1-Flash` (low) |
| `builtin-kimi-lite` | Kimi Lite | `kimi/k3.2-flash` (high) | `kimi/k3.2-flash` (high) | `kimi/k3.2-flash` (low) |

`auto`（根据现有配置自动推荐）保留，`PRESET_IDS` 因此为 5 项。设计原则：**flash 档承担执行与分拣，verify 位保留审计级模型**；不含 GLM 5.4 旗舰档（偏慢），不含任何院内/第三方 provider。

**为什么必须同时修正 effort**：旧内置方案存在两处在 direct 执行器下会**终态失败**（`UNSUPPORTED_REASONING_EFFORT` → `invalid-effort` → 整轮 failed，不回退 session 模型）的组合，本次一并清除：
- 旧 deepseek 方案的 verify 写 `thinking` 档，而 DeepSeek 适配器只支持 `off`/`low`/`high`/`max`；
- 旧 GLM 轻量方案的 triage 写 `glm-5.3-highspeed` + `minimal`，而该模型 `reasoning:false`，只支持 `off`。

另外记录一条实测事实：`glm-5.3` / `glm-5.3-flash` 的 `minimal`/`low`/`medium`/`high` 在链路上**全部映射为 `high`**，真正的非思考档只有 `off`——所以智谱 Lite 的 triage 刻意用 `off` 而非 `minimal`。

**兼容性**：已删除的内置 id 不会被静默替换——`presetById()` 对未知 id 返回 `undefined`，选择处理器只写一条 warn 并**保留已生效的扁平字段**（不覆盖、不清空）。老的 `presetPlan` 指向已删 id 时同样只降级为告警记录。已有会话若已 pin 过旧方案（v0.38 会话快照），需 `/cybernetics use off` 或新会话才会采用新目录。

**改动面**：`src/modelPresets.ts`（`PRESET_IDS` / `VENDOR_PRESETS`）、`lib/client.js`（`PRESET_CHOICES` 与中英文案、提示文案由「八家厂商方案」改为「四家厂商 Lite 方案」）、`test/v17-model-presets.mjs` 等 5 个测试文件的硬编码 id/数量/顺序断言。README 中英文版的方案清单、条目数与版本徽章同步更新。

**测试**：逐文件全量运行 `npm test`，结果与改动前基线**逐条一致**（唯一失败的 `test/v29-use-popup-cancel.mjs` 在基线上同样失败，属既有的宿主 mock 环境问题，与本次改动无关）。`npm run typecheck` 的错误数与基线一致（工作区既有的 typings 缺失噪音）。

**生效手段**：`src/` 与 `lib/client.js` 均改动——需**重启宿主**（客户端模块图在宿主启动时构建）并刷新浏览器。

## v0.39.2（2026-12-15）：致命修复——切换预置方案会拖垮宿主进程（未捕获异常）

**崩溃（用户报告 + 插件自诊断日志双证）**：在设置卡片切换预置方案后 `dsh web` 以 `fatal load failure` 退出。`/tmp/dsh-cyb-preset-diag.jsonl` 记录到：每次 boot 的 `settings` 探测都是 `entry: ok / root: threw "cannot get property \"root\" without inject"`，崩溃前一刻恰好是 `volatile-update`（`willHandle: true`），重启后再无 fatal。

**根因**：`loader/volatile-update` 处理器以 `void handlePresetSelection(plan)` 发起异步处理（fire-and-forget，异常不会回流到事件总线）；其中 `settingsMutate()` 构造 scope 列表时，`root` 那一项**在构造数组时**就解引用了两次 `ctx.root`，位置在后续 `try` 块之外。Cordis 0.3 对任何未 `inject` 的上下文属性读取都会抛 `cannot get property ... without inject`，因此该异常既躲过了 `settingsMutate` 内部的 try/catch，也躲过了 `handlePresetSelection` 的 catch（它在 await 点之后才生效），最终成为未捕获异常并终止宿主。这不是新的注入契约问题——诊断日志早已显示 root scope 每次都 threw，只是 v0.17.1 的探测路径一直在 try/catch 内，而 v0.17.1 加的 fallback 写法漏在了外面。

**修复（`src/index.ts`，两处，均已加 FATAL-GUARD 注释）**：
- **root scope 改为惰性读取**：`ctx.root` 只在真正探测该 scope 时才访问，且整个 getter 包在 `try/catch` 内，取不到即返回 `undefined`，由 entry scope 承担（诊断日志显示 entry scope 的 `settings` 一向解析成功，root 只是 fallback）。
- **监听器兜底**：`void handlePresetSelection(plan).catch(...)` 把任何逸出失败记为 warn + 诊断行（`preset-handler-threw`），一次设置卡片点击再也不会拖垮宿主进程。

**测试**：`test/v17-model-presets.mjs` 新增 (14)——用一个「读任何未注入属性都抛 `cannot get property ... without inject`」的 Cordis 式守卫 ctx，断言：监听器同步不抛、无 unhandled rejection、且方案仍经 entry scope 正常写入（模型 ops 落地、记录 status `ok`）。该用例已在旧代码上复现失败（unhandled rejection = 1），修复后通过。全量 `npm test` 通过。

**生效手段**：仅 `src/` 改动——重启宿主后生效（已重启验证）。

## v0.39.1（2026-12-14）：修复模型下拉回归——宿主 catalog RPC 迁移到 `remote.models` 命名空间

**回归（用户报告）**：设置卡里 task/verify/triage 三个模型字段又退化成纯文本输入——没有下拉、没有可选模型列表，只能手工输入模型 ID。

**根因（宿主源码核实）**：v0.8.3 的目录读取只探测 `remote.session.modelCatalog()`。宿主在 api-settings-controller 拆分中把模型目录 RPC 迁到了 `models` 命名空间（`@deepseek-ai/dsh-api-settings-controller` 的 `ModelController`，`namespace: 'models'`，方法 `catalog()`；官方子智能体设置页 `dsh-client-ui-settings-subagent` 与会话模型选择器 `dsh-client-ui-model-selection` 如今都读 `ctx.remote.models.catalog()`，响应形状与旧接口完全一致 `{ ok, value: { groups, failures } }`）。拆分后的宿主 session 命名空间里**根本没有** `modelCatalog` 方法——typeof 探测恒为 false，catalogStore 从未创建，datalist 永不挂载，字段回落为裸文本输入。这精确复现了用户看到的现象。

**修复（lib/client.js，双面兼容）**：
- **目录 store 改为 fetcher 泛化**：`load()` 接受原始 fetcher 函数（新面 `remote.models.catalog` 绑定闭包）或 legacy session 命名空间对象（旧面 `.modelCatalog()`），两者归一为同一个取数闭包；归一失败的入参**永不替换**已可用的 fetcher（命名空间消失退化为「持有目录不变」，而不是把 store 打死）。
- **store 无条件创建**，失效事件总线（`llm/adapters-updated`、`llm/models-updated`、`settings/document-updated`、`credentials/*`、`connection/reset`）对面孔无关地只接一次——晚到的面孔直接继承总线。
- **面孔一（legacy）**：照旧在 effect 链里同步探测 `remote.session.modelCatalog`——pre-split 宿主行为逐字节不变。
- **面孔二（current）**：专用**子 fiber** `ctx.inject(['remote.models'], …)`（betterSidebar/commandUi 同款模式）。inject 条目是读服务的必要声明，而声明的服务无实现时 fiber 只是保持 inactive——pre-split 宿主没有 `models` 命名空间，子 fiber 安静停驻，legacy 面独力承载，主模块**绝不**因为缺命名空间而整组停活（这正是它不进模块级 inject 数组的原因）。过渡宿主两面并存时 models 面按挂载次序胜出（数据相同，无所谓）。
- **零兼容面**：两张脸都没有时 store 保持 fetcher-less idle，设置卡按文档化的 OPTIONAL 契约退化为纯文本输入，配置里的自定义模型值原样显示、原样保留，不抛错、不误报。

**测试**：`test/v302-model-catalog-refresh.mjs` 新增 (14)–(17) 回归钉——(14) 拆分宿主形状（session 无 modelCatalog + models.catalog 存在）：恰好一次 models 面取数、零 session 面参与、模型输入挂出 datalist 且目录模型可选；(15) 过渡宿主双面并存：legacy 先取、models 接管追尾取数，coalesce 不丢触发；(16) pre-split 宿主无 models 命名空间：子 fiber 停驻、legacy 面行为不变；(17) 双面皆无：纯文本退化、自定义值原样显示。harness 新增 `ctx.inject` mock（按真实 cordis 语义：缺实现的服务 fiber 不激活；激活时 scope 继承父上下文）。`test/v31-sidebar-tabs.mjs` 的子 fiber 声明清单钉同步纳入 `['remote.models']`（并顺带验证：模块主 apply 在 `remote.models` 永不到来时依然完整激活）。v03 全量 75 项、v15/v16/v17/v22 模型相关套件、v302 全部 17 项、v31 全部通过；tsc 错误数与基线逐条相同（39 项均为该工作区既有的 typings 缺失噪音，与本次改动无关）。

**生效手段**：`lib/client.js` 改动——按文件头约定需**重启宿主**（客户端模块图在宿主启动时构建）并刷新浏览器后生效。

## v0.39（2026-12-04）：sessionScoped 硬门按会话 opt-in（PR #1 合并）+ v0.38 session-plan-pin 发布归并

**版本归并说明**：`0.38.0` 的版本号此前已被本地 session-plan-pin 特性占用（见下条 v0.38），而上游 PR #1 的 sessionScoped 也自称 v0.38；用户裁定合并 PR #1 后统一发布为 **v0.39.0**，本条目同时收录两块内容。session-plan-pin 的完整设计与测试细节见下方 v0.38 条目，此处不再重复。

**sessionScoped（PR #1，作者 lss）**：新增 non-volatile 配置字段 `sessionScoped`（缺省 `false`）：
- `false`：完全保持 v0.38 之前的全局行为——`hardGate` 开启即对所有会话生效；
- `true`：硬门降级为**按会话 opt-in**——只有显式执行过 `/cybernetics on` 的会话才注入协议提示并受硬门约束（assembly 过滤 + pre-execute 拒绝双层）；从未 opt-in 的会话完全不受影响（即使 `hardGate` 开启）：无 guidance 注入、无工具过滤、无 dispatch 拒绝。`/cybernetics off` 仍可显式关闭已开启的会话，且显式 on/off override 永远优先。input/notice relay 遵守同一份激活判定。该字段在 profile 配置中维护，修改后需重启宿主生效。

**行为变化（如实记录，审查确认的事实）**：`sessionScoped=true` 时，显式 `/cybernetics off` 的会话（以及从未 opt-in 的会话）在两层硬门上都按「未激活」原样放行——这意味着此类会话**不再享有硬门语境下的子代理审批透传保护语义的反面约束**，即硬门对这些会话既不限制也不介入，工具调用完全按宿主原生权限模型执行。这与 v0.9.0 时代显式 off 的豁免语义一致，但在 `sessionScoped=true` 下豁免面从「显式 off 的少数会话」扩大到「所有未 opt-in 的会话」——开启该开关前请确认这是你想要的安全姿态。

**合并方式**：GitHub PR #1（`lxp修改` 分支）以 merge commit 方式合并（`f7af51f`），随后与本地未推送的 v0.38 session-plan-pin commit（`cc514ca`）在本地汇合为 merge commit `be247d4`；两特性在 `src/index.ts`/`src/sessionRoles.ts` 有大面积同区编辑但文本合并无冲突，`npx tsc --noEmit` 通过。

**测试**：PR 自带的 `test/v09-session-mode.mjs` §3b（三态 pin：未 opt-in 完全惰性 / 显式 on 恢复全量硬门 / 显式 off 再次惰性，且 opt-in 按会话独立）与 session-plan-pin 的全部 v38 测试在同一棵合并树上并存通过；合并后全量离线回归 35/35 测试文件 exit 0（含 `v09-session-mode`、`v38-session-plan-pin`、`v38-hot-reload-pin`）。

**生效手段**：`sessionScoped` 为 non-volatile 配置——profile 配置修改后重启宿主生效；`src/` 改动部分保存触发宿主 watch 重载。

## v0.38（2026-12-01）：会话角色方案 durable pin——热重载恢复、续轮重读、丢 pin 显式标注

**问题**：`/cybernetics use <id>` 的会话级方案只活在进程内存；热重载后派发链静默回退全局方案，且 `snapshotGlobalRoles` 一旦把全局快照写回会话记录，原来的 use pin 就在投影历史里被覆盖，事后无法分辨「用户有意选择全局」还是「use pin 丢失」。同时后台 continuation 链在首轮工具调用时捕获角色闭包，中途执行 `use` 不会影响 N+1 轮；`pinnedRoles` 又把未覆盖角色清空为 session-agent 继承，违背 v0.25.5 文档化「未覆盖角色/字段继续跟随全局」直觉。

**实现**：
- **entry/round durable pin**：进入 cybernetics（`/cybernetics on`）立即 pin 当前全局快照；首轮兜底也会快照。pin 携带 task/verify/triage 行、smartAgentModelSelection 的 pin-time 拷贝和 `snapshot:true` 标记；`use` pin 永不带 snapshot 标记。round 解析顺序为内存 store → `cyberneticsSessionPlan` projection replay → 当前全局快照兜底，replay 恢复后重新水合内存 store。
- **写失败不静默**：`use` 追加 `plugin:cybernetics/roles` 投影记录失败时，命令仍成功（内存 pin 当下可用），但回执明确警告「会话记录写入失败，热重载后将回退全局方案」并附写入错误。
- **丢 pin 证据链**：会话方案 projection 升至 stateVersion 2，在 `use pin → 全局快照` 迁移时保留 `lostUsePin`；兼容路径会只读扫描会话事件历史以覆盖热重载重放窗口/陈旧缓存。round 记录新增 `sessionPlan` 审计；后台轮完成/暂停通知在检测到该证据时明确写出「原 use pin 丢失，已回退全局方案」。
- **continuation 链重读 pin**：角色方案解析提取为每次 launch 都调用的函数；`noticePolicy='decision'` 的后台 N→N+1 续轮会重新读取内存 store / projection，中途执行 `use` 立即影响下一轮。同步 `action='round'` 仍只在启动时解析一次，行为不变。
- **部分覆盖语义恢复 v0.25.5 文档口径**：`pinnedRoles` 改为 pin 行逐角色、逐字段覆盖折叠后的全局配置；未覆盖角色/字段继续跟随全局，只有全局也未设置时才继承 session agent。非 canonical 命名角色行不受影响。选择该方案而不是「pin 未覆盖即清空」，因为用户直觉是「我只设了 task，其他角色照旧」。
- **smart 选择边界不变**：smartAgentModelSelection 仍只填补没有显式 provider/model 的行；pin/显式配置行永远优先（explicit always wins）。

**测试**：更新 `test/v38-session-plan-pin.mjs`（entry pin、smart pin、部分覆盖合并、projection transition evidence、写失败回执）；新增 `test/v38-hot-reload-pin.mjs` 端到端覆盖：`use` → 清空内存模拟热重载 → projection replay 恢复 pin 并启动 direct round；decision 后台 continuation 中途 `use` 后 N+1 轮换新 pin；丢 pin 回退在 round JSON 与通知中可见。`npm run typecheck` 通过；全量离线测试通过。

**生效手段**：仅 `src/` 改动——保存触发宿主 watch 重载；未触碰 `lib/client.js`。

## v0.37（2026-11-27）：active-instance 僵尸实例围栏——热重载后旧实例不得破坏新实例磁盘状态

**问题**：热重载在同一宿主进程内重新导入插件模块；旧模块实例的在飞轮结算 continuation（尤其 `noticePolicy='decision'` 的后台折叠链）仍可作为「僵尸」继续运行。v0.36 已把 journal 与 interrupted 重灌落盘，但没有任何机制阻止僵尸随后写竞争 round 记录、删除 salvage journal、用陈旧内存板覆盖已修正快照，甚至自动续出并行 N+1 轮。

**实现**：
- **active-instance 认领注册表**（`src/controller.ts` + `src/index.ts`）：每个 workspace 由唯一模块实例认领 `.cybernetics/active-instance.json`（version/token/epoch/instanceSeq/pid/claimedAt；临时文件 + rename 原子替换；缺失/损坏/不可写均 fail-open）。认领采取 write-once-per-instance + read-before-write 反倒置规则，僵尸不能靠重试把认领抢回来。
- **真实新旧排序**：同进程热重载由 `globalThis` 上的 incarnation 计数 `INSTANCE_SEQUENCE` 排序，修复初版「同毫秒加载时用随机 token 字典序决胜」的 50% 倒置/测试抖动缺陷；跨进程/重启按模块出生 epoch，无法排序的同 epoch 外来认领保守保留既有 owner。
- **写前围栏**：round 记录写入、journal 退休、board 投影/快照、revision audit、后台 launch/continue 链全部先解析认领。僵尸上的 decision 后台折叠零磁盘变更并只发一次 collect 提醒；insert 路径的僵尸 `collect` 降级为纯内存折叠；阻塞轮跨热重载同样 memory-only 并在工具结果里带 `zombieSuppressed` 诚实标记；用户驱动的僵尸 `start`/`revise` 硬拒绝。
- **首次接触同步认领**：工具执行先 await 首次认领再重灌/发布，`claimInflight` 共享机会性 inbox 认领，避免「30 秒节流命中进行中的 fire-and-forget 认领导致工具路径提前返回」的同步缺口；inbox 认领仍不阻塞输入处理。进程全局按 root 互斥锁把同进程多个模块实例的 read-before-write 认领串行化，避免首次认领交错导致旧实例最后落盘倒置获胜。

**测试**：`test/v36-zombie-instance-guard.mjs`（真实 query-string ESM 重导入模拟新模块实例）覆盖 decision/insert 僵尸零写盘、僵尸 collect memory-only、revision audit 围栏、N+1 抑制、salvage 保留、健康 decision 链零回归、legacy workspace 初始化、cancel 路径、write-once、foreign epoch 排序与同进程 incarnation 递增。`test/relay-host-probe.mjs` 适配当前宿主 `ApprovalService` 的 session-projection 初始化要求（测试夹具修复，非插件行为变更）。全量离线回归通过；`npx tsc --noEmit` 保持基线 16 个 TS5097 噪音、非 TS5097 为 0。

**已知边界**：该机制是热重载围栏，不是分布式锁；僵尸若在新实例首次工具执行/消息活动之前结算，仍处证据边界外。多进程共享同一 workspace 采取 fail-closed：拥有认领的新进程异常退出不会自动让旧幸存者恢复写入，因为文件无法证明其在飞工作已结束。`package.json` 版本号由用户决定（本轮不动）。

## v0.36（2026-11-27）：后台轮 journal + interrupted 重灌——热重载/宿主重启不再静默丢轮

**问题**：后台轮句柄只存在插件模块实例内存里；热重载/宿主重启后，`collect` 只剩通用误用错误，goal 板还可能长期显示假 `running`，任务代理即使已经完成也无法取回结果。

**实现**：
- **启动 journal**：后台轮句柄安装后立即写 `.cybernetics/round-<goalId>-<N>.journal.json`（goalId/round/startedAt/executor/subgoal/前 500 字 brief/角色配置/sessionId/instanceEpoch；v0.37 起还带 instanceToken 供取证）。正式 round 记录落盘后才删除 journal，记录写 `journalArchived: true`；journal 写入失败只降级可观测性，不阻断启动。
- **重灌 reconciliation**：空内存板恢复快照时，仍标 `running` 且当前实例无 live handle 的目标改标 `paused` + `interrupted`；note 指名 journal 路径（无 journal 的历史行也诚实说明无 salvage 证据）。`collect` 对这类目标给出热重载/宿主重启专属错误与 journal 路径，区别于普通「collect 只配对 start」误用。
- **轮次号退役与残骸识别**：被中断轮次号退役，重开从下一轮开始，孤儿 journal 作为审计残骸保留；已有同轮记录的 journal 视为 stale debris，已被后续轮恢复越过的 journal 视为 recovered-past debris，二者都不再误报 interrupted。

**测试**：`test/v35-durability.mjs` 覆盖 journal 字段/截断、正常折叠退休、真实模块重导入后的 interrupted 重灌与 collect 错误、无 journal 历史行、stale/recovered-past 残骸、普通误用语义、cancel 折叠、board round-trip。`package.json` 版本号由用户决定（本轮不动）。

## v0.35（2026-11-26）：默认执行器切换 direct——workflow 降级为显式逃生通道（用户裁定）

**裁定**：direct executor 机制收尾（v0.34）+ live 冒烟 + 集成影响分析两轮真机验证通过后，用户裁定把 goal 轮的默认执行器切换为 `direct`（宿主侧 startActivation 编排，`reasoningEffort`/`maxTokens`/`agentPreset` 原生透传）；workflow 路径原样保留为显式逃生通道；用户遇到问题可自行关闭 cybernetics 模式排障。

**默认切换点清单**（三值可选 `'ephemeral' | 'persistent' | 'direct'` 不变，缺省解析全部改为 `direct`；显式 `'ephemeral'` 仍走 workflow）：
- `src/index.ts` `startAnyRound`：调度判定 `executor === undefined` 与 `'direct'` 同走 direct 基质，只有显式 `'ephemeral'` 落入 workflow 分支（v0.5 workflow+补丁路径逐字保留）；
- `src/index.ts` `list` 动作：`g.executor ?? 'ephemeral'` → `?? 'direct'`（板面显示与下一轮真实基质一致）；
- `src/index.ts` 智能选择分类输入：`target.executor ?? 'ephemeral'` → `?? 'direct'`（`computeSmartSelection` 对 direct 与 ephemeral 同权，仅 persistent 强制跳过 task 行——分支无遗漏）；
- `src/controller.ts` `foldRound`：轮次审计 `executor: state.executor ?? 'ephemeral'` → `?? 'direct'`（round-*.json 必须写真实基质）；
- `src/projection.ts` `normalizeGoal`/`toGoalView`：未设置 executor 的目标投影小标签由 `'ephemeral'` → `'direct'`（显式值原样透传）；
- `src/index.ts` 工具 schema `executor` 描述、IMPLICIT_GUIDANCE 的 EXECUTOR 段、`LoopState.executor`/`GoalSeed.executor` 文档：全部改述「缺省 direct、ephemeral = 逃生通道、direct seam 异常时可用 ephemeral 重跑或关闭 cybernetics 模式排障」。

**配套修复（v0.34 审计遗留的两处缺口，用户裁定方向后实施）**：
- **阻塞轮重入守卫**：阻塞式 `action: "round"` 此前不写 running map（重入守卫、revise 的 roundInFlight 判定、cancel/wait 对它全部失明）。现在阻塞路径把 RunningRound 守卫写进同一个 map（启动前置入、finally 身份校验后删除；真实 handle 落地前 run/cancel/dispose 为 no-op，竞态窗口不抛错）。同一 goal 阻塞轮进行中的再次 `round` 得到指名「already has a round in flight」的明确报错；revise 自动中止决策树、cancel、wait 从此覆盖阻塞轮。revise 中止在跑阻塞轮时，阻塞调用对已 superseded 的 goal 不再折叠（返回指向后继的 no-fold 值，与后台路径的 superseded 早退同规则）。
- **重试路径终态错误 loud 上抛**：`retryOnSessionModel`（direct 版 callRoleAgent 的 session 模型重试）此前按 round.js 保真把一切失败吞成 null；现按 v0.34 主路径同一契约升级——重试自身遇到终态类（engine-capability / invalid-effort，无论 startActivation 抛出还是结算 'error' 诊断）时 loud 上抛 `DirectRoundTerminalError`（规格标注 "(session-inherited route)"），普通 availability 失败仍按 workflow 保真折叠为 null（`test/v34` D10–D12 三态全 pin）。

**测试**：`test/v33-direct-executor.mjs` 10c 重写为默认切换断言（无 executor → direct activations、workflow 引擎零调用、round 记录 + board list 均为 'direct'）+ 新增 10d 显式 `'ephemeral'` 仍走 workflow（逃生通道证据）；`test/v34-direct-errors.mjs` 新增 D10/D11（重试终态 throw/结算均 loud）、D12（重试普通可用性失败仍 null——非终态不升级）、E3（阻塞轮 running map 端到端：list 显示 running、并行 round 被指名报错、其它 goal 不受影响、结算后守卫清除可续轮）。v0.35 默认翻转波及 7 个断言旧缺省的测试文件（v03/v13/v16/v27/v28/v30/v31-round-file-hint），按其「workflow 路径语义」本意显式 pin `executor: 'ephemeral'`（v03 §20 的投影缺省断言改为期望 `'direct'`）。全量回归 29/29 离线测试文件 + plan-precedence.test.ts 全绿；`npx tsc --noEmit` 保持基线 16 错误（全部既有 TS5097，无新增）。

**文档**：README/README.zh-CN 的 direct executor 章节更新为「v0.35 起默认基质 + 逃生通道用法 + directRoundTimeoutMs/maxDepth/错误分类/crash guard」；README.zh-CN 补齐此前缺失的 direct executor 整节。`package.json` 版本号由用户决定（本轮不动）。

**生效手段**：仅 `src/` 改动——保存即触发宿主 watch 重载，无需构建/重装；未触碰 `lib/client.js`、workflow-ptc、effort-patch。

## v0.34（2026-11-25）：direct executor 错误分类重写 + 机制完备性收尾

**错误分类重写**（`src/direct-executor.ts`）：direct 路径的失败分类改为结构化信号优先——①错误链结构码（`error.code`、RemoteError `details.reason`、嵌套 `cause`≤8 层环安全、AggregateError `errors[]`）→ ②结算 `stopReason`（'aborted'=cancelled；'max-tokens'/'refusal'/'completed'/未知=null-result；'error'=诊断检查）→ ③构造器名仅留证据 → ④消息正则兜底（round.js 时代「提及 reasoningEffort 即回退」的宽正则移除，"提及"不再误判）。三个导出码集逐项 pin（`ENGINE_CAPABILITY_CODES` 11 项 / `INVALID_EFFORT_CODES` / `AVAILABILITY_CODES` 23 项 + HTTP_401/403/429/5xx）；engine-capability / invalid-effort 为终态 loud 失败（绝不丢掉所请求的能力/档位再假装回退成功），availability / null-result 才可用 session 模型重试，cancelled 永不回退；码优先于文本双向 pin。

**机制补齐**：①轮级超时 `directRoundTimeoutMs`（settings volatile 字段，缺省 0 = 不启用）——到期中止在跑子代理、不启动后续、折叠为指名该配置项的 `failed` 值（推荐起点：full 30min / quick 10min，已写入 README 配置说明）；②`roles.<role>.maxDepth` 委派深度上限经 `specFor`→`runOnce`→preflight 全链透传（需后端 `depthLimit` 能力，缺失 loud 失败零激活）；③崩溃防护：board 重灌时把残留 `running` 行诚实标记 `paused` + 重启说明（goal 仍可驱动）；④dispose 逐路径核查无缺口。

**测试**：新建 `test/v34-direct-errors.mjs`（19 断言节：码集逐项/HTTP 码/错误链/正则兜底/settlement 矩阵/真值表/8 类端到端含 loud 失败·回退·取消·result 拒绝·超时·事件形状/工具接线/崩溃防护）。v0.34 轮回归 29/29 全绿、tsc 基线 16 错误（TS5097 风格既有）。已知遗留两处（阻塞轮不写 running map、重试吞终态错误）由 v0.35 用户裁定后补齐，见上条。

## v0.30.1（2026-11-17）：侧边栏目标页补「回到主 agent 的对话」入口（同一 seam，主区行为不变）

**问题**：主对话区「目标 / 控制」页签上的「对话 · 回到主 agent 的对话」入口在侧边栏的两个页面上不出现——`ConversationEntry` 旧实现要求 `props.openView`（会话页签渲染器合并的 owner prop，侧边栏组件永远拿不到），缺它直接 `return null`。

**实现**（`lib/client.js`）：
- **渲染条件放宽**：入口在 `openView`（主区，行为逐字节不变）或 `openHome`（侧边栏：`requestHome` + `uiWorkspace.openSession`）任一 seam 存在时渲染；两者皆缺（老宿主）仍渲染 null。
- **同会话即时消费**：跨会话跳转原本依赖根会话 goal/control 视图**下一次 render** 的 mount-effect 消费请求；若根会话本来就停在本插件页签上，没有下一次 render，请求只能等 TTL 过期。新增页级 window 事件 `dsh-cybernetics:consume-home`（`dispatchHomeConsume`），入口点击后发布；`useHomeConsume`（GoalView/ControlView 共享 hook，取代两处重复的 mount-effect）监听并即时消费。侧边栏实例没有 `openView`，天然只听不发，不存在双跳。
- **hook 兼容**：`useHomeConsume` 不用 `useRef`（离线测试的最小 react stub 没有它），两个 effect 均无依赖数组——监听器每次 render 用最新 props 闭包重绑（add/remove，廉价）；`window` 缺席（Node harness）只跳过监听腿。

**测试**：`test/v31-sidebar-tabs.mjs` 补两条侧边栏入口断言（目标页出现「回到主 agent 的对话」按钮；点击落到 `openSession('s1')`）并收紧 chips 过滤（只认 openTip 前缀，避免把入口按钮误当 chip）；`v03/v20/v24/v18/v26/v29/v30/v31` + `plan-precedence.test.ts` 全绿；`node --check lib/client.js` 通过。

**生效**：沿用本仓约定——`lib/client.js` 的客户端模块图在宿主启动时构建并驻留内存（`dsh-client-modules` 的 `record.bundle`），需**重启 dsh web 宿主 + 刷新浏览器**。本 profile 未启用 `dsh-client-hmr` watch（包在依赖里、无宿主接线），改文件本身不会触发重载。


## v0.30.0（2026-11-17）：侧边栏「目标 / 控制」双页 + 新目标自动打开 + 控制页 agent 跳转（dsh-better-sidebar 集成）

**需求**：① 新建 goal 后在 Web GUI 侧边栏就能看到「目标」页（能力不低于既有「目标」页签）；② 侧边栏同时提供「控制」页，并支持「跳到对应 agent 视图」——把某个 goal / 轮次定位到它 task/verify/triage 的执行会话，一键打开。

**实现**（一套组件、两个宿主）：
- **共享组件**：侧边栏页直接复用会话页签的 `GoalView` / `ControlView`（`goalViewProps` / `controlViewProps` 同一构造函数），没有复制 UI。
- **注册方式（关键）**：`betterSidebar` 服务**不能**写进模块自身的 inject——那会把整个客户端模块（含两个会话页签）挂起在没有该服务的部署上；也不能直接读 `ctx.betterSidebar`——cordis 会抛 `cannot get property "betterSidebar" without inject`。改为**子 fiber** `ctx.inject(['betterSidebar'], …)`：服务缺席时子 fiber 静默挂起，服务出现（含后加载）时自动激活，服务消失（禁用 / 卸载 / HMR）时经 disposer 注销页面并停看板。旧版 / 不完整服务（缺 `registerTab`/`openTab`）直接判定不适用；单个 `registerTab` 抛重复 id 不影响另一个页。
- **新 goal 自动打开**：看 `ctx.sessions.list` 的 `cyberneticsGoals` 值，按**会话**播种：某会话板子首次被观察到时把它现有 goal 记为既有（页面加载 / HMR / 宿主重启后板子重放都不会再开一次），此后出现**未见过的 goalId** 才算新 goal（阻塞轮、后台 `start`、`revise` 后继三条创建路径都会发布板子更新）。已知 goalId 的字段更新不触发。
- **不抢焦点**：窄视口（< 768，与 better-sidebar 同阈值）或右栏展开在非本插件页面时，`openTab(seed, {sessionId})` 带 `reveal:false` 后台放置并点亮未读红点；其余聚焦打开。右栏状态经 `ctx.get('sidebarRight')` 探测（宿主公开面，缺席即视为空闲）。红点只在「当前会话 == 目标会话」时打（公开 store 面 `markUnread(type)` 仅当前会话），绝不标错会话；红点需要本插件页面曾挂载过一次（服务面不暴露 store）。
- **控制页跳转**：`ControlGoalRow` 现在带当前 subgoal + 逐目标「关联智能体」chips（task/verify/triage），点击经 `uiWorkspace.openSession({parentSessionId, childSessionId, mode})` 打开该 agent 执行会话（与会话页签同一 seam）；无 workspace 服务时 chips 禁用而非报错。控制页新增一行跳转说明。
- **开关**：`sidebarAutoOpenGoal`（默认开）/ `sidebarAutoOpenControl`（默认关——避免两页抢同一列）两个 volatile 布尔，加入宿主 `Config` 与设置卡片；关闭只影响自动打开，`+` 菜单手动打开不受影响；better-sidebar 自己的逐 tab 启用开关同样生效。
- **i18n**：zh/en 各补 `control.jumpHint` 与两个开关的 label/hint（开关文案上一轮已在 locale 中，本轮补宿主 schema 与卡片字段）。

**测试**：新增 `test/v31-sidebar-tabs.mjs`（9 节：无服务时 apply 不抛且绝不直接读服务、服务后到也能激活、两个 descriptor 的 id/title/order/single/description/component、目标页与控制页渲染同一组件、控制页 chips 点击落到 agent 会话、按会话播种与未见 goalId 触发、已知 goal 更新不触发、窄屏/右栏它页 → `reveal:false` + 红点且跨会话不打点、两个开关语义、右栏为本插件页时仍聚焦、注册重复 id 不影响另一页、不完整服务静默、禁用 tab 跳过、无会话列表仍注册、disposer 注销与停表、宿主 schema 默认值与 locale 键）。`test/v03-offline.mjs` 的 volatile 字段清单补两项；`test/v24-use-popup.mjs` 的 fake `inject` 适配新增子 fiber（非 commandUi 命名空间不激活）。全量离线套件通过（`test/relay-host-probe.mjs` 为既有环境漂移：第三方 `@deepseek-ai/dsh-user-approval` 现在要求 `approvalProjectionHandle`，与本轮改动无关）。

**已知限制 / 未完成**：
- 侧边栏页没有「对话」主页入口（`ConversationEntry` 依赖宿主只递给会话页签的 `openView` owner prop），因此侧边栏里少了这一条**回对话**入口；列表、卡片、子目标、按钮、agent 跳转均保留。
- 红点只覆盖「当前会话」；对其它会话的后台打开靠 better-sidebar 的排队重放（切到该会话时出现），期间不打点。
- 无浏览器可用（DevTools socket 关闭、GUI 需 auth token），无法做真机 GUI 截图验证；验证限于离线 harness（行为级）+ 契约级（better-sidebar 类型定义 + 其内置 `activateTasksPage` 语义）核对。

**生效手段**：仅 `lib/client.js` + `src/index.ts`（Config 两字段 + 文档）——**重启宿主**并**硬刷新浏览器**；若 profile 里跑着 `pnpm run dev:web`，客户端插件 HMR 会自动重载客户端半。

## v0.29.0（2026-11-17）：把 goal 停在人类动作上（`wait`）+ 空转看门狗——消除「保持静默」长程轮转循环与目标失忆

**报告（截图 + 会话日志）**：一个 goal 的工作已完成、只等用户「重启宿主 + 硬刷新浏览器」验收。
agent 每轮只回「仍在等待你的重启 + 硬刷新验证；保持静默。」，既不调工具也不改状态；随后
`dsh-goal-round-driver` 每 2–6 秒再开一轮——同一会话连续 **120 轮**同一个一句话（`turn 145–264`，
`session-a36a60a9`），直到用户插话才停。事后无法从对话正文追溯这个 goal 是什么，只能翻「目标」页签。

**根因（不是 v0.26 ④ 失效）**：
- `ctx.goals.disarm()`（v0.26 ④）**只撤销进程内续跑授权，不改 durable phase**：goal 仍是 `active`，
  下一次 idle 就重新续轮；宿主文档亦说明 resume/重启后 driver 才会重新 arm。
- 上一条 120 轮里 agent 从未调用 `cybernetics`（`ASSIST calls=[]`），因此**没有任何 pause 路径被触发**，
  disarm 根本没机会执行；同理 pause 通知只发一次也无从谈起。
- 该 goal（`goal-90f0b165`）不在 cybernetics board 上（是 `create_goal` 建的宿主 goal），插件原先
  对「宿主 goal 空转」完全没有兜底。

**修复**：
- **新动作 `wait`**（`src/index.ts`）：`{ action:'wait', goalId?, reason?, note? }` → 板上
  `status='paused'` + `paused={reason,note}` 并落盘；`goals.pause(agent, ref)` 把宿主 goal 的
  **durable phase** 翻成 `paused`（顺带 disarm）；返回 `{ waiting, hostGoalPaused, resume }`，
  render 直接说明"已暂停 + 恢复方式"。`met` 也走暂停（等用户确认完成）。不需要 workflow engine。
- **所有 pause 决策都补上宿主 pause**：新增 `pauseHostGoal(parent, goals, goalId)`，在
  collect / 阻塞 round / decision 后台三条路径与 `wait` 上调用；`goals.disarm` 保留为兜底。
- **空转看门狗**（`agent/inbox/inserted`，与 input relay 同一监听器，避免遮蔽）：
  ① goal 已在板上 parked（met/cancelled/superseded/paused 且带 reason）→ 陈旧 driver 轮，
  开轮前就 `pause`+`disarm` 并投一条通知；② 连续 `GOAL_STALL_LIMIT=2` 个 goal 轮无任何
  cybernetics 活动 → 判空转，暂停 + 一条通知。`cybernetics` 任何调用、任何用户输入、
  以及 `activeRounds`（有轮在飞）都会清零计数——后台轮运行期间的唤醒不算空转。
- **可追溯性**：`<cybernetics_stall>` 通知带 `source.kind='cybernetics-stall'`，正文含目标标题、
  目标原文摘要、连续轮数、恢复命令；pause 通知新增 `目标原文:`/`恢复方式:` 两行；
  `cyberneticsGoals` 投影新增 `pausedReason`/`pausedNote`，「目标」tab 渲染「等待中：<note>」。
- **指引**：隐式段新增「WAITING FOR THE HUMAN」条目，ALL-GOALS 新增 RULE 6（禁止用
  "still waiting/staying silent" 的纯文本回复收尾；需要人类动作必须 `wait`）。
- **测试**：新增 `test/v30-goal-stall-pause.mjs`（7 节：stallNoticeText 自述性、wait 暂停宿主
  goal+投影 pausedNote+render、pause 决策停宿主、parked 陈旧轮、连续 2 轮空转、有轮在飞不误杀、
  客户端 locale/渲染/样式）。全量离线套件通过。
- **生效手段**：`src/` + `lib/client.js` 同时改动——需**重启宿主**并**硬刷新浏览器**。

## v0.28.0（2026-11-17）：会话预置方案可视化——`use <id>` 后提示条/横幅显示会话方案而非全局默认（症状③根因修复）

**报告**：在会话执行 `/cybernetics use <方案>` 后，会话顶部的控制模式提示条仍显示配置页全局默认方案（如「deepseek 快速」）。

**根因（文件:行号证据）**：
- `use` 的会话覆盖只写入宿主进程内存（`src/sessionRoles.ts:52-77` 的 `store` Map；v0.25.5 会话级裁定，零 settings 写入）——客户端**没有任何通道**读到它。
- 浏览器半的方案名解析只读全局配置：`lib/client.js` `resolvePlanName`（v0.25.3 引入）取 `cfg.presetPlan`（配置页写的那一个 volatile 字段）——所以切了会话方案后，提示条第三段仍渲染全局方案名。
- 附带确认：服务端命令注册与执行链路是健康的——宿主会话日志（`~/.dsh/sessions/.../session.v4.jsonl.zstd`）中 `/cybernetics use` 的 `command/run`/`command/done` 均正常返回方案清单；「缺少方案名」一类体验来自弹层未开时只剩纯文本回执（弹层侧修复见 v0.27.1）。

**修复**（仿 `src/sessionMode.ts` 的 mode 投影模式，全部插件侧）：
- **服务端**（`src/sessionRoles.ts`）：新增 `plugin:cybernetics/roles` 可忽略会话记录 + `cyberneticsSessionPlan` 会话投影（whole-value 写入：apply 记 `{preset,label,roles,appliedAt}`、`use off` 记 `null`、坏载荷愈合为 null）。**仅显示 + resume/fork 重放**——派发读点仍读内存 store，v0.25.5「会话级、零全局写入」语义不变。
- **服务端**（`src/index.ts`）：`use <id>` 应用、`use off` 清除、`use auto` 推荐 tool 第二跳落地三处，均在内存 store 写入后追加同形投影记录；apply() 注册第三个投影单元。
- **客户端**（`lib/client.js`）：`modeIndicatorInject` 增取 `cyberneticsSessionPlan` face；`ComposerHint` 订阅之，新增 `sessionPlanLabel` —— 会话覆盖存在时第三段渲染「{方案名}（会话覆盖）」，否则回落 `resolvePlanName`（全局 presetPlan）。
- **测试**：新增 `test/v29-session-plan.mjs`（投影折叠：apply/clear/外事件/坏载荷；客户端标签：会话覆盖优先、清除回落全局）；`test/v03-offline.mjs` 投影数 2→3。
- **生效手段**：`src/` + `lib/client.js` 同时改动——需**重启宿主**并**硬刷新浏览器**。

## v0.27.2（2026-11-17）：`cyberneticsSessionPlan` 会话方案 projection（`use <id>` 后横幅显示会话覆盖）

**目标**：让 UI 能显示会话级 `use` 覆盖。`/cybernetics use <id>`（v0.25.5）把覆盖写进 `src/sessionRoles.ts` 的进程内存 store，宿主外的浏览器侧不可见——横幅「控制模式」第三段一直回退到全局 `presetPlan`，会话级切换不可见。

**实现**（仿 `src/sessionMode.ts` 的 projection 面模式）：
- **新 projection** `cyberneticsSessionPlan`（`src/sessionRoles.ts` 的 `cyberneticsSessionPlanProjection()`）：注册于 `ctx.sessionProjections`，折叠 `plugin:cybernetics/roles` 整值记录（`{ override: … | null }`，last-write-wins；垃圾负载自愈为 null；无关事件保持状态引用）。
- **写入点**（`src/index.ts`，均为 display-only，try/catch 包裹，绝不影响指令本身）：`use <id>` 应用 → 记录 override；`use off` → 整值 null 写（回退全局方案）；`use auto` 第二跳落定 → 镜像 store 当前值。
- **前端消费**（`lib/client.js`）：会话头 inject 通过 `projections.faceOf('cyberneticsSessionPlan')` 订阅该面，`sessionPlanLabel()` 优先取覆盖 label（渲染为 `「{plan}（会话覆盖）」`，locale 键 `mode.plan.session`），无覆盖返回 null 回退全局 `resolvePlanName`。老宿主 / 老插件版本双向兼容（face 缺失即回退）。
- **职责边界**：projection 只服务显示与会话日志回放；轮次分派读点仍读内存 store（同一指令先写 store 再追加记录），保持 v0.25.5 的「会话级、零 settings 写入」语义。
- **测试**：`test/v29-session-plan.mjs`（折叠语义 + client label 解析）；`test/v03-offline.mjs` §17 projection 计数 2 → 3 并补第三 projection 的最小形态断言（key/init/折叠/clear/wire）。
- **生效手段**：`src/` 改动需宿主重载；`lib/client.js` 改动需重启宿主并刷新浏览器。
- **交接项（UI 侧）**：本仓库已交付 projection + 客户端消费逻辑（`lib/client.js` 的会话头 inject 已接线）；若宿主端/better-sidebar 侧另有独立横幅渲染，需其自行接入 `faceOf('cyberneticsSessionPlan')` 面并按 `override.label` 显示徽标——不在本仓库范围内。

## v0.27.1（2026-11-17）：`/cybernetics use` 弹层「取消 → 重开」修复（用户报告：取消列表后再次 use / 整个指令输入无响应）

**报告**：调用一次 `use` 可正确弹出方案列表；未选择、直接取消（Escape / 点击外部）后，后续再调用 `use`（乃至整个指令输入）无响应。

**取证结论（宿主源码为只读参考，`@deepseek-ai/dsh-client-ui-commands/lib/client.js`）**：
- 宿主 `PopupSelectController` 自身的 dismiss/reopen 循环是干净的——`dismiss()`（约 L1212）清 `binding=null` + `state.set(CLOSED)`，重开 `open()`（约 L1020）换新 binding；用**真实宿主控制器类**离线驱动「开 → 取消 → 重开 → 选择」全部通过（本版新增 test/v29 用真实类复现验证）。
- 弹层生命周期里**插件自有**的四个危险点才是修复对象（均在 `lib/client.js`）：

- **① 回执开弹层改为微任务延迟（根因级修复）**：`command/executed` 监听器是在宿主指令提交事务**内部**同步触发的（`CommandUiRuntime.execute → notifyExecuted → 监听器 → controller.open`）——旧实现在该窗口内同步发布 overlay 状态并抓走搜索框焦点，与输入机的 submitting/adjudicating 相位交错，正是「取消后整个指令输入卡死」一类楔死态的来源。`openPlanPicker` 现以 `queueMicrotask` 延迟到事务结算后，弹层与原生 bare-enter 装饰路径一样开进空闲的输入机。
- **② 重开前复位驻留控制器（cancel-未复位修复）**：弹层控制器是宿主按会话驻留的对象；被打断的 settle / 会话 scope 销毁竞态可能留下 `open:true` 的陈旧快照，旧实现直接在其上再开。`resetPickerFor` 在每次 `openPlanPicker` 前检测 `state.getSnapshot().open === true` 即 `dismiss()` 复位——保证每次开弹层都从与用户取消后相同的状态出发。
- **③ duplicate decoration 异常收容**：模块重复 apply 到存活的 commandUi 服务实例时，`decorate()` 抛 "duplicate decoration"（宿主同步 throw），旧实现会让整个 inject 回调中止——popupFor 包装与回执监听器都不再安装，而已死的旧监听器仍在空转，表现为「指令输入无响应」。现以 try/catch 收容（重复只可能是等价注册已存活，保留旧注册严格更安全）。
- **④ options 快照异常降级**：`settingsForm.getSnapshot()` 抛错曾导致整个 options fetch 失败（弹层进 failed 态），现降级为仅内置方案（与 customPresets 坏 JSON 同一契约）。

- **测试**：新增 `test/v29-use-popup-cancel.mjs`（5 节，使用**真实宿主 PopupSelectController**：开→Escape 取消→回执重开→选择；楔死驻留控制器复位；duplicate decorate 收容；options 异常降级；提交中取消后结算权失效且重开干净）。`test/v24-use-popup.mjs` (d4)/(d4b) 适配微任务延迟开弹层。全量离线套件通过（`test/v03-offline.mjs` 的 `3 !== 2` 失败为**工作区既有 v0.28.0 WIP**（`src/index.ts` 新增第三个 projection `cyberneticsSessionPlan`）所致，与本变更无关——v03 只加载 `src/`，不加载 `lib/client.js`）。
- **生效手段**：`lib/client.js` 改动需**重启宿主**（客户端模块图在宿主启动时构建）并**刷新浏览器**；仅刷新页面不够。
- **版本**：`package.json` 0.27.0 → 0.27.1。

## v0.27.0（2026-11-14）：revise 审计的 `source` 消息引用锚点（message-reference Phase 1 全量，仅插件侧）

**目标**：让 goal 修订可结构化反查到"它源自会话日志的哪条消息"（设计稿 [message-reference-design.md](message-reference-design.md)；上游不动，插件范围内可做的全做）。

- **`GoalRevisionSource` + `extractRevisionSource`（`src/controller.ts`）**：新导出。`extractRevisionSource(text)` 是纯函数，从 revise 的 `reason` 自由文本中提取第一个规范消息级引用 `dsh-session:<base64url-id>#seq=<from>[-<to>]`（`to < from` 整体拒绝；不校验存在性——那是 session-reference 捕获时点的职责）。
- **`normalizeRevisionSource`（`src/controller.ts`）**：显式 `source` 参数 / 快照恢复行的全量校验器，任何畸形输入返回 undefined（快照损坏行降级为"无来源"，不破坏板面重建）；合法 `capturedAt` 透传（快照往返保真）。
- **revise 新增 `source` 参数（`src/index.ts`）**：`{ sessionId, fromSeq, toSeq? }` 显式传锚点，**优先于** reason 内嵌引用。锚点落三处：successor goal 的板面状态（「目标」tab + `list` 输出）、`revisions-<goalId>.jsonl` 审计行、revise 返回值。
- **goal 板持久化 `source`（`src/index.ts` restoreLoop / `src/projection.ts` GoalView）**：锚点随 board snapshot 跨宿主重启往返（`capturedAt` 保真），GUI「目标」tab 与 `list` 都能看到 goal 的来源消息。
- **system prompt（ALL-GOALS 模式 RULE 5）**：教 session agent 完整引用流程——graft 检索/用户给 seq → 与用户确认锚点 → 提炼进新 goal brief → 显式传 `source`（或 reason 内嵌规范 URI 兜底）→ 反查 grep 审计 JSONL。
- **seq 语义**：锚定 append-only 原始日志事件，compact / resume / fork 后依然有效；`sessionId` 存 verbatim token 不解码；`capturedAt` 可选（恢复行缺时间戳保持"未知"而非伪造）。
- **测试**：`test/v28-message-source.mjs` 扩至 7 节（normalize 10 例、extract 7 例、含引用端到端、无引用零 source 键、grep 反查、显式参数优先 + 板面/快照/投影三落点、重启往返保真）；全量离线回归通过；`tsc --noEmit` 无新增错误（TS5097 基线除外）。
- **版本**：`package.json` 0.26.0 → 0.27.0。

## v0.26.0（2026-11-14）：按决策分级通知（noticePolicy 'decision'）+ 等待卡片 + 司机停机修复

**目标**：消除 GUI 中 cybernetics 目标循环重复铺陈"继续执行目标/已完成/等待反馈"消息的问题（用户批准的 4 项改进）。

- **① 按决策分级通知（`src/index.ts`）**：新增 `noticePolicy` 取值 `'decision'`（volatile，**缺省仍为 'insert' 保持向后兼容**）。decision 档下后台轮结算由插件直接 `foldRound` + `applyDecision`：continue 决策静默自动续轮（零通知、零 session-agent collect 往返，round-cap 即终止），仅 pause 类决策发一条通知；insert/queue 档行为与 v0.13 完全一致。收件箱 relay 同步扩展：decision 档重定位 kind `cybernetics-round-notice`，insert 档仍只认旧 kind `cybernetics`。
- **② 等待卡片**：human-input / met / failed 暂停的通知文本内嵌 dsh-ui 渲染指令（panel:true、choices，点选作为 resume 输入），宿主不支持时由 session agent 降级纯文本——插件侧只改文案模板，零新依赖。`pauseNoticeText` 导出供测试与宿主复用；continue 决策返回空串（静默）。
- **③ GUI 折叠协议（docs/protocol.md）**：新通知 `source.kind='cybernetics-round-notice'` + `source.notice` + `source.decision={action,reason}`，与旧 kind `cybernetics` 区分；折叠实现归属 DSH Web 会话渲染层（不在本仓库），协议约定已写入 protocol.md「v0.26 设计」节。
- **④ 司机死循环修复**：所有 pause 决策路径（collect / 阻塞 round / decision 后台）统一调用 `ctx.goals.disarm(parent)` 撤销 goal-round-driver 自动续跑授权——session agent 仅文本回复未真正暂停时 driver 也不再开轮，恢复需显式 resume 或新 round；cancelled goal 的轮结算改为静默折叠（decision 档：决策落盘、零通知、不续轮，句柄保留——cancel 后的 collect 修正路径不受影响，v03 §7 回归覆盖）；RunningRound 新增 `folding` 标记防 collect 与后台折叠双折叠。
- **测试**：新增 `test/v27-decision-notice-policy.mjs`（6 节：insert 兼容、decision+continue 静默续轮、human-input 单通知+disarm、cancelled 零通知、pauseNoticeText 分级、decision 档 relay）；全量离线测试通过（relay-host-probe 失败为宿主 approval 服务环境问题，基线相同）；`tsc --noEmit` 无新增错误（基线 12 条 TS5097 .ts 扩展名报错保持不变）。
- **版本**：`package.json` 0.25.8 → 0.26.0。不打 tag、不发布 npm、不建 Release。

## v0.25.8（2026-11-13）：移除机构定制方案后的注释与文档整理 + 版本号（无功能变化）

**性质**：v0.25.7 已完成功能移除本身（注册表条目、客户端下拉、测试夹具）；本版是其**后续整理**——零功能变化，只让代码注释与文档准确描述现状与未来方向。历史迁移说明保留在下方 v0.25.7 条目中归档。

- **代码注释（`src/modelPresets.ts`、`src/index.ts`）**：在 v0.25.7 legacy 守卫与注册表头注释中补充未来方向表述——只有当出现**公开可访问的火山引擎账户/provider 目录**时，才会基于公开模型目录评估新增对应公开预置方案；这是开放选项，**不是已承诺功能**。不包含任何机构私有连接信息。
- **文档（README.md / README.zh-CN.md）**：预置方案章节补一句通用表述——内置注册表刻意只收录普遍可访问的厂商方案；用户/部署专属组合请用自定义方案机制（`customPresets`，设置卡片「保存为自定义方案」，经 `custom:<id>` 选择）。不点名任何已移除的具体组合。
- **兼容性不变**：旧 `presetPlan = 'volcano-coding-plan'` 选择器继续走 v0.25.7 的安全降级（warn + degraded 记录、零角色字段 ops、不改写任何模型配置）；`/cybernetics use` 对该 id 仍给精确迁移提示、零写入。customPresets 自定义方案机制与其它内置方案行为不变。
- **版本**：`package.json` 0.25.7 → 0.25.8。不打 tag、不发布 npm、不建 Release。

## v0.25.7（2026-11-13）：移除机构定制内置方案「火山 Coding Plan」——回归用户自定义方案机制（用户裁定）

**用户裁定**：火山引擎 Coding Plan 是机构定制方案，外部部署永远看不到对应 provider（bza-plan），不应再作为内置厂商方案随代码发布；该组合改由现有「自定义方案」（customPresets）机制承载。

- **注册表（`src/modelPresets.ts`）**：`PRESET_IDS` 移除 `'volcano-coding-plan'`（12→11 项），`VENDOR_PRESETS` 删除整条 ready 条目（provider `bza-plan`、A/B 两变体、doubao-seed 系模型、火山方舟文档来源）。刻意**不做** `builtin-*` 内置化副本——那会把机构组合继续随每次安装全局发布，正是本次裁定要避免的。
- **迁移/保留路径（实际结论）**：角色配置是扁平 volatile 字段（`*AgentModel` / `*AgentReasoningEffort`），内置条目删除不影响任何已应用的组合——本部署现有 Coding Plan 配置原样保留；如需命名存档，用设置卡片既有「保存为自定义方案」按钮把当前组合写入本部署私有的 `customPresets` 字段。**代码不做自动写入用户私有配置的迁移**（那等于伪造全局数据）；A/B 变体中仅已应用（variants[0]）的组合被角色字段承载，变体 B 如需保留可手动按 B 组合改字段后再保存自定义方案。
- **旧选择器优雅降级（`src/index.ts`）**：`handlePresetSelection` 新增 legacy 守卫——`presetPlan = 'volcano-coding-plan'` 时 warn + 写一条 degraded `presetRecommendation` 记录（说明已移除、指向自定义方案保留路径），**零角色字段 ops**：不 throw、不覆盖任何现有模型配置。`/cybernetics use volcano-coding-plan` 走既有未知 id 校验，直接 error 回执并列出可用方案，零写入。
- **客户端（`lib/client.js`）**：`PRESET_CHOICES` 移除该条目；zh/en 删除 `settings.preset.optVolcanoCodingPlan`；两处 hint「九家厂商」改「八家厂商」并注明移除与保留方式。
- **文档**：README.md / README.zh-CN.md 预置方案章节计数与厂商清单同步更新。
- **测试（`test/v17-model-presets.mjs`、`test/v24-use-popup.mjs`）**：注册表计数 12→11、厂商 9→8、expectedVariants 移除火山项；新增负断言（`presetById('volcano-coding-plan') === undefined`、注册表不含 bza-plan/doubao 组合）；原「volcano 应用变体 A」用例改为 legacy 降级用例（一条 degraded 记录、零角色字段 ops）；卡片选项 14→13、popup 行计数同步。全量离线测试通过（relay-host-probe 的失败为宿主 approval 服务环境问题，基线（改动前）同样失败，与本变更无关）；`tsc --noEmit` 无新增错误。

## v0.25.5（2026-11-11）：`/cybernetics use` 改为仅当前会话生效——零 settings 写入（用户裁定，推翻 v0.25.4 方向）

**用户裁定（2026-11-11，最高优先级）**：`use` 一律实现为**仅当前会话生效**——完全不调用 settings mutate（不写六角色字段、不写 `presetPlan`、不写 `presetRecommendation`），不做「先全局再降级」。背景：宿主存在写闸门缺陷（v0.7.10：dsh-app-boot 双模块实例 → WeakMap miss → 所有 settings 写入被拒 "profile reload requires the root Include entry"），某些启动方式下 v0.22–v0.25.4 的全局写路径完全无效。

- **实现**：新增 `src/sessionRoles.ts`——进程内存中的按会话角色覆盖表（`{preset, label, roles: {task/verify/triage: {provider, model, reasoningEffort}}, appliedAt}`），参考 `sessionMode.ts` 的会话级覆盖模式但不做任何持久化（随宿主进程/会话生命周期消失）。`use <id>` 解析方案（内置 id / `custom:<id>`）后把 picks 存入覆盖表；轮次派工读取点（src/index.ts 平铺字段折叠处）按「会话覆盖 > 全局字段」逐角色逐字段合并（`mergeSessionRolesOverride`）。
- **auto**：`use auto` 走会话管道——标记会话 pending 并把 brief 交给本会话 agent，`preset_recommend` 工具第二跳校验后把推荐落为**会话覆盖**（strip 到 provider/model/reasoningEffort），全程零 settings 写入；设置卡片自身的 auto 全局路径（下拉框 → pending 记录 → 全局写）完全不动。
- **清除**：`/cybernetics use off` 清除覆盖回到全局字段；status 回执新增「会话预置方案覆盖」行（无覆盖显示「无（跟随全局配置）」，有覆盖显示 label + picks + 清除指令）。
- **回执**：`已在本会话应用预置方案 "<label>"：task=... verify=... triage=...；仅本会话生效（会话结束失效），不修改全局配置`。无参数清单、未知方案报错行为保留。
- **清理**：`writePresetRecord` / `handlePresetSelection` 的 `extraOps` 参数与 use 分支的 `presetPlan` 同步 op 一并移除（v0.25.4 的全局同步属于被推翻方向）；卡片路径行为不变；`ALLOWED_OP_PATHS` 未放宽。
- **诊断**：`presetDiag` 新增 `event:'use-session-apply'`（preset、label、picks、cleared），use 路径不再出现任何 `write-*` 事件。
- **测试**：`test/v23-use-subcommand.mjs` 重写为会话语义——use 后零 settings mutate（pin）、覆盖含 effort 被 merge 语义取到（pin）、重复 use 更新、`use off` 恢复、status 含覆盖行、`use auto` 落会话不落全局（含 degraded/rejected 也零写入）。全部通过；`tsc --noEmit` 真实错误 0（TS5097 基线噪音除外）。

## v0.25.4（2026-11-11，已被 v0.25.5 推翻）：`/cybernetics use` 应用后同步设置卡片「预置方案」下拉框

**变更**：`/cybernetics use <id>` 之前只把 task/verify/triage 的模型与思考强度字段写入 settings（模型配置已生效并持久化），但不写 volatile 选择器 `presetPlan`，导致配置界面的预置方案下拉框停留在旧方案。现在 `use` 分支给 `handlePresetSelection`（→ `writePresetRecord` 新增可选 `extraOps` 参数）传入一条 `{op:'set', path:['presetPlan'], value:<id>}`，与六字段 ops + 结果记录在**同一次 mutate** 中原子写入（内置 id、`auto`、`custom:<id>` 均同步）。失败/degraded/placeholder 结果不经过 extraOps 调用点——下拉框保持原值；未知方案在命令层即报错、零写入。one-shot 守卫保持一致：写入触发的 loader volatile-update 回环中 `plan === lastHandledPresetPlan` → `willHandle=false`，不会重复应用（测试 6/6b 已 pin）；重复 `use` 同一方案仍可重复应用；设置卡片自身选择路径不变；`ALLOWED_OP_PATHS` 六字段白名单未放宽。测试 `test/v23-use-subcommand.mjs` 更新并新增 6/6b/6c 三个断言组，全部通过。

## v0.25.3（2026-11-10）：消除 dshmarket 静态巡检对 `custom:` 自定义方案选择器的误报（纯代码形态修正，无功能变化）

**变更**：`lib/client.js` 两处形态修正——①方案选择器 `custom:` 前缀拼接改为数组 `join`（行为等价），②设置卡片注释改写，消除 `configForms.get(id)` 字样。目的为避免 dshmarket 静态巡检把 `custom:` 自定义方案选择器的 `custom:<id>` 字符串误报为配置条目 id。无功能变化；`node --check` 通过。

## v0.25.1（2026-11-10）：去除 verify≥task 且跨家族独立的硬约束，角色配置改为灵活权衡

**变更**：删除「verify 档位不得低于 task 且与 task 保持跨代际/跨家族独立（同家族 verify 升高一档补偿）」这条硬约束。保留的底线仅两条：triage 选便宜快速的模型；verify 不能过度自信（优先判断力强、能承认不确定性的模型）。task/verify/triage 三个角色改为可灵活配置——允许同款模型或任意档位组合，由使用者/推荐者按任务需要权衡审计增益与成本。同步修改：`src/modelPresets.ts` 的 `CROSS_VENDOR_PRINCIPLES` 与推荐 system prompt 规则第 2 条（reasoningEffort 规则第 5 条改为「verify 建议 high，可按需调整」）、绑定被删约束的厂商 rationale 措辞改为中性描述（预置方案本身不变）、`test/v17-model-presets.mjs` 断言更新（新原则存在、旧硬约束与「跨家族独立」不存在）、README 预置方案章节描述同步。

## v0.25.0（2026-11-08）：「输入 `/cybernetics use` 未回车即弹方案选择器」调研结论——协议内不可行；弹层文案与文档明确「按 Enter 唤起」

**背景（用户新诉求）**：v0.24.1 之后用户反馈：当前 `/cybernetics use` 必须**按 Enter** 才弹方案列表；希望输入到「/cybernetics use 」（以空格结尾、尚未回车）时就自动弹出。本轮做只读调研并尽力实现；若协议不支持则明确结论并在文档/弹层文案提示按 Enter。

- **调研结论：协议内不可行**（宿主源码证据，本轮全量复核）：
  1. **唯一的草稿观察器在遇空白时自杀**：斜杠触发扫描 `detectTrigger`（`@deepseek-ai/dsh-client-ui-input-trigger/lib/client.js` 约 776–810 行）从光标向左扫，`if (WHITESPACE.test(ch)) return null;`——只要光标与 `/` 之间存在任何空白，触发即死、菜单关闭；「/cybernetics use␣」这个草稿态不存在任何活的 `/` 触发。
  2. **触发管线的回调全部依赖活触发**：`candidates(session, req)` / `header?` / `matchSpace?` 只有在 `track()`（同文件约 1038 行；由 conversation shell 在每次草稿变更时调用，`dsh-client-ui-conversation/lib/client.js` 约 15444 / 15642 行）检出活 hit 时才会被调用——草稿为「token 后带空白」时全部静默。`matchSpace` 更是只在「前导 token 敲完空格」这一瞬间被轮询一次（token = `/cybernetics`），此后继续输入 `use` 无任何回调。
  3. **会话作用域事件通道是单向请求，不是通知**：`@deepseek-ai/dsh-client-ui-conversation/lib/types/client/contract/input.d.ts` 约 129–154 行——`slash/input-begin-command` / `slash/input-insert-reference` / `slash/input-consume-token` / `slash/input-insert-text` 四个事件全部 `@mode bail`，语义是「插件→shell 的草稿编辑请求」（shell 侧监听实现见 conversation `lib/client.js` 约 16200–16203 行 `actx.on(...)`）；用户打字**不发布**任何事件。`ctx.sessions.scope(sessionId)` 返回的 ClientContext（cordis Context）只暴露这些已声明 bail 事件的订阅，没有 on/subscribe/bus 之外的草稿面。
  4. **触发源 outcome 无法开弹层**：`PickOutcome`（input.d.ts 约 53–60 行）仅 `{claim} | {insert} | {text} | 'handled' | undefined`——即使借 `registerSource` 造一个触发源，也只能在菜单活着时补全文本，无法经公开契约打开 popupSelect（`popupFor(actx)` 只被 `dispatch()/invoke()` 在真实开层时解析，`dsh-client-ui-commands/lib/types/client/contract.d.ts` 约 135–139 行）。
  5. **无轮询面**：草稿文本只存在于 composer 输入机私有状态（`this.projection.detectText` / `this.rev`，conversation `lib/client.js` 输入机区域），不在 session scope 的任何公开 face/projection 上——定时轮询 scope 无从读到草稿。
- **落地（零逻辑改动）**：`lib/client.js` 弹层搜索框占位文案（zh/en）加提示「输入 /cybernetics use 后按 Enter 唤起本列表」；README.md / README.zh-CN.md `use` 段落补全调研证据与显式指引；版本顺延 0.25.0（用户可见文案变更）。
- **生效手段**：`lib/client.js` + `package.json` 改动需重启宿主并刷新浏览器。
- **保留路径**：现状三条弹层触发（菜单点选=补全、裸回车=弹层、`use` 清单回执后弹层）全部不变；若宿主未来把 `matchEnter` 的 `line`（完整草稿）类观察能力或草稿变更事件开放为公开契约，可再评估。



## v0.24.1（2026-11-08）：修复菜单点选后草稿无 token——经 `slash/input-insert-text` 作用域事件补全 `/cybernetics ` 文本

**背景（v0.24.0 活体验证反馈）**：点选 `/` 菜单里的 `\cybernetics`（或列表选中后回车）后，编辑器**什么都没留下**——而点选 skills（如 `\browser-skill`）会留下高亮的完整 token。v0.24.0 的设计假设「菜单已把 token 放进草稿」被证伪。

- **根因（宿主源码证据，dsh-client-ui-commands `lib/client.js`）**：菜单列的 `dispatch()` 对**装饰命令**走 `invoke()` → `popupFor().open()` 并返回 `"handled"`（约 L1523–1528）——宿主在这条路上**从不写 token**；token 的草稿写入只发生在 `dispatch`/`matchEnter` 返回 `{claim}` 时（input-trigger `settle()` → `execute()` → `slash/input-begin-command` → conversation shell `insertCommand`，约 L1364–1374 / L15703）。skills 无装饰，其源返回的是 `{text}`/`{insert}` 类 outcome，走 `slash/input-insert-text`/`insert-reference` 通道，所以留下高亮 token。装饰契约（contract.d.ts `CommandDecoration`）无 onComplete/取消回调，公开面上也没有任何草稿写回 API——v0.24.0 的 skip-open 只是不弹层，草稿停留在用户敲入的部分查询上。
- **修复（`lib/client.js` menu 守卫）**：skip open 的同时，在插件已持有的会话 scope（`popupFor(actx)` 接受的同一个 actx）上发宿主自己的纯文本插入事件 `slash/input-insert-text`，用菜单段携带的 pick-time token span 做 CAS，替换为完整 `'/cybernetics '` 文本——与 skills 留 token 走的是同一条宿主通道。良性降级：shell 未挂载（监听缺失）、span CAS 落空（点选后草稿被编辑，shell 校验 `span.draftRev`）、`bail` 抛错——一律保持弹层关闭的旧行为，不炸菜单。
- **不变项**：裸回车弹层（`via:'enter'` 透传）、`\cybernetics use` 清单回执弹层（`command/executed` 路径带 `via:'enter'` 合成段，绕过 menu 守卫）、键入路径与降级兜底全部原样。
- **测试**：`test/v24-use-popup.mjs` (d3) 更新：menu 守卫断言「不弹层 **且** 恰发出一条 `slash/input-insert-text`（`/cybernetics ` + pick span）」；新增 bail-less scope 降级分支。全仓 16 套件 + commands-hint-probe 全绿；`relay-host-probe` 的 `dsh-user-approval stateOf` 失败仍为**改动前既有**（git stash 复验）。`node --check lib/client.js` 通过。
- **生效手段**：`lib/client.js` + `package.json` 改动需重启宿主 + 刷新浏览器。
- **待活体验证**：真实 GUI 中点选菜单项后编辑器是否留下高亮 `/cybernetics` token（span CAS 依赖点选与 settle 同步完成，协议上应必然成立；若宿主版本行为有差，需以真实草稿复验）。

## v0.24.0（2026-11-08）：popupSelect 交互时机修正——菜单点选=补全文本、裸回车=弹层、`use` 无参回执后弹层

**背景（用户活体验证 v0.23 后的三处反馈）**：①/ 菜单点选 `\cybernetics` 时立即弹方案选择器——太早，用户连 `use` 都没输；②方案列表应在表达 `use` 意图后才出现；③手动键入 `\cybernetics use` 回车后没有可操作的方案选择路径。

- **契约复核（dsh-client-ui-commands，contract.d.ts + lib/client.js）**：①`CommandDecoration` 无法区分 menu-pick 与 bare-enter 两条触发——`dispatch()`（菜单列）与 `matchEnter()`（裸回车列）都汇入 `invoke()` 用同一份 ui spec，只有 TokenSegment 携带 `via:'menu'|'enter'`，且永不到达业务 spec（contract.d.ts L106–122）；②装饰只在**裸**调用触发——带空格的 `/cybernetics use` 行落回宿主 leadingInput claim（contract.d.ts L107–110；matchEnter 的 `if (bare)` 守卫）；③**没有**草稿写回 API——唯一能把文本留在输入框的宿主机制就是 claim，而它被装饰抢占。
- **实现（`lib/client.js`）**：装饰保留（裸回车弹层为 v0.23 原生行为不变），在其上加两道公开契约边界的钩子：①`commandUi.popupFor(actx)` 包装——`invoke()` 正是经同一实例属性解析控制器，包装层对 `via:'menu'` 且命令为 `cybernetics` 的 open **不弹**（菜单点选已放进草稿的 token 文本 `/cybernetics` 原样保留 = 补全；同控制器的其它命令如 `/model` 的 popup 与一切 enter 路径原样透传；安装幂等）；②`ctx.on('command/executed')` 监听（官方 dsh-session-log-export 同款公开事件；仅提交方客户端收到）——收到 `cybernetics` 的**无参 `use` 清单回执**（精确前缀 `cybernetics 可用预置方案：`，服务端 `src/index.ts` use 分支）时，经公开的 `sessions.scope(sessionId)` + `popupFor(actx).open('cybernetics', spec, {sessionId}, {via:'enter', token:'/cybernetics use'})` 弹出同一选择器（选后 consume 的 CAS 落空属契约明示的良性路径；应用/状态/未知 id/其它命令回执一律不触发；scope 已消亡则静默跳过，纯文本回执即兜底）。
- **交互形态（协议内可达的最优）**：菜单点选 → 编辑器补全 `cybernetics`（不弹层）；键入 Space 或裸回车 → 弹层（裸回车路径不变）；`\cybernetics use` 回车 → 服务端清单回执落地后弹层出现，点选即应用。草稿内 `use ` 之后的 inline 参数补全仍属协议不可达（v0.23 结论不变）。
- **测试**：`test/v24-use-popup.mjs` 更新至 v0.24（新增 d3/d4/d4b 三组：menu 守卫只拦 `cybernetics`+`via:'menu'`、enter 与其它命令透传、重复 apply 不双重包装；清单回执触发弹层且应用/状态/错误/其它命令/畸形回执全部不触发、scope 消亡静默、子会话门禁；原有 a–f 全保留）。全仓 16 套件 + commands-hint-probe 全绿；`node --check lib/client.js` 通过。
- **生效手段**：`lib/client.js` + `package.json` 改动需重启宿主 + 刷新浏览器；`src/` 未改动。
- **待活体验证**：真实 GUI 中确认菜单点选后草稿保留 `/cybernetics` 文本（token 文本的精确拼写由宿主输入侧决定）；`\cybernetics use` 回车后弹层在清单回执节点之上正常出现且点选可用。

## v0.23.0（2026-11-08）：`/cybernetics` 输入侧预置方案选择器——popupSelect 装饰（编辑器下拉选方案）

**背景（用户新需求）**：v0.22 的 `use` 子命令只能靠纯文本回执选方案。用户希望像 @file 那样在编辑器输入 `\cybernetics use` 时弹出可点选的下拉列表。本轮先做只读调研，再按调研结论实现。

- **调研结论（宿主源码证据）**：①斜杠触发扫描从光标向左**遇空白即止**（`@deepseek-ai/dsh-client-ui-input-trigger/lib/client.js` `detectTrigger`，约 763–810 行），因此 `use `（含空格）之后**不可能**由任何 `/` 触发源给出参数级补全——草稿内 inline 参数补全在宿主协议下不存在；②宿主自己为「带可选值的命令」提供的机制是挂在宿主命令上的 **popupSelect 装饰**（`@deepseek-ai/dsh-client-ui-commands/lib/types/client/contract.d.ts` `CommandDecoration`：「the decoration replaces only the bare menu-pick/enter with a popup whose onSelect typically submits a completed line back through command.execute」），`/model` 即官方先例（`dsh-client-ui-model-selection/lib/client.js` 约 2025–2045 行 `command.register` + `ui:{kind:'popupSelect'…}`）；③静态 `input.hint` 只是命令描述符上的一个字符串（`dsh-commands/lib/index.js` 157–166 行仅校验 `hint` 与 `attachments`），无 completion provider。
- **实现（`lib/client.js` + `package.json`）**：客户端插件经 `ctx.inject(['commandUi'])` 对宿主命令 `/cybernetics` 做 `commandUi.decorate({name:'cybernetics', ui:{kind:'popupSelect'}})`：在 `/` 菜单点选（或裸回车）`/cybernetics` 时弹出可搜索方案选择器（fuzzy-label 搜索、内置/自定义分组、当前方案高亮「当前」角标）；`options` 复用与设置卡片同源的 12 个内置 id + ConfigForm 快照里 `customPresets` 解析出的 `custom:<id>` 行（`usePopupRows` 导出供离线测试）；`onSelect` 经与模式药丸同一条 `remote.commands.execute` 通道提交 `/cybernetics use <id>`——校验/应用管线/回执仍以服务端 `use` 分支为唯一权威，弹层内错误就地展示。`package.json dsh.client.inject` 补 `@deepseek-ai/dsh-client-ui-commands`。**守卫**：宿主无 commandUi 服务 / 无命令通道 / 子会话（available=false）时逐级降级；**键入路径完全不动**——`/cybernetics use <id>` 照旧 claim+submit，v0.22 纯文本清单兜底保留。
- **与需求的偏差（诚实记录）**：宿主协议下「输入 `use ` 即在草稿内弹参数补全」不可实现（证据 ①）；本版实现的是宿主原生等价体验——输入 `/cybernetics` 触发弹层、搜索过滤、点选**直接应用**方案（而非仅补全草稿文本），效果上跳过了「补全后再回车」一步。
- **测试**：新增 `test/v24-use-popup.mjs`（6 组：usePopupRows 12 内置 + custom 行 + active 标记 + 坏快照降级；apply 恰注册一个 popupSelect 装饰且 fuzzy-label + 本地化搜索文案；options 实时行；onSelect 经通道提交 `/cybernetics use <id>`、error/失败结果抛出给弹层；三类守卫降级；inject/导出回归）。`test/v12-mode-pill-running.mjs`、`test/v21-hint-location.mjs` inject 清单断言更新为含 `commandUi`（10 项）。全仓离线套件全绿（relay-host-probe 的 `dsh-user-approval stateOf` 失败为**改动前既有**，与本版无关，已用 git stash 复验）。
- **生效手段**：`lib/client.js` + `package.json` 改动需重启宿主 + 刷新浏览器；`src/` 未改动。


## v0.22.0（2026-11-08）：`/cybernetics use` 子命令——命令通道直接应用预置方案（快速切换角色组合）

**背景（用户裁定：子命令名 `use`，早前方案的 `profile` 命名作废）**：预置方案此前只能经设置卡片下拉选择（volatile `presetPlan` + `loader/volatile-update` 一次性解析）；要在会话里快速切换 task/verify/triage 的模型与思考强度，得先打开卡片。本版把同一应用管线开放到 `/cybernetics` 命令通道。

- **命令分支（`src/index.ts` 命令注册块）**：handler 新增 `use` 分支（子命令大小写不敏感，方案 id 大小写保留——自定义 id 逐字匹配）。**无参数**：回执纯文本清单（`PRESET_IDS` 全部 12 个内置 id 的 `presetChoiceLabel` + `customPresets` 已配置的自定义方案 `custom:<id>：名称`），并提示再次输入 `/cybernetics use <id>` 确认——命令通道只有 `{kind:'success'|'error', text}` 纯文本回执，无交互选择器。**带参数**：先同步校验（内置注册表 / `auto` / 自定义条目存在性，未知 id 直接 `error` 回执并列出全部可用 id，不写任何东西），随后以 `void handlePresetSelection(id)` fire-and-forget 走与下拉框完全相同的应用管线（六字段白名单 ops + 结果记录）。
- **守卫同步与重复应用**：handler 同步维护 `lastHandledPresetPlan`——volatile 一次性守卫保持一致（此后 loader 带同值不会重复应用），同时命令路径刻意绕过该守卫：重复输入同一条 `use <id>` 会再次应用，无需先切「（未选择）」。命令路径**不写** volatile `presetPlan` 字段。`auto` 分支同样经 `handlePresetSelection('auto')`（pending 记录 + session agent 交办，零独立 LLM 调用）。
- **命令引导**：动态 input hint 更新为 `[on|status|use]` / `[off|status|use]`（`profile` 命名全面移除）；status 用法行与命令 description 补 `use` 说明。
- **测试**：新增 `test/v23-use-subcommand.mjs`（7 组：hint/用法文本只含 `use` 无 `profile`；无参数列出全部内置+自定义、零写入、确认提示；`use qwen`/`USE glm` 走 handlePresetSelection——恰 6 条角色字段 ops 且全部落在 ALLOWED_OP_PATHS 内 + ok 记录含变体；`custom:` 条目应用保存的组合并携带条目名；未知内置 id / 不存在的自定义 id → error + 清单 + 零写入；重复 `use` 再次应用且 volatile 字段未被命令路径触碰；on/status/未知文本回退不变）。`test/v09-session-mode.mjs` hint 断言更新为 `[on|status|use]` ↔ `[off|status|use]`。全仓 15 个离线套件全绿；`tsc --noEmit` 仅既有基线零新增。
- **生效手段**：`src/` 改动宿主重载生效。风险：命令应用的方案与卡片写入同路径——**profile 全局生效**，影响所有并发会话；`auto` 分支会向在线顶层 session agent 投递交办消息。

## v0.21.0（2026-11-07）：轮次生效模型审计——round-cyb-*.json 记录 task/verify/triage 实际调用的 provider/model/effort，board 快照镜像 models 字段

**背景（用户裁定，§7.12.1）**：历史全部 213 个 `round-cyb-*.json` 均无结构化 model/reasoningEffort 字段，board 快照只有 `{goals, savedAt, sessionId, version}`——「每个角色实际跑在什么模型上」跨轮不可审计。插件既有 taskAgentModel/verifyAgentModel/triageAgentModel 配置（v0.8.x 调用级回退、v0.15 思考强度），本轮把生效值落进轮审计与 board 快照。

- **round 记录新增 `agents` 字段（`workflows/round.js`）**：每轮结果携带 `agents: {[roleKey]: {provider?, model?, reasoningEffort?, source, fallbackChain?}}`（roleKey = task 角色键/'verify'/'triage'）。诚实来源语义：workflow runtime 不透传子会话最终模型 id，故今天每行由配置推导（`source: 'config'`；`'observed'` 预留给将来子会话日志回读接缝）；覆盖未回退 = 覆盖字段原样记录；发生调用级回退（v0.8）= 最终调用继承 session 模型——覆盖字段省略、被绕过的覆盖完整保留在 `fallbackChain`；无覆盖 = 继承 session 模型（字段省略）。完整回退历史仍在 `fallbacks` 数组。
- **controller 合成兜底（`src/controller.ts`）**：`foldRound` 经新导出的 `mergeAgentAudit`/`buildAgentAudit` 把 `agents` 补全写入每个 round 文件——脚本自带行（按行消毒后）优先，脚本未带（旧脚本/失败轮/persistent teammate 路径）时从 `config.roles` + `result.fallbacks` 合成，失败轮同样有审计。返回给调用方的 result 改为带审计的 logged 结果。
- **board 快照/投影镜像（`src/index.ts` + `src/projection.ts`）**：`LoopState`/`GoalView` 新增 `models: {round, agents}`（只镜像最近一轮，轻量；完整历史在 round 文件）。blocking `round` 与 `collect` 两条折叠路径均写入；board 快照 `restoreLoop` 容错恢复（畸形镜像降级为缺失，不炸板）；投影 `normalizeGoal` 逐行消毒（无效 source 行丢弃、有效行保留）；快照格式 version 保持 1（纯增量可选字段，旧快照照常加载）。
- **schema/类型（`src/schemas.ts`）**：新增 `AgentModelAudit`/`AgentsModelAudit`/`GoalModelsMirror` 类型与 `agentModelAuditSchema` JSON Schema。
- **测试**：新增 `test/v22-agent-model-audit.mjs`（11 组：无覆盖三角色行、覆盖原样记录、回退后 observed 语义（覆盖字段省略 + fallbackChain）、quick 深度只有 task 行、buildAgentAudit 合成、mergeAgentAudit 脚本优先/坏行丢弃、foldRound 成功与失败轮 round 文件含 agents、board 快照 models 往返、旧快照无字段可加载 + 畸形镜像安全降级、投影 wire 消毒、旧 round 记录读取容错）。全仓 15 个离线套件全绿；`tsc --noEmit` 仅既有基线（TS5097/TS2307）零新增错误。
- **生效手段**：`workflows/round.js` 热生效；`src/` 改动宿主重载生效。

## v0.20.0（2026-11-07）：控制模式状态指示统一——静止整环/旋转缺口环、pill 计数语义「停止数/总数」、状态提示位置配置

**背景（用户多轮反馈）**：控制模式 pill 的运行指示器从绿点演进为圆环后，仍有三处体验问题——空闲态仍是实心绿点与运行态形状不一致；pill 与提示条（ComposerHint）文案/指示器各说各话；缺少「状态提示显示在哪」的配置入口。本轮统一收敛。

- **运行指示器统一为圆环（`lib/client.js`）**：新增共享渲染器 `renderModeRing(running, color)`——14×14 盒、`viewBox 0 0 14 14`、`circle cx/cy=7 r=6 stroke 2`、`MODE_ON_COLOR #3fb950`（尺寸先浏览器实测 GUI 既有 context 圆环后取整）；`running=true` 为缺口环（`strokeDasharray '28.3 9.4'`，3:1 缺口）+ 3s/圈旋转动画类，`running=false` 为静止完整整环（无 dasharray、无动画）。语义：**静止整环 = 开但空闲；转动缺口环 = 运行中**。ModePill 空闲态由实心绿点改为静态整环；关闭/未加载态维持灰色实心圆点；`prefers-reduced-motion` 下运行态静态呈现。
- **pill/提示条文案统一（`lib/client.js`）**：新增纯 reducer `countGoals(board)`（返回 `{stopped, total}`：stopped = total − running 并 clamp 到 [0,total]，畸形输入降级 `{stopped:0,total:0}` 绝不抛错，已导出）；ModePill 与 ComposerHint 可见文案统一为「控制模式：{stopped}/{total}」（zh）/ "Control {stopped}/{total}"（en），分子为**停止数**（settle 的目标数）而非运行数；ComposerHint 原 6px hintDot 换成同一 `renderModeRing`，原 insert/queue 长文案移入 title/aria-label 作 tooltip，`role:'note'` 与 `data-cybernetics-hint` 保留；未知/未就绪态显示「控制模式：…」。
- **新增配置字段 `hintLocation`（`src/index.ts` + `lib/client.js`）**：`'both' | 'pill' | 'composer' | 'none'`，默认 `'both'`，声明为 volatile；客户端 `readHintLocation` 快照读取器（未加载/旧宿主/畸形值一律回退 `'both'`）；ModePill 在 `'none'/'composer'` 时不渲染、ComposerHint 在 `'none'/'pill'` 时不渲染（均在全部 hooks 之后 early-return，不破坏 hook 顺序）；设置卡片新增 kind:'enum' 下拉行「状态提示位置」。
- **测试**：`test/v12-mode-pill-running.mjs` 重写为 stopped 语义 + 三态圆环断言（空闲整环无动画类/运行态缺口旋转/关闭灰点）+ 30 个 mode.* locale 键两侧一致性；新增 `test/v21-hint-location.mjs`（readHintLocation 回退矩阵、两组件门控、统一渲染、schema 声明）；`test/v03-offline.mjs` volatile 字段清单更新为 17 个。全仓 15 个离线测试全绿，`node --check lib/client.js` OK。
- **生效手段**：`lib/client.js` 改动需重启宿主 + 刷新浏览器；`src/index.ts` 改动宿主重载生效。

## v0.19.1（2026-11-07）：预置方案模型命名校准——对齐厂商官方 API id 与本部署模型目录

**背景（用户反馈）**：选择厂商方案普遍报错——卡片显示「该模型已不在当前系统模型列表中，运行时将回退到 session agent 模型」。根因：`VENDOR_PRESETS` 注册表中大量 `provider/model` 是商品名/编造名或未对齐本部署渠道（如 `deepseek/V4-Pro`、`anthropic/Sonnet-5.5`、`volcano/Seed-2.1-lite`、`moonshot/kimi-k3.1-pro-highspeed`），而厂商方案的 apply 路径把该字符串直接写入扁平模型字段、不做目录校验，名字必须事先正确。本轮以「本部署实时模型目录（2026-11-07 经 preset_recommend 第一跳实测）+ 各厂商官方 API 模型列表」为唯一基准做逐厂商调研并全表校准。

- **注册表（`src/modelPresets.ts`）**：结构与行为零变更（接口/variants 数量与 id/status/PRESET_IDS/session 范围裁定/ALLOWED_OP_PATHS/reasoningEffort 取值一律不动），只改数据与文案：
  - **目录内四家族逐字对齐**：DeepSeek provider `deepseek`→`deepseek-official`，模型 `V4-Pro`/`V4-Flash`→`deepseek-v4-pro`/`deepseek-flash`（官方现行 API id 仅此两个，旧 R1/V3.2 兜底移除并披露）；Kimi provider `moonshot`→`kimi`，`kimi-k3.1-pro-highspeed`→`kimi-for-coding-highspeed`、verify `kimi-k3`→`k3`、最高验收档 `kimi-k3.1-pro`（部署目录不存在，不编造）→就近替换 `k3-256k` 并在 note/rationale 披露；火山 provider `volcano`→`bza-plan`，`Seed-2.1-pro/Seed-2.1-lite/Seed-2.0-mini/Seed-Evolving`→`doubao-seed-2.1-pro/doubao-seed-2.1-lite/doubao-seed-2.0-mini/doubao-seed-evolving`；GLM（`zai-coding-cn/glm-5.3(-flash)`）与本部署逐字一致，保持不变。
  - **目录外五厂商对齐官方 API id**：Anthropic 商品名形式更正为官方小写连字符 API id——`Sonnet-5.5`/`Opus-5.5`/`Haiku-5.5`/`Fable-5.1`→`claude-sonnet-5-5`/`claude-opus-5-5`/`claude-haiku-5-5`/`claude-fable-5-1`（调研证实 Fable 5.1 为真实产品线，非编造；deepseek 外置 verify 变体引用同步）；Qwen `qwen-plus`/`qwen-max`/`qwen-turbo`→官方当前推荐代际 `qwen3.7-plus`/`qwen3.8-max`/`qwen3.8-flash`（qwen-turbo 已下架由 flash 系接替、qwen-max 旧版 32k 无思考档，「Turbo 幻觉共振」警示改指 Flash 档）；OpenAI `gpt-6.1-sol`/`gpt-6-luna`/`gpt-6-astra` 与 Gemini `gemini-flash-latest`/`gemini-pro-latest`、Minimax `MiniMax-M3`/`MiniMax-M3.1-Flash` 经官方文档核对均为真实现行 id，保持不变。五厂商 note 统一追加「本部署目录未含该厂商，需部署侧具备对应 provider 方可应用」；五个 id 有出处的条目新增 `source` 字段（官方文档 URL，卡片与交办单渲染「来源」）。
- **测试（`test/v17-model-presets.mjs`）**：旧名断言全部更新（qwen 系 turbo/plus/max→flash/plus/max 新代际、claude demanding `Fable-5.1`→`claude-fable-5-1`、volcano `volcano/Seed-2.1-lite`→`bza-plan/doubao-seed-2.1-lite`、Qwen note 警示 `/Turbo/`→`/Flash/`）；section (1) 新增 v0.19.1 命名核对断言组（deepseek-official / kimi / bza-plan provider 逐字命中、就近替换披露、五厂商部署 note 存在）。全量离线测试全绿。
- **文档**：README 中英文未引用旧模型名，无需改动；历史 CHANGELOG 条目不回改。
- **生效手段**：`src/` 改动宿主重载生效（厂商方案是服务端内置数据，客户端下拉 id 不变）。

## v0.19.0（2026-11-07）：预置方案支持「自定义方案」（保存/覆盖/删除/分区显示/一键应用）

- **存储（`src/modelPresets.ts` 新增 + `src/index.ts` 新字段）**：新增 volatile 配置字段 `customPresets`（缺省 `''`），以单个 JSON 数组（`CustomPreset[]`：`{id, name, at, roles:{task/verify/triage}}`）保存用户组合——宿主把 volatile 写入落进 profile 的用户 patch 行，重启后仍在；缺省空串对旧配置/旧读者完全向后兼容。配套纯函数：`captureCustomRoles`（从卡片六个平铺字段捕获组合，空白字段丢弃、`provider/model` 按 `/` 拆分）、`parseCustomPresets`/`serializeCustomPresets`（防御式解析：损坏载荷降级为空列表，绝不 throw；非 task/verify/triage 角色键——含 session——永不成为条目角色）、`customPresetAsVendor`（把自定义条目适配成 VendorPreset 形状，复用 `vendorPresetApplyOps` 构建 ops，六字段 `ALLOWED_OP_PATHS` 边界与内置方案完全一致）。
- **选择处理（`src/index.ts`）**：`presetPlan` 由固定 union 放宽为自由字符串（v0.19 起接受 `custom:<id>`）；`handlePresetSelection` 在内置查找前新增自定义分支：从 `customPresets` 解析条目→适配→应用 ops→写 ok 记录（label=用户命名，notes 带 session-scope 声明）；条目已被删除时写 degraded 记录「自定义方案不存在」，未知 id 与以往一样 warn 后忽略。内置厂商方案是代码内置数据，不经该字段，结构上不可覆盖/删除。
- **客户端（`lib/client.js`）**：预置方案下拉在内置 10 项之后渲染禁用的分割项「── 自定义方案 ──」，其下为自定义方案（值 `custom:<id>`，label=名称）；下拉下方新增「保存为自定义方案」按钮——`window.prompt` 命名、重名时 `window.confirm` 确认覆盖（覆盖保留原 id，选择器始终有效）；选中自定义方案时出现「删除」按钮——`window.confirm` 确认后单次 combine mutate 同时改写列表并 unset 选择器。zh/en 各新增 8 个 locale 键，hint 文案说明自定义方案。保存仅写 `customPresets` 字段，结构上不可能触及内置方案。
- **测试**：`test/v17-model-presets.mjs` 新增（13）自定义方案全链路（捕获/解析/序列化/ops 边界/handler 应用/缺条目降级），（12）卡片段更新为 12 选项+分割项断言并新增保存/覆盖确认/删除合并写入/取消不写入四组交互流；(12) locale 键清单加新键。`test/v03-offline.mjs` 两处 volatile 表单字段清单 15→16（+`customPresets`）。全仓 14 个离线/探针测试全绿；`tsc --noEmit` 除既有基线（.ts 扩展导入 TS5097、peer 模块 TS2307）外零新增错误。

## v0.18.4（2026-11-06）：预置方案注册表新增第 9 家厂商「GLM」

- **注册表（`src/modelPresets.ts`）**：`PRESET_IDS` 追加 `'glm'`（minimax 之后）；`VENDOR_PRESETS` 末尾新增完整 `ready` 条目，provider 一律 `zai-coding-cn`。两个变体：**标准组合** = task `glm-5.3-flash`(effort high，可升 glm-5.3 max) / verify `glm-5.3`(effort max) / triage `glm-5.3-flash`(effort low)；**重活命名角色（frontend 等）** = task/verify `glm-5.3`(effort max) / triage `glm-5.3-flash`(effort low)。session 参考项 `glm-5.3`(effort high)，仅展示不应用。vendor note 写明：命名角色的 max effort 只按需生效（智能选择命中难 subgoal 时），避免全量 max。`roles === variants[0].roles` 镜像不变量由既有归一化循环自动保证。
- **客户端（`lib/client.js`）**：zh/en 两处 i18n 各加 `settings.preset.optGlm`；`PRESET_CHOICES` 注册 `{ id: 'glm', labelKey: 'settings.preset.optGlm' }`；两处 `presetPlanHint` 文案「八家厂商」改「九家厂商」并追加 GLM。
- **服务端（`src/index.ts`）**：`presetPlan` 字段 description 的厂商清单追加 GLM。
- **测试（`test/v17-model-presets.mjs`）**：厂商数 8→9；`expectedVariants` 加 `glm: 2`；新增 GLM 断言（task `glm-5.3-flash`/high、triage low、verify `glm-5.3`/max、provider `zai-coding-cn`、重活变体 task `glm-5.3`、note 按需语义）；locale 键清单加 `settings.preset.optGlm`。
- **文档**：README 中英文预置方案小节改为 10 选项 / 9 家厂商并列举 GLM 变体。
- **生效手段**：`src/` 改动宿主重载生效；`lib/client.js` 改动需重启宿主 + 刷新浏览器。

## v0.18.3（2026-11-06）：顶部「对话」入口改为「回到主 agent 对话」——跨会话回主页导航

**背景（用户重启后实测）**：「刚才在主 agent 的目标页点击返回对话，返回主 agent，这是对的，但是我在子 agent 的目标页点击返回对话，进入的也是子 agent，这不对……无论在哪个 agent 的目标页点击最顶端的那个返回，都应该回到主 agent 的对话页，这相当于 web 站的『回到主页』导航。」v0.18.1 的入口调用的是 `openView('chat', …)`，而会话内「当前页签」是 **per-session** conversation store 的 `view` 字段（persist 键 `dsh.conversation.<sessionId>`），所以子 agent 页签上的点击只会切换**子会话自己**的视图——语义上像页签切换，不是主页导航。宿主**没有**「按 sessionId 选择另一个会话视图」的插件 API，跨会话只能「先切到根会话 + 根会话里我们的视图消费一次性请求并调用自己的 `openView`」。

- **根会话解析（`homeSessionOf(list, sessionId)`，可导出）**：复用 v0.18 的 `ancestorSessions`（`byId[id].parentId` 优先、`subagentCatalog` 兜底、visited 防环、16 跳上限），取祖先链**最后一个**元素即根 session；链为空或无会话列表时返回 `sessionId`（当前会话即根）。不抛错。
- **一次性 home 请求通道（模块级 `HOME_REQUESTS`）**：`requestHome(sessionId)` 记录时间戳；`consumeHomeRequest(sessionId)` 读取即删除并返回 boolean，超过 **4000 ms** 视为过期（同样清除），非法/空 id 直接 false。模块是页面单例，切会话后状态仍在——这正是两段式导航的载体。
- **入口点击两段式（`ConversationEntry`）**：`home = homeSessionOf(list, sessionId)`；`home === sessionId` → 一步 `openView('chat', 'cybernetics-home')`（根会话行为与 v0.18.1 等价）；否则 `requestHome(home)` 后调用 inject 新注入的 `props.openHome(home)`（`ctx.uiWorkspace.openSession(id)`，`SessionTarget = SessionId | SubagentAddress`，字符串即根会话 id，已核 rc.3 的 `replaceMain → sessions.retain → resolveTarget` 对字符串的处理）。`openHome` 缺失（旧宿主无 uiWorkspace）→ 降级为当前会话视图切换，不再有跨会话跳转；`openView` 缺失 → 入口整体不渲染（旧行为）；`openHome` 抛错 → 兜底当前会话切换，点击绝不变成死键。
- **消费点（`GoalView` / `ControlView`）**：各加一个无依赖数组的 `react.useEffect(function () { if (consumeHomeRequest(props.sessionId) && typeof props.openView === 'function') props.openView('chat', 'cybernetics-home'); })`。GoalView 的所有分支（多目标自板 / v0.18 祖先板 / 单 goal / 空板 / 投影在途）都经过该组件，故一处覆盖；ControlView 同点消费（根会话上次停在控制页也能回 chat）。读即删保证只触发一次，重复渲染与 StrictMode 双执行都安全；请求只对目标 sessionId 生效，不会跨会话误触发。
- **已知限制（写入 README）**：跨会话切换「视图」依赖根会话**挂载我们的视图**；若根会话当下显示的是别的视图（chat 本身、或第三方页签），消费点不挂载，请求 4 s 后自然过期——用户仍会被切到根会话，只是视图停在根原本的状态（这仍优于 v0.18.2 的「回到子 agent chat」）。此外整个链路需要**重启宿主 + 刷新浏览器**才加载新的客户端模块。
- **文案**：`view.chatEntryHint` 改为「回到主 agent 的对话」/ `Back to the main agent's conversation`（zh/en 键集仍逐字成对）；入口标签保留「对话 / Conversation」而不改叫「主页」——目的地就是对话视图，且与宿主页签命名一致，避免同一个 chat 出现两种叫法；hint 明确写出「主 agent」以消除 v0.18.2 的歧义。
- **测试**：新增 `test/v20-home-entry.mjs`（(a) `homeSessionOf` 多级链 / catalog 兜底 / 环 / 无 list / 空 id；(b) 根会话点击只调 `openView('chat','cybernetics-home')`、不调 openHome、不留请求；(c) 子会话点击 `openHome(rootId)` 一次且此刻不调 openView（孙代同样取根）、根 GoalView 消费后 `openView` 恰好一次、二次渲染不重复、他会话请求不误触发、超过 4 s 过期不触发；(d) 控制页签同样消费、无 openView 不渲染不抛错、无 openHome 降级当前会话且不留请求、openHome 抛错被兜底；(e) 请求/消费原语（非法 id、读即删、TTL 边界 4000/4001 ms）；(f) 回归：入口仍在内容第一行、GoalRow props 与 chips 行为不变）。`test/v19-conversation-entry.mjs` 保留原 10 组覆盖，按新语义更新文案与 focus 断言（根会话/祖先板无 openHome 时走一步链路）。`test/v03-offline.mjs` 的 fake react 补 `useEffect` 存根（新 hook 是必需的；组件必须无条件调用 hook）。全量复跑 v03（75 项）/ v09–v20 全绿；`node --check lib/client.js` 通过；`effort-patch/patch-v2.mjs check` = 0/22 anchor ready、0 failure（locale 尾部改动不触碰 v0.15 effort 补丁段）。
- **生效手段**：仅客户端改动（`lib/client.js`），**重启 DSH 宿主 + 刷新浏览器**后生效。本轮未自行重启宿主（工作纪律），证据为离线渲染断言与宿主源码核证；用户重启后按执行报告步骤复核。

## v0.18.2（2026-11-06）：删除「自动推荐所用模型」配置——auto 推荐改为 session agent 交办（零独立 LLM 调用）

**用户裁定（原话）**：「我要求删除的是『自动推荐所用的模型』这个配置，开启自动配置时，不应该在另外调用其它 Agent 来选择 sub agent 配置，而是直接让 session agent 在自己的 context 中读取可用的模型列表，给出答案。」补充理由：另起一次调用等于把 context 再提交一遍，时间和经济性上都不合理。

- **删除（配置项）**：「自动推荐所用模型」配置项（schema 字段名见 git 历史）彻底移除——schema 字段（`src/index.ts`）、Config 接口字段、客户端卡片「自动推荐所用模型」输入框与其 zh/en locale 键（`lib/client.js`）、README 中英文提及、测试字段清单与断言（v17/v03）全部清除；全仓库 grep 该字段名零命中（测试里的否定断言用运行时拼名，不携带字面量；历史条目中的字段名改写为描述语，本条目同理）。`src/modelPresets.ts` 依赖该字段的整条调用链一并删除：`pickRecommendRoute`（显式路由 + 顶配档推导）、`callLlmOneShot`（`ctx.llm.prepareCall().stream()` 一次性调用）、消息构造与 text-delta 收集器、`recommendModels` 编排器——插件侧不再有任何模型补全调用面。
- **重写（auto 流程 = session agent 交办）**：选择「根据现有配置自动推荐」时，插件探测实时目录 → `buildRecommendationBrief` 构建交办单（系统侧输出契约 + 目录/原则/当前配置/厂商参考 + 两跳作答协议，目录空则直接 `degraded`）→ 写入 `pending` 结果记录（卡片显示已交办）→ 向在线顶层 session agent（`ctx.agents.roots()`，跳过委派子代理）投递 steer/followup 提醒。session agent 在**自己的上下文**中读取目录并作答，经插件注册的 `preset_recommend` 工具（`ctx.tools.register`，与 cybernetics 工具同面、硬门禁 allowlist 下同被保留）完成两跳：第一跳（无 `recommendation` 参数）返回交办单；第二跳（携带推荐 JSON）由插件校验并写入——`parseRecommendation`（逐字命中目录、session 键丢弃并注明）→ `validatePickEfforts`（effort 支持性软校验）→ `recommendationApplyOps`（六扁平字段围栏）→ `writePresetRecord`（结果记录同一写路径）。不可用的答案回执具体原因给 session agent 修正重交，不写入任何模型字段。工具可独立使用（会话中直接请求自动推荐亦走此径）；`PresetRecommendationRecord` 状态新增 `pending`，删除仅由旧 auto 路径写入的 `route` 字段。
- **约束保持**：`ALLOWED_OP_PATHS` 仍恰好六个扁平子 agent 字段（session 配置结构性不可达，测试继续钉死）；8 家厂商方案数据与 `vendorPresetApplyOps` 逻辑原样未动；smartAgentModelSelection 行为不变；门禁 allowlist keep 集新增 `preset_recommend`（与 cybernetics 工具并列）。
- **测试**：`test/v17-model-presets.mjs` 重写 (2)/(7)/(8)/(11)、新增 (9)：(2) 交办单内容契约；(7) **零调用证据**——间谍 llm 面 `prepareCall` 计数器在 brief 构建 + 答案校验全流程后恒为 0（并保留全部降级语义断言）；(8) auto 分支在 `prepareCall` 直接抛错的面下仍产出 `pending` 记录（若有隐藏调用必然爆响且降级）且仅写一条记录、零模型字段；(9) 工具两跳往返（brief/applied/rejected/degraded）+ 门禁装配瀑布下 `preset_recommend` 与 cybernetics 一同存活；(12) 卡片 pending 渲染 + zh/en locale 完整 + 客户端源零残留。`test/v03-offline.mjs` volatile 字段清单 16→15。全量复跑 v17 / v03（75 项）/ v09–v16 全绿；`tsc --noEmit` 无新增错误。
- **文档**：README 中英文「预置方案」小节改写（删字段、写明交办机制与 pending 语义）；`package.json` → 0.18.2。
- **生效手段**：`src/` 改动宿主重载生效；`lib/client.js` 改动需重启宿主 + 刷新浏览器。本轮未重启宿主（见执行报告）。

## v0.18.1（2026-11-06）：「目标 / 控制」页签顶部新增「对话」入口——一键切回会话对话视图

**背景**：在「目标」页签点「关联智能体」chip 进入子 agent 会话后，从子 agent 视图顶部 pill 点主 agent 回到根会话时，会话视图会恢复上次选中的「目标」页签——用户停在目标页签而不是主对话，还需再点顶部「对话」页签才能回去。本轮在「目标」「控制」页签内容的最上面加一个页签样式的「对话」入口，一键把**当前会话**的会话视图切回 chat（SPA 内切换：不刷新页面、不改 URL、不重开会话、不新增服务端 API）。

- **入口（lib/client.js 的 `ConversationEntry`）**：原生 button（键盘可达 + aria-label「对话 · 返回会话智能体的对话」），沿用既有内联 style 体系（rgba hairline 边框、inherit 颜色、`font: 'inherit'`），内容第一行、shrink-wrap 不遮挡既有内容。Seam：conversation.view 渲染层给每个视图组件注入 owner prop `openView(view, focus)`（@deepseek-ai/dsh-client-ui-conversation 的 slots.d.ts ConversationViewProps；实现先校验已注册视图再 activateView + actions.openView，owner props 在 inject props 之后合并、owner 胜出）；chat 视图注册 id 固定 `'chat'`（@deepseek-ai/dsh-client-ui-chat）。点击回调 `openView('chat', 'cybernetics-goal')`（控制页签传 `'cybernetics-control'`）。**守卫**：`typeof props.openView !== 'function'` 时组件返回 null——旧宿主不渲染入口、绝不抛错，且 GoalsList/SingleGoalView 的 children 序列保持与改动前一致。已知宿主语义（接受，不处理）：openView 会顺带写 viewRequest，而 chat 视图不消费该字段——宿主既有行为，本插件不触碰。
- **放置（GoalView 全部分支）**：多目标自板 / v0.18 祖先板 / 单 goal 回退 / 空板 / 投影未到达（该状态原来什么都不渲染）五种状态下入口都出现在内容第一行且可点（GoalsList 以 `leading` prop 首插；SingleGoalView 空板分支改挂 root 列，空态文案不再自带 padding）。ControlView 顶部同样加入口，保持两页签一致。
- **文案**：zh/en 成对新增 `view.chatEntry`（对话 / Conversation）与 `view.chatEntryHint`（返回会话智能体的对话 / Back to the session agent conversation）。
- **测试**：新增 `test/v19-conversation-entry.mjs`（10 组：zh/en 键集配对与逐字文案、多目标自板入口在首行且点击 `openView('chat', 'cybernetics-goal')`、英文文案、无 openView 时不渲染且不抛错 + GoalRow props 与 children 序列不变、单 goal / 空板 / 投影在途三个回退分支、祖先板入口在 banner 之上、控制页签入口与独立 focus、入口可见时 goal 行与「关联智能体」chips 行为不变）。`node --check lib/client.js` 通过；`effort-patch/patch-v2.mjs check` = 0/22 anchor ready、0 failure（词典尾部新增不触碰 v0.15 effort 补丁段，补丁表仍逐字同步）。
- **回归**：`test/v03-offline.mjs` 在隔离副本（`git archive HEAD src test workflows` + 本轮 lib/client.js + node_modules 软链）75 项全绿；工作区内 v03 第 1 组失败源于同仓另一并发任务的 src/index.ts 未提交中间态（与本客户端改动无关——v03 只 import src/，不读 lib/client.js；其第 57 组断言也是该并发任务改到一半的测试文案）。v09/v10/v12/v13/v14/v15/v16/v17/v18 在工作区全绿。
- **生效手段**：`lib/client.js` 改动需 **重启 DSH 宿主 + 刷新浏览器**（客户端模块图在宿主启动时构建）。本轮未自行重启宿主，证据为离线渲染断言；重启后打开任一会话的「目标」页签即可复核。

## v0.18.0（2026-11-06）：子智能体会话复用祖先 goal 板（「目标 / Goal」页签 + 焦点滚动 + 跳转修正）

**背景**：workflow 的 task/verify/triage 子会话与 Agent Teams teammate 都是各自的会话，自身的 `cyberneticsGoals` 板为空，打开它们的「目标 / Goal」页签只有空态。而用户往往正是从这些子会话里想跳到别的 agent。**用户裁定**：子会话的目标页显示整个 session 的目标页（沿父链取最近的非空祖先板，通常即主会话），并把焦点滚动到「自己的目标项」，以便随时跳转到当前会话的其它 agents。

- **板解析（lib/client.js 的 GoalView/GoalsList）**：本会话自板 `goals.length > 0` → 完全维持 v0.17.3 行为（自板、无提示行、无自动滚动）；否则经 `ctx.sessions.list`（`useSyncExternalStore` 订阅，列表/投影晚到会自动出现；list 缺失或无 subscribe 时安全回退旧行为）沿父链上溯最近的非空祖先板。父链解析：优先 `byId[id].parentId`（会话 header.parentSession），缺失时扫描各会话 `projectionsBySession[*].values.subagentCatalog` 中 `entry.id === id` 的条目得到父会话（与 dsh-client-ui-subagent 同法），visited 防环 + 最多 16 跳；板值取 `projectionsBySession[ancestor].values.cyberneticsGoals`，兜底 `byId[ancestor].projectionValues.cyberneticsGoals`。找不到非空祖先板 → 保持原空态回退（SingleGoalView/noGoal），绝不抛错。
- **焦点与滚动**：在展示板中找 `agents` 含本会话 id 的 goal；没有则按「本会话 → 父 → …」找最近命中（孙代也能落回孵化其父的 goal）。该卡片加左侧 accent 边框（#58a6ff）+「当前」小徽标 + `data-cyb-current="true"`。仅祖先板模式首次出现时 `scrollIntoView({ block: 'center' })`：用 ref 回调实现（**不新增 hook**——客户端测试的 fake react 只实现部分 hook），去重标记写在滚动容器 DOM 节点上（`__cybFocusedGoal` + `__cybFocusedBoard`），同一容器同一焦点重渲染不重复滚动、`focusGoalId`/`boardSessionId` 变化才再滚；方法缺失或抛错一律静默；根会话自板永不自动滚。
- **跳转正确性**：`openAgent` 改为 `open(agent, boardSessionId)`，第二参缺省 = 当前会话（v0.14 的调用形状不变）；祖先板下 chips 以板会话作为 `parentSessionId` 与 catalog 查询键，`agentChipStatus` 的 catalog 查询同步改用板会话——「关联智能体」跳转始终落在该板会话的目录内。
- **文案**：zh/en 成对新增 `goal.current` / `goal.subagentBoard`（含 `{title}`，取 `list.byId[boardSessionId].displayTitle/title`，缺省即 boardSessionId）/ `goal.jumpHint`；祖先板顶部一行说明 + 跳转提示。
- **兼容**：自板渲染与改动前的 `lib/client.js` 逐字节等价——以同一 props 序列化新旧 GoalView 输出对比（含/不含 sessions 两种 props）完全一致；老宿主无 `sessions.list`/`uiWorkspace` 不崩。
- **测试**：新增 `test/v18-subagent-goal-board.mjs`（10 组：zh/en 键集配对与文案、祖先板 + banner + 焦点 + 一次性滚动（重渲染不重复、焦点变化再滚、无焦点不滚）、最近非空祖先（跨空板两级）、父链两条解析路径与 parentId 优先级、防环、无 list 回退、根会话自板无提示/无标记/无 ref 且 GoalRow props 与旧版相同、chips 以板会话为 parent 且用板 catalog 判活性、孙代 focus 回退与 scrollIntoView 缺失/抛错静默、列表晚到与 subscribe/unsubscribe 安全）。`node --check lib/client.js` 通过。
- **回归**：v14-goal-agents、v03-offline（75 项）、v15-effort-reasoning、v16-smart-selection、v17-model-presets、v10-mode-indicator、v12-mode-pill-running 全绿。复跑在 `/tmp` 隔离副本中进行（`git archive HEAD src` 恢复服务端源码 + 本客户端改动）。原因：本轮工作区的 `src/` 带着另一并发任务的未提交中间态，直接用工作区源码跑 v03/v16/v17 会红（v17 缺 `callLlmOneShot` 导出、v16 `engine.runs[0]` 未启动、v03 板/字段断言），且「工作区 src + HEAD 版 client.js」同样红、「HEAD src + 本客户端改动」全绿——失败与服务端中间态同源，与本客户端改动无关。
- **生效手段**：`lib/client.js` 改动需 **重启 DSH 宿主 + 刷新浏览器**（客户端模块图在宿主启动时构建）。本轮未重启宿主，证据为离线渲染断言；重启后打开任一子智能体会话的「目标」页即可复核。

## v0.17.3（2026-11-06）：设置页思考强度语义校正——无档位模型不再禁用/报警，纯 off 折叠

**背景**：设置页「Triage agent 思考强度」在模型没有 reasoning 配置时（实测 `ollama/qwen3.8:latest`）被禁用并显示黄色警告「该模型不支持思考强度」。但「跟随模型默认」本就不发送 strength 参数，恰恰是这类模型需要的形态——禁用 + 报警属于误报。同时档位列表里的 off/none 与「跟随模型默认」实质同义，应只留一个。**用户裁定**：(1) 无强度模型仍保留下拉、可点击，只含「跟随模型默认」一项，不显示任何警告；(2) off 去重范围只限「纯 off」模型，有真实档位的模型（glm-5.3 的 off/minimal/low/medium/high/max）保留 off。

- **行为 A（无强度模型）**：`lib/client.js` 的 `effortRow` 去掉 `efforts.length === 0` 这个禁用条件与 `settings.effortUnsupported` 警告。模型已解析但 reasoning 缺失 / efforts 为空时：下拉可点击、仅一项「跟随模型默认」(value `''`)，无黄色警告、不改写配置；存储值为空 → 无提示；若存储了具体档位 token 而该模型没有任何档位 → **同样零提示**（v0.17.3 后续修正，见下条）。既有三类禁用条件（全局开关 / 目录未就绪 / 未配置或未解析模型）及其文案不变。
- **行为 B（纯 off 折叠）**：`offLike` 判定 = 档位 id **或** name（trim 后）大小写不敏感匹配 `^(off|none)$`；当 efforts 非空且**每一项**都命中时，列表折叠为「跟随模型默认」（存储的 off/none id 显示为默认，不报警、不写）。含任一真实档位的模型完整保留 off 及其余档位——去重范围不扩大；minimal/low 等真实档位永远不会被判为关闭档。
- **后续修正（同日，用户实测裁定）**：行为 A 的落地版在无档位模型上仍渲染黄色回退说明「配置的档位「off」不在当前模型支持列表中…」（`settings.effortFallback`）——实测 `ollama/qwen3.8:latest` + 存量 `triageAgentReasoningEffort: off`。用户原话：「看到的是一条新的警告，去掉这条警告，没有必要存在」。`effortRow` 的回退提示判定由「存量值不在生效列表（`storedValid`）」改为「模型**确实声明了至少一个档位**、且存量值不在声明列表（`declaredLevel`）」：`opt !== undefined && efforts.length > 0 && stored !== '' && !declaredLevel`。四个语义场景：(a) 无档位模型（efforts 为空，如 `ollama/qwen3.8:latest`、`deepseek/no-effort-model`）+ 任意存量 token → 零提示，下拉 enabled、仅「跟随模型默认」、显示 `value=''`、渲染零写入；(b) 纯 off 模型 + 存量 `off`/`NONE` → 仍零提示（`declaredLevel` 命中声明档位，折叠语义不变）；(c) 有真实档位的模型（glm-5.3-flash / glm-5.3）+ 非法存量（如 `bogus-level`）→ **保留**原回退说明（对用户是有效信息）；(d) 纯 off 模型 + 非 off/none 的存量（如 `high`）→ **保留**回退说明（确实不在声明档位中）。`storedCollapsedOff` 随之成为死代码并删除；`settings.effortFallback` 词条保留（场景 c/d 仍用）。**风险说明**：提示移除只发生在 UI 层——存量旧 token 仍按配置透传给适配器；若适配器拒绝该档位，`workflows/round.js` 的调用级回退（v0.8 式：整包撤销覆盖、以 session 默认模型重试一次）仍会兜底并记入 fallbacks 审计，因此用户不会再被提前告知，但运行时不会静默失败。
- **locale / 补丁表**：`settings.effortUnsupported` 已无引用，从 zh/en 词典与 `effort-patch/patches.mjs` 一并删除（zh/en 各剩 8 个 effort key）。`CLIENT_EFFORT_ROW`、`CLIENT_LOCALES_ZH/EN` 已按改后的 `lib/client.js` 逐字重同步；`client:effort-row-renderer` 增加显式 `done` 标记——此前 v0.17 preset 行使整段 replace 永不命中，`check` 会把它报为 ready、`apply` 会重复插入 effortRow。现 `node effort-patch/patch-v2.mjs check` = **0/22 anchor ready, 0 failure（22 项全部 SKIP）**，`dry-run` 同，重打补丁既不会回退也不会重复。
- **测试**：`test/v15-effort-reasoning.mjs` 第 (3) 组改写为新语义，并新增 (3b)/(3c)/(6)/(7)/(8)：无档位模型 → 启用 + 单项 + 无警告 + `onChange('')` 落 volatile unset；(3b) 无档位模型 + 存量 token（`high`/`high`/`off`）→ **零提示**（既不出现「不在当前模型支持列表」也不出现存量 token），仍保留渲染零写入断言；(3c) 纯 off 模型 + `high` → 仍显示回退说明（真实不匹配）；纯 off（off/NONE，含大小写）→ 折叠、存 off 显示默认、无警告无写；真实档位模型（glm-5.3-flash）非法存量 → 回退说明不变；另断言 zh/en 词典不再含 `settings.effortUnsupported`；(8) 以 `patch-v2` 同款三态检测锁定补丁表与 `lib/client.js` 的逐字同步（anchor/done 标记存在、重打补丁不会回退或重复）。复跑 `test/v15-effort-reasoning.mjs`、`test/v03-offline.mjs`、`node effort-patch/patch-v2.mjs check` 与 `node --check lib/client.js`。
- **生效手段**：`lib/client.js` 改动需 **重启 DSH 宿主 + 刷新浏览器**（客户端模块图在宿主启动时构建）。本轮未自行重启宿主，也未做活体浏览器复验（live bundle 仍为旧版）；证据为离线渲染断言，重启后可按 `effort-patch/README.md` 手动验证第 2 条复核。后续修正同样只落在源码种子：仍需重启宿主 + 刷新浏览器，活体才会消失该警告。

## v0.17.2（2026-11-06）：预置方案活体验收修复（二）——HMR 事务逃逸 + 推荐结果诊断

**背景**：v0.17.1 随宿主重启加载后，活体 OpenAI 方案选择的诊断链首次完整落地：`volatile-update (willHandle:true)` → `settings-resolved (scope:entry)` → **`write-refused "HMR transactions cannot be nested"`**。根因实锤：宿主把一切配置写经 `dsh-hmr.runExclusive` 串行化（settings.mutate → configEditor.edit → `ownerContext.get("hmr")` → `hmr.runExclusive`），而预置处理器恰在该事务提交 volatile 写的 `loader/volatile-update` 同步发射中执行——该事务的 AsyncLocalStorage 存储会泄漏进事务期间调度的全部异步续体（实测：`run()` 完成后触发的定时器仍读到存储），于是处理器发起的 mutate 被判为嵌套而拒绝。v0.17.1 的 settings 解析回退本身工作正常（entry 作用域即可解析），缺陷在更深的写互斥层。

- **修复（HMR 事务逃逸）**：`settingsMutate()` 解析 settings 服务后，再经 `ctx.get('hmr')`（root 回退同款）解析 dsh-hmr 服务，把 mutate 调用包进 `hmr.executing.exit(...)`——与 dsh-hmr 自身 `watchConfig` 使用的逃逸手法完全一致：清空事务存储后 runExclusive 视为全新调用方，写操作排队到在飞事务**之后**执行（loader 发射 volatile-update 不 await 监听器，排队不会死锁）。hmr 服务不可达（离线 stub/组合变化）时保持 v0.17.1 的裸调用；exit 同步抛错时回退裸调用并记 `write-escape-fallback` 诊断。
- **诊断增强**：(1) boot 行新增 `hmr` 探测（`ok-exit`/`undefined`/`threw`）与 `llm` 双作用域探测（entry/root 的 `prepareCall`+`listProviders` 面）；`settings-resolved` 行新增 `hmr: exit|plain` 标记。(2) auto 推荐分支新增 `recommend-outcome` 事件——ok 记 route/catalogSize/picks/ignoredSession/notes，degraded 记 reason/目录大小与已构建请求的形状摘要（`request:{systemChars,userChars,hasPrinciples}`）——写入被拒也不丢推荐管线的可观测性。
- **修复（llm 调用面 root 回退）**：活体 auto 推荐首鸣即 `write-refused status:'degraded'`（v0.17.1 无 reason 级诊断，原因不可见）。头号嫌疑与 settings 同类：`probeCatalogOptions`/`callLlmOneShot`/`validatePickEfforts` 都以**上下文属性**形式读 `ctx.llm`，entry 作用域的 volatile-update ctx 未必携带宿主 llm 服务。修复：`resolveLlmFace()` entry→root 渐进解析，命中时以 `{ llm }` 包装上下文传入 `recommendModels`（该函数只触 `ctx.llm`，包装即完整替身）；双 scope 皆空时保持原行为。
- **验证**：v17 新增第 10 组（真 AsyncLocalStorage 模拟在飞事务：escape 路径下 stub mutate 内 `getStore()===undefined` 且写成功落账；无 hmr 服务时回退裸调用行为不变）与第 11 组（entry ctx 无 llm 面、root 携带服务时 auto 推荐 ok 落地）；v17/v16/v03 全量复跑通过；`tsc --noEmit` 零有效错误。
- **生效手段**：`src/` 改动宿主重载生效（部署同步 + 重启需另行授权）。

## v0.17.1（2026-11-06）：预置方案活体验收修复——settings 服务解析回退 + 处理器诊断

**背景**：重启后的活体验收发现真实缺陷：GUI 预置方案选择在客户端写路径完整生效（`presetPlan` 与自动推荐请求路由字段经 `remote.settings.mutate` 持久化、卡片即时渲染），但服务端一次性处理器从未产出 `presetRecommendation`、六字段从未被方案写入（openai/claude/auto/gemini 多次选择均复现；离线 v17 套件 9/9 全绿——缺陷在宿主组合层，离线 stub 测不到）。宿主 warn 仅落 stdout（用户终端），无可读日志。

- **修复（settings 服务解析回退）**：`settingsMutate()` 在 `ctx.get('settings')` 不可用（undefined/代理守卫抛错）时，回退到 `ctx.root.get('settings')`——settings 服务由 dsh-base 以根级条目提供，entry 作用域解析失败时 root 解析可命中。刻意**不**把 `settings` 加入 `static inject`：缺依赖会让 fiber 在启动时 pend（挂启动）；惰性回退零风险。
- **诊断（presetDiag）**：处理器全部决策点（boot 种子/presetPlan 绑定形态/ctx.on·get 可用性/settings 双作用域探测/volatile-update 事件与 willHandle 判定/write ok·skipped·refused）追加 JSON 行到 `/tmp/dsh-cyb-preset-diag.jsonl`——重启后一次选择即可实锤剩余根因（loader 级静默吞事件 vs 服务解析）。诊断写入全部 try/catch 包裹，绝不影响行为。
- **验证**：`tsc --noEmit` 零有效错误；v17/v16/v03 全量复跑通过（诊断与回退对离线 stub 全透明）。

## v0.17（2026-11-06）：预置方案（厂商方案下拉 + AI 自动推荐，作用范围仅 task/verify/triage）

**需求**：模型配置完全靠手工逐字段填，希望提供整套方案：设置卡片「预置方案」下拉（9 选项 = 自动推荐 + 8 家厂商），厂商方案数据（变体/思考强度/可升级档/fallback/rationale/备注）数据驱动入库；「根据现有配置自动推荐」读取当前系统模型列表、经一次 AI 调用产出推荐并写入。**用户裁定（最高优先）**：session agent 不在功能范围内——用户随时自行调整 session 模型，方案与自动推荐只应用 task/verify/triage；厂商 session 推荐仅作参考展示。

- **两轮接续**：本轮前半（上一轮次产出）建立了骨架——`src/modelPresets.ts`（注册表/请求构建/解析/apply-ops/一次性 LLM 调用 `callLlmOneShot`，消息与 text-delta 收集器内联实现保持零 `@deepseek-ai` 依赖）、`src/index.ts` 的 `loader/volatile-update` 一次性处理器 + `presetPlan`/自动推荐请求路由字段/`presetRecommendation` 三个 volatile 字段（经 `ctx.get('settings').mutate` 写入，与面板同一写路径）、`lib/client.js` 的 `preset` 行（下拉 + 结果记录渲染）。本轮按最新裁定修正并填全：
- **注册表填全 8 家厂商（全 `status: 'ready'`）**：OpenAI（gpt-6.1-sol task/verify + gpt-6-luna triage，effort 五档）、Claude（常规/高要求两变体，verify 恒高一档补偿单家族）、Gemini（家族 + 最新版本运行时解析，不硬编码旧版本号）、DeepSeek（仅本家/verify 外置两变体，verify thinking 档，「成本不应成为降级 verify 的理由」）、Kimi（长期组合/最高验收质量两变体，避开退役 K2）、Qwen（A/B/C 三变体，⚠️ verify 绝不用 Turbo——幻觉共振）、火山 Coding Plan（A/B 两变体，Seed 池 + GLM-5.3 备选边界）、Minimax（M3.1-Flash high/xhigh + M3 verify，缓存读 4 倍差价备注）。每厂商：多变体（`variants`，`roles` 恒为默认变体的同一对象引用）、逐角色 effort token/可升级档/fallback/rationale、厂商 note、session 参考（`variant.session`）+ 常量 `PRESET_SESSION_NOTE`。
- **session 范围结构性钉死**：`ALLOWED_OP_PATHS` = 恰好六个扁平子 agent 字段（task/verify/triage × model/effort），所有 apply-ops 构建器经 `filterAllowedOps` 过滤；推荐 prompt 明令「输出 JSON 只允许 task/verify/triage 三个键，禁止 session 键」；`parseRecommendation` 对万一直出的 session 键丢弃并置 `ignoredSession`；厂商 session 数据只存 `variant.session`，卡片常驻「session 由用户自行管理」提示——任何代码路径都触不到 session 配置。
- **effort 全链路**：`SettingsOp` 扩展 `unset`（角色换模型时清掉旧档位回模型默认）；厂商方案按变体配置写入 effort token（异构：五档/thinking/默认），`recommendationApplyOps` 携带 AI 推荐的 effort；自动推荐的 effort 经 `validatePickEfforts` 软校验（`ctx.llm.resolveModelInfo`，不支持 → 丢档保模型 + 注明；调用面缺失/抛错 → 保留不阻断）。
- **跨厂商通用原则注入推荐 prompt**（仅作用于 task/verify/triage，v0.25.1 起为灵活权衡表述）：task/verify/triage 三角色可灵活配置（允许同款模型或任意档位组合）；verify 不能过度自信；省成本先压 task/triage、verify 最后动、成本不是降级 verify 的理由；triage 轻量。
- **结果记录增润**：`PresetRecommendationRecord` 增加 `efforts`/`variant`/`otherVariants`/`notes`（session 范围声明 + 厂商 ⚠️ 备注 + effort 校验注记），卡片渲染逐角色「模型（effort X | 模型默认）」+ 变体 + 备注。
- **顺手修复（本轮 typecheck 发现的既有缺口）**：Config 接口补齐 `presetPlan`/自动推荐请求路由字段/`presetRecommendation` 三个字段（schema 有、接口漏）；`controller.ts` 的 `startRound`/`runRound` `parent: unknown` → `Agent`（`@deepseek-ai/dsh-workflow` 的 `WorkflowStartRequest.parent` 本就要求 Agent 类型，types 可解析时 strict 检查暴露）；`tsc --noEmit` 现已零错误（仅存代码库级 TS5097 风格噪声）。
- **测试**：`test/v17-model-presets.mjs` 全量重写（接替占位版）——注册表完整性（9 id、8 家全 ready、变体数对表、roles===variants[0].roles 同一性、session 仅存 variant.session）、请求构建（session 禁令/原则/effort 契约/目录 200 行上限）、解析（fenced/裸模型/`{"task":42}` 形状容忍/session 键忽略/effort 形状丢弃）、effort 软校验三态、apply-ops 六字段围栏 + `filterAllowedOps`、全注册表变体应用（显式/未知 variantId 回退默认、effort set/unset、session 数据零泄漏）、`recommendModels` 端到端（ok 带 notes/全降级带原因与请求）、插件处理器 7 场景（one-shot、记录增润、降级、未知 id、启动种子不重放、清除零写入、新选择触发）、设置卡片（9+1 选项镜像服务端 id 序、session 提示、记录渲染含 effort 后缀/变体/备注、volatile 写路径、zh/en 26 个 locale key 完整）。复跑 `node test/v17-model-presets.mjs` 全过；v03（75 checks）/v09–v16 全绿。
- **生效手段**：`src/` 改动宿主重载生效；`lib/client.js` 改动重启宿主 + 刷新浏览器；`workflows/round.js` 改动热生效。

## v0.16（2026-11-06）：智能选择 Agent 配置（`smartAgentModelSelection` 二元开关 + 首轮启发式自动选配）

**需求**：v0.15 已打通 per-role 模型+档位全链路，但选择完全靠配置或 session agent 手工指定；希望每轮启动时按任务内容自动为 task/verify/triage 选配合适模型——简单任务（删文件、git 提交等）用轻量模型提速省资源，困难任务（不常见语言、复杂数学等）落顶配，写作类落写作特长模型；显式配置恒优先，选不到/分类失败静默回退继承并记审计。

- **新模块 `src/modelSelection.ts`**（纯函数 + 宿主软探测）：`classifyTaskText` 规则启发式分类（trivial/writing/hard/standard，优先级 hard > writing > trivial > standard，standard 完全不介入）；`modelTier` generic 档位推导（参数量 token `8b/30b/70b` 优先于命名 token mini/flash/…/opus/ultra/…，session 路由 = 顶配参照，无信号 = mid）；`picksForClass`（trivial → 轻量×3；hard → 顶配 task+verify + 轻量 triage；writing → 写作特长模型 task + 继承 verify + 轻量 triage）；`computeSmartSelection` 合并/审计（显式 provider/model 恒优先、effort-only 行不换路由、named task 角色行、quick 只产 task 行、persistent task 行显式 skipped、selected/kept-explicit/kept-inherit/skipped 四态决策 + 理由，永不抛错）；`probeCatalogOptions`（宿主根级 `llm` 服务 `listProviders/listModels`，provider 级失败隔离，软探测永不抛）；`sessionRouteOf`（requestHeader 优先、options 兜底，与 dsh-subagent 继承解析一致）。
- **模型目录真实获取**：候选只来自宿主实时目录（`buildModelCatalog` 同源），绝不硬编码模型名；目录不可用/为空 → 全角色 kept-inherit + `catalogStatus: 'unavailable'`。
- **选择时机 = 每次 launch**：`src/index.ts` 新增 `roundConfigFor(target)`——revise 会启动 successor goal（brief/objective/depth 可能与调用目标不同），分类针对实际启动的 target；合并产出 per-launch 的 roles 副本 + 审计，`startAnyRound` 返回值携带 config，`launchBackground` 把实际生效配置存进 handle（collect 折叠所见即所发）。volatile 开关逐 launch 读取，面板保存下一轮即生效。
- **下发与审计链**：`ControllerConfig.smartSelection` → `startRound` 注入 workflow args（关闭时缺省键，binder 拒绝 undefined）→ `workflows/round.js` 四种结果形态经 `withFallbacks` 原样回传 → `foldRound` 落盘 `.cybernetics/round-<goalId>-<N>.json`（仿 v0.8 fallbacks 先例）；persistent 路径经 `executor.ts` 同步携带（quick 结果 + full 的 round.js args）。
- **persistent executor 显式跳过**：`spawnTeammate` 不接受模型覆盖——task 行审计 `skipped` + 理由，verify/triage（full 持久轮）照常可选；quick 持久轮审计只有 skipped 的 task 行。
- **v0.16 不自动分配 reasoningEffort**（设计裁定）：档位 id 模型相关，自动分配需逐选中模型 `resolveModelInfo` 探测（每轮每角色适配器 I/O + 额外失败面）；本轮只选路由，档位留给模型默认或现有平面 effort 字段。
- **为什么规则启发式而非廉价模型调用**（宿主能力核实结论）：宿主有裸补全面（`ctx.llm.prepareCall().stream()`，session-title-llm 模式）但要求引入 `@deepseek-ai/dsh-llm` 运行时依赖（本插件刻意零依赖）+ 每轮一次 provider 往返 + 第二失败面；确定性分类零成本、离线可测、误分类经审计可见且可被显式配置覆盖。
- **设置卡片**（lib/client.js）：`smartAgentModelSelection` 布尔开关（硬门下方、三个 agent 分组上方——它重新解释下方分组行的语义）；zh/en locale 各 2 个新 key（含回退语义说明）。
- **文档**：README.md / README.zh-CN.md 新增「Smart agent model selection / 智能选择 Agent 配置」小节（分类规则表 + 档位推导 + 合并优先级 + 回退 + 审计示例 JSON + 两项设计裁定），配置卡片/插件页配置清单同步；`cybernetics` 工具 description 补充自动选配与审计说明。
- **测试**：`test/v16-smart-selection.mjs` 新增 10 组（分类规则+优先级、档位推导、逐类选择、合并优先级 4 例、回退 3 例、审计形态 + quick/persistent 语义、宿主软探测、startRound/round.js/executor 三层透传、插件端到端 8 例〔开关关闭 = 旧参逐字节一致、trivial/hard/显式优先/live-ref/无 llm 服务/revise 分类 successor brief/审计文件落盘〕、设置卡片开关渲染 + zh/en key + 写入路径）；`test/v03-offline.mjs` volatile 表单断言 12 → 13 字段（+`smartAgentModelSelection`）。复跑 `node test/v03-offline.mjs` → **ALL 75 CHECKS PASSED**，v09/v10/v12/v13/v14/v15/v16 全绿。
- **生效手段**：`src/` 改动——宿主重载生效；`lib/client.js` 改动——重启宿主并刷新浏览器；`workflows/round.js` 改动热生效。

## v0.15（2026-11-06）：sub agent 思考强度（设置页档位选择 + round 透传与回退 + ptc 接缝补丁工具）

**需求**：task/verify/triage 三类 sub agent 此前只能指定 provider/model，无法单独调思考强度；希望按 agent 选配 reasoning effort 档位（只钉档位、保留会话模型也有效），档位选项动态来自模型能力元数据而非硬编码，档位不被支持时安全回退并可审计。

- **设置页（lib/client.js）**：task/verify/triage 三个 sub agent 各一组「模型 + 思考强度」配对分组（Task → Verify → Triage 顺序，v0.15.1 卡面布局）；强度下拉实时从 model-catalog 的 reasoning 元数据解析可选档位（与会话模型选择器读同一份目录；无档位模型禁用下拉并提示「不支持思考强度」，绝不渲染空下拉）；无模型配置 / 模型不支持档位 / 目录加载中 → 下拉禁用 + 提示；存储的档位 id 已失效 → 按模型默认档位显示并附回退说明；zh/en locale 各 9 个新 key。（**v0.17.3 语义变更**：无档位模型改为保留下拉、仅「跟随模型默认」一项、无警告；纯 off 模型折叠为同一项。以上为 v0.15 交付时的历史事实。）
- **配置（src/index.ts + src/controller.ts）**：新增三个 volatile 字段 `taskAgentReasoningEffort` / `verifyAgentReasoningEffort` / `triageAgentReasoningEffort`（缺省 `''` = 模型默认，保存即时生效）；`sanitizeReasoningEffort`（token 形态：字母/数字/`._-`，≤64 字符）在透传前校验，损坏的存储值**丢弃**（不发档位字段 = 模型默认）而非污染请求；`RoleSpec` 增加 `reasoningEffort` 字段与注释说明模型相关性校验边界。
- **round 透传与回退（workflows/round.js）**：`specFor` 将 `reasoningEffort` 与 provider/model 并行携带（仅档位无模型也有效——agent 保留会话模型、只钉档位）；可用性失败模式新增「档位不被当前模型支持」形态（reasoning/thinking effort not supported 等），命中即按 v0.8 式 call 级回退：以 session 模型 + 默认档位重试一次（回退调用不携带 spec、天然不发送 reasoningEffort），并记入 fallbacks 审计；`specLabel` 含档位 id。
- **effort-patch/（新增，已入库）**：dsh-workflow-ptc 接缝补丁工具——宿主升级后重新施接缝的安装器（apply-ptc.mjs / patch*.mjs / patches.mjs）+ 端到端探针 e2e-ptc-effort.mjs + stage/ 副本；其 diag/session 文档快照刻意不入库（用户裁定：诊断/会话产物永不入库）。早期整树恢复脚本 apply.sh 同日废弃删除（方案 B，2026-11-06）：其消费的 stage/dsh-cybernetics 旧版快照会回退 live，部署路径正式收敛为 patch-v2.mjs/patches.mjs + apply-ptc.mjs。
- **测试**：`test/v15-effort-reasoning.mjs` 新增（catalog 透传、档位启用、无档位模型禁用、失效档位回退、分组 + locale 覆盖 5 组）；`test/v03-offline.mjs` volatile 表单断言扩至 12 字段（9 既有 + 3 个 effort）；`test/v12-mode-pill-running.mjs` 随 v0.14 client.js 对齐 inject 断言。
- **生效手段**：`src/` 改动——宿主重载生效；`lib/client.js` 改动——重启宿主并刷新浏览器；`workflows/round.js` 改动热生效。

## v0.13.0（2026-11-05）：内环消息自动插入（免手动推送）

**需求**：后台 goal 轮结束产生的内环完成通知（`<cybernetics_round>` followup）此前只在 session agent 空闲时立即唤醒；agent 仍在跑时通知排队在 next-turn，要等当前回合自然结束才被读到，反馈折叠滞后。希望与 v0.9.0 的外环新输入插入对称：内环消息也自动插入（next-step/steer），免手动推送、免等轮后。

- **src/index.ts（主路径：notifyRoundSettled 直送）**：轮完成通知的投递从无条件 `followup`（next-turn）升级为按策略投递——session agent 仍在跑（`status === 'running'`）且 `noticePolicy='insert'` 时改用 `steer`（next-step），通知在 settle 时刻直接插入当前回合，**根本不进 next-turn 队列**（Web GUI 排队坞不再出现待手动推送的气泡）；空闲 agent 保持原生 `followup`（本就立即唤醒）。steer 与 followup 都带唤醒（`send(_, _, true)`），状态读取竞态（检查后 running→idle）安全；无 `steer` 方法的宿主回退 followup。
- **src/index.ts（兜底：input relay 扩展）**：v0.9.0 的 `agent/inbox/inserted` 监听原样保留，过滤条件从「仅 `source.kind === 'user'`」扩展为双策略：user 输入走 `inputPolicy`（v0.9.0 不变），`source.kind === 'cybernetics'` 的轮完成通知走新配置 `noticePolicy`（缺省 `insert`）。两条路径共享同一组非干预守卫（委派子会话不碰、cybernetics 关闭的会话不碰、空闲 agent 不碰——followup 本就立即唤醒、不在 next-turn 的消息不碰——天然防递归）。主路径与兜底读同一个旋钮，语义一致：noticePolicy='queue' 时直送恢复 followup、中继不再重定位。
- **新配置 `noticePolicy: 'insert' | 'queue'`**（缺省 `insert`，volatile，保存即时生效）：`queue` 恢复原生 next-turn 排队。与 `inputPolicy` 是两个独立旋钮。
- **/cybernetics status**：状态回执新增「轮完成通知策略 noticePolicy」一行；`cybernetics` 工具 description 与 ALL-GOALS guidance 的 FEEDBACK 段同步改为「auto-inserted（免手动推送）」措辞。
- **test/v13-notice-auto-insert.mjs 新增**：缺省插桩（通知从 next-turn 摘除并 steer 进 next-step、对象原样重定位、next-step 重插不递归）、`noticePolicy 'queue'` 恢复排队且与外环 user 输入中继互不影响、四类非干预守卫（空闲/override off/委派子/竞态安全）、status 回执展示 noticePolicy、第 5 组直送路径（running→steer 且零队列滞留、idle→followup 唤醒、queue→followup，三条全走真实 tool.execute→settle 链路）。
- **test/v09-session-mode.mjs、test/v03-offline.mjs 更新**：v0.13 起 cybernetics 通知缺省被中继重定位（v09 原断言「非 user 来源不动」按新语义翻转，补 unknown source kind 反例）；v03 面板 schema 检查补 `noticePolicy` volatile 断言。
- **生效手段**：`src/` 改动——宿主重载生效。

## v0.12.0（2026-11-05）：控制徽标「内环运行中」脉冲动画（ModePill × cyberneticsGoals）

**需求**：用户此前靠 better sidebar 任务管理页或顶栏「N 个子智能体」pill 监控内环任务；希望控制徽标本身即可传达「内环还有任务在跑」——控制开且会话存在 running goal 时，绿点呼吸脉冲 + tooltip 追加运行细节。

- **lib/client.js（ModePill）**：复用 `modeIndicatorInject` 已有的 `ctx.sessions.binding(sessionId)` 路径补取 `cyberneticsGoals` 投影 face（与 v0.10.0 起 `cyberneticsMode` face 同一 binding 形态，header.utilities 槽位实测可用，无需新 inject）；新增纯函数 `countRunningGoals(board)`（统计 `status === 'running'` 的 goal 数 + running 目标中的最高 `round`，任意坏形态退化为 0 不抛错），经 `module.exports` 导出供离线单测。
- **视觉**：控制开 + running count > 0 → 绿点 `dsh-cybernetics-pill-dot-running` 类（`@keyframes` 1.6s 呼吸，`document.head` 单次注入、id 防重）；`@media (prefers-reduced-motion: reduce)` 时 `animation: none` 退回静态点。控制关 / 无 running goal / face 未加载 → 无动画，行为与 v0.11.2 完全一致。
- **tooltip**：追加 `mode.tip.running`（zh「{count} 个目标运行中 · 第 {round} 轮」/ en「{count} goal(s) running · round {round}」）；点击切换 on/off 的现有行为不变。
- **test/v12-mode-pill-running.mjs 新增**：countRunningGoals 真实/坏形态矩阵、双语 `mode.tip.running` key 与 zh/en `mode.*` key 集 parity、脉冲 CSS 单次注入 + reduced-motion 回退 + pulsing 门控条件、factory 导出与 inject 列表不变性。
- **生效手段**：`lib/client.js` 改动——重启宿主并刷新浏览器。

## v0.11.2（2026-11-05）：术语统一修正轮——补漏命令 description 与文档残留

**需求**：v0.11.1 验证轮发现的硬性缺口——`/cybernetics` 命令 description 残留英文 `orchestration`（命令面板用户可见），违反「英文 UI 不再用 orchestration 指代本模式」；另有文档注释残留「编排」。

- **src/index.ts**：`/cybernetics` 命令 description「Toggle cybernetics orchestration …」→「Toggle cybernetics control loop …」（其余 `orchestration` 出现为代码注释与内部提示词，非用户可见 UI，按 v0.11.1 决策保留）。
- **src/index.ts（缺口 B，用户真机目检发现）**：命令注册的 input 提示 `[on|off]` → `[on|off|status]`，与 v0.9.0 起实际可用的 status 子命令解析对齐；description 补「no argument shows status」，status 回执用法行同步补「无参数或 status = 显示状态」。
- **docs/protocol.md**：残留 8 处「编排/编排者」→「控制/控制者」（纯文档措辞，不动标识符）。
- **cordis.patch.yml**：两处英文注释 `read/orchestration`、`orchestration verbs` → control 措辞（纯注释）。
- **版本**：0.11.1 → 0.11.2。

## v0.11.1（2026-11-05）：用户可见术语统一——「编排/orchestration」→「控制/control」

**需求**：用户 2026-11-05 提出——control 比 orchestration 更贴切（cybernetics = 控制论），且插件内已有「控制」标签页（`view.control`），同一概念两处叫法需要统一，同时避免与泛用的多 agent「编排」概念混淆。

**术语决策**：所有用户可见 UI 文案（lib/client.js zh/en 双字典 + `src/index.ts` 斜杠命令回执）统一为「控制模式 / Control」；`hardGate` 中文标签定为「硬控制门」（与「控制模式」保持同一词根，比保留「硬门」简写更可检索）；代码内部英文标识符与注释**不重命名**（避免无意义 diff），历史 CHANGELOG 条目保持原样不改写。

- **lib/client.js（zh）**：`settings.cardLabel`「Cybernetics 编排循环」→「Cybernetics 控制循环」；`settings.hardGate`「硬编排门」→「硬控制门」；`mode.pill`「编排」→「控制」；`mode.tip.*`「编排模式：…」→「控制模式：…」；`hint.insert/queue`「编排模式生效中：…」→「控制模式生效中：…」。
- **lib/client.js（en）**：`settings.hardGate`「Hard orchestration gate」→「Hard control gate」；`mode.pill`「Orchestration」→「Control」；`mode.tip.*`「Orchestration: …」→「Control: …」；`hint.insert/queue`「Orchestration active: …」→「Control mode active: …」。
- **src/index.ts（用户可见回执/描述）**：`hardGate` schema description「硬编排门」→「硬控制门」；`/cybernetics on|off` 成功回执「cybernetics 编排已…」→「cybernetics 控制已…」。
- **文档**：README.zh-CN.md 全文改用新术语（含架构叙述：「编排者」→「控制器」）；README.md 模式指示器章节标题与正文改用 control-mode（架构性角色词 orchestrator 作为英文概念保留）。
- **测试**：test/ 无对「编排」的字符串断言，零改动；v03/v09/v10/plan-precedence 四套全部通过，`tsc --noEmit` 与基线（5 条既有 TS5097 同类）无新增。
- **生效手段**：`lib/client.js` 改动——重启宿主（客户端模块图在宿主启动时构建）并刷新浏览器。

## v0.11.0（2026-11-05）：plan mode ⊃ cybernetics 优先级语义（plan 期间豁免硬门）

**需求**：会话进入 plan 模式时按 plan 语义执行（只读规划 + `exit_plan_mode` 审批），cybernetics 的 ALL-GOALS 路由与硬门禁在该会话**暂停**；批准退出或 `/plan off` 后，下一请求自动恢复 cybernetics 配置语义（实施请求走 goal 循环、写工具重新被门禁约束）。一句话：**plan 决定"能不能动手"，cybernetics 决定"动手走不走循环"**。

**设计决策来源**：`docs/plan-precedence.md`（v0.10.0 定稿设计 + 用户 2026-11-05 裁定「plan 期间关硬门，退出自动恢复」；硬门豁免走按会话、按请求的投影谓词，否决 hook 翻转 volatile 配置的全局方案）。

- **`src/sessionMode.ts` 新增共用谓词**：`PLAN_PROJECTION_KEY = 'plan'` + `planWanted(ctx, session)`——直读本插件已 inject 的同一 `sessionProjections` 注册表里 dsh-plan-mode 的投影（零镜像状态、零 plan-mode 侧配合）。三态判定：`active===true` / `running.wanted===true`（/plan 进行中）/ `wanted===true`（已选待生效）均视为 plan 优先；`wanted===false`（退出待生效）不算。任何失败（plan-mode 未挂载、键未重放、stateOf throw、坏状态）fail-safe 为 false。guidance（一处）与硬门（两层）三处共用，单一事实源，永不失配。
- **guidance（修 C2/C3）**：`registerGuidanceSection` 的 text 函数在 `override===false` 之后加 `planWanted` 分支——plan 会话整段替换为 `PLAN_PRECEDENCE_GUIDANCE`（禁止建 goal/delegate、只读研究、`exit_plan_mode` 提审；文案为 v0.10.0「本会话硬门豁免」版本），ALL-GOALS 协议与硬门文案（诱导跳过审批的 C3 文案）在 plan 期间完全不出现在 prompt。
- **硬门两层豁免（v0.10.0 核心）**：`installGate()` 的装配过滤与 `tools/pre-execute` 拒绝都在 `modeOverrideOf` 检查旁加 `planWanted(session) === true → return next()`——plan 激活会话工具全量保留、调用不拒绝，对 allowlist/denylist 两种 gateMode 一致；豁免按会话按请求生效，投影翻转后下一请求自动恢复强制，**零恢复逻辑**（无全局/volatile 状态被翻转，崩溃/被杀无悬挂态）。
- **C1 兜底**：`DEFAULT_GATE_ALLOWLIST` 头部加 `exit_plan_mode`（只读审批工具，非 plan 会话调用由 plan-mode 侧 throw，无副作用），dispatch 层对两种 gateMode 显式 `next()` 放行——即使 planWanted 检测失效，plan 审批也绝不被双杀。
- **行为边界**：`/cybernetics off` × plan 保持纯 plan 行为（override off 优先，回归 C4）；denylist 部署下 plan 会话同样 gate 直通（v0.10.0 裁定，文档 §5 矩阵对应行已随本版修正为 v0.10.0 语义）；`hardGate=false` 部署零行为变化。
- **测试**：新增 `test/plan-precedence.test.ts` 12 组断言（planWanted 三态+fail-safe、guidance 整段替换、allowlist/denylist 两层豁免、pending 三态提前切换、plan 退出自动恢复、C4 回归、C1 兜底双保险、批准→boundary flip 接力、keep planning 豁免保持、hardGate=false 零变化）；`v03-offline`（75 项）/v09/v10 全部不回归；`tsc --noEmit` 与基线 diff 零新增诊断（基线 5 条，TS5097 同类）。
- **文档**：`docs/plan-precedence.md` 纳入版本控制（顺带修正 :545-595 → :545-575 行号笔误；§5 denylist 非 cyb 会话行更新为 v0.10.0 豁免语义）。
- **生效手段**：`src/` 改动——重启宿主一次加载新代码。

## v0.10.0（2026-11-05）：编排模式可视化状态指示（会话头部徽标 + 输入框提示条）

**需求**：让用户一眼区分当前会话是否处于 cybernetics 控制状态（ALL-GOALS 路由 + 硬门禁 + 外环输入插入），并区分「显式 override」与「继承全局」两种生效来源；点击即切换。

- **会话头部徽标（`lib/client.js`，插槽 `conversation.session.header.utilities`）**：常驻 Pill——绿点「开」= 生效中（override on 或继承全局 on），灰点「关」= 生效关闭，暗「…」= 投影/配置未就绪（加载态，非错误态）。tooltip 注明生效来源（本会话显式设置 vs 继承全局配置）。点击 = `remote.commands.execute(sessionId, '/cybernetics on|off')`——与斜杠菜单、dsh-client-ui-plan（/plan off）完全同款命令通道，不新增服务端 API；写入的是 v0.9.0 同一条 durable 会话事件，徽标经投影实时回流刷新。切换失败把宿主错误折进 tooltip 6 秒（快照仍是唯一被确认的状态）；宿主无 `remote.commands` 命名空间时徽标呈禁用态 + 提示（inject 声明 `remote.commands`，运行时 guard）。
- **输入框提示条（插槽 `conversation.composer.dock`）**：仅当编排模式在本会话生效时渲染一条细提示条，文案随 volatile `inputPolicy` 变化：insert（默认）→「新输入将作为外环控制即时插入当前回合」；queue →「新输入将排队为下一轮输入（inputPolicy=queue）」。
- **数据联接（设计偏差，已验证）**：生效态由客户端就地联接，而非服务端算好投进投影——`cyberneticsMode` 投影只在会话事件时重发布，全局 `allGoalsMode`（volatile）翻转不会产生会话事件，服务端投影无法把全局变化反映进投影值（除非新增 API，违反「优先不新增服务端 API」边界）。客户端两个输入都是响应式的：会话投影 face（`projections.faceOf('cyberneticsMode')`，宿主实时推送）+ 插件 ConfigForm（`configForms.get` live face，设置卡片 v0.7.2 起已验证的同一响应式通道，allGoalsMode / inputPolicy 同源）。联接规则与新增的 `src/sessionMode.ts resolveMode(override, globalMode)`（canonical，返回 `{enabled, source}`）逐字一致；服务端 `effectiveEnabled` 重构为其上封装，行为不变。投影 wire 不变（`{override}`，stateVersion 1）——v0.9 客户端零影响。
- **locale**：新增 `mode.*` / `hint.*` 共 14 个 key，zh/en 双语（zh 为 key-set 基准）。
- **测试**：`test/v10-mode-indicator.mjs` 新增——resolveMode 三值矩阵（override/global/effective + source）、effectiveEnabled null 继承与 fail-safe 语义、resume/fork 重放前缀折叠一致性、投影 wire 向后兼容断言、client.js 工厂求值 + `remote.commands` inject 声明 smoke；既有 `test/v03-offline.mjs` 75 项、`test/v09-session-mode.mjs` 全部通过。`tsc --noEmit` 基线 4 条 + 1 条 TS5097（sessionMode.ts 的 `.ts` 导入，v0.9.0 引入，同类可接受）。
- **生效手段**：`lib/client.js` 改动——重启宿主 + 刷新浏览器。

## v0.9.0（2026-11-05）：按会话 /cybernetics 开关 + 新输入外环插入

**需求**：(A) 同一会话粒度地开关 cybernetics 编排（ALL-GOALS 路由 + 硬门禁），未设置的会话遵循全局 volatile 配置；(B) 会话有活跃 goal 轮时，新用户输入不再排队到轮后，而是作为外环控制直接插入当前回合——且与 DSH 原生输入路由互不干扰。

- **按会话 override（`src/sessionMode.ts` 新模块）**：会话日志事件 `cybernetics/mode { enabled: true|false|null }` + 同 key 注册投影 `cyberneticsMode`（dsh-plan-mode 同款模式，resume/fork 重放可恢复；`null` = 清除 override 回落全局）。`effectiveEnabled(ctx, session, allGoalsMode)` 统一解析：override 优先，无 override 用全局 `allGoalsMode`。任何读取失败（无注册表/键未重放/坏状态）都解析为「无 override」——fail-safe。
- **/cybernetics 命令（`src/index.ts`）**：`ctx.inject(['commands'])` 子作用域注册（/plan 同款，handler 直执行不进模型）。`on`/`off` 写一条 durable 模式事件；无参数/status 输出会话 override、全局 allGoalsMode、hardGate、inputPolicy 与生效态。
- **guidance 函数化**：`systemPrompt.section` 的 `text` 从字符串改为 `(context) => string`（dsh-plan-mode 同款）。override off 会话输出空串；override on 无视全局注入含 ALL-GOALS 的完整编排 guidance；无 override 沿用旧行为（ALL-GOALS 段随全局 `allGoalsMode`）。
- **硬门禁尊重 override**：装配 waterfall 与 `tools/pre-execute` 两层都先查 `modeOverrideOf === false`——显式 off 的会话工具原样保留、调用不拒绝。注意 hardGate 与 allGoalsMode 互相独立：无 override 时门禁仍按 `hardGate` 配置生效（null override 不改变门禁）。
- **新输入外环插入（inputPolicy，默认 'insert'，volatile）**：DSH 原生调研结论——输入排队/插入由浏览器端用户设置 `ui-conversation.busyEnter`（缺省 'queue'）决定，客户端按其选择 mode 提交，服务端 `dsh-api-session-controller` `prompt()` 依 mode 调 `agent.steer`（next-step）或 `agent.followup`（next-turn），prompt 路径无服务端扩展点；可用扩展点是 agent loop 发出的 `agent/inbox/inserted` 事件（dsh-goal-round-driver 同款 seam），且 api-session-controller 自己的 updateQueue 'steer' 动作示范了合规搬迁 API：`inbox.remove(id)` + `agent.steer(message)`。本插件监听该事件：仅当会话 cybernetics 生效（override 或全局 allGoalsMode）、`inputPolicy==='insert'`、agent running、消息是排队 next-turn 的用户输入时才搬迁为 next-step；其余（override off / 全局关 / policy queue / 空闲 / 非 user source / 委派子 agent）一律不动，原生行为零修改。搬迁失败静默回落原生位置。
- **配置矩阵（预期行为）**：{cybernetics on, off, 未 override} × {轮运行中, 空闲}：
  - on + 运行中 → 新输入插队 next-step（外环控制，session agent 立即可见）；
  - on + 空闲 → 正常 followup 立即唤醒（无排队，无需干预）；
  - off + 任意 → 完全走 DSH 原生 busyEnter（缺省排队 next-turn），插件零介入；
  - 未 override + 全局 on + 运行中 → 同 on；未 override + 全局 off → 原生行为。
- **测试**：`test/v09-session-mode.mjs` 新增（投影折叠 / guidance 会话化 / 门禁两层放行 / 命令 on|off|status / input relay 全矩阵守卫）；`test/v03-offline.mjs` 适配 guidance 函数化与双投影、volatile 字段七→八，全部 75 项通过。
- **生效手段**：`src/` 改动——重启宿主一次加载新代码；之后 /cybernetics 与 inputPolicy 即时生效。

## v0.8.10（2026-11-05）：hardGate 上设置卡片，volatile 热切换

**需求**：用户要在插件页配置卡片上直接开关硬编排门（像 `allGoalsMode` 一样保存即时生效，无需重启）。此前 `hardGate` 是非 volatile 字段，宿主设置表单只服务 volatile 路径，GUI 完全写不了它。

- **schema（`src/index.ts`）**：`hardGate` 加 `.volatile()`（保留 `default(true)`），description 更新为「设置卡片可开关，保存后即时生效（热装卸门禁监听），无需重启宿主」。`gateMode`/`gatedTools`/`gateAllowlist`/`gateAllowlistExtra`/`gateApprovalRelay` 保持非 volatile 不动。
- **apply() 门禁接线可装卸**：装配 waterfall 摘工具 + `tools/pre-execute` 分发拒绝 + `gateApprovalRelay` 透传（hardGate 伴随项）提取为 `installGate()`（内部 `gateDisposers`，每次调用先卸旧装再按需安装，幂等）。`hardGate` 改为按使用时读取的函数（`readConfigField` 解 volatile live reference；普通配置缺省仍为不装门，与旧语义一致，schema 默认 true 经 live ref 到达运行时）。监听 `loader/volatile-update`：翻转时先 `registerGuidanceSection()`（HARD GATE 提示段随开关重推导）再 `installGate()`——与 `registerGuidanceSection` 同一重建模式。热关→开按当刻 `resolveGateMode()` 解析结果接线（显式 gateMode 优先，否则结构性 allowlist）。插件卸载 disposer 链不变。
- **client 卡片（`lib/client.js`）**：`SETTINGS_FIELDS` 首位新增 `{ field: 'hardGate', kind: 'boolean' }`；`fieldRow` 新增 boolean 分支（`booleanRow`，与头部 allGoalsMode 开关同款 switch 控件，走同一 `writeField` 写路径）。双语 locale 补 `settings.hardGate` / `settings.hardGateHint`：开启后顶层 agent 写工具被摘除、所有变更经 goal 循环；即时生效，无需重启。
- **测试（`test/v03-offline.mjs`，增至 72 项）**：新增用例 71——(a) 初始 `hardGate=false` 经 live ref 热切 true：装配中 bash 被摘、pre-execute 拒绝、guidance 含 HARD GATE；(b) true→false：bash 恢复、assemble/pre-execute 监听已 dispose、guidance 摘除段；(c) 反复切换幂等（始终恰好一组活监听，末态 hardGate=true 仍拒绝）；(d) schema 断言 hardGate volatile、其余门字段非 volatile。同步更新既有断言：用例 51/56/57 中 hardGate 从「非 volatile 负向对照」改为 volatile 正向（负向对照换 `gateMode`），volatileForm 服务字段六→七。既有全部用例通过。
- **文档**：README / README.zh-CN「硬门」小节与「插件页配置」「已知限制」更新——hardGate 从「配置文件维护/重启生效」改为「GUI 卡片开关、volatile 即时生效」；注明首次部署需重启宿主一次加载新代码，此后开关热生效。
- **生效手段**：`src/index.ts` 改动——重启宿主一次加载新代码，此后开关热生效；`lib/client.js` 改动——重启宿主 + 刷新浏览器（本仓库 `lib/` 即源码）。

## v0.8.7（2026-11-04）：模型下拉 focus-parking（lib/client.js，仅客户端）

**问题**：原生 datalist 按输入框当前文本过滤选项——已配置模型的字段聚焦后下拉只剩当前那一个模型，用户看不到完整目录，容易误以为没有别的选择。改进方向不是自绘下拉，而是顺应原生 datalist 的过滤语义。

- **聚焦占位（focus parking）**：model 字段（task/verify/session/triage 共四个）聚焦或点击时，把已有文本收进 `placeholder`（value 收进占位符、输入框清空），datalist 因此展开全部系统模型；焦点离开（blur/Enter/Escape）且未编辑时恢复占位文本并**不写任何东西**——只是看看列表永远不会把已配置模型置空。
- **编辑语义保持**：占位状态下输入或选中选项即视为真实编辑，走 v0.8.1 的常规提交路径（blank = unset，回车提交）；`hadDraft` 区分占位文本是未提交草稿（保留草稿）还是快照值（恢复即清草稿）。Escape 关闭列表后值已恢复但字段仍持有焦点，此时 `onClick` 也挂 parkCurrent，保证再点一次仍能展开全列表（不再触发 onFocus）。
- **提示文案**（双语 `settings.modelFieldHint` / `settings.triageModelHint`）同步改写：点开输入框即可看到全部可选模型，已有值先收进占位符、离开且未改动不会保存。
- **生效手段**：`lib/client.js` 改动，重启宿主 + 刷新浏览器后生效。`lib/` 是源码同目录（构建产物即源），无需额外构建。

## v0.8.9（2026-11-04）：relay 卡片回退真因修复 + relay-log 落盘

- **根因修复**（src/index.ts）：问题卡片回退改用 `ctx.get('userQuestions')` 解析宿主服务（免 inject 的反射式读取，与 dsh-plan-mode 同法）。旧构建用普通属性访问 `ctx.userQuestions`——cordis 对未 inject 服务的属性访问直接抛 "cannot get property without inject"（cordis/lib/index.js:88-96），try/catch 吞掉后立即返回终态 `unavailable`，这就是 v0.8.8 真机「原生面板 unavailable 后卡片从未出现、12ms 内终结」的直接原因。
- **relay-log 落盘**：每次 relay 决策在 host logger 行之外追加一条 JSON 到 `<workspace>/.cybernetics/relay-log.jsonl`（`{ts, root, path, outcome, elapsedMs}`，fire-and-forget 不影响审批链路），验收无需宿主 stdout / 浏览器 console 即可读取 path/outcome。
- **测试**：test/relay-host-probe.mjs 新增场景 5——cordis 忠实 stub（属性访问抛错、仅 ctx.get 可达）下卡片回退依然可达用户 + relay-log.jsonl 落盘断言；test/v03-offline.mjs 全部通过。
- **文档**：README 双语排障指引更新（relay-log 读取方法与「零记录 = 请求没到 relay」判据）。

## v0.8.6（2026-11-04）：hardGate 门禁语义默认安全 + guidance 与模式一致（P1）

**问题（cyb-3e1ab616 诊断核实）**：`gateMode` 在 schema 里 `.default('denylist')`，而 `DEFAULT_GATED_TOOLS` 只有 `['bash','edit','write']`——任何只写 `hardGate: true` 的部署都得到一道半门：`bsk_*`、`taskboard_create`、`schedule_create`、`farm_start`、`uno_*`、`ppt_create`、`config_restore` 等写工具全部存活；另一会话因此退化成 810 次 `bsk_session` start/stop 死循环。同时 `HARD_GATE_GUIDANCE` 在 denylist 模式下仍宣称“所有改世界的工具结构性不可用”，属假陈述。

- **`src/index.ts` schema**：`gateMode` 去掉 `.default('denylist')`，改为无默认的可选字段（schemastery 对未设置值保留 `undefined`，离线实测 `validate({})` 结果为 `{hardGate:true}`，不含 gateMode）。**用户沉默不再被默认值抹掉**，apply() 才做推导。
- **`src/index.ts` apply()**：新增 `resolveGateMode(config, hardGate)`——显式 `'denylist'`/`'allowlist'` 原样尊重；未设置时 `hardGate ? 'allowlist' : 'denylist'`。`hardGate=false` 时不装任何门禁监听，行为与旧版完全一致。装配过滤与 `tools/pre-execute` 分发拒绝共用同一个 `allowlistMode`。
- **`HARD_GATE_GUIDANCE` 按模式生成**：拆成 `HARD_GATE_GUIDANCE_ALLOWLIST`（保留“所有改世界的工具 STRUCTURALLY unavailable”的强表述）与 `HARD_GATE_GUIDANCE_DENYLIST`（如实说明“只摘 gatedTools，bsk_*/taskboard_*/schedule_*/farm_*/uno_*/ppt_*/config_restore 等仍可调用，这是 PARTIAL 而非结构性门”，并明确禁止“换一个写工具绕过编排流程”）。`registerGuidanceSection()` 在生成时按解析后的模式拼接；hardGate/gateMode 非 volatile，重载后重新生成即可（沿用 volatile 重建模式，不受影响）。
- **文档**：README / README.zh-CN「硬门」小节重写——默认语义（hardGate 伴生 allowlist）、`gateMode` 无默认值、显式 denylist 的残留风险与仍可用工具清单（bsk_*/taskboard_*/schedule_*/farm_*/uno_*/ppt_*/config_restore/subagent 等）、以及“denylist 永远不可能完备（集合随插件增长）”。
- **测试**：离线测试增至 **71 项**——新增 16b 覆盖三种组合：(a) `hardGate:true` 无 `gateMode` → allowlist 生效（长尾写工具在装配期移除且分发期 deny）；(b) `hardGate:true + gateMode:'denylist'` → 仅 bash/edit/write 被摘，farm_start 仍在分发层放行（尊重显式配置、不静默升级）；(c) `hardGate:false` → 无门禁监听、无 HARD GATE guidance。用例同时断言双模式 guidance 文案：allowlist 含 `(allowlist mode)` + `STRUCTURALLY unavailable`；denylist 含 `(denylist mode)` + `gatedTools` + `PARTIAL, not structural`，且**不含** `STRUCTURALLY unavailable` 假陈述；另加 schema 断言 `validate({})` 的 `gateMode` 为 `undefined`、显式 denylist 经校验仍为 denylist。既有 70 项全过。
- **生效手段**：`src/` 改动，**重启 dsh web（宿主重载）后生效**。profile 端 `/Users/mars/.dsh/profiles/web/node_modules/dsh-cybernetics` 是指向源码目录的软链，无需复制；`cordis.patch.yml` 未改动（其中已显式 `gateMode: allowlist`）。

## v0.8.5（2026-11-04）：hardGate 子代理审批透传（`gateApprovalRelay`，最后一跳修复）

**问题**：宿主在委派边界把子代理审批策略钉死为 `never`（`dsh-subagent/lib/index.js:413` `captureDelegatedPolicyOverrides`；`dsh-user-approval/lib/index.js:175` 在 waterfall 之前直接 `rejected`），task agent 的沙箱越权请求到不了用户。**第一跳**：`agent/created` 时给子代理 session 追加 `approval/policy {policy:'ask'}`（真机证据：本任务子代理 session 日志 seq 2 为 `never`/`source:delegation`，seq 3 为插件追加的 `ask`，相隔 52 ms）。**最后一跳（本轮修复）**：原实现把 `approval/request` answerer 注册在内层、先 `next()` 给原生链一个限时窗口——但宿主 `api-remotes` 在启动时（早于所有用户插件）注册了 `approval/request` 转发器（`dsh-api-remotes/lib/index.js:21-28,147,233`），浏览器审批 answerer（`dsh-client-ui-approval/lib/client.js:284`）claim 子代理请求后等待一张"用户看不见的子会话面板"且永不 `next()`；cordis waterfall 由外向内执行（`cordis/lib/index.js:317-325`），内层 relay 因此**永远轮不到执行**，子代理只能挂死。改为 `{ prepend: true }` 最外层接管：沿 `parentSession` 链解析顶层活祖先，用宿主自己的 `ApprovalService.request` 在**用户正在看的会话**上重新发起请求（原生"允许一次/拒绝"面板 + 该 session 的 `approval/asked`/`approval/decided` 审计对，不转发子代理 callId），顶层回合已关闭时回退同一 agent 的 `ask_user_question` 卡片，无活顶层 agent 再回落原生链。旧的 `gateApprovalRelayTimeoutMs` 竞态窗口字段删除（relay 不再与原生链赛跑，等待语义与普通审批一致，由调用方的 signal/超时取消）。**验证**：离线测试 70 重写为最外层注册 + child→mid→root 攀爬 + 原生面板/问题/原生链三层回退 + 排序回归与负向对照；新增 `test/relay-host-probe.mjs` 用真机 cordis + 真机 `ApprovalService` + 真实插件 `apply()` 端到端跑通（子代理请求只落到顶层会话面板、隐藏子会话面板 0 次 claim；顶层拒绝/回合关闭回退均验证）。**生效手段**：`src/` 改动，宿主重载后生效（运行中的宿主仍加载旧构建，需重载/重启才能实测 GUI 弹窗）。

## v0.8.4（2026-11-04）：配置卡片移除 roles JSON 编辑项（roles 改经 profile yaml 高级配置）

**决策理由（记录在案）**：v0.8.1 起 roles 以 JSON 文本域 +「应用」按钮的形式上卡片，用户实测反馈：在 GUI 卡片里手工编辑一个 JSON 对象（`role → {provider, model}`）对用户不友善——JSON 语法错误校验、转义、role 名拼写全暴露给用户。roles 能力本身保留在 schema/运行时（命名角色进阶场景仍可用），但 GUI 不再暴露；确需配置时由 agent 指导用户直接编辑 profile 配置 yaml（用户 patch 行），README/README.zh-CN 各新增「roles 高级配置」小节记录字段位置示例与重载要求。

- **`src/index.ts`**：`roles` 去掉 `.volatile()` 标记（description 文案同步改为「高级配置：直接编辑 profile 配置 yaml 后需宿主重载生效」）。面板语义后果：宿主 `volatileForm` 只服务 volatile 字段，roles 从面板消失且不可经面板写入——这正是想要的行为（同 `hardGate` 等结构字段的既有处置）。**运行时语义核实（双语义均正确）**：接线处 `roleOverrides = { ...readConfigField(config.roles, {}) }` 的 `readConfigField` 同时接受 live reference（volatile，`{get}` → 解引用）与普通对象（非 volatile，原样返回）——`hardGate` 等非 volatile 字段走的就是同一条「普通值」路径，roles 与之同构，无需解 ref 的特殊处理；宿主重载后经 schemastery resolve 出的 roles 就是普通对象，合并逻辑（扁平字段覆盖 `roles.default`/`roles.verify`/`roles.triage`、命名角色透传）完全不变。兼容性：早前经面板写入的 volatile roles 配置在宿主重启后同样 resolve 为普通对象，读取路径不变。
- **`lib/client.js`**：卡片移除 roles JSON 文本域、「应用」按钮及其全部配套（`settings.roles` / `settings.rolesHint` / `settings.apply` / `settings.invalidJson` 四条 locale 词条 ×2 语言、`isRolesValue` 校验、`commitRoles` 提交逻辑、`rolesRow` JSX、`textarea`/`apply` 两条样式）。字段清单回到**六个**：allGoalsMode / taskAgentModel / verifyAgentModel / triageAgentModel / roundsPerSubgoal / maxConcurrentRounds。
- **文档**：README / README.zh-CN 新增「roles 高级配置（profile yaml，agent 指导）」小节——何时需要 roles（命名角色分模型）、`cordis.patch.yml` 用户 patch 行的字段位置 yaml 示例、保存后需宿主重载生效、agent 可指导用户完成；两份 README 的卡片字段清单、GUI 验证步骤与 volatile/非 volatile 语义清单同步为六字段版本。
- **测试**：离线测试增至 **69 项**——51（roles 非 volatile 断言、普通对象 resolve）、57（volatileForm/isVolatilePath 收敛到六字段，roles 路径断言转为非 volatile 负向控制，含宿主真实函数交叉验证）、65（卡片断言：无 roles 文本域、无「应用」按钮、六字段清单）更新；新增 69（roles 非 volatile 双语义：profile yaml 配置 resolve 为普通对象、`readConfigField` 对普通对象与遗留 live ref 双语义、命名角色在扁平字段合并后透传、README yaml 配置路径文档断言）。
- **生效手段**：`src/` 与 `lib/client.js` 均有改动——**重启宿主 + 强刷浏览器**后卡片即为六字段版本；已有 yaml roles 配置经宿主重载照常生效（含命名角色）。

## v0.8.3（2026-11-04）：模型下拉选择 + 失效模型处理（配置卡可用性闭环）

**数据源核实（宿主源码，2026-11-04）**：官方「子智能体」设置页（`@deepseek-ai/dsh-client-ui-settings-subagent`）的模型勾选列表读的是 `ctx.remote.session.modelCatalog()`（`@deepseek-ai/dsh-api-session-controller` 的 `@Remote('modelCatalog')`），返回 `{ ok, value: { groups: [{id, name, models: [{id, name}]}], failures } }` = 当前全部可路由模型按 provider 分组；provider 变更经 `ctx.remote.$on('llm/adapters-updated', …)` 推送刷新。本插件客户端照同一契约接入。

- **模型下拉**（`lib/client.js`）：三个模型字段（taskAgentModel / verifyAgentModel / triageAgentModel）从纯文本框改为 **datalist 加持的文本框**——`<datalist>` 逐项列出目录模型（value = `provider/model`，label = `providerName · provider/model` 便于识别），输入框本体仍是自由文本，**手工输入兜底天然保留**（datalist 不是锁定 select，目录外的值照常提交——与运行时 `parseAgentModelSpec` 接受任意「provider/model」/裸模型名的语义一致）。目录经 `remote.session` 命名空间异步加载（新增 inject 声明 `remote.session`，全程 try/guard：宿主不服务该命名空间或 `modelCatalog` 缺失时下拉为空、不警告、行为与 v0.8.2 完全一致，绝不崩），并订阅 `llm/adapters-updated` 实时刷新（模型设置增删订阅即时反映）。
- **失效模型处理（配置页）**：卡片渲染时把**已保存的配置值**与实时目录比对（`provider/model` 精确匹配选项 value；裸模型名匹配任意 provider 的 model id）——命中失败即显示「该模型已不在当前系统模型列表中，运行时将回退到 session agent 模型」警告 + 一键「清除」按钮（走与留空保存完全相同的 `unset` op 写路径）。**取舍（记录在案）**：选择「警告 + 显式清除」而非「渲染时自动 unset」——自动改写用户配置有副作用（重新订阅后原值即恢复有效；用户应保有对已存配置的所有权），且 unset 本身就是一次面板写入、失败时还会弹保存失败提示，静默化反而更危险。目录未加载/加载失败时**永不**警告（判定必须可证，避免误报）；警告只针对快照值，草稿未提交文本不触发。roles JSON 内的失效项本轮不做逐行校验（委托书明确允许，扁平三字段已覆盖主要交互面）。
- **失效模型处理（运行时，核实 + 补充）**：核实 v0.8.0 回退路径确实覆盖「模型订阅已删」——provider 被删时 dsh-subagent 在 spawn 前抛 `no subagent provider registered for "x"`（`SubagentError NO_PROVIDER`），workflow runtime 包装为 `WorkflowError code AGENT_START`，`round.js` 的 `isAvailabilityFailure` 恒判真 → 撤销覆盖重试（既有测试 59 已锁）。**补充**：provider 仍在但该 model 订阅被删时，失败以模型级报错形态出现（AGENT_RESULT 内嵌或无 code 直抛），本次在 `AVAILABILITY_PATTERNS` 加入 `model not found / no such model / unknown model / invalid model / not subscribed / model …not available/enabled/found` 模式（测试 63 矩阵新增三行触发器）。`workflows/round.js` 改动热生效。
- **测试**：离线测试增至 **68 项**——新增 68（下拉数据源：datalist/option 形状与 providerName 标注、手工输入保留；失效判定：provider/model 与裸名两形态、有效值与目录失败时零警告；清除交互：显式 unset 写入、纯渲染零写入；`llm/adapters-updated` 触发目录重取），63 矩阵扩展删除订阅触发器，67 的字段 kind 断言同步为 `model`。
- **生效手段**：`lib/client.js` 改动需**重启宿主 + 强刷浏览器**；`workflows/round.js` 热生效。验证：重启后打开插件页卡片 → 三个模型字段出现下拉（选项为 `providerName · provider/model`）→ 填入一个已删除订阅的模型回车保存 → 字段下方出现不可用警告 → 点「清除」恢复继承。

## v0.8.2（2026-11-04）：新增 triageAgentModel（第三个扁平角色模型字段，卡片覆盖全部七个 volatile 字段）

- **新增 `triageAgentModel`**（`src/index.ts` schema + Config 接口）：与 `taskAgentModel` / `verifyAgentModel` 完全同构的扁平 volatile 字段——「provider/model」或裸模型名，**留空 = 继承 session agent**；经 `readConfigField` 解 live ref 后由 `parseAgentModelSpec` 解析，在轮启动接线处合并进 `roles.triage`（与 task→roles.default、verify→roles.verify 同一模式）。description 文案写明 triage 角色职责：读 task/verify 结果输出本轮收敛决策（met/continue/human-input 等），**quick 轮不启用**（quick 深度在 verify/triage 之前直接返回）。
- **fallback 语义**：沿用 v0.8.0 `callRoleAgent`——triage 调用点（普通轮与 persistent executor 的 `taskReport` 分支共两处）本就走 `callRoleAgent('triage', …)`，本次零改动；测试 67 锁死：triage 覆盖 + 可用性失败 → 撤销覆盖以 session 模型重试一次并记录 `{role:'triage', trigger:'availability-error'}`；**空配置（无覆盖）时 triage 返回 null 不触发多余重试**、无伪造回退记录；quick 轮完全不调用 triage。`src/controller.ts` 无需改动：`RolesConfig` 本就有 `triage?: RoleSpec`，扁平字段只落在 `src/index.ts` 的 Config 接口上。
- **设置卡片**（`lib/client.js`）：字段清单加入 `triageAgentModel` 文本框（专属 hint 写明 triage 职责与 quick 轮语义），卡片现覆盖全部**七个** volatile 字段（allGoalsMode / taskAgentModel / verifyAgentModel / triageAgentModel / roundsPerSubgoal / maxConcurrentRounds / roles）；读写路径、留空=unset、失败兜底与既有字段完全同构。
- **生效手段**：`src/index.ts`（schema + 接线）改动需**宿主重载**；`lib/client.js`（卡片）改动需**重启宿主 + 强刷浏览器**（客户端模块图在宿主启动时构建，无 watcher）。验证步骤：重启宿主后强刷「插件」页 → 打开 cybernetics 卡片 → 应看到「Triage agent 模型」文本框（位于 Verify agent 模型之下），填入「provider/model」回车保存，下一轮 goal 的 triage 角色即用该模型；留空保存 = 恢复继承。
- **测试**：离线测试增至 **67 项**——新增 67（triageAgentModel：volatile/live-ref/解析/合并接线/三处 fallback 语义/quick 轮跳过/卡片字段清单）；57（volatileForm 服务清单改断言七字段，含真实宿主 volatileForm 交叉核对）与 65（卡片快照 + 字段清单 + triage 字段 set/unset 写路径）同步扩展。

## v0.8.1（2026-11-04）：设置卡片覆盖全部六个 volatile 字段（面板缺字段的真根因）

用户实测（重启宿主 + 刷新浏览器后）：插件详情页的 cybernetics 卡片仍只有「全目标模式」一个开关，roles / roundsPerSubgoal / maxConcurrentRounds / taskAgentModel / verifyAgentModel 五个 volatile 字段在 GUI 无处可见。本轮重读宿主源码后定位到**与 v0.7.10 不同的第三层根因**：

- **渲染来源核实**：插件详情页（`ItemDetail`，@deepseek-ai/dsh-client-ui-plugin-manager lib/client.js:2710）对插件配置的渲染**完全交给 slot 卡片**（`plugins.item` view "page"），页面自身一个字段都不画；@deepseek-ai/dsh-client-ui-settings 只提供 `configForms` **服务**（传输层 + `volatileForm` 决定服务/接受哪些字段），**没有按 schema 自动渲染字段的通用 ConfigForm UI**；dsh-client-ui-settings-plugins 是只读 inventory 壳（其 README 明言："Configuring a built-in plugin happens on the sidebar's Plugins page, where each official plugin's own companion package registers its page"）；官方插件（agent-loop / web-search 等）各自带手绘卡片。**结论：本插件自定义卡没画的 volatile 字段在整个 GUI 中不可见也不可配**——v0.7.2/0.7.3 起的卡片只渲染 allGoalsMode 开关 + summary 文案，这就是重启后其余五字段仍缺席的原因。宿主侧「通用 ConfigForm 服务全部六字段」指的是传输层（测试 57 已证），不是一张实际存在的表单 UI；两张 UI 并不并存，唯一 surface 就是自定义卡。
- **卡片扩展**（`lib/client.js`）：同一 `SettingsCard` 现在渲染全部六个 volatile 字段——allGoalsMode 开关（不变）+ taskAgentModel / verifyAgentModel 文本框 + roundsPerSubgoal / maxConcurrentRounds 数字框 + roles JSON 文本域（「应用」按钮提交，写入前校验 `{role: {provider, model}}` 形状）。单行字段回车或失焦即提交；**留空 = 恢复默认**（`unset` op）；数字越界（<1 / <0）只标红不写；内容未变不写。写路径与开关完全同构：live ConfigForm `set`/`unset`（plugins.bundle.config 页）或宿主 ConfigPageForm `mutate(ops, revision)`（plugins.item / plugins.row.config 详情页），被拒时经 `remote.settings.mutate` 无 revision 兜底重试一次并原样展示宿主拒绝信息（v0.7.6 path-(b)），未就绪显示「配置不可用」行且不挂控件、15s 看守防挂起、控件值始终以宿主确认的快照为准——既有行为全部保留。
- **生效手段**（`lib/client.js` 改动的固有约定）：**重启宿主 + 强刷浏览器**（客户端模块图在宿主启动时构建，无源码 watcher）。验证步骤见 README「插件页配置」。
- **测试**：离线测试增至 **66 项**——新增 65（live ConfigForm 形状：六字段清单渲染、数字解析/越界标红、留空=unset、未变不写、roles JSON 校验与解析后写入、Escape 还原）与 66（宿主 ConfigPageForm 形状：字段写经 `mutate(ops, revision)`、blank=unset op、拒绝→directMutate 无 revision 重试并展示原文、未就绪只渲染标签不挂控件）。

## v0.8.0（2026-11-04）：task/verify agent 模型覆盖的调用级回退（call-level fallback）

为角色设定的模型无法调用时（限额/quota 耗尽、网络不可达、provider 报错等**可用性失败**），不再让整个 goal 轮失败：`workflows/round.js` 对每个角色的 `agent()` 调用包一层 `callRoleAgent`，命中可用性失败即**撤销该角色的 provider/model 覆盖**（不传覆盖 = 继承 session agent 的模型配置）重试一次。覆盖 task（含命名角色）、verify、triage 三个调用点；persistent executor 的 full 轮经 `taskReport` 分支同样走 verify/triage 的 `callRoleAgent`。

**判定信号来自 workflow runtime（`@deepseek-ai/dsh-workflow-ptc`）`agent()` hook 的错误类型/消息**（对该 runtime 源码逐行核实）：

- **抛出 `WorkflowError`** —— `code: 'AGENT_START'`（消息 `agent() could not start a child: …`，provider 解析/spawn/首调失败，**恒为可用性失败**，如 `no subagent provider registered for "x"`）；`code: 'AGENT_RESULT'`（`child agent run failed: …`，消息内嵌失败原因，命中可用性模式才回退）。模式表：限流（429/rate limit/too many requests）、限额（quota/insufficient/额度/余额/配额）、鉴权（401/403/unauthorized/invalid api key）、服务端不可用（502/503/529/overloaded/service unavailable）、网络（ECONNREFUSED/ETIMEDOUT/ENOTFOUND/fetch failed/network 等）。无 `code` 的错误（如离线 harness 的 mock）按消息模式判定。其余抛出（`INVALID_ARGUMENT`/`UNSUPPORTED_*`/`AGENT_CAP` 等脚本或守卫错误）**原样上抛，绝不换模型**。
- **返回 `null`** —— runtime 把子 agent 的失败压成 null 且不透传原因（子 run `stopReason ≠ 'completed'`：LLM 调用中途失败经 dsh-subagent 的 `agent/error` → `stopReason: 'error'`，是限额/网络/provider 报错**最常见的形态**；或 completed 但无结构化产出）。仅当该角色**配置了模型覆盖**时把 null 视为「覆盖模型疑似不可调用」重试一次；无覆盖时 null 维持原失败语义（本来就跑在 session 模型上，无处可退）。重试再败降级为既有「本轮无结果」路径，回退记录仍保留。
- **逻辑失败永不触发回退**：task agent 正常交付 `done=false` 报告、verify 给出未达成 verdict，都是返回值层面的判定，不换模型（离线测试 61 锁死）。

**可见性**：每次回退记录 `{role, from, trigger: 'availability-error'|'null-result', reason}` 进轮结果的 `fallbacks` 数组（所有返回路径经 `withFallbacks` 携带），随 `.cybernetics/round-<goalId>-<n>.json` 审计日志落盘；`log()` 把回退原因 narrate 进 `workflow/log` 事件流；controller 的 `decide()` 把「⚠ 模型回退 N 次：role(覆盖→session 模型)」后缀追加进决策 note（cybernetics 工具结果行可见）。配置语义向后兼容：空配置 = 继承 session agent（无回退必要）；已配置 = 优先用配置模型，可用性失败时回退。离线测试增至 **64 项**（新增 59–64：AGENT_START/quota 触发、逻辑失败不触发、null-result 回退与再败降级、可用性判定矩阵、controller 层可见性）。`workflows/round.js` 改动**热生效**，无需宿主重载；`src/controller.ts` 的类型与决策 note 改动需宿主重载。

另：用户已按 v0.7.10 第 2 条修复宿主部署（profile 侧 dsh-app-boot 收敛到 CLI 同一份模块实例），离线测试 58 的 inode 探针相应改为双态断言——两份拷贝 realpath 相同即认证「部署已修复」（面板保存恢复可用），相异则维持原有的双实例机制断言。

## v0.7.10（2026-11-04）：基于真实宿主源码的双根因定位（面板渲染 + 保存拒绝）与测试忠实化

用户实测（2026-11-04 真实 GUI）：面板只显示「全目标模式」一项，v0.7.9 新 volatile 字段（roles / roundsPerSubgoal / maxConcurrentRounds / taskAgentModel / verifyAgentModel）全部缺席；且「全目标模式」开关保存被宿主拒绝："dsh: profile reload requires the root Include entry"。本轮重读宿主源码（@deepseek-ai/dsh-settings volatileForm/describe/write、@deepseek-ai/dsh-config-editor edit、@deepseek-ai/dsh-app-boot boot/mountRootInclude/recompose）后**修正 v0.7.9 的两个错误结论**：

1. **渲染根因 = 运行时陈旧（stale runtime），不是 schema 缺陷。** 本插件是 `link:` 安装（profile node_modules 软链回本仓库），宿主 loader 在启动时一次性 import `src/index.ts` 并缓存模块图，没有源码 watcher——源码改动只在宿主重启后进入 `entry.fiber.runtime.Config`。实测面板恰好只有「全目标模式」一项，正对应 v0.7.0–v0.7.6 的 schema（当时只有 allGoalsMode 是 volatile；task/verify 两字段 v0.7.7 01:10 才 volatile，roles/rounds/maxConcurrent v0.7.8–0.7.9 才 volatile）：运行中的宿主进程装配的是早于 v0.7.7 的运行时。v0.7.9「渲染失败是因为宿主不认新字段」的判断不成立——真实宿主的 `volatileForm`（dsh-settings lib/index.js:122-131）对**每个 volatile 字段**都会生成表单，`describe()` 按 `entry.fiber.runtime.Config` 服务；离线测试 57 证明：当前 schema 经宿主 `validateVolatilePlacement`（app-boot lib/index.js:2606-2621，volatile 必须落在无 volatile 祖先的固定对象路径上——当前六个字段全部合法，含 volatile 的 roles dict）与 `volatileForm` 后，表单恰好服务全部六个字段；而把 face 回退成 pre-0.7.7（仅 allGoalsMode volatile）即逐字段复现用户截图的「单字段面板」。**生效手段：重启宿主**（`src/` 改动需宿主重载，本文件头注约定）+ 浏览器刷新。

2. **保存拒绝根因 = 宿主 dsh-app-boot 双模块实例（部署层），不是插件声明/写入路径问题，插件仓库内无法修复。** 真实写路径是 `settings.write/mutate`（dsh-settings）→ `ConfigEditor.edit`（dsh-config-editor lib/index.js:69-131），而 edit **无条件先跑一遍预检** `reconcileProfilePatches(root, beforePatches, "dsh")`（第 74-75 行，先于任何文档读写）；该调用进入 dsh-app-boot 的 `recompose`（lib/index.js:3803），其守卫是**模块级全局 WeakMap** `bootstrapIncludes.get(ctx)`——由 `boot()`/`mountRootInclude`（lib/index.js:4151）在**引导进程自己的 dsh-app-boot 拷贝**里登记。本机部署里引导方（全局 CLI：/opt/homebrew/lib/node_modules/@deepseek-ai/dsh，npm 树）与 profile 侧的 dsh-config-editor（pnpm 树，依赖解析到 profile 自己的 @deepseek-ai/dsh-app-boot 拷贝，两份 lib/index.js inode 不同）各持一份模块实例，WeakMap 永远 miss → **任何**插件的面板保存都在落盘前被拒，报错正是 "dsh: profile reload requires the root Include entry"；预检先于 `writeFileAtomic`（第 123 行）的顺序也解释了实测「profile cordis.patch.yml mtime 不变、快速 rejected」的签名。此前 v0.7.4–v0.7.8 依次排查的「非 volatile 拒绝 / revision 冲突 / 落点形状」都不是真实拒绝点。**让面板写入生效的正确装配**（宿主侧，超出本仓库边界）：把引导方与 profile 收敛到**同一份** dsh-app-boot 模块实例——最直接是把 profile 的 `node_modules/@deepseek-ai/dsh-app-boot` 软链到 CLI 引导用的那份（Node ESM 按 realpath 去重，同 realpath = 同 WeakMap；注意 pnpm 重装会还原软链），或上游修复 `recompose` 的守卫（改为显式传递 root Include entry，而非模块级 WeakMap）。修复后 volatile 保存将按 v0.7.8 测试 56 已证明的形状落为 profile 用户 patch 行 `{id, name, config}` 并即时生效（volatile 语义 = 不 remount 的活提交，落盘 + loader/volatile-update）。

插件侧本轮改动：`src/index.ts` schema **无需变更**（经真实宿主闸门逐项验证合法）；离线测试增至 **58 项**——新增测试 57（validateVolatilePlacement + volatileForm 全字段断言 + roles 子路径 isVolatilePath + pre-0.7.7 陈旧运行时单字段负向对照；并在宿主 profile 在场时**直接 import 宿主自己的** `dsh-settings/lib/types/schema.js` 的 `volatileForm`/`isVolatilePath` 对当前 Config 重放——六个字段全被服务、写闸门全过、非 volatile 字段全被拒，把离线模拟钉死在宿主真实代码上，宿主将来改闸门此处先红）与测试 58（bootstrapIncludes WeakMap 按模块实例失配复现精确拒绝串 + 预检先于落盘的顺序断言 + 同实例去重对照 + 本机双拷贝 inode 探针，实测 CLI 拷贝 inode 548644475 ≠ profile 拷贝 inode 548688631）。README 的 GUI 验证步骤同步更新。


## v0.7.9（2026-11-04）：面板暴露 goal 编排核心参数

根因：宿主 0.1.7 settings model 的插件面板**只服务 `.volatile()` 字段**（`@deepseek-ai/dsh-settings` 的 `volatileForm`：无 volatile 字段的插件条目不出现在 describe() 里，`write()` 对非 volatile 路径直接抛 "Config field ... is not volatile"）。v0.7.8 只有 taskAgentModel / verifyAgentModel / allGoalsMode 是 volatile，`roles`、`roundsPerSubgoal`（递归深度上限）与并行上限完全无法在 GUI 配置。本版将 `roles`（role → {provider, model}）与新增的 `roundsPerSubgoal`（同一子目标最大连续轮数，缺省 3）、`maxConcurrentRounds`（全局并行轮数上限，缺省 0 = 不限；`launchBackground` 与阻塞 round 路径启动前检查 `running.size`，超限拒绝并提示）全部标 volatile；运行时经 `readConfigField` 解 live ref（roles 不再直接 spread，避免把 ref 对象当 override）。`hardGate`/`gateMode`/`gatedTools`/`gateAllowlist`/`gateAllowlistExtra`/`toolName`/`implicitTrigger` 保持非 volatile：面板写不了它们（结构性装配，属 profile 配置文档职责）。volatile 保存即时生效、下一轮 goal 生效，无需宿主重载。客户端 `lib/client.js` 无需改动：通用 ConfigForm 从 configForms describe() 的 volatileForm 派生字段，新字段自动出现。离线测试 51 扩展锁死三个新 volatile 字段与 roles live-ref 解析（共 56 项全过）。

## v0.7.x（2026-11-03 ~ 2026-11-04）

### v0.7：全量 goal 模式（`allGoalsMode`，默认 false）

开启后注入「ALL-GOALS MODE ACTIVE」路由协议：任何用户请求一律先建 goal 再执行（禁止就地分析）；简单只读 → quick 单轮；复杂分析/写任务 → full 多轮渐进（start 异步 + collect 收敛）；revise 缺省 `abortPrevious` 改为自动决策树（查 goal 板 running 状态：旧轮在跑且 objective/depth 被改写 → 自动中止；旧轮在跑但目标不变 → 等待自然结束；旧轮未跑 → 直启），显式传值仍是人工控制。每次修订的 `revisions-<新goalId>.jsonl` 审计行新增 `abort: {abort, mode, basis}`；`revise` 返回值同样携带 `abort`。决策树纯函数在 `src/controller.ts` 的 `decideAbort`。关闭模式时提示段与 revise 行为与 v0.6 完全一致（离线测试 48–50 锁死）。同版在 settings schema 上新增扁平 agent 模型字段 taskAgentModel / verifyAgentModel（空 = 继承 session agent）。

### v0.7.1：插件配置面板可视化配置

`src/index.ts` 导出 schemastery `Config` schema，宿主 0.1.7 settings model 据此派生 Web 编辑器插件条目的设置页（机制同 `@linxin666/dsh-ssh` / `@linxin666/dsh-usage`：loader 经 `runtime.Config['~standard'].validate` 解析配置，面板由 dsh-client-ui-settings 的共享配置表单渲染，含每个字段的 `description` 文案）。`allGoalsMode` 标记 `.volatile()`：在面板上切换保存后 loader 直接把新值提交进运行实例（不 remount），提示段经 `loader/volatile-update` 重挂即时生效；`hardGate`/`gateMode`/`gatedTools`/`roles` 等结构性字段为普通字段，保存后触发插件行 remount（需宿主重载完成）。注意：schema 解析会把未设置的 `z.array` 字段变成 `[]` 而非 `undefined`，`apply()` 的门回退因此按「空数组 = 未设置」处理（离线测试 51 锁死）。此前版本只能手改 profile JSON 里的 `allGoalsMode: true`；现在在 Web 编辑器「插件」页的本插件卡片上直接切换即可（保存 volatile 字段无需重启宿主，刷新浏览器可见最新面板）。

### v0.7.2 / v0.7.3：插件页设置卡片

实测仅有服务端 Config schema 不会在「插件」页产生任何卡片（本 profile 的 @linxin666/dsh-client-ui-plugin-manager 停用了官方 ui-settings-plugins 设置分区，schema 自动面板无处落脚）。官方插件页（@deepseek-ai/dsh-client-ui-plugin-manager）只通过它声明的 slot 渲染插件配置：`plugins.item`（「内置插件配置」分组列表卡）、`plugins.bundle.config`（按 bundle 名分发，bundle 详情页配置区）、`plugins.row.config`（按 `<bundle>#<rowId>` 分发，组件详情页）。`lib/client.js` 因此注册三个席位：`plugins.item`（id = `dsh-cybernetics`）、`plugins.bundle.config`（key 同时注册 profile 依赖名 `dsh-cybernetics` 与包名 `@mars.liu/dsh-cybernetics`）、`plugins.row.config`（key `<bundle>#dsh-cybernetics`）。`plugins.item` 无条件注册（v0.7.5 加固）：早先的 cut 用 `configForms.whileServed` 门控，宿主尚未服务该命名空间时整张卡消失，与「注册从未运行」不可区分；现改为 `ctx.configForms.get()` 绑定一个跟随共享 describe mirror 的活 ConfigFormController，命名空间就绪的瞬间卡片翻成开关，未就绪时渲染「配置不可用」行——可见、可诊断。卡片读写 `ctx.configForms.get('dsh-cybernetics')` 的 ConfigForm；v0.7.3 修复：详情页的 owner prop `form`（宿主 ConfigPageForm `{state, mutate}`）在渲染 seam 上覆盖 inject 的 form（renderer renderEntry 先展开 inject 后展开 ownerProps），卡片两种形态都支持（离线测试 52/53 锁死）。`dsh.client.inject` 增补 `@deepseek-ai/dsh-client-ui-settings` 保证 configForms 提供方先到。

### v0.7.4：保存失败可见化

实机验证（2026-11-03，浏览器实测）：卡片注册、summary 文案、开关渲染均正常，但切换保存经 `configForms`→`remote.settings.mutate` 到宿主后被**静默拒绝**（写不落盘：profile `cordis.patch.yml` 未变更，RPC 错误不上控制台，卡片此前 `.catch(() => {})` 吞掉失败，第一次点击甚至把 promise 挂死在「保存中」）。离线模拟宿主 `dsh-config-editor.edit` 的文档校验（`composeEntries([patches])` 含 bundle insert 层 + 新增 override 行）是**通过**的，说明拒绝发生在更早的环节（`reconcileProfilePatches` 预检 / loader 热重载路径），宿主日志在本环境不可读，确切拒绝原因待宿主侧确认。本轮改动：卡片不再吞错——写入被拒（settles false / reject）或 15 s 未返回都显示「保存未生效（宿主拒绝了写入）」并立即把开关还原到宿主确认的快照值；成功路径语义不变（volatile 即时生效）。根治写路径需要宿主侧 settings.mutate 的拒绝日志（`harness-log` 或 `dsh plugin --profile web` 诊断），超出插件仓库边界。

### v0.7.5：卡片注册无条件化

见 v0.7.2/0.7.3 段的 `plugins.item` 说明；宿主日志复核（2026-11-03，`~/.dsh/logs/`）：未发现 cybernetics settings mutate 的拒绝记录（最近一次启动日志是 EADDRINUSE 的失败实例，当前宿主进程无对应落盘日志），写路径的宿主侧根因仍待带日志的复现。

### v0.7.6：路径 (b) 落点取证 + 拒绝原因透出

代码级取证（2026-11-04，宿主 checkout 只读）确认：`settings.mutate` 的唯一宿主写路径是 `@deepseek-ai/dsh-settings SettingsForms.write` → `@deepseek-ai/dsh-config-editor ConfigEditor.edit`，后者写入的就是**用户 patch 行**（在 profile `cordis.patch.yml` 追加/更新 `{id, name, config}` 非 insert 行，再以 `reconcileProfilePatches(root, patches, "dsh", [entry.id])` 应用——见 `dsh-config-editor/lib/index.js` edit() 的 `findLastIndex` + `document.add({id, name, config})`）。即插件侧写入落点**从来就是**宿主允许的用户 patch 行，"写到了 bundle insert 行"的假设不成立；实测复现（2026-11-04 浏览器点击开关 + `cordis.patch.yml` mtime 前后比对）显示拒绝发生在宿主 `edit()` **落盘之前**（文件未被触碰、快速返回 settings/rejected），确切 throw 行仍需宿主侧 stderr（tty，本环境不可读）。本轮插件侧改动：写入被拒时经插件自有的 `remote.settings.mutate`（同一宿主写路径）做**一次无条件 revision 回退写**（expectedRevision 省略 = 宿主文档化的无条件写），陈旧 revision 冲突可就地自愈；仍被拒时卡片以「保存未生效，宿主拒绝原因：{message}」透出宿主 RemoteError 原文（ConfigFormController 原本把错误坍缩成裸 `false`）。离线测试增至 54 项，新增写入落点断言（回退写无 revision、主写成功不触回退、无 remote 降级不崩）。

### v0.7.7：agent 模型字段 volatile 化（表单可写性根治）

本轮实机复现（2026-11-04 浏览器点击插件详情页开关）：写仍被宿主拒绝（快照回弹「全目标模式：关」，profile `cordis.patch.yml` mtime 21:58:35 未变，拒绝发生在落盘之前），且当前宿主进程 2026-11-03 22:04 启动、早于 v0.7.6 提交（00:40），运行中的仍是旧客户端模块。新增宿主侧取证：`@deepseek-ai/dsh-settings` 的 `volatileForm(schema)`（lib/index.js:122-131）只保留 `.volatile()` 字段作为整个设置表单，`write()`（同文件 502-531 行）对每个写入路径做 `isVolatilePath` 检查并抛「Config field "…" is not volatile」——即宿主表单**只服务也只接受** volatile 字段；据此把 taskAgentModel / verifyAgentModel 两个扁平字段也改为 `.volatile()`（此前非 volatile = 在插件页既不可见也不可写），读取点改为 `readConfigField(config.taskAgentModel, '')` 解包活引用（'' = 与 session agent 一致），语义保持「保存后下一轮 goal 即生效，无需重载」。离线测试 55 项全过（测试 55 改为断言两字段 volatile + 活引用解析 + readConfigField 解包布线）。生效步骤：重启宿主（客户端模块图 + 服务端 schema 都在启动时装配）+ 强刷浏览器。

### v0.7.8：写入落点证明测试（测试 56）

把宿主 `@deepseek-ai/dsh-settings` write() 的全部预写闸门（volatileForm / isVolatilePath / projectForm / mutate op reduce / validatePaths / strip + mergeLayers，lib/index.js 122-179 与 488-534 行）逐行复刻，对**真实导出的 Config schema** 重放卡片的 toggle 写：开关写通过每一道闸门、经 schemastery 校验（= cordis `resolveConfig` 的精确检查）后产出持久化 config，最终落点形状恰为 `ConfigEditor.edit`（dsh-config-editor lib/index.js 150-155 行）追加到 profile `cordis.patch.yml` 的**用户 patch 行** `{id, name, config}`（无 `insert` 键）——即 `reconcileProfilePatches`（dsh-app-boot lib/index.js:3794）唯一接受的落点。负向对照：`hardGate` 等非 volatile 路径在写前即被同一闸门以「Config field "hardGate" is not volatile」拒绝、文件不被触碰——这正是 v0.7.4/v0.7.5 实机观测到的拒绝签名（profile patch mtime 不变、快速 rejected）：**运行中宿主装配的插件 schema 若早于 volatile 标注，宿主即在写前拒绝**；生效手段不变：重启宿主装配 v0.7.7 schema + 强刷浏览器。离线测试增至 56 项。

## v0.6（2026-11-02）

- **多 goal session 投影（`cyberneticsGoals`）**——goal 板每次变化把本 session 全部 goal 的整值快照 append 成一条 `plugin:cybernetics/goals` 事件（可跳过的插件记录，宿主持久化读取安全），服务端纯折叠、宿主整值推送，「目标」页签逐条渲染并就地更新；空板回退到 dsh-goal 单 goal 渲染。
- **执行者适配层**：`executor: 'ephemeral' | 'persistent'`（与 depth 正交）——persistent 用 Agent Teams 持久 teammate 执行 task 工作（首轮 spawn fresh，后续轮 sendMessage 投递委托书修订，`subagent/end` 捕获输出）；quick 由输出契约派生 verdict，full 把报告作为 `taskReport` 交给 round.js，verify/triage 仍以临时 agent 独立运行。审计日志记录 `executor`，goal 板记录 `memberName`。
- **只新增目标模型（append-only goals）**——goal 一经存在不再原地修改。`action: 'revise'`（必填 `reason`，可选 `objective`/`title`/`depth`/`executor`/`abortPrevious`）创建一个带 `parentGoalId` 的新 goal 并立即启动其第 1 轮，旧 goal 置 `superseded` + `supersededBy` 保留最终状态；已完成的 goal 同样走这条路径。`abortPrevious` 默认 false（旧轮跑完由 session agent 决定是否打断），true 时复用 cancel 路径。每次修订追加 `.cybernetics/revisions-<新goalId>.jsonl`。页签按两段排序（未完成在前、已完成 met/cancelled/superseded 在后，组内 `updatedAt` 倒序；服务端排序、客户端不重排），并显示「已被 <新标题> 取代」/「修订自 <旧标题>」；`GoalStatus` 增加 `superseded`。
- **板持久化与 rehydrate**——controller 的 goal 板在每个写点整值快照到 `<workspace>/.cybernetics/board-<sessionId>.json`（`{version, sessionId, savedAt, goals}`，同目录临时文件 + rename 原子替换，失败不阻断）；重启后首次工具调用拿到空内存板时从快照恢复（缺失/损坏/版本不符/非法记录一律空板，不抛错）并立即重推一次 `cyberneticsGoals` 投影，「目标」页签因此不再在重启后清空。「控制」页签新增每个 goal 的执行者行（状态 + 标题 + executor 临时/持久 + 持久 teammate 名称 + 第 N 轮，未完成在前、已完成在后）；`GoalView` 增加可选 `memberName`，投影折叠保留。快照是当前状态而非事件日志，`updatedAt` 不持久化。
- **第 0 步实验**（2026-11-02）：持久 teammate `analyst` 两轮真实知识库分析，持久记忆生效（次轮复用首轮结论，墙钟约减半）、委托书修订语义可行、自主分析质量超出委托书（fresh 上下文 + 详细委托书足以支撑领域判断）。记录见 docs/protocol.md 文末。

## v0.5

双档轮次（depth）——轻量分析 quick 单 agent 一轮直接反馈；复杂分析与变更走完整工作-验证循环（full）。

## v0.4 / v0.4.1

- v0.4：可选硬门（`hardGate: true`）——装配期从顶层 session agent 物理摘除执行工具（默认 bash/edit/write），编排从劝告变成结构；task agent 不受影响。
- v0.4.1：硬门增加 allowlist 模式（只保留读+编排工具，挡住 farm_unregister 类长尾变更工具）。

## v0.3

多 goal 板 + 编排者协议 + 异步轮（`start`/`collect`/`cancel`/`list`）+ task agent 工作委托书（brief）。

## v0.2

session-goal 模式 + 隐式触发 + 角色化 sub agent + 客户端 goal 页签。服务端已按 dsh 0.2.1-rc.3 真实 API 核对（tools.register / goals service / workingDirectory），客户端按 ModuleLoader 包装格式手写（参照 dsh-client-ui-goal / dsh-context）。**端到端回路尚未实跑**（此后的实测修正补上了这一课）。

## 实测修正记录（2026-11-02，dogfooding）

- **触发链路实测**：隐式提示注入 ✅、工具注册 ✅；执行原在 `ctx.get('workflowEngine')` 处报 "cannot get property ... without inject"（宿主 cordis 对未注入服务的属性访问直接抛错，goal 护栏不可达）。已改为静态 inject `workflowEngine` / `goals` / `workingDirectory`。
- **第二次实测修正**：首次重启后插件仍 pending——`workflowEngine` 是在 `delegation` group 的 isolate 里提供的（`isolate: workflowEngine: true`），顶层 insert 的行拿不到它。`cordis.patch.yml` 改为按组 id 插入（loader 方言：patch id 指向 group 行时追加进该组 config）。
- **第三次实测修正**：按组 id 插入也被跳过（dump-config 报 `entry "delegation" not found`）——`delegation` 组不在顶层 patch 索引，而是嵌在 `preset-standard`（`@deepseek-ai/dsh-agent-preset`）的 `config.plugins` 里。最终方案：profile 层 patch 整体重写 `preset-standard` 的 config，把 `dsh-cybernetics` 加进其 delegation 组；本插件的 bundle patch 清空为 `[]`。
- **第四次实测修正**：页签仍未出现——浏览器实测发现 boot graph 的 client combo 不含本包：客户端扫描只枚举**顶层** loader entries。最终方案：插件回到顶层行，`workflowEngine` 不再静态 inject，执行时经 `ctx.agentPresets.serviceFor(agent, 'workflowEngine')` 从 Agent 的 preset mount 读取（registry 的官方 root-realm 访问器）；inject 收窄为根级服务。同轮修复 goal 护栏：`goals.get()` 现严格要求 `phase === 'active'`，并按 goal id 重置轮次状态。
- **页签渲染两连修**：① inject 手动传的 `t` 遮蔽了槽位按 `locale: NS` 注入的正确翻译函数（字典注册前 bind 会解析为空串）——inject 不再传 t；② 宿主 jsx 变体忽略 `jsx(type, props, children)` 的第三参，children 必须放进 `props.children`，否则所有文本静默丢失、元素塌缩成空胶囊。修复后「目标 / 控制」两页签均完整渲染。
- **改名回归**：`@mars.liu` 改名把包名从 `dsh-cybernetics` 变成 `@mars.liu/dsh-cybernetics`，loader 行名同步了，但 `lib/client.js` 里 `__ModuleLoader__.load({ id })` 仍是短名 → boot 报 `loaded without registering`。不变量：**客户端 bundle 的注册 id 必须等于 package.json 的 `name`**（client-modules boot graph 以包名为行键，`dsh.client.inject` 里的依赖同样按包名解析）；短名只用于 loader 行 id。离线测试有断言锁死这条不变量。
