/**
 * Unit tests for the Host half: path safety, the plugin stores, and the
 * deletion flow over a fake Cordis context and a temporary JSONL layout.
 * Run with: node --test
 */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createSessionDeleter, DeleteError, normalizeRequest } from '../lib/host/deleter.js'
import { assertSessionDir, encodeSegment } from '../lib/host/paths.js'
import { createStores } from '../lib/host/store.js'

const quiet = { info() {}, warn() {}, error() {} }

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'dsh-session-deleter-'))
}

/** Lay out one JSONL session directory and return its header + snapshot. */
async function makeSession(root, { id, cwd = '/home/user/project', noCwd = false, origin, parentSession, kind = 'jsonl' }) {
  if (noCwd) cwd = undefined
  const project = cwd === undefined ? '_no-cwd' : `--${cwd.replace(/^\//, '').replace(/\//g, '-')}--`
  const dir = path.join(root, 'sessions', project, encodeSegment(id))
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  await fs.writeFile(file, 'header\n')
  await fs.writeFile(path.join(dir, 'session.lock'), '')
  const header = {
    id,
    version: 4,
    createdAt: 1,
    ...(cwd === undefined ? {} : { cwd }),
    isSeeded: false,
    ...(origin === undefined ? {} : { origin }),
    ...(parentSession === undefined ? {} : { parentSession }),
  }
  return { header, snapshot: { header, revision: `rev-${id}`, location: { kind, path: file } } }
}

/** A fake DSH context exposing only what the deleter touches. */
function fakeContext(sessions, { live = [], activity = {}, workspaces: workspaceInputs } = {}) {
  const byId = new Map(sessions.map((entry) => [entry.header.id, entry]))
  const onDisk = async (snapshot) => {
    if (snapshot?.location === undefined) return true
    try {
      await fs.access(snapshot.location.path)
      return true
    } catch {
      return false
    }
  }
  const projcache = new Set(sessions.map((entry) => entry.header.id))
  const calls = { stop: [], archived: [], stopRequests: [] }
  const seeds = workspaceInputs ?? [{
    id: 'ws-1',
    path: '/home/user/project',
    sessionIds: sessions.filter((s) => s.header.cwd === '/home/user/project').map((s) => s.header.id),
  }]
  const workspaces = seeds.map((workspace) => ({
    defaultEnvironmentId: `${workspace.id}-env`,
    path: '/home/user/project',
    ...workspace,
    sessionIds: [...(workspace.sessionIds ?? [])],
  }))
  let workspaceSeq = workspaces.length
  const state = { archivedSessionIds: [], pinnedSessionIds: [] }
  const liveSet = new Set(live)
  const registry = {
    get archivedSessionIds() { return state.archivedSessionIds },
    get pinnedSessionIds() { return state.pinnedSessionIds },
    list: () => workspaces,
    get: (id) => workspaces.find((workspace) => workspace.id === id),
    resolveBySession: (id) => workspaces.find((workspace) => workspace.sessionIds.includes(id)),
    resolveByPath: async (cwd) => workspaces.find((w) => w.path === cwd),
    create: async (cwd) => {
      let id
      do { id = `ws-${++workspaceSeq}` } while (workspaces.some((workspace) => workspace.id === id))
      const created = { id, path: cwd, sessionIds: [], defaultEnvironmentId: `${id}-env` }
      created.attachSession = async (sessionId) => {
        if (!created.sessionIds.includes(sessionId)) created.sessionIds.unshift(sessionId)
      }
      created.detachSession = async (id) => { created.sessionIds = created.sessionIds.filter((x) => x !== id) }
      workspaces.push(created)
      return created
    },
    async unarchiveSession(id) { state.archivedSessionIds = state.archivedSessionIds.filter((x) => x !== id) },
    async unpinSession(id) { state.pinnedSessionIds = state.pinnedSessionIds.filter((x) => x !== id) },
    async archiveSession(id, options) {
      if (state.archivedSessionIds.includes(id)) return
      calls.archived.push(id)
      state.archivedSessionIds.push(id)
      state.pinnedSessionIds = state.pinnedSessionIds.filter((x) => x !== id)
      if (options?.stopActivity === true) {
        calls.stop.push(id)
        calls.stopRequests.push({ sessionIds: [id] })
      }
    },
  }
  for (const workspace of workspaces) {
    workspace.attachSession = async (id) => {
      if (!workspace.sessionIds.includes(id)) workspace.sessionIds.unshift(id)
    }
    workspace.detachSession = async (id) => {
      workspace.sessionIds = workspace.sessionIds.filter((x) => x !== id)
    }
  }
  const ctx = {
    workspaceRegistry: registry,
    sessionPersistence: {
      stat: async (id) => {
        const entry = byId.get(id)
        return entry !== undefined && await onDisk(entry.snapshot) ? entry.snapshot : undefined
      },
      list: async () => {
        const present = await Promise.all([...byId.values()].map(async (entry) => (await onDisk(entry.snapshot) ? entry.snapshot : undefined)))
        return present.filter((snapshot) => snapshot !== undefined)
      },
    },
    agents: { get: (id) => (liveSet.has(id) ? { id } : undefined) },
    sessions: { get: (id) => (liveSet.has(id) ? { id, header: byId.get(id)?.header } : undefined) },
    storageDomain: {
      get: (name) => (name === 'session_projcache' ? { table: () => ({ delete: async (id) => projcache.delete(id) }) } : undefined),
    },
    waterfall: async (_name, { sessionId }, fallback) => (activity[sessionId] ?? fallback()),
    parallel: async (name, request) => {
      if (name !== 'workspace/session-stop') return
      calls.stopRequests.push(request)
      for (const sessionId of request.sessionIds ?? []) calls.stop.push(`direct:${sessionId}`)
    },
  }
  return { ctx, state, workspaces, projcache, calls, liveSet }
}

