// v0.30.2 offline tests: the model catalog refreshes without a host restart.
//
// Defect (user report, screenshot): after adding glm-5.4 to the zai-coding-cn
// provider on the host Models settings page, the cybernetics settings card's
// model dropdown still listed the OLD directory (… glm-5.3-highspeed, kimi/k3)
// until DSH was restarted and the browser hard-refreshed.
//
// Root cause (host code read, see docs/CHANGELOG.md v0.30.2): the host RPC
// `session/modelCatalog` is uncached (buildModelCatalog re-enumerates
// ctx.llm.listProviders()/listModels() per call) — the staleness was entirely
// in THIS plugin's client store: it loaded ONCE at client-plugin activation
// and re-fetched only on `llm/adapters-updated`, an event a plain model-list
// edit never produces (pi-ai re-registers only on displayName/retryPolicy
// changes; the Models page write fires `settings/document-updated`).
//
// Fix (pinned here):
//   store   refresh() over the remembered session face; a re-fetch keeps the
//           held directory usable through loading AND failure (status stays
//           'ready', `refreshing`/`error` carry the outcome); triggers during
//           an in-flight fetch coalesce into one trailing fetch; refresh()
//           accepts a maxAgeMs throttle;
//   wiring  re-fetch on every card mount (each visit to the settings page),
//           on model-field focus (throttled), on the host events that can
//           change the directory (the official picker's set) and on
//           connection/reset;
//   card    a light status line under the Task group (loading / stale /
//           unavailable) — the configured model values are never touched,
//           the datalist and the effort levels follow the refreshed directory.
// No DSH runtime: lib/client.js is loaded verbatim like the ModuleLoader does,
// with a stubbed react that DOES run useEffect after each render (same harness
// family as test/v15-effort-reasoning.mjs) so the mount refresh is exercised
// behaviorally, not just pinned as source text.
// Run: node test/v302-model-catalog-refresh.mjs

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const provider = (models) => ({
  ok: true,
  value: {
    groups: [
      { id: 'zai-coding-cn', name: 'GLM (智谱)', models },
      { id: 'kimi', name: 'Kimi Code', models: [{ id: 'k3', name: 'Kimi K3' }] },
    ],
    failures: [],
  },
})
// The directory BEFORE the user adds glm-5.4 (the screenshot's list).
const GLM_53 = [
  { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', reasoning: { efforts: [{ id: 'low', name: '低' }], defaultEffort: 'low' } },
  { id: 'glm-5.3-highspeed', name: 'GLM-5.3 Highspeed' },
]
const CATALOG_BEFORE = provider(GLM_53)
// After the user adds glm-5.4 on the Models settings page — no restart.
const GLM_54 = { id: 'glm-5.4', name: 'GLM-5.4', reasoning: { efforts: [{ id: 'high', name: '高' }], defaultEffort: 'high' } }
const CATALOG_AFTER = provider([...GLM_53, GLM_54])

const settle = () => new Promise((resolve) => setImmediate(resolve))
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

const baseConfig = (extra) => ({
  status: 'ready', writable: true,
  value: { allGoalsMode: false, taskAgentModel: '', verifyAgentModel: '', triageAgentModel: '', roundsPerSubgoal: 3, maxConcurrentRounds: 0, ...extra },
})
const formOf = (snap) => ({
  getSnapshot: () => snap,
  subscribe: () => () => {},
  set: async () => true,
  unset: async () => true,
  mutate: async () => true,
})

// v0.39.1: the catalog RPC moved namespaces with the api-settings-controller
// split. Harness options pin both faces:
//   noSessionFace  true = current host shape — the session namespace exists
//                  but carries NO modelCatalog method (the v0.8.3 wiring's
//                  blind spot that produced the「只能输入文本」regression);
//   models         the remote.models namespace object ({ catalog }); absent =
//                  pre-split host where the namespace does not exist at all
//                  and the child fiber must park harmlessly.
async function loadHarness({ payload, noSessionFace = false, models } = {}) {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let loaded
  globalThis.window = { __ModuleLoader__: { load: (m) => { loaded = m } } }
  new Function('window', client)(globalThis.window)
  const jsx = {
    jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
    jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
  }
  const slotsMem = []
  let slotIndex = 0
  let effects = []
  const react = {
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    useState: (initial) => {
      const i = slotIndex++
      if (slotsMem[i] === undefined) {
        slotsMem[i] = { value: initial, set: (nv) => { slotsMem[i].value = typeof nv === 'function' ? nv(slotsMem[i].value) : nv } }
      }
      return [slotsMem[i].value, slotsMem[i].set]
    },
    // Effects are collected per render and flushed by render() — the commit
    // phase, as far as this harness is concerned.
    useEffect: (fn) => { effects.push(fn) },
  }
  const mod = loaded.factory((req) => (req === 'react' ? react : jsx))
  const registered = []
  const dicts = {}
  const remoteListeners = new Map()
  const ctxListeners = new Map()
  const on = (map) => (event, cb) => {
    if (!map.has(event)) map.set(event, [])
    map.get(event).push(cb)
    return () => {}
  }
  let calls = 0
  let modelCalls = 0
  let current = payload ?? CATALOG_BEFORE
  let failure = null
  let gate = null
  const catalogImpl = async () => {
    if (gate) await gate.promise
    if (failure) throw failure
    return current
  }
  const session = noSessionFace
    ? {}
    : {
      modelCatalog: async () => {
        calls += 1
        return catalogImpl()
      },
    }
  // v0.39.1: the models face counts its own fetches — the faces must never
  // be confused for each other.
  const modelsNs = models === undefined ? undefined : {
    catalog: async () => {
      modelCalls += 1
      return catalogImpl()
    },
  }
  // Deterministic clock for the focus-refresh throttle.
  const clock = { now: 1_700_000_000_000 }
  const realNow = Date.now
  Date.now = () => clock.now
  const remote = { $on: on(remoteListeners), session }
  if (modelsNs !== undefined) remote.models = modelsNs
  const ctxMock = {
    effect: (fn) => fn(),
    on: on(ctxListeners),
    locale: {
      register: (_ns, dictionaries) => { Object.assign(dicts, dictionaries) },
      bind: () => (key, params) => {
        let text = dicts.zh?.[key] ?? key
        if (params) for (const name of Object.keys(params)) text = text.replaceAll('{' + name + '}', String(params[name]))
        return text
      },
    },
    slots: { inject: (_n, cb) => cb(), register: (spec, view) => { registered.push({ spec, view }) } },
    sessions: {},
    remote,
    configForms: { get: () => undefined, whileServed: (_ns, register) => { register(new Set()); return () => {} } },
    // v0.39.1: the cordis child-fiber seam. Fidelity to real cordis: a fiber
    // whose declared service has no implementation stays INACTIVE (its apply
    // never runs); when it does run, the scope inherits the parent context —
    // passing the same mock object reproduces both.
    inject: (deps, fn) => {
      const missing = (deps ?? []).filter((dep) => {
        if (dep === 'remote.models') return modelsNs === undefined
        return true // unknown declarations in this mock = missing
      })
      if (missing.length > 0) return undefined
      return fn(ctxMock)
    },
  }
  mod.apply(ctxMock)
  await settle()
  const seat = registered.find((e) => e.spec.name === 'plugins.item')
  assert.ok(seat, 'plugins.item seat registered')
  const catalogStore = seat.spec.inject().catalog
  assert.ok(catalogStore && typeof catalogStore.getSnapshot === 'function', 'seat inject exposes the shared catalog store')
  const t = (key, params) => {
    let text = dicts.zh?.[key] ?? key
    if (params) for (const name of Object.keys(params)) text = text.replaceAll('{' + name + '}', String(params[name]))
    return text
  }
  const walk = (node, fn) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const n of node) walk(n, fn); return }
    fn(node)
    if (node.props && node.props.children !== undefined) walk(node.props.children, fn)
  }
  const flatten = (node, out = []) => {
    if (node === null || node === undefined || typeof node === 'boolean') return out
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
    if (Array.isArray(node)) { for (const n of node) flatten(n, out); return out }
    if (node.props && node.props.children !== undefined) flatten(node.props.children, out)
    return out
  }
  // One card render = SettingsCard(props) + flushed commit effects. Every
  // render is a fresh mount (the harness has no reconciliation), i.e. exactly
  // the "user enters the settings page" event — so each render fires the
  // mount refresh; callers `await settle()` before asserting on fetch counts.
  const render = (face) => {
    slotIndex = 0
    effects = []
    const tree = seat.view({ view: 'page', t, catalog: catalogStore, ...face })
    const pending = effects
    effects = []
    for (const fn of pending) fn()
    return tree
  }
  const findIn = (tree, pred) => { let hit; walk(tree, (n) => { if (hit === undefined && pred(n)) hit = n }); return hit }
  const text = (tree) => flatten(tree).join('\n')
  const input = (tree, labelKey) => findIn(tree, (n) => n.type === 'input' && n.props && n.props['aria-label'] === t(labelKey))
  const select = (tree, labelKey) => findIn(tree, (n) => n.type === 'select' && n.props && n.props['aria-label'] === t(labelKey))
  const datalist = (tree, id) => findIn(tree, (n) => n.type === 'datalist' && n.props && n.props.id === id)
  const fire = async (event) => {
    for (const cb of remoteListeners.get(event) ?? []) cb()
    await settle()
  }
  return {
    dicts, t, render, text, input, select, datalist, catalogStore, seat,
    calls: () => calls,
    modelCalls: () => modelCalls,
    setPayload: (next) => { current = next },
    setFailure: (error) => { failure = error },
    setGate: (next) => { gate = next },
    advance: (ms) => { clock.now += ms },
    fire,
    fireCtx: async (event) => { for (const cb of ctxListeners.get(event) ?? []) cb(); await settle() },
    remoteListeners, ctxListeners,
    restore: () => { Date.now = realNow },
  }
}

