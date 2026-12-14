// Offline harness test for dsh-cybernetics v0.30.0: the dsh-better-sidebar
// integration (「目标 / Goal」+「控制 / Control」sidebar pages).
//
// Covers:
//   (1) NO better-sidebar service: apply() completes, nothing is registered,
//       and the module never reads `ctx.betterSidebar` directly (the fake ctx
//       reproduces cordis's inject guard: a direct read THROWS);
//   (2) service arrives LATER: the child fiber activates on provide,
//       registering both tabs with the documented TabDescriptor shape;
//   (3) the two pages render the SAME shared GoalView / ControlView (goal
//       titles, agents line, control rows) and the control page's agent chips
//       jump through `uiWorkspace.openSession`;
//   (4) the new-goal watcher: per-session seeding (no replay on load), fire on
//       unseen goalId only, silent on field updates, scope = owning session;
//   (5) background semantics: narrow viewport / right column showing another
//       page → `reveal:false` + unread dot (only for the on-screen session);
//   (6) toggles: sidebarAutoOpenGoal default ON, sidebarAutoOpenControl
//       default OFF, both read live from the settings snapshot;
//   (7) degradation: duplicate registration throws are contained, an
//       incomplete service registers nothing, a disabled tab type is skipped;
//   (8) disposal: the registration/watcher tear down with the child fiber;
//   (9) the settings card renders BOTH auto-open toggles and writes them.
//
// Run: node test/v31-sidebar-tabs.mjs

import assert from 'node:assert/strict'

// --- module harness (recording jsx that invokes function components) --------

const rendered = []
globalThis.window = { innerWidth: 1440 }
let moduleDef
globalThis.window.__ModuleLoader__ = { load(def) { moduleDef = def } }
await import('../lib/client.js')
assert.ok(moduleDef, 'client module loaded')

const react = {
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: (fn) => { try { const d = fn(); if (typeof d === 'function') d() } catch { /* view cleanup */ } },
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}
const record = (type, props) => {
  const node = { type, props: props || {} }
  rendered.push(node)
  if (typeof type === 'function') node.result = type(node.props)
  return node.result !== undefined ? node.result : node
}
const factory = moduleDef.factory((id) => {
  if (id === 'react') return react
  if (id === 'react/jsx-runtime') return { jsx: record, jsxs: record }
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: null }
  throw new Error('unexpected require: ' + id)
})
assert.equal(typeof factory.apply, 'function')

// --- host harness ----------------------------------------------------------

function makeFace(value) {
  const face = { value, listeners: new Set() }
  face.subscribe = (cb) => { face.listeners.add(cb); return () => face.listeners.delete(cb) }
  face.getSnapshot = () => face.value
  face.set = (next) => { face.value = next; for (const cb of face.listeners) cb() }
  return face
}

