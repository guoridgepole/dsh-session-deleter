/**
 * The one implementation of session deletion. Both the HTTP entry point and
 * the startup sweep call it; it never touches a live session's files.
 *
 * Layers cleaned per session: the workspace registry (account, archive set,
 * pin set), the JSONL session directory (trash or permanent), and the
 * projection-cache row. A session whose Agent is still resident is hidden and
 * stopped instead, recorded as pending, and removed on a later sweep.
 * @module dsh-session-deleter/lib/host/deleter
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { assertSessionDir, sessionDirOfLocation } from './paths.js'
import { TRASH_META_FILE } from './store.js'

/** A deletion refused before anything changed; `code` maps to an HTTP status and a UI message. */
export class DeleteError extends Error {
  /**
   * @param code - Stable failure code.
   * @param message - Human-readable reason.
   * @param details - Structured context (activity list, session id).
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'DeleteError'
    this.code = code
    this.details = details
  }
}

const DEFAULTS = { trashRetentionDays: 30, cascadeSubagents: true }
const DAY_MS = 86_400_000

const asRecord = (value) => (value !== null && typeof value === 'object' ? value : {})

/**
 * Validate one deletion request.
 * @param request - `{ sessionId, mode, stopActivity?, dryRun?, title? }`.
 * @returns Normalized request.
 * @throws DeleteError `invalid-request`.
 */
export function normalizeRequest(request) {
  const body = asRecord(request)
  const { sessionId } = body
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256) {
    throw new DeleteError('invalid-request', 'sessionId must be a non-empty string of at most 256 characters')
  }
  if (body.mode !== 'trash' && body.mode !== 'permanent') {
    throw new DeleteError('invalid-request', 'mode must be "trash" or "permanent"')
  }
  const stopActivity = body.stopActivity === true
  const dryRun = body.dryRun === true
  const title = typeof body.title === 'string' ? body.title.slice(0, 500) : undefined
  return { sessionId, mode: body.mode, stopActivity, dryRun, title }
}

/**
 * Create the deletion service over a Cordis context.
 * @param options - Context with the DSH services, stores, filesystem, config, and logger.
 * @returns The deletion API.
 */