// ---------------------------------------------------------------------------
// store level
// ---------------------------------------------------------------------------

// (1) apply-time load still happens exactly once (pre-existing behavior kept)
//     and the snapshot carries the v0.30.2 lifecycle fields.
{
  const h = await loadHarness()
  assert.equal(h.calls(), 1, 'exactly one modelCatalog fetch at activation')
  const snap = h.catalogStore.getSnapshot()
  assert.equal(snap.status, 'ready', 'catalog ready after activation load')
  assert.equal(snap.refreshing, false, 'no refresh in flight')
  assert.equal(snap.error, undefined, 'no error')
  assert.equal(snap.options.length, 3, 'before-catalog: 2 GLM + 1 Kimi')
  assert.ok(!snap.options.some((o) => o.value === 'zai-coding-cn/glm-5.4'), 'glm-5.4 absent before the host change')
  h.restore()
  console.log('✓ v302 (1) activation-time load unchanged (one fetch, ready, lifecycle fields)')
}

// (2) refresh() re-fetches over the remembered session — the added model
//     appears without a host restart; display format unchanged.
{
  const h = await loadHarness()
  h.setPayload(CATALOG_AFTER)
  await h.catalogStore.refresh()
  const snap = h.catalogStore.getSnapshot()
  assert.equal(h.calls(), 2, 'refresh() issues a second fetch')
  assert.equal(snap.status, 'ready', 'refresh lands a ready snapshot')
  const glm54 = snap.options.find((o) => o.value === 'zai-coding-cn/glm-5.4')
  assert.ok(glm54, 'glm-5.4 visible after refresh')
  assert.equal(glm54.label, 'GLM (智谱) · zai-coding-cn/glm-5.4', 'display format unchanged (供应商显示名 · provider/model)')
  assert.deepEqual(glm54.reasoning, GLM_54.reasoning, 'reasoning metadata carried through for the effort select')
  assert.ok(snap.options.some((o) => o.value === 'kimi/k3'), 'existing options survive the refresh')
  assert.equal(snap.refreshing, false)
  assert.equal(snap.error, undefined)
  h.restore()
  console.log('✓ v302 (2) refresh() re-fetches; newly added model appears with the same display format')
}