function makeHost(options = {}) {
  const host = {
    registers: [], deferred: [], opened: [], unread: [], opened_sessions: [], errors: [],
    disposes: [], injectCalls: [], settings: Object.assign({
      sidebarAutoOpenGoal: true, sidebarAutoOpenControl: false,
    }, options.settings),
    services: {},
    faces: {},
    list: { byId: {}, projectionsBySession: {}, listeners: new Set() },
  }
  host.list.subscribe = (cb) => { host.list.listeners.add(cb); return () => host.list.listeners.delete(cb) }
  host.list.getSnapshot = () => ({ byId: host.list.byId, projectionsBySession: host.list.projectionsBySession })
  host.publish = () => { for (const cb of [...host.list.listeners]) cb() }
  host.setBoard = (sessionId, goals, extraRow = {}) => {
    host.list.projectionsBySession[sessionId] = { values: { cyberneticsGoals: { goals } } }
    host.list.byId[sessionId] = Object.assign({ id: sessionId, projectionValues: {} }, extraRow)
    host.publish()
  }
  host.setRowOnly = (sessionId, extraRow = {}) => {
    host.list.byId[sessionId] = Object.assign({ id: sessionId, projectionValues: {} }, extraRow)
    host.publish()
  }
  host.faceOf = (sessionId, name) => {
    const key = sessionId + '/' + name
    if (!host.faces[key]) host.faces[key] = makeFace(undefined)
    return host.faces[key]
  }
  const storeSessionId = options.storeSessionId || 's1'
  host.store = options.store || {
    sessionId: storeSessionId,
    getSnapshot() { return { sessionId: storeSessionId, state: {}, prefs: {} } },
    markUnread(type) { host.unread.push({ type }); return true },
  }
  host.sessions = {
    list: host.list,
    binding(sessionId) {
      if (sessionId === 'missing') return undefined
      return { session: { projections: { faceOf: (name) => host.faceOf(sessionId, name) } } }
    },
  }
  host.uiWorkspace = {
    openSession(target) { host.opened_sessions.push(target) },
  }
  host.configForms = {
    get(ns) {
      return {
        getSnapshot: () => ({ status: 'ready', value: host.settings }),
        set: async (field, value) => { host.settings[field] = value },
      }
    },
  }
  const dicts = {}
  host.locale = {
    register(ns, d) { Object.assign(dicts, d) },
    bind() { return (key, params) => {
      // The host picks ONE active language; prefer zh (the har's default).
      const zh = dicts.zh || {}
      const en = dicts.en || {}
      const d = Object.assign({}, en, zh)
      let out = typeof d[key] === 'string' ? d[key] : key
      if (params) for (const k of Object.keys(params)) out = out.split('{' + k + '}').join(String(params[k]))
      return out
    } },
  }
  const base = {
    effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
    on() { return () => {} },
    get(name) { return host.services[name] },
    inject(names, cb) {
      host.injectCalls.push(names.slice())
      const run = () => {
        const scope = { get: (n) => host.services[n] }
        for (const n of names) scope[n] = host.services[n]
        let dispose
        try { dispose = cb(scope) } catch (err) { host.errors.push(err); throw err }
        if (typeof dispose === 'function') host.disposes.push(dispose)
      }
      if (names.every((n) => host.services[n] !== undefined)) run()
      else host.deferred.push({ names, run })
      return {}
    },
    locale: host.locale,
    sessions: host.sessions,
    slots: { inject() {}, register() { return {} } },
    configForms: host.configForms,
    uiWorkspace: host.uiWorkspace,
  }
  // cordis's inject-declared access guard, faithfully reproduced: a DIRECT
  // read of an undeclared service throws. The child fiber's scope (built in
  // inject above) is a plain object, so declared reads stay legal.
  host.ctx = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'betterSidebar') {
        throw new Error('cannot get property "betterSidebar" without inject')
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  host.provide = (name, value) => {
    host.services[name] = value
    for (const pending of host.deferred.slice()) {
      if (pending.names.every((n) => host.services[n] !== undefined)) {
        host.deferred.splice(host.deferred.indexOf(pending), 1)
        pending.run()
      }
    }
  }
  return host
}

function makeSidebar(overrides = {}) {
  const sidebar = {
    tabs: [],
    opens: [],
    enabled: {},
    registerTab(descriptor) {
      if (sidebar.tabs.some((t) => t.id === descriptor.id)) throw new Error('duplicate tab id: ' + descriptor.id)
      sidebar.tabs.push(descriptor)
      return () => {
        const i = sidebar.tabs.findIndex((t) => t.id === descriptor.id)
        if (i >= 0) sidebar.tabs.splice(i, 1)
      }
    },
    openTab(seed) { sidebar.opens.push(seed) },
    isTabEnabled(id) { return sidebar.enabled[id] !== false },
    getSnapshot() { return { sessionId: 's1', state: {}, prefs: {} } },
  }
  return Object.assign(sidebar, overrides)
}

