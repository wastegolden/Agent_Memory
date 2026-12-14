import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { openDatabase } from '../storage/database.mjs'
import { drainActivity, repairEvents, reviewBusy } from './queue.mjs'
import { LOCAL } from '../storage/policy.mjs'
import { settings } from './settings.mjs'
import { inspectMemory } from './metamemory.mjs'
import { replayOnce } from './replay.mjs'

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
  const queue = db.prepare(`SELECT count(*) AS queued,count(*) FILTER (WHERE urgent>0) AS urgent,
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
    if (reviewBusy(db,scope)) return {status:'BUSY',expired:0,cleared:0}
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
      inspect:{type:'string'},kind:{type:'string'},version:{type:'string'},run:{type:'string'},review:{type:'string'},
      'resolve-request':{type:'string'},'release-foreground':{type:'string'},
      expire:{type:'boolean'},'clear-done':{type:'boolean'},upgrade:{type:'boolean'}}})
    const config = settings()
    const scope = values.scope?.trim() || config.scope
    const file = values.db || config.databaseFile
    if (!scope || !existsSync(file) || (config.scope && scope !== config.scope)) throw Error('Invalid target')
    const resolve = values['resolve-request'], release = values['release-foreground']
    if (resolve!==undefined || release!==undefined) {
      if (config.destination!==LOCAL || (resolve!==undefined && release!==undefined)) throw Error('Local operator required')
      db = openDatabase(file)
      drainActivity(db,scope)
      if (resolve!==undefined) {
        if (!/^[1-9]\d*$/.test(resolve) || !Number.isSafeInteger(Number(resolve))) throw Error('Invalid request')
        const result = db.prepare(`UPDATE memory_queue SET done=1,batchId=NULL,consumerId=NULL,leaseUntil=NULL
          WHERE scope=? AND id=? AND done=0 AND urgent>=2 AND authorRole='owner' AND origin_kind='user_input'
            AND (leaseUntil IS NULL OR leaseUntil<=?)`).run(scope,Number(resolve),Date.now())
        console.log(JSON.stringify({status:result.changes?'RESOLVED':'NOT_PENDING',id:Number(resolve)}))
      } else {
        const result = db.prepare(`DELETE FROM foreground_activity WHERE scope=? AND conversation_id=?
          AND active_until<=?`).run(scope,release,Date.now())
        console.log(JSON.stringify({status:result.changes?'RELEASED':'NOT_OVERDUE'}))
      }
    } else if (values.inspect !== undefined) {
      if (!config.initiative) throw Error('Disabled')
      db = openDatabase(file,{readOnly:true})
      console.log(JSON.stringify(inspectMemory(db,{...config,scope},{id:values.inspect,kind:values.kind,
        version:values.version === undefined ? undefined : Number(values.version),runId:values.run})))
    } else if (values.review !== undefined) {
      if (!config.initiative || !['idle','sleep','auto'].includes(values.review)) throw Error('Invalid review')
      db = openDatabase(file)
      console.log(JSON.stringify(replayOnce(db,{...config,scope},{mode:values.review})))
    } else {
      db = openDatabase(file,{readOnly:!(values.repair || values.expire || values['clear-done'] || values.upgrade)})
      const repaired = values.repair && repairEvents(db,scope)
      const maintenance = (values.expire || values['clear-done']) && maintain(db,scope,{clearDone:values['clear-done']})
      const local = config.destination===LOCAL && {
        pendingRequests:db.prepare(`SELECT id,CASE WHEN urgent=3 THEN 'authorization' ELSE 'revision' END AS kind
          FROM memory_queue WHERE scope=? AND done=0 AND urgent>=2 ORDER BY id`).all(scope),
        overdue:db.prepare('SELECT conversation_id AS conversationId FROM foreground_activity WHERE scope=? AND active_until<=?')
          .all(scope,Date.now())
      }
      console.log(JSON.stringify({repaired,maintenance,backlog:backlog(db,scope),...local}))
    }
  } catch {
    console.error('Maintenance failed. Check --scope, the existing database and its schema.')
    process.exitCode = 1
  } finally { db?.close() }
}
