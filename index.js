/**
 * Host half of dsh-session-deleter: the exact Fetch routes the browser half
 * calls (delete, list trash, restore, purge), plus the startup sweep that
 * finishes deferred deletions and expires old trash entries. The deletion
 * logic lives in ./lib/host so it can be tested with a fake context; this file
 * wires the Cordis services, Fetch routes, and response envelope to it.
 * @module dsh-session-deleter
 */
import os from 'node:os'
import path from 'node:path'
import { createSessionDeleter, DeleteError } from './lib/host/deleter.js'
import { createStores } from './lib/host/store.js'

export const inject = ['sessionPersistence', 'workspaceRegistry', 'storageDomain', 'agents', 'sessions', 'connection']

/** Route paths; the shared `/api` channel carries them, so only the owner Peer reaches them. */
export const ROUTES = {
  delete: '/api/session-deleter/delete',
  trash: '/api/session-deleter/trash',
  restore: '/api/session-deleter/restore',
  purge: '/api/session-deleter/purge',
}

/** HTTP status for each stable failure code. */
export const STATUS_OF = {
  'invalid-request': 400,
  'unsupported-storage': 400,
  'subagent-owned': 400,
  'unsafe-path': 400,
  'not-found': 404,
  active: 409,
  'session-exists': 409,
  'delete-failed': 500,
  'restore-failed': 500,
  internal: 500,
}

const NO_STORE = { 'cache-control': 'no-store' }

/**
 * Resolve the plugin's own directory under the DSH home (`data/session-deleter`:
 * the pending list and the trash). DSH's own path library knows the configured
 * home even when `DSH_HOME` is absent from the process environment; the
 * environment variable and `~/.dsh` are the fallbacks.
 * @returns Directories for the pending list and the trash (the same directory).
 */
export async function resolveDirs() {
  try {
    const home = await import('@deepseek-ai/dsh-home-paths')
    if (typeof home.dshPath === 'function') {
      const dir = home.dshPath('data', 'session-deleter')
      return { stateDir: dir, dataDir: dir }
    }
  } catch {
    // Not resolvable from this installation; fall back to the conventional home.
  }
  const base = path.join(process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'), 'data', 'session-deleter')
  return { stateDir: base, dataDir: base }
}

/** @returns A JSON `Response` for one failure. */
function failureResponse(error) {
  if (error instanceof DeleteError) {
    return Response.json(
      { error: { code: error.code, message: error.message, ...error.details } },
      { status: STATUS_OF[error.code] ?? 500, headers: NO_STORE },
    )
  }
  return Response.json(
    { error: { code: 'internal', message: String(error?.message ?? error) } },
    { status: STATUS_OF.internal, headers: NO_STORE },
  )
}

/**
 * Answer one JSON request as a Fetch `Response`.
 * @param request - Fetch request; a JSON body is read when the operation wants one.
 * @param operation - `(body) => result`; receives `undefined` for a body-less request.
 * @returns JSON success or `{ error: { code, message, ...details } }`.
 */
export async function handleJson(request, operation) {
  let body
  try {
    body = await request.json()
  } catch {
    body = undefined
  }
  try {
    return Response.json(await operation(body), { headers: NO_STORE })
  } catch (error) {
    return failureResponse(error)
  }
}

/**
 * Mount the routes and the startup sweep.
 * @param ctx - Host context carrying the injected services.
 * @param config - Row config: `trashRetentionDays`, `cascadeSubagents`.
 */
export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const stores = createStores({ dirs: resolveDirs() })
  const deleter = createSessionDeleter({ ctx, stores, config, logger })

  ctx.effect(() => {
    let active = true
    void deleter.start().then(
      () => { if (active) logger.info('session-deleter: ready') },
      (error) => { if (active) logger.warn(`session-deleter: startup sweep failed: ${String(error)}`) },
    )
    return () => { active = false }
  }, 'session-deleter.start')

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.id === undefined) return
    void deleter.sweep().catch((error) => logger.warn(`session-deleter: sweep after disposal failed: ${String(error)}`))
  })

  const route = (routePath, methods, operation, label) => ctx.effect(
    () => ctx.connection.fetch.register({
      path: routePath,
      methods,
      requestBody: 'buffered',
      fetch: (request) => handleJson(request, operation),
    }),
    `session-deleter.${label}`,
  )

  route(ROUTES.delete, ['POST'], (body) => deleter.deleteSession(body), 'route.delete')
  route(ROUTES.trash, ['GET'], () => deleter.listTrashEntries().then((entries) => ({ entries })), 'route.trash')
  route(ROUTES.restore, ['POST'], (body) => deleter.restoreFromTrash(body?.id), 'route.restore')
  route(ROUTES.purge, ['POST'], (body) => deleter.purgeTrashEntry(body?.id), 'route.purge')
}