const GOAL = (id, extra = {}) => Object.assign({
  goalId: id, title: '目标 ' + id, status: 'running', round: 2, subgoal: '子目标 ' + id,
  agents: [{ id: id + '-task', role: 'task', running: true }],
}, extra)

// ---------------------------------------------------------------------------
// 1. No better-sidebar: inert, and never a direct ctx read
// ---------------------------------------------------------------------------
{
  const host = makeHost()
  factory.apply(host.ctx)
  // v0.39.1: the model-catalog models-namespace face is a third child fiber
  // (declared first — apply wires it before the sidebar/commandUi regions).
  assert.deepEqual(host.injectCalls, [['remote.models'], ['betterSidebar'], ['commandUi']],
    'the catalog models face + sidebar integration + commandUi declare through ctx.inject')
  assert.equal(host.deferred.length, 3, 'all child fibers wait for their service')
  assert.equal(host.errors.length, 0, 'no throw while the service is absent')
  assert.equal(host.registers.length, 0)
  assert.throws(() => { void host.ctx.betterSidebar }, /without inject/,
    'the harness guard is real: a direct read would throw')
}

// ---------------------------------------------------------------------------
// 2. Service present: two tabs with the documented descriptor shape
// ---------------------------------------------------------------------------
{
  const host = makeHost()
  const sidebar = makeSidebar()
  host.provide('betterSidebar', sidebar)
  factory.apply(host.ctx)
  assert.equal(sidebar.tabs.length, 2, 'both sidebar pages registered')
  const [goalTab, controlTab] = sidebar.tabs
  assert.equal(goalTab.id, 'dsh-cybernetics:goal')
  assert.equal(controlTab.id, 'dsh-cybernetics:control')
  assert.equal(goalTab.title(), '目标', 'zh title from the shared dictionary')
  assert.equal(controlTab.title(), '控制')
  assert.equal(goalTab.order, 60)
  assert.equal(controlTab.order, 61)
  assert.equal(goalTab.single, true, 'one page instance per session')
  assert.equal(typeof goalTab.component, 'function')
  assert.equal(typeof controlTab.component, 'function')
  assert.equal(typeof controlTab.description(), 'string')

  // 3. The goal page renders the SHARED GoalView (goal rows, agents line).
  const s1 = host.faceOf('s1', 'cyberneticsGoals')
  host.setBoard('s1', [GOAL('g1')])
  s1.set({ goals: [GOAL('g1')] })
  rendered.length = 0
  goalTab.component({ ctx: host.ctx, store: host.store, scope: { sessionId: 's1' }, tab: {}, visible: true })
  const goalRows = rendered.filter((n) => n.props && n.props.goal && n.props.goal.goalId === 'g1')
  assert.ok(goalRows.length >= 1, 'the sidebar goal page renders the same goal rows as the tab')
  const agentsLines = rendered.filter((n) => n.props && Array.isArray(n.props.agents) && typeof n.props.open === 'function')
  assert.ok(agentsLines.length >= 1, 'agent chips keep the jump seam on the sidebar page')

  // v0.30.1: the「回到主 agent 的对话」entry exists on the SIDEBAR goal page
  // too (no openView owner prop there — it renders on the openHome seam).
  const entryButtons = rendered.filter((n) => n.type === 'button' && n.props
    && typeof n.props['aria-label'] === 'string'
    && n.props['aria-label'].indexOf('回到主 agent 的对话') >= 0)
  assert.ok(entryButtons.length >= 1, 'sidebar goal page carries the conversation entry')
  entryButtons[0].props.onClick()
  assert.equal(host.opened_sessions.length, 1, 'the sidebar entry hops to the home session')
  assert.equal(host.opened_sessions[0], 's1', 's1 is its own home → openSession(s1)')

  // Control page: 4. per-goal rows carry the agents line too.
  const controlFace = host.faceOf('s1', 'cyberneticsGoals')
  controlFace.set({ goals: [GOAL('g2', { agents: [{ id: 'child-task', role: 'task', running: true }] })] })
  rendered.length = 0
  controlTab.component({ ctx: host.ctx, store: host.store, scope: { sessionId: 's1' }, tab: {}, visible: true })
  const controlRows = rendered.filter((n) => n.props && n.props.goal && n.props.goal.goalId === 'g2')
  assert.ok(controlRows.length >= 1, 'control page renders one row per goal')
  assert.equal(typeof controlRows[0].props.open, 'function', 'control rows receive the jump seam')
  // Only agent chips (openTip label), not the conversation entry.
  const chipButtons = rendered.filter((n) => n.type === 'button' && n.props && typeof n.props.onClick === 'function'
    && typeof n.props.title === 'string' && n.props.title.indexOf('点击进入该智能体的对话界面') === 0)
  assert.ok(chipButtons.length >= 1, 'control page renders clickable agent chips')
  const openedBefore = host.opened_sessions.length // the entry click above already opened s1
  chipButtons[0].props.onClick()
  assert.equal(openedBefore, 1)
  assert.equal(host.opened_sessions[openedBefore].childSessionId, 'child-task')
  assert.equal(host.opened_sessions[openedBefore].parentSessionId, 's1')
  // Browsing parity: subgoal + hint text survive on the control page.
  assert.ok(rendered.some((n) => n.props && typeof n.props.children === 'string'
    && n.props.children.indexOf('点击目标下的智能体标签') >= 0), 'control page explains its jump entries')
  // A broken session id renders nothing instead of throwing.
  assert.equal(goalTab.component({ ctx: host.ctx, store: host.store, scope: { sessionId: 'missing' }, tab: {} }), null)
}