async function harness(t, options = {}) {
  const root = await tempDir()
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dirs = { stateDir: path.join(root, 'state'), dataDir: path.join(root, 'data') }
  const stores = createStores({ dirs })
  return { root, stores, deleter: (ctx, config) => createSessionDeleter({ ctx, stores, config, logger: quiet, ...options }) }
}

test('encodeSegment mirrors the JSONL layout and assertSessionDir accepts it', () => {
  assert.equal(encodeSegment('session-abc_1.2'), 'session-abc_1.2')
  assert.equal(encodeSegment('../x'), '..~002Fx')
  assert.equal(encodeSegment('..'), '~002E~002E')
  assert.equal(assertSessionDir('/dsh/sessions/--home-proj--/session-abc', 'session-abc'), undefined)
  assert.equal(assertSessionDir('/dsh/sessions/_no-cwd/session-abc', 'session-abc'), undefined)
  assert.match(assertSessionDir('/dsh/sessions/--home-proj--/session-xyz', 'session-abc'), /does not match/)
  assert.match(assertSessionDir('/dsh/sessions/other/session-abc', 'session-abc'), /not a session project directory/)
  assert.match(assertSessionDir('/dsh/session-abc', 'session-abc'), /not a session project directory/)
})

test('normalizeRequest rejects malformed input', () => {
  assert.throws(() => normalizeRequest({ sessionId: '', mode: 'trash' }), DeleteError)
  assert.throws(() => normalizeRequest({ sessionId: 'a', mode: 'erase' }), DeleteError)
  assert.deepEqual(normalizeRequest({ sessionId: 'a', mode: 'permanent', stopActivity: true, title: 'x'.repeat(600) }), {
    sessionId: 'a', mode: 'permanent', stopActivity: true, dryRun: false, title: 'x'.repeat(500),
  })
})

