/**
 * Client-side regression checks: locale registration and bundled-copy
 * fallback, slot labels, and that the Trash page renders real copy rather
 * than `trash.*` identifiers.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CLIENT_PATH = fileURLToPath(new URL('../client.js', import.meta.url))
let loadSequence = 0

/** Minimal React stand-in; `__queue` feeds useState for page renders. */
function createReact() {
  const queue = []
  return {
    __queue: queue,
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (initial) => [
      queue.length > 0 ? queue.shift() : (typeof initial === 'function' ? initial() : initial),
      () => {},
    ],
  }
}

/** Evaluate client.js in isolation and return its registered plugin object. */
async function loadPlugin() {
  const react = createReact()
  let spec = null
  globalThis.window = { __ModuleLoader__: { load(value) { spec = value } } }
  const url = new URL(pathToFileURL(CLIENT_PATH))
  url.searchParams.set('v', String(++loadSequence))
  await import(url.href)
  assert.ok(spec, 'client module must register itself')
  assert.equal(spec.id, 'dsh-session-deleter')
  const plugin = spec.factory((id) => {
    if (id === 'react') return react
    if (id === 'react-dom') return { createPortal: (node) => node }
    throw new Error(`unexpected require: ${id}`)
  })
  return { plugin, react }
}

/** In-memory locale registry shaped like the Client locale service. */
function createLocale({ active = 'zh', failRegister = false } = {}) {
  const dicts = new Map()
  const locale = {
    active,
    dicts,
    register(ns, localeOrDicts, dict) {
      if (failRegister) throw new Error(`locale namespace "${ns}" already has locale "zh"`)
      const pairs = typeof localeOrDicts === 'string' ? [[localeOrDicts, dict]] : Object.entries(localeOrDicts)
      let owner = dicts.get(ns)
      if (owner === undefined) {
        owner = new Map()
        dicts.set(ns, owner)
      }
      for (const [id] of pairs) {
        if (owner.has(id)) throw new Error(`locale namespace "${ns}" already has locale "${id}"`)
      }
      for (const [id, entries] of pairs) owner.set(id, entries)
      return () => {
        const current = dicts.get(ns)
        if (current === undefined) return
        for (const [id, entries] of pairs) {
          if (current.get(id) === entries) current.delete(id)
        }
      }
    },
    bind(ns) {
      return (key, params) => {
        const owner = dicts.get(ns)
        const template = owner?.get(locale.active)?.[key] ?? owner?.get('en')?.[key]
        if (template === undefined) return key
        return template.replace(/\{(\w+)\}/g, (match, name) => (
          params !== null && params !== undefined && Object.prototype.hasOwnProperty.call(params, name)
            ? String(params[name])
            : match
        ))
      }
    },
    getLocale() {
      return { active: locale.active }
    },
  }
  return locale
}

/** Fake plugin context recording effects and slot registrations. */
function createCtx(locale) {
  const cleanups = []
  const slots = []
  const menus = []
  const ctx = {
    effect(callback, label) {
      const dispose = callback()
      if (typeof dispose === 'function') cleanups.push({ label, dispose })
    },
    locale,
    contextMenus: {
      notify() {},
      register(contribution) {
        menus.push(contribution)
        return () => {
          const index = menus.indexOf(contribution)
          if (index >= 0) menus.splice(index, 1)
        }
      },
    },
    slots: {
      inject(key, callback) {
        slots.push({ key, entry: callback() })
      },
      register(options, component) {
        return { options, component }
      },
    },
  }
  return { ctx, cleanups, slots, menus }
}

function slotEntry(slots, key, predicate = () => true) {
  const match = slots.find((slot) => slot.key === key && predicate(slot.entry.options))
  assert.ok(match, `slot ${key} should be registered`)
  return match.entry
}

/** Collect visible strings from a fake React tree, skipping style elements. */
function collectText(node, out = []) {
  if (typeof node === 'string') {
    if (node.trim() !== '') out.push(node)
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return out
  }
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (node.type === 'style') return out
  if (node.type === Symbol.for('react.fragment') || typeof node.type === 'symbol') {
    for (const child of node.children ?? []) collectText(child, out)
    return out
  }
  if (typeof node.type === 'function') {
    collectText(node.type(node.props), out)
    return out
  }
  collectText(node.children, out)
  return out
}

