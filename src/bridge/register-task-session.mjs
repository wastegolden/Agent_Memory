import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { noCaptureMarker, session } from '../antigravity/sessions.mjs'
import { openDatabase } from '../storage/database.mjs'
import { bridgeOptions, bridgeTarget } from './options.mjs'

export function registerTaskSession({conversationId, ...options}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) throw new Error('--conversation-id is required')
  // Bind the scope here. The MCP server supplies its current context on each public call.
  const {scope, databaseFile} = bridgeTarget(options)
  if (databaseFile === ':memory:') throw new Error('--db requires a persistent database file')
  const marker = noCaptureMarker(databaseFile, conversationId)
  const db = openDatabase(databaseFile)
  let published = false
  try {
    db.exec('BEGIN IMMEDIATE')
    const bound = session(db, conversationId)
    if (bound && (bound.role !== 'reader' || bound.scope !== scope))
      throw new Error('Conversation is already bound to a different role or scope')
    if (db.prepare('SELECT 1 FROM memory_queue WHERE sourceSessionId=? LIMIT 1').get(conversationId))
      throw new Error('Conversation already has queued evidence')
    if (db.prepare('SELECT 1 FROM transcript_cursor WHERE sourceSessionId=? AND consumed>0 LIMIT 1').get(conversationId))
      throw new Error('Conversation already has a consumed transcript')
    db.prepare('DELETE FROM transcript_ranges WHERE sourceSessionId=?').run(conversationId)
    db.prepare('DELETE FROM transcript_cursor WHERE sourceSessionId=?').run(conversationId)
    db.prepare(`INSERT INTO session_roles(conversationId,role,scope,no_capture) VALUES (?,'reader',?,1)
      ON CONFLICT(conversationId) DO UPDATE SET no_capture=1`).run(conversationId, scope)

    // A Stop unable to read SQLite must see the marker by the time registration commits.
    if (!existsSync(marker)) {
      mkdirSync(dirname(marker), {recursive: true, mode: 0o700})
      const temp = marker + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, '', {flag: 'wx', mode: 0o600})
        renameSync(temp, marker)
        published = true
      } finally { rmSync(temp, {force: true}) }
    }
    db.exec('COMMIT')
    return {status: 'OK', conversationId, scope}
  } catch (error) {
    if (published) rmSync(marker, {force: true})
    throw error
  } finally { db.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values} = parseArgs({options: {...bridgeOptions, 'conversation-id': {type: 'string'}}})
    const result = registerTaskSession({...values, conversationId: values['conversation-id']})
    process.stdout.write(JSON.stringify(result) + '\n')
  } catch (error) {
    process.stderr.write('agent-memory register-task-session: ' + error.message + '\n')
    process.exitCode = 1
  }
}