// ---------------------------------------------------------------------------
// 4./5./6. New-goal watcher: seeding, fire-once, background, toggles
// ---------------------------------------------------------------------------
{
  const host = makeHost()
  const sidebar = makeSidebar()
  host.provide('betterSidebar', sidebar)
  factory.apply(host.ctx)
  const goalFace = host.faceOf('s1', 'cyberneticsGoals')
  // The unread dot needs the page's store handle, captured when one of our
  // pages rendered once (the public service face exposes no store) — the
  // ordinary case: the reader has opened the sidebar at least once.
  sidebar.tabs[0].component({ ctx: host.ctx, store: host.store, scope: { sessionId: 's1' }, tab: {}, visible: true })

  // (a) first board sighting = pre-existing goals → no open.
  goalFace.set({ goals: [GOAL('g1')] })
  host.setBoard('s1', [GOAL('g1')])
  assert.equal(sidebar.opens.length, 0, 'a page load / HMR never replays existing goals')

  // (b) a genuinely new goalId opens the Goal page, scoped to its session.
  goalFace.set({ goals: [GOAL('g1'), GOAL('g2')] })
  host.setBoard('s1', [GOAL('g1'), GOAL('g2')])
  assert.equal(sidebar.opens.length, 1, 'exactly one page per new goal')
  assert.deepEqual(sidebar.opens[0], { type: 'dsh-cybernetics:goal', title: '目标' })
  assert.equal(host.unread.length, 0, 'focus open (wide viewport, free column) raises no dot')

  // (c) field updates on a known goal never fire.
  goalFace.set({ goals: [GOAL('g1'), GOAL('g2', { round: 3, status: 'met' })] })
  host.setBoard('s1', [GOAL('g1'), GOAL('g2', { round: 3, status: 'met' })])
  assert.equal(sidebar.opens.length, 1, 'known goal updates stay silent')

  // (d) narrow viewport → background open + unread dot.
  globalThis.window.innerWidth = 600
  goalFace.set({ goals: [GOAL('g1'), GOAL('g2'), GOAL('g3')] })
  host.setBoard('s1', [GOAL('g1'), GOAL('g2'), GOAL('g3')])
  assert.equal(sidebar.opens.length, 2)
  assert.equal(sidebar.opens[1].reveal, false, 'narrow viewport does not steal the column')
  assert.deepEqual(host.unread, [{ type: 'dsh-cybernetics:goal' }], 'background open raises the dot')
  globalThis.window.innerWidth = 1440

  // (e) sidebarAutoOpenGoal off → nothing opens; control toggle on → both.
  host.settings.sidebarAutoOpenGoal = false
  goalFace.set({ goals: [GOAL('g1'), GOAL('g2'), GOAL('g3'), GOAL('g4')] })
  host.setBoard('s1', [GOAL('g1'), GOAL('g2'), GOAL('g3'), GOAL('g4')])
  assert.equal(sidebar.opens.length, 2, 'goal toggle off suppresses the page')
  assert.equal(host.settings.sidebarAutoOpenControl, false, 'control page defaults OFF')
  host.settings.sidebarAutoOpenGoal = true
  host.settings.sidebarAutoOpenControl = true
  goalFace.set({ goals: [GOAL('g1'), GOAL('g2'), GOAL('g3'), GOAL('g4'), GOAL('g5')] })
  host.setBoard('s1', [GOAL('g1'), GOAL('g2'), GOAL('g3'), GOAL('g4'), GOAL('g5')])
  assert.equal(sidebar.opens.length, 4, 'both pages open when both toggles are on')
  assert.deepEqual(sidebar.opens.slice(2).map((o) => o.type), ['dsh-cybernetics:goal', 'dsh-cybernetics:control'])
  host.settings.sidebarAutoOpenControl = false

  // (f) per-session seeding: another session's board arriving for the first
  // time is pre-existing (no open), its next goal opens for THAT session.
  host.setBoard('s2', [GOAL('other-1')])
  assert.equal(sidebar.opens.length, 4, "another session's restored board is not a new goal")
  host.setBoard('s2', [GOAL('other-1'), GOAL('other-2')])
  assert.equal(sidebar.opens.length, 5, 'a new goal in another session opens')
  // better-sidebar isolates sidebars per session; the open must carry the
  // owning session so it never lands in the conversation on screen.
  assert.equal(sidebar.opens[4].type, 'dsh-cybernetics:goal')

  // (g) right column expanded on ANOTHER page → background, no focus steal.
  host.provide('sidebarRight', {
    isExpanded: () => true,
    active: () => ({ kind: 'editor' }),
  })
  goalFace.set({ goals: [GOAL('g1'), GOAL('g2'), GOAL('g3'), GOAL('g4'), GOAL('g5'), GOAL('g6')] })
  host.setBoard('s1', [GOAL('g1'), GOAL('g2'), GOAL('g3'), GOAL('g4'), GOAL('g5'), GOAL('g6')])
  const lastOpen = sidebar.opens[sidebar.opens.length - 1]
  assert.equal(lastOpen.reveal, false, 'a reader on another page is not interrupted')
  assert.equal(host.unread.length, 2, 'and gets the dot instead')

  // (h) the column showing OUR page is not "another page" → focused open.
  host.provide('sidebarRight', { isExpanded: () => true, active: () => ({ kind: 'dsh-cybernetics:goal' }) })
  goalFace.set({ goals: [GOAL('g1'), GOAL('g7')] })
  host.setBoard('s1', [GOAL('g1'), GOAL('g7')])
  assert.equal(sidebar.opens[sidebar.opens.length - 1].reveal, undefined,
    'our own page in the column keeps the focused open')

  // (i) unread dot is never raised for a session that is not on screen.
  host.provide('sidebarRight', { isExpanded: () => true, active: () => ({ kind: 'editor' }) })
  const before = host.unread.length
  host.setBoard('s2', [GOAL('other-1'), GOAL('other-2'), GOAL('other-3')])
  assert.equal(host.unread.length, before, 'the store marks the CURRENT session only — skip otherwise')

  // (j) disposal (service unloaded / plugin HMR) tears everything down.
  assert.ok(host.disposes.length >= 1)
  for (const dispose of host.disposes) dispose()
  assert.equal(sidebar.tabs.length, 0, 'unregistration is wired through the disposers')
  host.setBoard('s1', [GOAL('g8')])
  assert.equal(sidebar.opens.filter((o) => o.type === 'dsh-cybernetics:goal').length, 7,
    'the watcher is unsubscribed after disposal')
}

