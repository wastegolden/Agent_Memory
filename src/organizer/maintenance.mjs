import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { openDatabase } from '../storage/database.mjs'
import { repairEvents } from './queue.mjs'
import { settings } from './settings.mjs'

// Inspect all three layers without draining a marker, opening a transcript or printing source text.
export function backlog(db, scope, now = Date.now()) {
  const file = db.prepare('PRAGMA database_list').get().file
  const directory = file && join(dirname(file),'pending-stops',basename(file))
  const stops = []
  let unreadable = 0
  if (directory && existsSync(directory)) {
    for (const name of readdirSync(directory).filter(name => name.endsWith('.json'))) {
      try {
        const marker = JSON.parse(readFileSync(join(directory,name),'utf8'))
        if (marker.scope === scope) stops.push(Number(marker.stamp.split('-')[0]))
      } catch { unreadable++ }
    }
  }
  const queue = db.prepare(`SELECT count(*) AS queued,count(*) FILTER (WHERE urgent=1) AS urgent,
    count(*) FILTER (WHERE retry_count>0) AS retrying,
    count(*) FILTER (WHERE leaseUntil>?) AS leased,min(coalesce(observed_at,queued_at)) AS oldest
    FROM memory_queue WHERE scope=? AND done=0`).get(now,scope)
  const cursor = db.prepare(`SELECT coalesce(sum(captured-consumed),0) AS unreadBytes, min(stamp) AS stamp
    FROM transcript_cursor WHERE scope=? AND consumed<captured`).get(scope)
  const oldest = Math.min(...[...stops,Date.parse(queue.oldest),Number(cursor.stamp?.split('-')[0])].filter(Number.isFinite))
  const agyActive = Boolean(db.prepare('SELECT 1 FROM organizer_daemons WHERE scope=? AND active_until>?').get(scope,now))
  return {stops:stops.length,unreadableMarkers:unreadable,queued:queue.queued,urgent:queue.urgent,agyActive,
    retrying:queue.retrying,leased:queue.leased,
    unreadBytes:cursor.unreadBytes, oldestAgeMs:Number.isFinite(oldest) ? Math.max(0,now-oldest) : null}
}

export function maintain(db, scope, {clearDone = false, now = new Date().toISOString()} = {}) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const expired = db.prepare(`UPDATE short_items SET status='archived',version=version+1,updated_at=?
      WHERE scope=? AND (status='expired' OR (status IN ('open','done') AND expires_at<=?))`).run(now,scope,now).changes
    if (expired) db.prepare(`INSERT INTO list_revisions(scope,rev) VALUES (?,1)
      ON CONFLICT(scope) DO UPDATE SET rev=rev+1`).run(scope)
    const cleared = clearDone ? db.prepare(`UPDATE memory_queue SET text='',quotes='[]'
      WHERE scope=? AND done=1 AND text<>''`).run(scope).changes : 0
    db.exec('COMMIT')
    return {expired,cleared}
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let db
  try {
    const {values} = parseArgs({options:{scope:{type:'string'},db:{type:'string'},repair:{type:'boolean'},
      expire:{type:'boolean'},'clear-done':{type:'boolean'},upgrade:{type:'boolean'}}})
    const config = settings()
    const scope = values.scope?.trim() || config.scope
    const file = values.db || config.databaseFile
    if (!scope || !existsSync(file) || (config.scope && scope !== config.scope)) throw Error('Invalid target')
    db = openDatabase(file,{readOnly:!(values.repair || values.expire || values['clear-done'] || values.upgrade)})
    const repaired = values.repair && repairEvents(db,scope)
    const maintenance = (values.expire || values['clear-done']) && maintain(db,scope,{clearDone:values['clear-done']})
    console.log(JSON.stringify({repaired,maintenance,backlog:backlog(db,scope)}))
  } catch {
    console.error('Maintenance failed. Check --scope, the existing database and its schema.')
    process.exitCode = 1
  } finally { db?.close() }
}