/** Collect host-element nodes (buttons, divs) from a fake React tree. */
function collectHostNodes(node, predicate, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectHostNodes(child, predicate, out)
    return out
  }
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (typeof node.type !== 'string') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) collectHostNodes(child, predicate, out)
  return out
}

function disposeAll(ctx) {
  for (const { dispose } of ctx.cleanups) dispose()
  delete globalThis.__dshSessionDeleterLocale
}

delete globalThis.__dshSessionDeleterLocale

test('registers bilingual dictionaries with identical keys and every literal t() key', async () => {
  const locale = createLocale()
  const { plugin } = await loadPlugin()
  const state = createCtx(locale)
  plugin.apply(state.ctx)

  const registered = locale.dicts.get('session-deleter.ui')
  assert.ok(registered, 'locale namespace should be registered')
  const zh = registered.get('zh')
  const en = registered.get('en')
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())

  const source = fs.readFileSync(CLIENT_PATH, 'utf8')
  for (const match of source.matchAll(/\bt\('([^']+)'/g)) {
    assert.ok(match[1] in zh, `zh dictionary should contain ${match[1]}`)
    assert.ok(match[1] in en, `en dictionary should contain ${match[1]}`)
  }
  disposeAll(state)
})

test('an HMR reload can re-register after a leaked previous registration', async () => {
  delete globalThis.__dshSessionDeleterLocale
  const locale = createLocale()

  const firstState = createCtx(locale)
  const first = await loadPlugin()
  first.plugin.apply(firstState.ctx)
  assert.ok(locale.dicts.get('session-deleter.ui')?.get('zh'))

  // Simulate HMR: the second instance starts before the first one disposes.
  const secondState = createCtx(locale)
  const second = await loadPlugin()
  assert.doesNotThrow(() => second.plugin.apply(secondState.ctx))
  assert.equal(slotEntry(secondState.slots, 'sidebar.panellist').options.label(), '回收站')

  // The stale instance disposing later must not remove the newer dictionaries.
  disposeAll(firstState)
  assert.ok(locale.dicts.get('session-deleter.ui')?.get('zh'))
  assert.equal(slotEntry(secondState.slots, 'sidebar.panellist').options.label(), '回收站')
  disposeAll(secondState)
})

test('bundled copy answers keys when the locale registry refuses the namespace', async () => {
  delete globalThis.__dshSessionDeleterLocale
  const locale = createLocale({ failRegister: true })
  const { plugin, react } = await loadPlugin()
  const state = createCtx(locale)
  const warn = console.warn
  console.warn = () => {}
  try {
    plugin.apply(state.ctx)
  } finally {
    console.warn = warn
  }

  assert.equal(slotEntry(state.slots, 'sidebar.panellist').options.label(), '回收站')

  const entry = {
    id: '1700000000000_session-demo',
    sessionId: 'session-demo',
    title: '演示会话',
    cwd: '/home/user/project',
    originalDir: '/home/user/.dsh/sessions/demo',
    deletedAt: '2026-12-24T09:35:21.000Z',
  }
  react.__queue.push([entry], null, false, null)
  const outlet = slotEntry(state.slots, 'main', (options) => options.key === 'session-deleter-trash')
  const page = outlet.component()
  const text = collectText(page.type(page.props))
  assert.ok(text.includes('回收站'))
  assert.ok(text.includes('演示会话'))
  assert.ok(text.includes('恢复'))
  assert.ok(text.includes('永久删除'))
  assert.ok(!text.some((value) => /^trash\./.test(value)), `unexpected raw key in: ${text.join(' | ')}`)
  disposeAll(state)
})

test('English locale renders English labels and the empty state', async () => {
  delete globalThis.__dshSessionDeleterLocale
  const locale = createLocale({ active: 'en' })
  const { plugin, react } = await loadPlugin()
  const state = createCtx(locale)
  plugin.apply(state.ctx)

  assert.equal(slotEntry(state.slots, 'sidebar.panellist').options.label(), 'Trash')
  react.__queue.push([], null, false, null)
  const outlet = slotEntry(state.slots, 'main', (options) => options.key === 'session-deleter-trash')
  const page = outlet.component()
  const text = collectText(page.type(page.props))
  assert.ok(text.includes('Trash'))
  assert.ok(text.includes('The trash is empty'))
  assert.ok(!text.some((value) => /^trash\./.test(value)), `unexpected raw key in: ${text.join(' | ')}`)
  disposeAll(state)
})