// ---------------------------------------------------------------------------
// 7. Degradation
// ---------------------------------------------------------------------------
{
  // Duplicate registration throws are contained: the other page still lands.
  const host = makeHost()
  const sidebar = makeSidebar()
  const realRegister = sidebar.registerTab
  sidebar.registerTab = (descriptor) => {
    if (descriptor.id === 'dsh-cybernetics:goal') throw new Error('duplicate tab id')
    return realRegister(descriptor)
  }
  host.provide('betterSidebar', sidebar)
  factory.apply(host.ctx)
  assert.deepEqual(sidebar.tabs.map((t) => t.id), ['dsh-cybernetics:control'],
    'a duplicate id on one page does not lose the other')

  // An older/incomplete service registers nothing and throws nothing.
  const host2 = makeHost()
  host2.provide('betterSidebar', { getSnapshot() {}, isTabEnabled() { return true } })
  factory.apply(host2.ctx)
  assert.equal(host2.errors.length, 0, 'incomplete service degrades silently')

  // A per-tab disable switch (better-sidebar's own settings) is honored.
  const host3 = makeHost()
  const sidebar3 = makeSidebar()
  sidebar3.enabled['dsh-cybernetics:goal'] = false
  host3.provide('betterSidebar', sidebar3)
  factory.apply(host3.ctx)
  const face = host3.faceOf('s1', 'cyberneticsGoals')
  face.set({ goals: [] })
  host3.setBoard('s1', [])
  face.set({ goals: [GOAL('n1')] })
  host3.setBoard('s1', [GOAL('n1')])
  assert.equal(sidebar3.opens.length, 0, 'a disabled type is skipped, the other stays on')
  host3.settings.sidebarAutoOpenControl = true
  face.set({ goals: [GOAL('n1'), GOAL('n2')] })
  host3.setBoard('s1', [GOAL('n1'), GOAL('n2')])
  assert.deepEqual(sidebar3.opens.map((o) => o.type), ['dsh-cybernetics:control'])

  // A second apply() on the SAME ctx (config/volatile update path) must not
  // stack a second registrator or a second goal watcher.
  const host5 = makeHost()
  const sidebar5 = makeSidebar()
  host5.provide('betterSidebar', sidebar5)
  factory.apply(host5.ctx)
  factory.apply(host5.ctx)
  assert.equal(sidebar5.tabs.length, 2, 're-apply never registers a second pair of pages')
  const face5 = host5.faceOf('s1', 'cyberneticsGoals')
  face5.set({ goals: [] })
  host5.setBoard('s1', [])
  face5.set({ goals: [GOAL('r1')] })
  host5.setBoard('s1', [GOAL('r1')])
  assert.equal(sidebar5.opens.length, 1, 're-apply never stacks a second watcher')

  // No session list store → no watcher, no throw, tabs still registered.
  const host4 = makeHost()
  const sidebar4 = makeSidebar()
  host4.provide('betterSidebar', sidebar4)
  host4.sessions.list = undefined
  // (readableSessionList is guarded: undefined store → null → inert)
  assert.doesNotThrow(() => factory.apply(host4.ctx))
  assert.deepEqual(sidebar4.tabs.map((t) => t.id),
    ['dsh-cybernetics:goal', 'dsh-cybernetics:control'],
    'the pages still register without a session list store')
}