// (3) failed refresh keeps the LAST KNOWN directory usable — status stays
//     'ready' (dropdown, effort levels and availability verdicts keep
//     working), `error` carries the reason; the next good refresh clears it.
{
  const h = await loadHarness()
  const before = h.catalogStore.getSnapshot().options
  h.setFailure(new Error('catalog endpoint down'))
  await h.catalogStore.refresh()
  const snap = h.catalogStore.getSnapshot()
  assert.equal(snap.status, 'ready', 'a failed RE-fetch does not demote a held directory')
  assert.equal(snap.refreshing, false)
  assert.equal(snap.error, 'catalog endpoint down', 'failure reason surfaced')
  assert.equal(snap.options, before, 'options are the very same array (never blanked)')
  h.setFailure(null)
  h.setPayload(CATALOG_AFTER)
  await h.catalogStore.refresh()
  const ok = h.catalogStore.getSnapshot()
  assert.equal(ok.error, undefined, 'a good refresh clears the error')
  assert.ok(ok.options.some((o) => o.value === 'zai-coding-cn/glm-5.4'))
  h.restore()
  console.log('✓ v302 (3) failed refresh degrades to the last known directory; recovers on the next good fetch')
}

// (4) first-load failure is the one case that yields status 'error' with no
//     options (nothing was ever known) — and a later refresh recovers.
{
  const h = await loadHarness({ payload: { ok: false, error: { code: 'session/provider-models-unavailable', message: 'no providers' } } })
  let snap = h.catalogStore.getSnapshot()
  assert.equal(snap.status, 'error', 'first-load failure → error')
  assert.deepEqual(snap.options, [], 'no directory known')
  assert.equal(snap.error, 'session/provider-models-unavailable: no providers', 'host refusal surfaced in the error field')
  h.setPayload(CATALOG_AFTER)
  await h.catalogStore.refresh()
  snap = h.catalogStore.getSnapshot()
  assert.equal(snap.status, 'ready', 'refresh recovers from a failed first load')
  assert.ok(snap.options.some((o) => o.value === 'zai-coding-cn/glm-5.4'))
  h.restore()
  console.log('✓ v302 (4) first-load failure → error with empty options; refresh recovers')
}