test('stores keep pending records and move directories into the trash', async (t) => {
  const { root, stores } = await harness(t)
  await stores.addPending({ sessionId: 'a', mode: 'trash' })
  await stores.addPending({ sessionId: 'b', mode: 'permanent' })
  await stores.addPending({ sessionId: 'a', mode: 'permanent' })
  assert.deepEqual((await stores.listPending()).map((r) => [r.sessionId, r.mode]), [['b', 'permanent'], ['a', 'permanent']])
  await stores.removePending('b')
  assert.deepEqual((await stores.listPending()).map((r) => r.sessionId), ['a'])

  const source = path.join(root, 'source')
  await fs.mkdir(path.join(source, 'inner'), { recursive: true })
  const entry = await stores.moveToTrash(source, '../weird id')
  assert.equal(path.basename(entry), `${path.basename(entry).slice(0, path.basename(entry).indexOf('_'))}_${encodeSegment('../weird id')}`)
  assert.equal(await fs.readdir(path.join(entry, 'inner')).then(() => 'moved'), 'moved')
  await stores.writeTrashMeta(entry, { sessionId: '../weird id', originalDir: source, title: 't' })
  const meta = JSON.parse(await fs.readFile(path.join(entry, '.session-deleter.json'), 'utf8'))
  assert.equal(meta.originalDir, source)
  assert.equal(meta.sessionId, '../weird id')
  const listed = await stores.listTrash()
  assert.equal(listed.length, 1)
  assert.ok(Number.isFinite(listed[0].deletedAt))
})

test('a cold session is moved to the trash and cleared from every registry', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const a = await makeSession(root, { id: 'session-a' })
  const b = await makeSession(root, { id: 'session-b' })
  const fake = fakeContext([a, b], { live: [] })
  fake.state.archivedSessionIds.push('session-a')
  fake.state.pinnedSessionIds.push('session-a')

  const result = await deleter(fake.ctx).deleteSession({ sessionId: 'session-a', mode: 'trash', title: 'A' })
  assert.equal(result.status, 'trashed')
  assert.equal(result.targets.length, 1)
  await assert.rejects(fs.access(path.dirname(a.snapshot.location.path)), /ENOENT/)
  assert.equal((await stores.listPending()).length, 0)
  assert.deepEqual(fake.state.archivedSessionIds, [])
  assert.deepEqual(fake.state.pinnedSessionIds, [])
  assert.deepEqual(fake.workspaces[0].sessionIds, ['session-b'])
  assert.equal(fake.projcache.has('session-a'), false)
  assert.equal(fake.projcache.has('session-b'), true)
  const [entry] = await stores.listTrash()
  const meta = JSON.parse(await fs.readFile(path.join(entry.dir, '.session-deleter.json'), 'utf8'))
  assert.equal(meta.sessionId, 'session-a')
  assert.equal(meta.title, 'A')
  assert.equal(meta.wasArchived, true)
  assert.ok(await fs.access(path.join(entry.dir, 'session.v4.jsonl.zstd')).then(() => true))
})

test('a cold session can be deleted permanently', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const a = await makeSession(root, { id: 'session-a' })
  const fake = fakeContext([a])
  const result = await deleter(fake.ctx).deleteSession({ sessionId: 'session-a', mode: 'permanent' })
  assert.equal(result.status, 'deleted')
  assert.equal((await stores.listTrash()).length, 0)
  await assert.rejects(fs.access(path.dirname(a.snapshot.location.path)))
  assert.deepEqual(fake.workspaces[0].sessionIds, [])
})