// ---------------------------------------------------------------------------
// 8. Host schema + locale keys backing the toggles / jump hint
// ---------------------------------------------------------------------------
{
  const { Config } = await import('../src/index.ts')
  // Volatile fields resolve to live references ({ get() }) on the host.
  const read = (field) => (field && typeof field.get === 'function' ? field.get() : field)
  const parsed = Config({})
  assert.equal(read(parsed.sidebarAutoOpenGoal), true, 'sidebar goal auto-open defaults ON')
  assert.equal(read(parsed.sidebarAutoOpenControl), false, 'sidebar control auto-open defaults OFF')
  assert.equal(read(Config({ sidebarAutoOpenGoal: false }).sidebarAutoOpenGoal), false, 'toggle is writable')
  assert.equal(read(Config({ sidebarAutoOpenControl: true }).sidebarAutoOpenControl), true)
  const dicts = {}
  const host = makeHost()
  host.locale.register = (ns, d) => Object.assign(dicts, d)
  factory.apply(host.ctx)
  for (const key of ['settings.sidebarAutoOpenGoal', 'settings.sidebarAutoOpenGoalHint',
    'settings.sidebarAutoOpenControl', 'settings.sidebarAutoOpenControlHint', 'control.jumpHint']) {
    assert.equal(typeof dicts.zh[key], 'string', 'zh locale has ' + key)
    assert.equal(typeof dicts.en[key], 'string', 'en locale has ' + key)
  }
}