// (5) invalidation wiring: the official picker's full event set is
//     subscribed (the user's actual path is settings/document-updated) plus
//     connection/reset on the client ctx; each trigger re-fetches.
{
  const h = await loadHarness()
  for (const event of ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated', 'credentials/record-updated', 'credentials/reference-updated']) {
    assert.ok((h.remoteListeners.get(event) ?? []).length >= 1, `remote listener registered: ${event}`)
  }
  assert.ok((h.ctxListeners.get('connection/reset') ?? []).length >= 1, 'connection/reset listener registered')
  h.setPayload(CATALOG_AFTER)
  await h.fire('settings/document-updated')
  assert.equal(h.calls(), 2, 'settings/document-updated (the Models settings write path) re-fetches')
  assert.ok(h.catalogStore.getSnapshot().options.some((o) => o.value === 'zai-coding-cn/glm-5.4'), 'new model visible after the event')
  await h.fire('llm/models-updated')
  assert.equal(h.calls(), 3, 'llm/models-updated re-fetches')
  await h.fireCtx('connection/reset')
  assert.equal(h.calls(), 4, 'connection/reset re-fetches')
  h.restore()
  console.log('✓ v302 (5) adapters/models/settings/credential events + connection/reset all re-fetch')
}

// (6) a trigger that lands while a fetch is in flight is coalesced into ONE
//     trailing fetch (never dropped — the in-flight request may predate the
//     host change).
{
  const h = await loadHarness()
  const gate = deferred()
  h.setGate(gate)
  const first = h.catalogStore.refresh()      // in flight, calls=2
  h.fire('settings/document-updated')         // lands during the in-flight fetch
  h.fire('llm/adapters-updated')              // a second one — still one trailing fetch
  await settle()
  assert.equal(h.calls(), 2, 'no fetch starts while one is in flight')
  h.setPayload(CATALOG_AFTER)                  // the host change lands before the trailing fetch reads
  gate.resolve()
  await first
  await settle()
  await settle()
  assert.equal(h.calls(), 3, 'exactly one trailing fetch for the two queued triggers')
  assert.ok(h.catalogStore.getSnapshot().options.some((o) => o.value === 'zai-coding-cn/glm-5.4'), 'trailing fetch observed the host change')
  h.restore()
  console.log('✓ v302 (6) triggers during an in-flight fetch coalesce into one trailing fetch')
}

// (7) refresh({ maxAgeMs }) throttle: a young directory is kept, an old one
//     is re-fetched (the model-field focus path uses this). The clock runs
//     from fetch COMPLETION (success or not), so a flaky host is not hammered
//     by repeated focus — the next window retries.
{
  const h = await loadHarness()
  await h.catalogStore.refresh({ maxAgeMs: 2000 })
  assert.equal(h.calls(), 1, 'within maxAge → no fetch')
  h.advance(2001)
  await h.catalogStore.refresh({ maxAgeMs: 2000 })
  assert.equal(h.calls(), 2, 'past maxAge → fetch')
  h.setFailure(new Error('down'))
  await h.catalogStore.refresh()
  assert.equal(h.calls(), 3)
  await h.catalogStore.refresh({ maxAgeMs: 2000 })
  assert.equal(h.calls(), 3, 'a just-failed refresh is still inside the window → no immediate retry')
  h.advance(2001)
  h.setFailure(null)
  await h.catalogStore.refresh({ maxAgeMs: 2000 })
  assert.equal(h.calls(), 4, 'next window retries and succeeds')
  assert.equal(h.catalogStore.getSnapshot().error, undefined)
  h.restore()
  console.log('✓ v302 (7) focus-refresh throttle keyed on fetch age')
}