test('a resident session is hidden, recorded as pending, and removed by the next sweep', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const a = await makeSession(root, { id: 'session-a' })
  const live = fakeContext([a], { live: ['session-a'] })
  const result = await deleter(live.ctx).deleteSession({ sessionId: 'session-a', mode: 'trash' })
  assert.equal(result.status, 'deferred')
  assert.ok(await fs.access(a.snapshot.location.path).then(() => true), 'files stay until the agent is gone')
  assert.deepEqual(live.calls.archived, ['session-a'])
  assert.deepEqual(live.calls.stop, ['session-a'])
  assert.deepEqual(live.state.archivedSessionIds, ['session-a'])
  assert.deepEqual(live.workspaces[0].sessionIds, [])
  assert.equal(live.projcache.has('session-a'), true, 'the cache row stays while the agent may still write')
  assert.deepEqual((await stores.listPending()).map((r) => [r.sessionId, r.mode]), [['session-a', 'trash']])

  const again = deleter(live.ctx)
  assert.deepEqual(await again.sweep(), [], 'still resident: nothing is removed')

  const restarted = fakeContext([a], { live: [] })
  restarted.state.archivedSessionIds.push('session-a')
  await deleter(restarted.ctx).start()
  await assert.rejects(fs.access(path.dirname(a.snapshot.location.path)))
  assert.deepEqual((await stores.listPending()), [])
  assert.deepEqual(restarted.state.archivedSessionIds, [])
  assert.equal(restarted.projcache.has('session-a'), false)
  assert.equal((await stores.listTrash()).length, 1)
})

test('stopping an already archived resident session uses the sessionIds payload', async (t) => {
  const { root, deleter } = await harness(t)
  const a = await makeSession(root, { id: 'session-a' })
  const fake = fakeContext([a], { live: ['session-a'] })
  fake.state.archivedSessionIds.push('session-a')

  const result = await deleter(fake.ctx).deleteSession({
    sessionId: 'session-a',
    mode: 'trash',
    stopActivity: true,
  })
  assert.equal(result.status, 'deferred')
  assert.deepEqual(fake.calls.stopRequests, [{ sessionIds: ['session-a'] }])
  assert.ok(fake.calls.stopRequests.every((request) => !('sessionId' in request)))
})

test('a deferred deletion keeps its workspace id through the sweep and restores there', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const a = await makeSession(root, { id: 'session-a' })
  const original = fakeContext([a], {
    live: ['session-a'],
    workspaces: [
      { id: 'ws-1', path: '/home/user/project', sessionIds: [] },
      { id: 'ws-2', path: '/home/user/project', sessionIds: ['session-a'] },
    ],
  })

  const result = await deleter(original.ctx).deleteSession({ sessionId: 'session-a', mode: 'trash' })
  assert.equal(result.status, 'deferred')
  assert.deepEqual((await stores.listPending()).map((record) => [record.sessionId, record.workspaceId]), [
    ['session-a', 'ws-2'],
  ])

  const restarted = fakeContext([a], {
    workspaces: [
      { id: 'ws-1', path: '/home/user/project', sessionIds: [] },
      { id: 'ws-2', path: '/home/user/project', sessionIds: [] },
    ],
  })
  await deleter(restarted.ctx).start()
  const [entry] = await stores.listTrash()
  const meta = JSON.parse(await fs.readFile(path.join(entry.dir, '.session-deleter.json'), 'utf8'))
  assert.equal(meta.workspaceId, 'ws-2')

  const [listed] = await deleter(restarted.ctx).listTrashEntries()
  const restored = await deleter(restarted.ctx).restoreFromTrash(listed.id)
  assert.equal(restored.workspaceId, 'ws-2')
  assert.deepEqual(restarted.workspaces[1].sessionIds, ['session-a'])
})

test('running work refuses deletion until the caller asks to stop it', async (t) => {
  const { root, deleter } = await harness(t)
  const a = await makeSession(root, { id: 'session-a' })
  const fake = fakeContext([a], { live: ['session-a'], activity: { 'session-a': [{ kind: 'turn' }, { kind: 'job', items: [{ id: 'j1' }] }] } })
  const preview = await deleter(fake.ctx).deleteSession({ sessionId: 'session-a', mode: 'permanent', dryRun: true })
  assert.equal(preview.status, 'preview')
  assert.deepEqual(preview.targets.map((target) => [target.sessionId, target.live]), [['session-a', true]])
  await assert.rejects(
    deleter(fake.ctx).deleteSession({ sessionId: 'session-a', mode: 'permanent' }),
    (error) => error instanceof DeleteError && error.code === 'active' && error.details.activity.length === 1 && error.details.activity[0].activity.length === 2,
  )
  assert.deepEqual(fake.calls.archived, [], 'nothing was archived on refusal')
  const result = await deleter(fake.ctx).deleteSession({ sessionId: 'session-a', mode: 'permanent', stopActivity: true })
  assert.equal(result.status, 'deferred')
})