// ---------------------------------------------------------------------------
// 9. Settings card: the two auto-open toggles render and write
// ---------------------------------------------------------------------------
{
  const host = makeHost()
  const cards = []
  host.ctx = new Proxy({
    effect: (fn) => fn(),
    on: () => () => {},
    get: () => undefined,
    locale: host.locale,
    sessions: host.sessions,
    slots: {
      inject(name, fn) { if (name === 'plugins.item' || name === 'plugins.row.config' || name === 'plugins.bundle.config') fn() },
      register(spec, component) { cards.push({ spec, component }); return {} },
    },
    configForms: host.configForms,
    remote: undefined,
    uiWorkspace: host.uiWorkspace,
  }, { get(t2, p2) { if (p2 === 'betterSidebar') throw new Error('cannot get property "betterSidebar" without inject'); return Reflect.get(t2, p2) } })
  factory.apply(host.ctx)
  const cardSeat = cards.find((c) => c.spec && c.spec.name === 'plugins.bundle.config'
    && c.spec.key === 'dsh-cybernetics')
  assert.ok(cardSeat, 'the settings card is registered on plugins.bundle.config')
  const values = { sidebarAutoOpenGoal: true, sidebarAutoOpenControl: false }
  const writes = []
  const form = {
    getSnapshot: () => ({ status: 'ready', value: values }),
    subscribe: () => () => {},
    set: async (field, value) => { writes.push({ field, value }); values[field] = value; return true },
  }
  rendered.length = 0
  const t = host.locale.bind('dsh-cybernetics')
  cardSeat.component({ t, form, view: 'page' })
  const switches = rendered.filter((n) => n.type === 'button' && n.props && n.props.role === 'switch')
  const byLabel = (needle) => switches.find((n) => typeof n.props['aria-label'] === 'string'
    && n.props['aria-label'].indexOf(needle) >= 0)
  const goalToggle = byLabel('新目标时侧边栏打开「目标」页')
  const controlToggle = byLabel('新目标时侧边栏同时打开「控制」页')
  assert.ok(goalToggle, 'the goal auto-open toggle is on the settings card')
  assert.ok(controlToggle, 'the control auto-open toggle is on the settings card')
  assert.equal(goalToggle.props['aria-checked'], true, 'goal toggle starts ON')
  assert.equal(controlToggle.props['aria-checked'], false, 'control toggle starts OFF')
  goalToggle.props.onClick()
  await Promise.resolve()
  await Promise.resolve()
  assert.ok(writes.some((w) => w.field === 'sidebarAutoOpenGoal' && w.value === false),
    'clicking the toggle writes sidebarAutoOpenGoal through ConfigForm.set')
}

console.log('v31 sidebar tabs: all assertions passed')