// ---------------------------------------------------------------------------
// card level (mount effect + focus handler executed through the useEffect stub)
// ---------------------------------------------------------------------------

// (8) Entering the settings card re-pulls the directory: the mount effect
//     fires refresh(), the new model lands in the datalist, and a configured
//     value that only the NEW directory knows is kept throughout and stops
//     being flagged once the directory caught up.
{
  const h = await loadHarness()
  assert.equal(h.calls(), 1)
  const face = { form: formOf(baseConfig({ taskAgentModel: 'zai-coding-cn/glm-5.4' })) }
  // Visit 1: glm-5.4 is configured but the held directory predates it.
  const tree1 = h.render(face)
  assert.equal(h.calls(), 2, 'rendering the card (mount) issued one re-fetch')
  assert.ok(h.text(tree1).includes(h.t('settings.modelUnavailable')), 'pre-refresh: configured glm-5.4 flagged against the old directory')
  assert.equal(h.input(tree1, 'settings.taskAgentModel').props.value, 'zai-coding-cn/glm-5.4', 'the configured value is never cleared by the catalog')
  await settle()
  assert.equal(h.catalogStore.getSnapshot().refreshing, false, 'mount refresh settled')
  // The host now knows glm-5.4 → the next visit's mount refresh sees it.
  h.setPayload(CATALOG_AFTER)
  const tree2 = h.render(face)
  assert.equal(h.calls(), 3, 'a second mount re-fetched again')
  await settle()
  assert.equal(h.catalogStore.getSnapshot().refreshing, false)
  // Visit 3: rendered against the refreshed directory.
  const tree3 = h.render(face)
  await settle()
  const text3 = h.text(tree3)
  assert.ok(!text3.includes(h.t('settings.modelUnavailable')), 'post-refresh: glm-5.4 resolves, warning gone')
  assert.equal(h.input(tree3, 'settings.taskAgentModel').props.value, 'zai-coding-cn/glm-5.4', 'value still intact')
  const list = h.datalist(tree3, 'cybernetics-models-taskAgentModel')
  assert.ok(list, 'datalist bound')
  const values = list.props.children.map((o) => o.props.value)
  assert.ok(values.includes('zai-coding-cn/glm-5.4'), 'dropdown lists the newly added model')
  assert.ok(values.includes('kimi/k3'), 'dropdown still lists the rest')
  assert.equal(list.props.children.find((o) => o.props.value === 'zai-coding-cn/glm-5.4').props.label, 'GLM (智谱) · zai-coding-cn/glm-5.4', 'second line format unchanged')
  assert.ok(!text3.includes(h.t('settings.catalogRefreshing')) && !text3.includes(h.t('settings.catalogStale')), 'silent when the directory is current')
  h.restore()
  console.log('✓ v302 (8) card mount re-fetches; new model listed; configured value kept')
}

// (9) Effort levels follow the refreshed directory: with glm-5.4 configured,
//     the select is disabled while the directory predates the model and
//     enabled with the model's levels once a refresh brought it in.
{
  const h = await loadHarness()
  const face = { form: formOf(baseConfig({ taskAgentModel: 'zai-coding-cn/glm-5.4' })) }
  const tree1 = h.render(face)
  await settle()
  assert.equal(h.select(tree1, 'settings.taskAgentEffort').props.disabled, true, 'unresolved model (old directory) → effort select disabled')
  h.setPayload(CATALOG_AFTER)
  h.render(face)
  await settle()
  const tree2 = h.render(face)
  await settle()
  const sel = h.select(tree2, 'settings.taskAgentEffort')
  assert.equal(sel.props.disabled, false, 'resolved after refresh → enabled')
  assert.deepEqual(sel.props.children.map((o) => o.props.value), ['', 'high'], 'levels are the refreshed model\'s efforts')
  h.restore()
  console.log('✓ v302 (9) effort levels derive from the refreshed directory')
}