test('subagent children are deleted with their parent; side conversations stay', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const parent = await makeSession(root, { id: 'session-p' })
  const child = await makeSession(root, { id: 'session-c', origin: 'subagent', parentSession: 'session-p' })
  const grandchild = await makeSession(root, { id: 'session-g', origin: 'subagent', parentSession: 'session-c' })
  const side = await makeSession(root, { id: 'session-s', origin: 'side', parentSession: 'session-p' })
  const fake = fakeContext([parent, child, grandchild, side])

  const preview = await deleter(fake.ctx).deleteSession({ sessionId: 'session-p', mode: 'trash', dryRun: true })
  assert.equal(preview.status, 'preview')
  assert.deepEqual(preview.targets.map((target) => [target.sessionId, target.child]), [
    ['session-p', false], ['session-c', true], ['session-g', true],
  ])

  const result = await deleter(fake.ctx).deleteSession({ sessionId: 'session-p', mode: 'trash' })
  assert.equal(result.status, 'trashed')
  assert.equal((await stores.listTrash()).length, 3)
  assert.ok(await fs.access(side.snapshot.location.path).then(() => true))
  assert.deepEqual(fake.workspaces[0].sessionIds, ['session-s'])

  const noCascade = deleter(fake.ctx, { cascadeSubagents: false })
  const result2 = await noCascade.deleteSession({ sessionId: 'session-s', mode: 'permanent' })
  assert.equal(result2.targets.length, 1)
})

test('refusals name the reason and change nothing', async (t) => {
  const { root, deleter } = await harness(t)
  const parent = await makeSession(root, { id: 'session-p' })
  const child = await makeSession(root, { id: 'session-c', origin: 'subagent', parentSession: 'session-p' })
  const sqlite = await makeSession(root, { id: 'session-q', kind: 'sqlite' })
  const fake = fakeContext([parent, child, sqlite])

  await assert.rejects(deleter(fake.ctx).deleteSession({ sessionId: 'missing', mode: 'trash' }), (e) => e.code === 'not-found')
  await assert.rejects(deleter(fake.ctx).deleteSession({ sessionId: 'session-c', mode: 'trash' }), (e) => e.code === 'subagent-owned')
  await assert.rejects(deleter(fake.ctx).deleteSession({ sessionId: 'session-q', mode: 'trash' }), (e) => e.code === 'unsupported-storage')
  assert.ok(await fs.access(sqlite.snapshot.location.path).then(() => true))
  assert.deepEqual(fake.workspaces[0].sessionIds, ['session-p', 'session-c', 'session-q'])

  // A location that does not follow the JSONL layout is refused before any removal.
  const misplaced = await makeSession(root, { id: 'session-m' })
  misplaced.snapshot.location = { kind: 'jsonl', path: path.join(root, 'sessions', 'elsewhere', 'session.v4.jsonl.zstd') }
  await fs.mkdir(path.join(root, 'sessions', 'elsewhere'), { recursive: true })
  await fs.writeFile(misplaced.snapshot.location.path, 'x')
  const fake2 = fakeContext([misplaced])
  await assert.rejects(deleter(fake2.ctx).deleteSession({ sessionId: 'session-m', mode: 'permanent' }), (e) => e.code === 'unsafe-path')
  assert.ok(await fs.access(misplaced.snapshot.location.path).then(() => true))
})

