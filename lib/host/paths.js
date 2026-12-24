/**
 * Path helpers shared by the Host deletion flow. The segment encoding mirrors
 * the JSONL persistence backend so a session directory can be verified
 * against the session id it claims to hold before anything is removed.
 * @module dsh-session-deleter/lib/host/paths
 */
import path from 'node:path'

const SAFE_UNIT = /^[A-Za-z0-9._-]$/

/**
 * Encode a string as one injective, filesystem-safe path segment (same rules
 * as the JSONL backend's `encodeSegment`).
 * @param raw - Non-empty string.
 * @returns The escaped segment.
 */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && SAFE_UNIT.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** A JSONL project directory: `--<slug>--`, or the `_no-cwd` fallback. */
const PROJECT_DIR = /^--[^/\\]*--$/

/**
 * Verify that a directory really is the JSONL storage directory of one session.
 * The path comes from the persistence backend, so this guards against bugs and
 * layout surprises rather than hostile input; any doubt refuses.
 * @param dir - Candidate session directory.
 * @param sessionId - Session id the directory must encode.
 * @returns A refusal reason, or `undefined` when the directory is acceptable.
 */
export function assertSessionDir(dir, sessionId) {
  const abs = path.resolve(dir)
  const name = path.basename(abs)
  if (name !== encodeSegment(sessionId)) {
    return `directory name "${name}" does not match session id "${sessionId}"`
  }
  const parent = path.basename(path.dirname(abs))
  if (parent !== '_no-cwd' && !PROJECT_DIR.test(parent)) {
    return `parent directory "${parent}" is not a session project directory`
  }
  if (abs === path.parse(abs).root) return 'refusing the filesystem root'
  return undefined
}

/**
 * The session directory that holds a backend artifact path.
 * @param locationPath - `SessionLocation.path` of a persisted session.
 * @returns The directory containing the artifact.
 */
export function sessionDirOfLocation(locationPath) {
  return path.dirname(path.resolve(locationPath))
}
