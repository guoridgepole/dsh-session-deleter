/**
 * Plugin-owned durable state: the list of sessions whose files are still to be
 * removed (two-phase deletion of live sessions) and the trash directory.
 * Both live under the DSH home so they follow the configured data root.
 * @module dsh-session-deleter/lib/host/store
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { encodeSegment } from './paths.js'

/** Sidecar file inside a trash entry that records where the session came from. */
export const TRASH_META_FILE = '.session-deleter.json'
const TRASH_ENTRY = /^(\d{10,})_[^/\\]+$/

/**
 * Create the pending list and trash stores.
 * @param options - Directory pair (or a promise of one), filesystem, and clock (injectable for tests).
 * @returns The store API.
 */
export function createStores({ dirs, fsx = fs, now = () => Date.now() }) {
  let pendingChain = Promise.resolve()
  const runExclusive = (operation) => {
    const run = pendingChain.then(operation, operation)
    pendingChain = run.then(() => undefined, () => undefined)
    return run
  }
  const pendingFile = async () => path.join((await dirs).stateDir, 'pending.json')
  const trashDir = async () => path.join((await dirs).dataDir, 'trash')

  async function readPending() {
    const file = await pendingFile()
    let text
    try {
      text = await fsx.readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const parsed = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry) => typeof entry?.sessionId === 'string')
  }

  async function writePending(list) {
    const file = await pendingFile()
    await fsx.mkdir(path.dirname(file), { recursive: true })
    const temp = `${file}.tmp-${process.pid}-${now()}`
    await fsx.writeFile(temp, JSON.stringify(list, null, 2) + '\n', 'utf8')
    await fsx.rename(temp, file)
  }

  return {
    /** @returns Every pending deletion record. */
    listPending() {
      return runExclusive(readPending)
    },

    /** @param record - Pending deletion record; replaces any record for the same session. */
    addPending(record) {
      return runExclusive(async () => {
        const list = await readPending()
        const next = list.filter((entry) => entry.sessionId !== record.sessionId)
        next.push(record)
        await writePending(next)
      })
    },

    /** @param sessionId - Session whose deletion finished. */
    removePending(sessionId) {
      return runExclusive(async () => {
        const list = await readPending()
        const next = list.filter((entry) => entry.sessionId !== sessionId)
        if (next.length !== list.length) await writePending(next)
      })
    },

    /**
     * Move a session directory into the trash under a unique name.
     * @param sessionDir - Verified session directory.
     * @param sessionId - Session id, encoded into the entry name.
     * @returns The trash entry path.
     */
    async moveToTrash(sessionDir, sessionId) {
      const root = await trashDir()
      await fsx.mkdir(root, { recursive: true })
      const stamp = now()
      let lastError
      for (let attempt = 0; attempt < 8; attempt++) {
        const suffix = attempt === 0 ? '' : `-${attempt}`
        const dest = path.join(root, `${stamp}${suffix}_${encodeSegment(sessionId)}`)
        try {
          await fsx.rename(sessionDir, dest)
          return dest
        } catch (error) {
          lastError = error
          if (error?.code !== 'ENOTEMPTY' && error?.code !== 'EEXIST') throw error
        }
      }
      throw lastError
    },

    /**
     * Write the sidecar that records where a trashed session came from.
     * @param entryDir - Trash entry directory.
     * @param meta - Provenance fields; `sessionId`, `originalDir` and `deletedAt` are always set.
     */
    async writeTrashMeta(entryDir, meta) {
      await fsx.writeFile(
        path.join(entryDir, TRASH_META_FILE),
        JSON.stringify({ ...meta, sessionId: meta.sessionId, originalDir: meta.originalDir, deletedAt: new Date(now()).toISOString() }, null, 2) + '\n',
        'utf8',
      )
    },

    /** @returns Every trash entry with its deletion time and recorded provenance. */
    async listTrash() {
      const root = await trashDir()
      let names
      try {
        names = await fsx.readdir(root)
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const entries = []
      for (const name of names) {
        const match = TRASH_ENTRY.exec(name)
        if (match === null) continue
        const dir = path.join(root, name)
        const meta = await readMeta(fsx, dir)
        entries.push({ dir, name, deletedAt: Number(match[1]), meta })
      }
      return entries
    },

    /** Remove one trash entry directory for good. */
    async removeTrashEntry(dir) {
      await fsx.rm(dir, { recursive: true, force: true })
    },
  }
}

/** @returns The parsed sidecar of a trash entry, or null when it is missing or unreadable. */
async function readMeta(fsx, entryDir) {
  try {
    const text = await fsx.readFile(path.join(entryDir, TRASH_META_FILE), 'utf8')
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}
