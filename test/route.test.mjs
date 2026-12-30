/**
 * Route-level test: mount the plugin over a fake context and call the
 * registered Fetch route directly, checking the request/response contract
 * (status codes, JSON error envelope, success shapes).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { apply, ROUTES } from '../index.js'

const quiet = { info() {}, warn() {}, error() {} }

/** Minimal Cordis-like context with the services the plugin injects. */
function fakeContext(sessionIds) {
  const routes = new Map()
  const ctx = {
    logger: quiet,
    effect: (fn) => { const dispose = fn(); return dispose },
    on: () => () => {},
    connection: { fetch: { register: (entry) => { routes.set(entry.path, entry); return async () => {} } } },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      list: () => [],
      get: () => undefined,
      resolveBySession: () => undefined,
      async unarchiveSession() {},
      async unpinSession() {},
    },
    storageDomain: { get: () => undefined },
    agents: { get: () => undefined },
    sessions: { get: () => undefined },
    sessionPersistence: {
      stat: async (id) => (sessionIds.includes(id) ? { header: { id, origin: undefined }, location: undefined } : undefined),
      list: async () => [],
    },
    waterfall: async (_name, _payload, fallback) => fallback(),
    parallel: async () => {},
  }
  return { ctx, routes }
}

test('package declares the target DSH version range', async () => {
  const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.2.0')
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.2')
})

async function call(routes, path, body) {
  const route = routes.get(path)
  assert.ok(route !== undefined, `route ${path} is registered`)
  const method = body === undefined ? 'GET' : 'POST'
  const request = new Request(`http://127.0.0.1${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
  const response = await route.fetch(request)
  return { status: response.status, json: await response.json() }
}

test('the routes answer the documented status codes and error envelope', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-deleter-home-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { process.env.DSH_HOME = previous })

  const { ctx, routes } = fakeContext(['session-a'])
  apply(ctx, {})
  assert.deepEqual([...routes.keys()].sort(), [ROUTES.delete, ROUTES.trash, ROUTES.restore, ROUTES.purge].sort())
  assert.deepEqual([...routes.get(ROUTES.delete).methods], ['POST'])
  assert.deepEqual([...routes.get(ROUTES.trash).methods], ['GET'])

  const raw = await call(routes, ROUTES.delete, 'not json')
  assert.equal(raw.status, 400)
  assert.equal(raw.json.error.code, 'invalid-request')

  const bad = await call(routes, ROUTES.delete, { sessionId: '', mode: 'trash' })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error.code, 'invalid-request')

  const missing = await call(routes, ROUTES.delete, { sessionId: 'nope', mode: 'trash' })
  assert.equal(missing.status, 404)
  assert.equal(missing.json.error.code, 'not-found')

  // A session without a materialized directory: registries are cleared, nothing touches disk.
  const ok = await call(routes, ROUTES.delete, { sessionId: 'session-a', mode: 'permanent' })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.status, 'deleted')
  assert.deepEqual(ok.json.targets.map((target) => target.status), ['deleted'])

  const preview = await call(routes, ROUTES.delete, { sessionId: 'session-a', mode: 'trash', dryRun: true })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.status, 'preview')

  const trash = await call(routes, ROUTES.trash)
  assert.equal(trash.status, 200)
  assert.deepEqual(trash.json, { entries: [] })

  const restoreMissing = await call(routes, ROUTES.restore, { id: 'nope' })
  assert.equal(restoreMissing.status, 404)
  assert.equal(restoreMissing.json.error.code, 'not-found')

  const purgeAll = await call(routes, ROUTES.purge, {})
  assert.equal(purgeAll.status, 200)
  assert.deepEqual(purgeAll.json, { removed: 0 })
})