test('trash entries can be listed, restored, and purged', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const a = await makeSession(root, { id: 'session-a' })
  const b = await makeSession(root, { id: 'session-b', noCwd: true })
  const fake = fakeContext([a, b])
  const originalA = path.dirname(a.snapshot.location.path)
  await deleter(fake.ctx).deleteSession({ sessionId: 'session-a', mode: 'trash', title: 'A' })
  await deleter(fake.ctx).deleteSession({ sessionId: 'session-b', mode: 'trash' })
  await assert.rejects(fs.access(originalA))

  const listed = await deleter(fake.ctx).listTrashEntries()
  const bySession = (rows) => rows.map((row) => [row.sessionId, row.title, row.cwd]).sort((left, right) => left[0].localeCompare(right[0]))
  assert.deepEqual(bySession(listed), bySession([
    { sessionId: 'session-b', title: null, cwd: null },
    { sessionId: 'session-a', title: 'A', cwd: '/home/user/project' },
  ]))
  assert.ok(Number.isFinite(Date.parse(listed[0].deletedAt)))

  const entryA = listed.find((entry) => entry.sessionId === 'session-a')
  const restored = await deleter(fake.ctx).restoreFromTrash(entryA.id)
  assert.equal(restored.sessionId, 'session-a')
  assert.equal(restored.workspaceId, 'ws-1')
  assert.ok(await fs.access(path.join(originalA, 'session.v4.jsonl.zstd')).then(() => true))
  assert.deepEqual(await fs.readdir(path.join(originalA)).then((names) => names.sort()), ['session.lock', 'session.v4.jsonl.zstd'])
  assert.equal((await stores.listTrash()).length, 1, 'the restored entry left the trash')
  assert.deepEqual(fake.workspaces[0].sessionIds, ['session-a'], 'the restored session rejoined its workspace')

  await assert.rejects(deleter(fake.ctx).restoreFromTrash(entryA.id), (e) => e.code === 'not-found')
  await assert.rejects(deleter(fake.ctx).restoreFromTrash('../etc'), (e) => e.code === 'invalid-request')

  // A restored id that already exists is refused, and the trash entry stays.
  const entryB = (await deleter(fake.ctx).listTrashEntries())[0]
  const restoredB = await deleter(fake.ctx).restoreFromTrash(entryB.id)
  assert.equal(restoredB.workspaceId, null, 'a session without a working directory stays ungrouped')

  await deleter(fake.ctx).deleteSession({ sessionId: 'session-a', mode: 'trash' })
  const again = await deleter(fake.ctx).listTrashEntries()
  assert.equal(again.length, 1)
  const purged = await deleter(fake.ctx).purgeTrashEntry(again[0].id)
  assert.equal(purged.removed, 1)
  assert.equal((await stores.listTrash()).length, 0)

  await deleter(fake.ctx).deleteSession({ sessionId: 'session-b', mode: 'trash' })
  const all = await deleter(fake.ctx).purgeTrashEntry()
  assert.equal(all.removed, 1)
  assert.equal((await stores.listTrash()).length, 0)
})

test('restore prefers the recorded workspace when several share a directory', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const a = await makeSession(root, { id: 'session-a' })
  const fake = fakeContext([a], {
    workspaces: [
      { id: 'ws-1', path: '/home/user/project', sessionIds: [] },
      { id: 'ws-2', path: '/home/user/project', sessionIds: ['session-a'] },
    ],
  })

  await deleter(fake.ctx).deleteSession({ sessionId: 'session-a', mode: 'trash' })
  const [entry] = await stores.listTrash()
  const meta = JSON.parse(await fs.readFile(path.join(entry.dir, '.session-deleter.json'), 'utf8'))
  assert.equal(meta.workspaceId, 'ws-2')

  const [listed] = await deleter(fake.ctx).listTrashEntries()
  const restored = await deleter(fake.ctx).restoreFromTrash(listed.id)
  assert.equal(restored.workspaceId, 'ws-2')
  assert.deepEqual(fake.workspaces[0].sessionIds, [])
  assert.deepEqual(fake.workspaces[1].sessionIds, ['session-a'])
})