test('restore is disabled with a reason when an entry lacks restore provenance', async () => {
  delete globalThis.__dshSessionDeleterLocale
  const locale = createLocale()
  const { plugin, react } = await loadPlugin()
  const state = createCtx(locale)
  plugin.apply(state.ctx)

  const base = {
    id: '1700000000000_session-legacy',
    sessionId: 'session-legacy',
    title: '旧条目',
    cwd: '/tmp/workspace',
    deletedAt: '2026-01-01T00:00:00.000Z',
  }
  const outlet = slotEntry(state.slots, 'main', (options) => options.key === 'session-deleter-trash')

  react.__queue.push([base], null, false, null)
  let page = outlet.component()
  let buttons = collectHostNodes(page.type(page.props), (node) => node.type === 'button')
  let restore = buttons.find((button) => collectText(button).includes('恢复'))
  assert.ok(restore)
  assert.equal(restore.props.disabled, true)
  assert.equal(restore.props.title, '缺少恢复信息，只能永久删除')

  react.__queue.push([{ ...base, originalDir: '/home/user/.dsh/sessions/session-legacy' }], null, false, null)
  page = outlet.component()
  buttons = collectHostNodes(page.type(page.props), (node) => node.type === 'button')
  restore = buttons.find((button) => collectText(button).includes('恢复'))
  assert.ok(restore)
  assert.equal(restore.props.disabled, false)
  assert.equal(restore.props.title, undefined)
  disposeAll(state)
})

test('session delete actions use the shared context menu instead of custom rows', async () => {
  delete globalThis.__dshSessionDeleterLocale
  const locale = createLocale()
  const { plugin } = await loadPlugin()
  const state = createCtx(locale)
  plugin.apply(state.ctx)

  assert.equal(state.slots.some((slot) => slot.key === 'sidebar.workspaces.session.menu.item'), false)
  const contribution = state.menus.find((menu) => menu.id === 'session-deleter' && menu.target === 'session')
  assert.ok(contribution, 'a native session menu contribution should be registered')

  const actions = contribution.resolve({ sessionId: 'session-demo', displayTitle: 'Demo' })
  assert.deepEqual(
    actions.map((action) => [action.id, action.label, action.danger, action.icon.key]),
    [['delete', '删除会话', true, 'workspace.delete']],
  )
  assert.equal(actions[0].separatorBefore, true)

  locale.active = 'en'
  assert.deepEqual(
    contribution.resolve({ sessionId: 'session-demo', displayTitle: 'Demo' }).map((action) => action.label),
    ['Delete session'],
  )

  assert.equal(state.slots.some((slot) => slot.key === 'contextMenu.icon'), false, 'no custom menu icons should be registered')
  disposeAll(state)
})

test('the delete action opens a dialog with a trash button and a red permanent button', async () => {
  delete globalThis.__dshSessionDeleterLocale
  const locale = createLocale()
  const { plugin, react } = await loadPlugin()
  const state = createCtx(locale)
  plugin.apply(state.ctx)

  const contribution = state.menus.find((menu) => menu.id === 'session-deleter' && menu.target === 'session')
  const [action] = contribution.resolve({ sessionId: 'session-demo', displayTitle: 'Demo' })
  action.run()

  const previousDocument = globalThis.document
  globalThis.document = { body: {} }
  try {
    const overlay = slotEntry(state.slots, 'shell.overlay', (options) => options.id === 'session-deleter.dialog')
    const wrapper = overlay.component()
    const dialog = wrapper.type(wrapper.props)
    react.__queue.push(false, null, null, null, 0, false)
    const tree = dialog.type(dialog.props)

    const buttons = collectHostNodes(tree, (node) => node.type === 'button')
    const byLabel = new Map(buttons.map((button) => [collectText(button).join(''), button]))
    const trash = byLabel.get('移入回收站')
    const permanent = byLabel.get('永久删除')
    assert.ok(byLabel.has('取消'))
    assert.ok(trash)
    assert.ok(permanent)
    assert.match(trash.props.className, /sd-btn--outline/)
    assert.match(permanent.props.className, /sd-btn--danger-primary/)
    assert.equal(permanent.props.disabled, false)

    const text = collectText(tree).join(' ')
    assert.match(text, /移入回收站/)
    assert.match(text, /永久删除/)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
  disposeAll(state)
})