// (10) Focusing a model field re-fetches (throttled): the list the user is
//      about to unfold reflects the host now; a young directory is kept.
{
  const h = await loadHarness()
  const face = { form: formOf(baseConfig({ taskAgentModel: 'zai-coding-cn/glm-5.3-flash' })) }
  const tree = h.render(face)
  await settle()
  assert.equal(h.calls(), 2, 'mount fetched')
  const input = h.input(tree, 'settings.taskAgentModel')
  assert.equal(typeof input.props.onFocus, 'function', 'focus handler bound')
  input.props.onFocus()
  await settle()
  assert.equal(h.calls(), 2, 'focus within the throttle window → no fetch')
  h.advance(2001)
  h.setPayload(CATALOG_AFTER)
  input.props.onFocus()
  await settle()
  assert.equal(h.calls(), 3, 'focus past the throttle → fetch')
  assert.ok(h.catalogStore.getSnapshot().options.some((o) => o.value === 'zai-coding-cn/glm-5.4'))
  h.restore()
  console.log('✓ v302 (10) model-field focus re-fetches, throttled')
}

// (11) Status line: "refreshing" while a re-fetch is in flight (fields keep
//      working), "stale" after a failed one, nothing once current again.
{
  const h = await loadHarness()
  const face = { form: formOf(baseConfig()) }
  const gate = deferred()
  h.setGate(gate)
  const pending = h.catalogStore.refresh()
  await settle()
  assert.equal(h.catalogStore.getSnapshot().refreshing, true, 'refreshing while in flight')
  const tree1 = h.render(face)
  assert.ok(h.text(tree1).includes(h.t('settings.catalogRefreshing')), 'loading hint rendered under the Task group')
  assert.ok(h.input(tree1, 'settings.taskAgentModel').props.list, 'datalist stays bound during refresh (no empty dropdown)')
  gate.resolve()
  await pending
  await settle()
  const tree2 = h.render(face)
  await settle()
  assert.ok(!h.text(tree2).includes(h.t('settings.catalogRefreshing')), 'hint gone once current')
  h.setFailure(new Error('gateway down'))
  await h.catalogStore.refresh()
  const tree3 = h.render(face)
  await settle()
  const text3 = h.text(tree3)
  assert.ok(text3.includes(h.t('settings.catalogStale', { message: 'gateway down' })), 'stale hint with the host reason')
  assert.ok(h.input(tree3, 'settings.taskAgentModel').props.list, 'datalist still bound after a failed refresh')
  assert.ok(h.select(tree3, 'settings.taskAgentEffort'), 'effort select still rendered after a failed refresh')
  h.restore()
  console.log('✓ v302 (11) light status line: refreshing / stale; fields keep working')
}

// (12) zh/en locale parity for the new keys.
{
  const h = await loadHarness()
  for (const lang of ['zh', 'en']) {
    for (const key of ['settings.catalogRefreshing', 'settings.catalogStale', 'settings.catalogError']) {
      assert.equal(typeof h.dicts[lang]?.[key], 'string', `${lang} locale has ${key}`)
    }
    assert.match(h.dicts[lang]['settings.catalogStale'], /\{message\}/, `${lang} stale hint carries the reason`)
  }
  h.restore()
  console.log('✓ v302 (12) zh/en locale keys complete')
}

