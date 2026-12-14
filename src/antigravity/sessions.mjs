import { organizerName } from './identity.mjs'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const safeId = value => typeof value === 'string' && value.length > 0 && !/[/\\]|\.\./.test(value) && basename(value) === value

export function noCaptureMarker(databaseFile, conversationId) {
  return join(dirname(databaseFile), 'no-capture', basename(databaseFile),
    createHash('sha256').update(conversationId).digest('hex'))
}

export function session(db, id) {
  return db.prepare('SELECT * FROM session_roles WHERE conversationId=?').get(id)
}

export function agentNameOf(meta) {
  const direct = meta?.['antigravity.google/agent_name']
  if (typeof direct === 'string' && direct) return direct
  const id = meta?.['antigravity.google/conversation_id']
  const parent = meta?.['antigravity.google/parent_conversation_id'] || meta?.['antigravity.google/root_conversation_id']
  const artifactsDir = meta?.['antigravity.google/artifacts_dir']
  if (!safeId(id) || !safeId(parent) || id === parent || typeof artifactsDir !== 'string' || !artifactsDir) return undefined
  if (basename(artifactsDir) !== id) return undefined
  try {
    const file = join(dirname(artifactsDir), parent, '.system_generated', 'subagents', id + '.json')
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data?.conversationId !== id) return undefined
    const name = data?.subagentDescriptor?.typeName
    return typeof name === 'string' && name ? name : undefined
  } catch {
    return undefined
  }
}

// Authority comes from the host's per-call metadata, outside the model's tool arguments.
export function organizerSession(db, meta) {
  const id = meta?.['antigravity.google/conversation_id']
  const parentId = meta?.['antigravity.google/parent_conversation_id']
  const rootId = meta?.['antigravity.google/root_conversation_id']
  const parent = parentId || rootId
  if (typeof id !== 'string' || !id || typeof parent !== 'string' || !parent || id === parent ||
      (rootId && rootId !== parent) ||
      agentNameOf(meta) !== organizerName) return null
  db.exec('BEGIN IMMEDIATE')
  try {
    const bound = session(db, parent)
    const child = session(db, id)
    if (bound?.no_capture || child?.no_capture) return null
    const parentConfirmed = bound?.role === 'owner' || (bound?.role === 'reader' && rootId === parent)
    const alreadyBound = child?.role === 'organizer' && child.scope === bound?.scope
    if (!parentConfirmed || (child && child.role !== 'reader' && !alreadyBound)) return null
    if (!alreadyBound) {
      if (db.prepare('SELECT 1 FROM memory_queue WHERE sourceSessionId=? LIMIT 1').get(id)) return null
      // A child can receive a private SessionStart scope before the host identifies its parent.
      // Retire unconsumed captures with the provisional session. Later markers recheck role.
      db.prepare('DELETE FROM transcript_ranges WHERE sourceSessionId=?').run(id)
      db.prepare('DELETE FROM transcript_cursor WHERE sourceSessionId=?').run(id)
      db.prepare(`INSERT INTO session_roles (conversationId,role,scope) VALUES (?,'organizer',?)
        ON CONFLICT(conversationId) DO UPDATE SET role='organizer',scope=excluded.scope,
        seen_rev=-1,snapshot='[]'`).run(id, bound.scope)
    }
    if (bound.role === 'reader') db.prepare("UPDATE session_roles SET role='owner' WHERE conversationId=?").run(parent)
    db.exec('COMMIT')
    return { role: 'organizer', scope: bound.scope }
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
}