test('restore falls back to directory lookup for legacy entries or a deleted workspace', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const legacy = await makeSession(root, { id: 'session-legacy' })
  const originalDir = path.dirname(legacy.snapshot.location.path)
  const entry = await stores.moveToTrash(originalDir, 'session-legacy')
  await stores.writeTrashMeta(entry, {
    sessionId: 'session-legacy',
    originalDir,
    title: 'legacy',
    cwd: legacy.header.cwd,
  })
  const legacyFake = fakeContext([legacy], {
    workspaces: [{ id: 'ws-1', path: '/home/user/project', sessionIds: [] }],
  })
  const restoredLegacy = await deleter(legacyFake.ctx).restoreFromTrash(path.basename(entry))
  assert.equal(restoredLegacy.workspaceId, 'ws-1')
  assert.deepEqual(legacyFake.workspaces[0].sessionIds, ['session-legacy'])

  const b = await makeSession(root, { id: 'session-b' })
  const ownerFake = fakeContext([b], {
    workspaces: [{ id: 'ws-2', path: '/home/user/project', sessionIds: ['session-b'] }],
  })
  await deleter(ownerFake.ctx).deleteSession({ sessionId: 'session-b', mode: 'trash' })
  const fallbackFake = fakeContext([b], {
    workspaces: [{ id: 'ws-1', path: '/home/user/project', sessionIds: [] }],
  })
  const bEntry = (await deleter(fallbackFake.ctx).listTrashEntries()).find((row) => row.sessionId === 'session-b')
  const restoredB = await deleter(fallbackFake.ctx).restoreFromTrash(bEntry.id)
  assert.equal(restoredB.workspaceId, 'ws-1')
  assert.deepEqual(fallbackFake.workspaces[0].sessionIds, ['session-b'])
})

test('restore creates a workspace when neither the recorded workspace nor its directory exists', async (t) => {
  const { root, stores, deleter } = await harness(t)
  const c = await makeSession(root, { id: 'session-c', cwd: '/home/user/other' })
  const ownerFake = fakeContext([c], {
    workspaces: [{ id: 'ws-gone', path: '/home/user/other', sessionIds: ['session-c'] }],
  })
  await deleter(ownerFake.ctx).deleteSession({ sessionId: 'session-c', mode: 'trash' })
  const [entry] = await stores.listTrash()
  const meta = JSON.parse(await fs.readFile(path.join(entry.dir, '.session-deleter.json'), 'utf8'))
  assert.equal(meta.workspaceId, 'ws-gone')

  const freshFake = fakeContext([c], { workspaces: [] })
  const [listed] = await deleter(freshFake.ctx).listTrashEntries()
  const restored = await deleter(freshFake.ctx).restoreFromTrash(listed.id)
  assert.ok(restored.workspaceId)
  assert.equal(freshFake.workspaces.length, 1)
  assert.equal(freshFake.workspaces[0].path, '/home/user/other')
  assert.deepEqual(freshFake.workspaces[0].sessionIds, ['session-c'])
})

test('trash entries expire after the retention window', async (t) => {
  const { root, stores } = await harness(t)
  const old = await makeSession(root, { id: 'session-old' })
  const fresh = await makeSession(root, { id: 'session-fresh' })
  const day = 86_400_000
  let clock = 1_000_000_000_000
  const timed = createStores({ dirs: { stateDir: path.join(root, 'state'), dataDir: path.join(root, 'data') }, now: () => clock })
  await timed.moveToTrash(path.dirname(old.snapshot.location.path), 'session-old')
  clock += 40 * day
  await timed.moveToTrash(path.dirname(fresh.snapshot.location.path), 'session-fresh')
  const deleter = createSessionDeleter({ ctx: fakeContext([]).ctx, stores: timed, logger: quiet, now: () => clock, config: { trashRetentionDays: 30 } })
  const purged = await deleter.purgeTrash()
  assert.equal(purged.length, 1)
  assert.match(purged[0], /session-old/)
  assert.equal((await stores.listTrash()).length, 1)
})