// (13) A fetch that never settles (a gateway waiting on a lost connection
//      issues no request) times out into a failed refresh — the held
//      directory stays, the hint flips from "refreshing" to the stale notice.
//      The store's setTimeout is stubbed to fire at once for this block.
{
  const h = await loadHarness()
  const realSetTimeout = globalThis.setTimeout
  // Fire the store's timeout on the next macrotask (setImmediate) instead of
  // after 20 s; `settle()` below then guarantees it has run.
  globalThis.setTimeout = (fn) => setImmediate(fn)
  try {
    const gate = deferred()
    h.setGate(gate)
    const before = h.catalogStore.getSnapshot().options
    const pending = h.catalogStore.refresh()
    await settle()
    await settle()
    await settle()
    const snap = h.catalogStore.getSnapshot()
    assert.equal(snap.refreshing, false, 'timeout ended the refresh')
    assert.equal(snap.status, 'ready', 'held directory kept')
    assert.equal(snap.options, before, 'options untouched')
    assert.match(snap.error, /timed out/, 'timeout reason surfaced')
    gate.resolve()
    await pending
    assert.equal(h.catalogStore.getSnapshot().refreshing, false, 'late settle does not revive the refresh')
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
  h.restore()
  console.log('✓ v302 (13) a hung fetch times out into a failed refresh (held directory kept)')
}

// (14) v0.39.1 regression pin — current host shape: the session namespace
//      exists but carries NO modelCatalog (the api-settings-controller split
//      moved the RPC to remote.models.catalog). The store must be fed by the
//      models face through its child fiber: exactly one catalog fetch at
//      activation, zero session-face involvement, and the model input gains
//      the datalist — the「只能输入文本」regression cannot reproduce.
{
  const h = await loadHarness({ noSessionFace: true, models: {} })
  assert.equal(h.calls(), 0, 'legacy session face never consulted on a split host')
  assert.equal(h.modelCalls(), 1, 'exactly one remote.models.catalog fetch at activation')
  const snap = h.catalogStore.getSnapshot()
  assert.equal(snap.status, 'ready', 'catalog ready through the models face')
  assert.ok(snap.options.length > 0, 'dropdown options flattened from the models catalog')
  const form = formOf(baseConfig({ taskAgentModel: '' }))
  const tree = h.render({ form })
  await settle()
  const input = h.input(tree, 'settings.taskAgentModel')
  assert.ok(input, 'model input rendered')
  assert.ok(input.props.list, 'datalist bound — the field is NOT a bare text input')
  const list = h.datalist(tree, input.props.list)
  assert.ok(list, 'datalist element mounted')
  assert.ok(
    (Array.isArray(list.props.children) ? list.props.children : [list.props.children]).some(
      (opt) => opt && opt.props && opt.props.value === 'zai-coding-cn/glm-5.3-flash'),
    'catalog models selectable through the datalist',
  )
  h.restore()
  console.log('✓ v302 (14) v0.39.1: models-namespace face feeds the store on split hosts (regression pin)')
}

// (15) v0.39.1 — transitional host shape: BOTH faces exist. The legacy face
//      attaches first (synchronous effect), the models child fiber replaces
//      the fetcher, and the queued trailing fetch lands on the models face —
//      one coalesced pair, never a dropped trigger.
{
  const h = await loadHarness({ models: {} })
  await settle()
  await settle()
  assert.equal(h.calls(), 1, 'legacy face fetched first')
  assert.equal(h.modelCalls(), 1, 'models face took over the trailing fetch')
  assert.equal(h.catalogStore.getSnapshot().status, 'ready', 'catalog ready with both faces present')
  h.restore()
  console.log('✓ v302 (15) v0.39.1: both faces present → models face wins by attachment order')
}

// (16) v0.39.1 — pre-split host shape: no models namespace at all. The child
//      fiber parks (inject mock never invokes), the legacy face alone carries
//      the store, and nothing crashes.
{
  const h = await loadHarness()
  assert.equal(h.calls(), 1, 'legacy session face still carries pre-split hosts')
  assert.equal(h.modelCalls(), 0, 'no models face on a pre-split host')
  assert.equal(h.catalogStore.getSnapshot().status, 'ready', 'catalog ready through the legacy face alone')
  h.restore()
  console.log('✓ v302 (16) v0.39.1: no models namespace → child fiber parks, legacy face unaffected')
}

// (17) v0.39.1 — neither face (degenerate host): the store stays fetcher-less,
//      status never leaves idle, and the card degrades to text-only inputs
//      without throwing — exactly the documented OPTIONAL-face contract.
{
  const h = await loadHarness({ noSessionFace: true })
  await settle()
  assert.equal(h.calls(), 0)
  assert.equal(h.modelCalls(), 0)
  const snap = h.catalogStore.getSnapshot()
  assert.equal(snap.status, 'idle', 'no face → no fetch, no error state')
  const form = formOf(baseConfig({ taskAgentModel: 'custom/model' }))
  const tree = h.render({ form })
  await settle()
  const input = h.input(tree, 'settings.taskAgentModel')
  assert.ok(input, 'model input still renders')
  assert.equal(input.props.list, undefined, 'no datalist without a catalog — text-only fallback intact')
  assert.equal(input.props.value, 'custom/model', 'a configured custom value displays verbatim')
  h.restore()
  console.log('✓ v302 (17) v0.39.1: neither face → text-only degradation, no crash')
}

console.log('v302-model-catalog-refresh: all checks passed')