export function createSessionDeleter({ ctx, stores, fsx = fs, config = {}, logger = console, now = () => Date.now() }) {
  const options = { ...DEFAULTS, ...asRecord(config) }
  let sweeping = undefined

  const registry = () => ctx.workspaceRegistry
  const liveSession = (id) => ctx.sessions?.get(id)
  const isLive = (id) => liveSession(id) !== undefined || ctx.agents?.get(id) !== undefined
  const stat = (id) => ctx.sessionPersistence.stat(id)
  const headerOf = (snapshot, id) => snapshot?.header ?? liveSession(id)?.header

  /** @returns The workspace accounting for the session, or null when it is ungrouped. */
  function owningWorkspaceId(sessionId) {
    try {
      const reg = registry()
      return typeof reg?.resolveBySession === 'function'
        ? reg.resolveBySession(sessionId)?.id ?? null
        : null
    } catch (error) {
      logger.warn(`session-deleter: could not resolve the workspace of "${sessionId}": ${String(error)}`)
      return null
    }
  }

  /** @param sessionId - Session to ask every provider about. @returns The reported activity, in listener order. */
  async function activityOf(sessionId) {
    return ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  }

  /** @param sessionId - Root session. @returns It plus every subagent descendant, breadth-first. */
  async function expandTargets(sessionId, snapshot) {
    const targets = [{ sessionId, header: headerOf(snapshot, sessionId), child: false }]
    if (!options.cascadeSubagents) return targets
    const snapshots = await ctx.sessionPersistence.list()
    const seen = new Set([sessionId])
    let grew = true
    while (grew) {
      grew = false
      for (const entry of snapshots) {
        const header = entry?.header
        if (header === undefined || seen.has(header.id)) continue
        if (header.origin === 'subagent' && header.parentSession !== undefined && seen.has(header.parentSession)) {
          seen.add(header.id)
          targets.push({ sessionId: header.id, header, child: true })
          grew = true
        }
      }
    }
    return targets
  }

  /** Remove one session from every registry structure that can reference it. */
  async function detachFromRegistries(sessionId) {
    const reg = registry()
    if (reg.archivedSessionIds.includes(sessionId)) await reg.unarchiveSession(sessionId)
    if (reg.pinnedSessionIds.includes(sessionId)) await reg.unpinSession(sessionId)
    for (const workspace of reg.list()) await workspace.detachSession(sessionId)
  }

  /** @returns Whether a projection-cache row was removed. */
  async function clearProjectionCache(sessionId) {
    const domain = ctx.storageDomain?.get('session_projcache')
    if (domain === undefined) return false
    try {
      return await domain.table('sessions').delete(sessionId)
    } catch (error) {
      logger.warn(`session-deleter: projection cache cleanup failed for "${sessionId}": ${String(error)}`)
      return false
    }
  }

  /**
   * Remove a cold session's directory: into the trash, or for good.
   * @returns What happened to the files.
   * @throws DeleteError `unsupported-storage` or `unsafe-path` before touching anything.
   */
  async function removeFiles({ sessionId, snapshot, mode, meta }) {
    if (snapshot === undefined) return { files: 'absent' }
    const { location } = snapshot
    if (location !== undefined && location.kind !== 'jsonl') {
      throw new DeleteError(
        'unsupported-storage',
        `session "${sessionId}" is stored by the "${location.kind}" backend; only JSONL sessions can be deleted`,
        { sessionId },
      )
    }
    if (location === undefined) return { files: 'unmaterialized' }
    const dir = sessionDirOfLocation(location.path)
    const refusal = assertSessionDir(dir, sessionId)
    if (refusal !== undefined) throw new DeleteError('unsafe-path', `refusing to delete "${dir}": ${refusal}`, { sessionId, dir })
    const stats = await fsx.lstat(dir).catch((error) => {
      if (error?.code === 'ENOENT') return undefined
      throw error
    })
    if (stats === undefined) return { files: 'absent' }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new DeleteError('unsafe-path', `refusing to delete "${dir}": not a real directory`, { sessionId, dir })
    }
    if (mode === 'trash') {
      const entry = await stores.moveToTrash(dir, sessionId)
      await stores.writeTrashMeta(entry, { ...meta, sessionId, originalDir: dir })
      return { files: 'trashed', trashPath: entry }
    }
    await fsx.rm(dir, { recursive: true })
    return { files: 'deleted' }
  }

  /**
   * Hide a resident session: archive it (which gates further model steps and
   * asks every provider to stop its work), then drop it from its workspace.
   */
  async function hideLiveSession(sessionId, stopActivity) {
    const reg = registry()
    const wasArchived = reg.archivedSessionIds.includes(sessionId)
    await reg.archiveSession(sessionId, { stopActivity: true })
    if (wasArchived && stopActivity) {
      // An already archived session receives no stop dispatch from the registry.
      try {
        await ctx.parallel('workspace/session-stop', { sessionIds: [sessionId] })
      } catch (error) {
        logger.warn(`session-deleter: stopping "${sessionId}" failed: ${String(error)}`)
      }
    }
    for (const workspace of reg.list()) await workspace.detachSession(sessionId)
  }

  /** @returns The per-session outcome. */
  async function deleteTarget(target, { mode, stopActivity, title }) {
    const { sessionId } = target
    const snapshot = await stat(sessionId)
    const header = headerOf(snapshot, sessionId)
    const meta = {
      title: target.child ? undefined : title,
      cwd: header?.cwd ?? null,
      origin: header?.origin ?? null,
      wasArchived: registry().archivedSessionIds.includes(sessionId),
      workspaceId: owningWorkspaceId(sessionId),
    }
    if (isLive(sessionId)) {
      await hideLiveSession(sessionId, stopActivity)
      await stores.addPending({
        sessionId,
        mode,
        title: meta.title ?? null,
        cwd: meta.cwd,
        dir: snapshot?.location === undefined ? null : sessionDirOfLocation(snapshot.location.path),
        workspaceId: meta.workspaceId,
        requestedAt: new Date().toISOString(),
      })
      return { sessionId, child: target.child, status: 'deferred' }
    }
    const files = await removeFiles({ sessionId, snapshot, mode, meta })
    await clearProjectionCache(sessionId)
    await detachFromRegistries(sessionId)
    return {
      sessionId,
      child: target.child,
      status: files.files === 'trashed' ? 'trashed' : 'deleted',
      ...(files.trashPath === undefined ? {} : { trashPath: files.trashPath }),
    }
  }

  /**
   * Delete one session and (optionally) its subagent descendants.
   * @param request - `{ sessionId, mode, stopActivity?, dryRun?, title? }`.
   * @returns Outcome summary with per-session results.
   * @throws DeleteError for validation and work refusals, which happen before any target is changed.
   */
  async function deleteSession(request) {
    const { sessionId, mode, stopActivity, dryRun, title } = normalizeRequest(request)
    const snapshot = await stat(sessionId)
    if (snapshot === undefined && !isLive(sessionId)) {
      throw new DeleteError('not-found', `session "${sessionId}" does not exist`, { sessionId })
    }
    const header = headerOf(snapshot, sessionId)
    if (header?.origin === 'subagent') {
      throw new DeleteError(
        'subagent-owned',
        `session "${sessionId}" is a subagent session; delete its parent session instead`,
        { sessionId },
      )
    }
    if (snapshot?.location !== undefined && snapshot.location.kind !== 'jsonl') {
      throw new DeleteError(
        'unsupported-storage',
        `session "${sessionId}" is stored by the "${snapshot.location.kind}" backend; only JSONL sessions can be deleted`,
        { sessionId },
      )
    }
    const targets = await expandTargets(sessionId, snapshot)
    // A preview reports what would be deleted and which targets are live; it
    // must not trip the running-work refusal, which belongs to an actual run.
    if (dryRun) {
      return {
        status: 'preview',
        mode,
        sessionId,
        targets: targets.map((target) => ({
          sessionId: target.sessionId,
          child: target.child,
          live: isLive(target.sessionId),
        })),
      }
    }
    if (!stopActivity) {
      const activity = []
      for (const target of targets) {
        if (!isLive(target.sessionId)) continue
        const reported = await activityOf(target.sessionId)
        if (reported.length > 0) activity.push({ sessionId: target.sessionId, activity: reported })
      }
      if (activity.length > 0) {
        throw new DeleteError('active', 'the session still has running work', { sessionId, activity })
      }
    }
    const results = []
    for (const target of targets) {
      try {
        results.push(await deleteTarget(target, { mode, stopActivity, title }))
      } catch (error) {
        if (error instanceof DeleteError) throw error
        throw new DeleteError('delete-failed', String(error?.message ?? error), { sessionId, cause: error })
      }
    }
    const deferred = results.filter((result) => result.status === 'deferred')
    const status = deferred.length === results.length
      ? 'deferred'
      : deferred.length > 0 ? 'partial' : mode === 'trash' ? 'trashed' : 'deleted'
    return { status, mode, sessionId, targets: results }
  }

  /**
   * Remove every pending session whose Agent is gone. Called at startup and
   * whenever an agent is disposed; overlapping calls share one run.
   * @returns The sessions removed in this run.
   */
  function sweep() {
    if (sweeping !== undefined) return sweeping
    sweeping = (async () => {
      const removed = []
      for (const record of await stores.listPending()) {
        const { sessionId } = record
        if (isLive(sessionId)) {
          logger.info(`session-deleter: session "${sessionId}" is still resident; removal stays pending`)
          continue
        }
        try {
          const snapshot = await stat(sessionId)
          const files = await removeFiles({ sessionId, snapshot, mode: record.mode, meta: record })
          await clearProjectionCache(sessionId)
          await detachFromRegistries(sessionId)
          await stores.removePending(sessionId)
          removed.push({ sessionId, files: files.files })
          logger.info(`session-deleter: removed pending session "${sessionId}" (${files.files})`)
        } catch (error) {
          logger.warn(`session-deleter: pending session "${sessionId}" was not removed: ${String(error)}`)
        }
      }
      return removed
    })().finally(() => {
      sweeping = undefined
    })
    return sweeping
  }

  /** @returns Trash entries removed because they exceeded the retention window. */
  async function purgeTrash() {
    const days = Number(options.trashRetentionDays)
    if (!Number.isFinite(days) || days <= 0) return []
    const cutoff = now() - days * DAY_MS
    const purged = []
    for (const entry of await stores.listTrash()) {
      if (entry.deletedAt >= cutoff) continue
      try {
        await stores.removeTrashEntry(entry.dir)
        purged.push(entry.dir)
      } catch (error) {
        logger.warn(`session-deleter: could not purge trash entry "${entry.name}": ${String(error)}`)
      }
    }
    return purged
  }

  /** @returns The trash as the management page lists it, newest first. */
  async function listTrashEntries() {
    const entries = await stores.listTrash()
    return entries
      .map((entry) => ({
        id: entry.name,
        sessionId: typeof entry.meta?.sessionId === 'string' ? entry.meta.sessionId : null,
        title: typeof entry.meta?.title === 'string' && entry.meta.title !== '' ? entry.meta.title : null,
        cwd: typeof entry.meta?.cwd === 'string' ? entry.meta.cwd : null,
        originalDir: typeof entry.meta?.originalDir === 'string' ? entry.meta.originalDir : null,
        deletedAt: new Date(entry.deletedAt).toISOString(),
      }))
      .sort((left, right) => right.deletedAt.localeCompare(left.deletedAt))
  }

  /**
   * Move a trashed session back to its recorded directory and re-attach it to
   * its workspace. Refuses when a session with that id already exists.
   * @param id - Trash entry name from {@link listTrashEntries}.
   * @returns The restored session and its workspace, when one owns the directory.
   * @throws DeleteError `not-found`, `session-exists`, `unsafe-path`, or `restore-failed`.
   */
  async function restoreFromTrash(id) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 512 || id.includes('/') || id.includes('\\')) {
      throw new DeleteError('invalid-request', 'id must be a trash entry name')
    }
    const entry = (await stores.listTrash()).find((candidate) => candidate.name === id)
    if (entry === undefined) throw new DeleteError('not-found', `trash entry "${id}" does not exist`, { id })
    const sessionId = entry.meta?.sessionId
    const originalDir = entry.meta?.originalDir
    if (typeof sessionId !== 'string' || typeof originalDir !== 'string') {
      throw new DeleteError('restore-failed', `trash entry "${id}" has no restore information`, { id })
    }
    if ((await stat(sessionId)) !== undefined) {
      throw new DeleteError('session-exists', `session "${sessionId}" already exists; restore is not possible`, { id, sessionId })
    }
    const refusal = assertSessionDir(originalDir, sessionId)
    if (refusal !== undefined) throw new DeleteError('unsafe-path', `refusing to restore into "${originalDir}": ${refusal}`, { id })
    await fsx.mkdir(originalDir, { recursive: true })
    for (const name of await fsx.readdir(entry.dir)) {
      if (name === TRASH_META_FILE) continue
      const from = path.join(entry.dir, name)
      const to = path.join(originalDir, name)
      try {
        await fsx.rename(from, to)
      } catch (error) {
        if (error?.code !== 'EXDEV') throw error
        await fsx.copyFile(from, to)
        await fsx.rm(from, { recursive: true, force: true })
      }
    }
    await stores.removeTrashEntry(entry.dir)

    let workspaceId = null
    const cwd = typeof entry.meta.cwd === 'string' ? entry.meta.cwd : null
    const recordedWorkspaceId = typeof entry.meta.workspaceId === 'string' && entry.meta.workspaceId !== ''
      ? entry.meta.workspaceId
      : null
    if (cwd !== null || recordedWorkspaceId !== null) {
      try {
        const reg = registry()
        let workspace = recordedWorkspaceId !== null && typeof reg.get === 'function'
          ? reg.get(recordedWorkspaceId)
          : undefined
        if (workspace === undefined && cwd !== null) {
          workspace = await reg.resolveByPath(cwd)
          if (workspace === undefined) workspace = await reg.create(cwd)
        }
        if (workspace !== undefined) {
          await workspace.attachSession(sessionId)
          workspaceId = workspace.id
        } else if (recordedWorkspaceId !== null) {
          logger.warn(`session-deleter: workspace "${recordedWorkspaceId}" of session "${sessionId}" no longer exists`)
        }
      } catch (error) {
        logger.warn(`session-deleter: session "${sessionId}" restored but not re-attached to a workspace: ${String(error)}`)
      }
    }
    logger.info(`session-deleter: restored session "${sessionId}" from the trash${workspaceId === null ? '' : ` into workspace "${workspaceId}"`}`)
    return { sessionId, workspaceId, originalDir }
  }

  /**
   * Delete trash entries for good.
   * @param id - One entry name, or `undefined` for every entry.
   * @returns How many entries were removed.
   */
  async function purgeTrashEntry(id) {
    if (id !== undefined && (typeof id !== 'string' || id.length === 0 || id.length > 512 || id.includes('/') || id.includes('\\'))) {
      throw new DeleteError('invalid-request', 'id must be a trash entry name')
    }
    const entries = await stores.listTrash()
    const targets = id === undefined ? entries : entries.filter((entry) => entry.name === id)
    if (id !== undefined && targets.length === 0) throw new DeleteError('not-found', `trash entry "${id}" does not exist`, { id })
    let removed = 0
    for (const entry of targets) {
      await stores.removeTrashEntry(entry.dir)
      removed += 1
    }
    return { removed }
  }

  /** Startup: finish deferred deletions, then expire old trash. */
  async function start() {
    await sweep()
    await purgeTrash()
  }

  return { deleteSession, sweep, purgeTrash, start, options, listTrashEntries, restoreFromTrash, purgeTrashEntry }
}
