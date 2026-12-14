import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { LOCAL, allPurposes, restrictPurposes } from '../storage/policy.mjs'

const authors = ['owner', 'worker', 'external']

// Only direct owner input can interrupt another batch. This is a scheduling and
// visibility signal, never authority to infer a target or alter a record.
function priority(text,workSleep=false) {
  const request = text.trim().replace(/^(?:(?:请你|请|麻烦你|麻烦|帮我|我希望你|我想让你|现在)\s*)+|^please\s+/iu,'')
  if (/^(?:(?:撤销|撤回|取消|收回|停止|不再)(?:.{0,32})(?:授权|权限|许可|共享|分享|上传|云端使用)|(?:revoke|withdraw|cancel)\b.{0,50}\b(?:consent|permission|access|authori[sz]ation)\b)/iu.test(request)) return 3
  if (/^(?:忘掉|忘记|更正|纠正|删除记忆|更新记忆|撤销记忆|(?:forget|correct|update (?:my |the )?memory)\b)/iu.test(request)) return 2
  if (workSleep && /^(?:(?:更新|变更|补充|新增|修改)(?:工作)?(?:指令|知识|事实|登记|规则)|(?:工作)?(?:指令|登记)更新)(?:[：:，,\s]|$)/u.test(request)) return 1
  return /^(?:记住|记下|记一下|remember\b)/iu.test(request) ? 1 : 0
}

function releaseOrdinary(db, scope, threshold = 1) {
  db.prepare(`UPDATE memory_queue SET batchId=NULL,consumerId=NULL,leaseUntil=NULL
    WHERE scope=? AND done=0 AND urgent<? AND batchId IS NOT NULL`).run(scope,threshold)
}

export function initQueue(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_queue (
      id INTEGER PRIMARY KEY, scope TEXT NOT NULL, authorRole TEXT NOT NULL,
      sourceSessionId TEXT NOT NULL, sourceId TEXT NOT NULL, text TEXT NOT NULL,
      batchId TEXT, consumerId TEXT, leaseUntil INTEGER, done INTEGER NOT NULL DEFAULT 0,
      retry_after INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0,
      origin_kind TEXT NOT NULL DEFAULT 'unknown',quotes TEXT NOT NULL DEFAULT '[]',queued_at TEXT,
      observed_at TEXT,purposes INTEGER NOT NULL DEFAULT 1,urgent INTEGER NOT NULL DEFAULT 0,
      UNIQUE(scope,sourceSessionId,sourceId)
    );
    CREATE INDEX IF NOT EXISTS queue_pending ON memory_queue(scope,done,id);
    CREATE INDEX IF NOT EXISTS queue_batch ON memory_queue(batchId);
    CREATE TABLE IF NOT EXISTS transcript_cursor (
      scope TEXT NOT NULL, sourceSessionId TEXT NOT NULL, path TEXT NOT NULL,
      generation TEXT NOT NULL, fileId TEXT NOT NULL, captured INTEGER NOT NULL, consumed INTEGER NOT NULL,
      stamp TEXT NOT NULL,
      PRIMARY KEY(scope,sourceSessionId)
    );
    CREATE TABLE IF NOT EXISTS transcript_ranges (
      scope TEXT NOT NULL, sourceSessionId TEXT NOT NULL, generation TEXT NOT NULL,
      endByte INTEGER NOT NULL, authorRole TEXT NOT NULL, purposes INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(scope,sourceSessionId,generation,endByte)
    );`)
}

function transaction(db, action) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = action()
    db.exec('COMMIT')
    return value
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function enqueue(db, {scope, authorRole, sourceSessionId, sourceId, text, workSleep=false,
  originKind = 'unknown', observedAt = null, quotes = [], purposes = LOCAL}) {
  if (![scope, sourceSessionId, sourceId, text].every(v => typeof v === 'string' && v.trim()) ||
      !authors.includes(authorRole) || !['unknown','user_input','model_output'].includes(originKind) ||
      !Number.isInteger(purposes) || !(purposes & LOCAL) || purposes < 1 || purposes > allPurposes ||
      !Array.isArray(quotes) || !quotes.every(q => typeof q === 'string')) throw new Error('Invalid source event')
  if (originKind === 'model_output' && authorRole === 'owner') authorRole = 'worker'
  purposes = restrictPurposes(purposes,[text,...quotes].join('\n'))
  const urgent = authorRole === 'owner' && originKind === 'user_input' ? priority(text,workSleep && !quotes.length) : 0
  const inserted = db.prepare(`INSERT INTO memory_queue(scope,authorRole,sourceSessionId,sourceId,text,origin_kind,observed_at,quotes,queued_at,purposes,urgent)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,sourceSessionId,sourceId) DO NOTHING`)
    .run(scope, authorRole, sourceSessionId, sourceId, text, originKind,
      observedAt == null ? null : new Date(observedAt).toISOString(), JSON.stringify(quotes),new Date().toISOString(),
      urgent===3 ? LOCAL : purposes,urgent)
  if (inserted.changes && urgent>=2) releaseOrdinary(db,scope,urgent)
  return db.prepare('SELECT id FROM memory_queue WHERE scope=? AND sourceSessionId=? AND sourceId=?')
    .get(scope, sourceSessionId, sourceId).id
}

function fileId(stat) { return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` }

function markerDirectory(database) {
  const file = typeof database === 'string' ? database : database.prepare('PRAGMA database_list').get().file
  return file && join(dirname(file), 'pending-stops', basename(file))
}

// The hook may encounter a locked SQLite writer. Publish the transition first,
// just like a Stop boundary, and fold it into SQLite on the next writable pass.
function activityMarkers(db,scope) {
  const directory = markerDirectory(db)
  if (!directory) return []
  let names
  try { names = readdirSync(directory) } catch (e) {
    if (e.code==='ENOENT') return []
    throw e
  }
  const markers = []
  for (const name of names.filter(n=>n.endsWith('.activity')).sort()) {
    const path = join(directory,name)
    try {
      const event = JSON.parse(readFileSync(path,'utf8'))
      if (!scope || scope===event.scope) markers.push({path,...event})
    } catch (e) { if (e.code!=='ENOENT') throw e }
  }
  return markers
}

export function publishActivity(file, scope, id, active, maxWaitMs, hold = false) {
  const directory = markerDirectory(file)
  mkdirSync(directory,{recursive:true,mode:0o700})
  const path = join(directory,process.hrtime.bigint().toString().padStart(21,'0')+'-'+randomUUID())
  writeFileSync(path+'.tmp',JSON.stringify({id,scope,active,hold,reviewAt:Date.now()+maxWaitMs}),{flag:'wx',mode:0o600})
  renameSync(path+'.tmp',path+'.activity')
}

export function drainActivity(db,scope) {
  const markers = activityMarkers(db,scope)
  if (!markers.length) return
  transaction(db,()=>{
    for (const event of markers) {
      if (event.active) {
        db.prepare(`INSERT INTO foreground_activity VALUES(?,?,?) ON CONFLICT(conversation_id)
          DO UPDATE SET active_until=excluded.active_until`).run(event.id,event.scope,event.reviewAt)
        if (event.hold) {
          db.exec(`CREATE TABLE IF NOT EXISTS foreground_requests (
            conversation_id TEXT PRIMARY KEY REFERENCES foreground_activity(conversation_id) ON DELETE CASCADE)`)
          db.prepare('INSERT OR IGNORE INTO foreground_requests VALUES(?)').run(event.id)
        }
      } else db.prepare('DELETE FROM foreground_activity WHERE scope=? AND conversation_id=?').run(event.scope,event.id)
      releaseOrdinary(db,event.scope,event.hold ? 3 : 1)
    }
  })
  for (const {path} of markers) rmSync(path,{force:true})
}

export function foregroundBusy(db,scope) {
  return !!db.prepare('SELECT 1 FROM foreground_activity WHERE scope=? LIMIT 1').get(scope) ||
    activityMarkers(db,scope).length>0
}

// A review occupies only the background slot, never foreground access. Older
// and standalone databases need no schema migration to test this guard.
export function reviewBusy(db,scope) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_review_slots'").get()) return false
  const row = db.prepare('SELECT pid FROM memory_review_slots WHERE scope=? AND lease_until>?').get(scope,Date.now())
  if (!row) return false
  if (row.pid===process.pid) return true
  // Signal zero is a liveness check. An inaccessible owner retains its lease.
  try { process.kill(row.pid,0); return true }
  catch (error) { return error.code!=='ESRCH' }
}

function foregroundRequest(db,scope) {
  return activityMarkers(db,scope).some(m=>m.hold) ||
    (!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='foreground_requests'").get() &&
     !!db.prepare('SELECT 1 FROM foreground_requests JOIN foreground_activity USING(conversation_id) WHERE scope=?').get(scope))
}

function applyCapture(db, {scope, authorRole, sourceSessionId, transcriptPath, identity, size, stamp, unbound, purposes = LOCAL, silent}) {
  const session = db.prepare('SELECT scope,role,no_capture FROM session_roles WHERE conversationId=?').get(sourceSessionId)
  if (session && (session.scope !== scope || session.role === 'organizer' || session.no_capture)) return
  if (unbound) authorRole = 'worker'
  const previous = db.prepare('SELECT * FROM transcript_cursor WHERE scope=? AND sourceSessionId=?')
    .get(scope,sourceSessionId)
  const sameFile = previous?.path === transcriptPath && previous.fileId === identity
  function addRange(generation, start) {
    const key = [scope,sourceSessionId,generation,size]
    db.prepare('INSERT OR IGNORE INTO transcript_ranges VALUES(?,?,?,?,?,?)').run(...key,authorRole,purposes)
    if (!silent) return
    db.exec(`CREATE TABLE IF NOT EXISTS transcript_silent (
      scope TEXT, sourceSessionId TEXT, generation TEXT, endByte INTEGER, startByte INTEGER,
      PRIMARY KEY(scope,sourceSessionId,generation,endByte),
      FOREIGN KEY(scope,sourceSessionId,generation,endByte)
        REFERENCES transcript_ranges(scope,sourceSessionId,generation,endByte) ON DELETE CASCADE
    )`)
    db.prepare('INSERT OR IGNORE INTO transcript_silent VALUES(?,?,?,?,?)').run(...key,start)
  }
  let earlier = previous && stamp <= previous.stamp
  if (!earlier && sameFile && size < previous.captured &&
      stamp.split('-')[1] < previous.stamp.split('-')[1]) {
    // A wall-clock rollback can publish the longer capture first. The monotonic
    // suffix identifies the older marker; check the file in case the host rebooted.
    const current = statSync(transcriptPath, { bigint: true, throwIfNoEntry: false })
    earlier = current && fileId(current) === identity && current.size >= previous.captured
  }
  if (earlier && !(sameFile && size > previous.captured)) {
    // A concurrent drain may already have published (& acknowledged) a later
    // boundary. A replay must never rewind its byte cursor.
    if (sameFile && size > previous.consumed && size < previous.captured)
      addRange(previous.generation,previous.consumed)
    return
  }
  const same = sameFile && size >= previous.captured
  if (same && size === previous.captured) return
  if (authorRole==='owner') releaseOrdinary(db,scope)
  const generation = same ? previous.generation : randomUUID()
  if (!same && previous) db.prepare('DELETE FROM transcript_ranges WHERE scope=? AND sourceSessionId=?')
    .run(scope,sourceSessionId)
  db.prepare(`INSERT INTO transcript_cursor(scope,sourceSessionId,path,generation,fileId,captured,consumed,stamp)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(scope,sourceSessionId) DO UPDATE SET
    path=excluded.path,generation=excluded.generation,fileId=excluded.fileId,
    captured=excluded.captured,consumed=excluded.consumed,stamp=excluded.stamp`)
    .run(scope,sourceSessionId,transcriptPath,generation,identity,size,same ? previous.consumed : 0,
      same && previous.stamp > stamp ? previous.stamp : stamp)
  if (size) addRange(generation,same ? previous.captured : 0)
}

// The last Stop must survive a competing SQLite writer even if the host exits.
// Publish only its exact byte boundary. Consumers parse transcript bodies later.
export function captureStop(database, {scope, authorRole, sourceSessionId, transcriptPath, unbound = false, purposes = LOCAL,
  silent = false}) {
  if (!authors.includes(authorRole)) throw new Error('Invalid transcript author')
  const stat = statSync(transcriptPath, {throwIfNoEntry: false, bigint: true})
  if (!stat?.isFile()) return
  const stamp = Date.now() + '-' + process.hrtime.bigint().toString().padStart(21,'0')
  const marker = {scope,authorRole,sourceSessionId,transcriptPath,unbound,purposes,identity:fileId(stat),size:Number(stat.size),stamp,
    ...(silent && {silent:true})}
  const directory = markerDirectory(database)
  if (!directory) return transaction(database, () => applyCapture(database,marker))
  mkdirSync(directory, {recursive:true,mode:0o700})
  const path = join(directory,stamp + '-' + randomUUID())
  writeFileSync(path + '.tmp', JSON.stringify(marker), {mode:0o600,flag:'wx',flush:true})
  renameSync(path + '.tmp',path + '.json')
}

function captureMarkers(db, target, quarantine = false) {
  const directory = markerDirectory(db)
  if (!directory) return []
  let names
  try { names = readdirSync(directory) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const markers = []
  for (const name of names.filter(name => name.endsWith('.json')).sort()) {
    const path = join(directory,name)
    try {
      const raw = readFileSync(path,'utf8')
      let marker
      try { marker = JSON.parse(raw) } catch { /* handled with malformed fields below */ }
      if (!marker || !authors.includes(marker.authorRole) ||
          ![marker.scope,marker.sourceSessionId,marker.transcriptPath,marker.identity,marker.stamp]
            .every(value => typeof value === 'string' && value.trim() && !value.includes('\0')) ||
          !Number.isSafeInteger(marker.size) || marker.size < 0 ||
          (marker.purposes !== undefined && (!Number.isInteger(marker.purposes) || !(marker.purposes & LOCAL) ||
            marker.purposes < 1 || marker.purposes > allPurposes)) ||
          (marker.unbound !== undefined && typeof marker.unbound !== 'boolean') ||
          (marker.silent !== undefined && typeof marker.silent !== 'boolean')) {
        if (!quarantine) continue
        renameSync(path, path + '.corrupt')
        process.stderr.write('Quarantined a malformed transcript capture marker.\n')
        continue
      }
      if (!target || marker.scope === target) markers.push({path,marker})
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return markers
}

export function capturePending(db,scope) {
  return captureMarkers(db,scope).length>0
}

function drainCaptures(db, target, captured) {
  drainActivity(db,target)
  const markers = captureMarkers(db,target,true)
  if (!markers.length) return
  transaction(db, () => {
    for (const {marker} of markers) applyCapture(db,marker)
  })
  for (const {path,marker} of markers) {
    rmSync(path,{force:true})
    if (captured) captured.set(marker.scope,(captured.get(marker.scope) ?? 0)+1)
  }
}

function messageOf(line, authorRole) {
  if (line.status && line.status !== 'DONE') return
  const user = line.type === 'USER_INPUT' && line.source === 'USER_EXPLICIT'
  const assistant = line.type === 'PLANNER_RESPONSE' && line.source === 'MODEL'
  if (!user && !assistant) return
  if (typeof line.content !== 'string') return
  const wrapped = user && /<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/.exec(line.content)
  const text = (wrapped ? wrapped[1] : line.content).trim()
  if (!text) return
  const quotes = []
  const count = wrapped && text.match(/@\[Quote\]/g)?.length
  if (count) {
    const tail = line.content.slice(wrapped.index + wrapped[0].length)
    const metadata = /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/.exec(tail)?.[1] ?? ''
    const blocks = [...metadata.matchAll(/^@\[([^\]\r\n]+)\] is a \[([^\]\r\n]+)\]:\s*?$/gm)]
    for (const [i, block] of blocks.entries()) {
      if (block[1] === 'Quote' && block[2] === 'Text Block')
        quotes.push(metadata.slice(block.index + block[0].length, blocks[i+1]?.index).trim())
      if (quotes.length === count) break
    }
  }
  const time = typeof line.created_at === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(line.created_at)
    ? Date.parse(line.created_at) : NaN
  return {text, quotes, observedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
    originKind: user ? 'user_input' : 'model_output',
    authorRole: user ? authorRole : authorRole === 'external' ? 'external' : 'worker'}
}

// Byte positions refer to the original UTF-8 stream. Never advance across a partial last line.
function* transcriptLines(cursor, from, until, metrics, budget = Infinity) {
  let descriptor
  try {
    descriptor = openSync(cursor.path, 'r')
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  let position = from, offset = from
  const pieces = []
  const chunk = Buffer.allocUnsafe(64 * 1024)
  try {
    if (fileId(fstatSync(descriptor, {bigint: true})) !== cursor.fileId) return
    while (position < until && (position - from < budget || offset === from)) {
      const count = readSync(descriptor, chunk, 0, Math.min(chunk.length, until - position), position)
      metrics.scannedBytes += count
      if (!count) break
      let start = 0
      while (start < count) {
        const end = chunk.subarray(start, count).indexOf(10)
        if (end < 0) {
          pieces.push(Buffer.from(chunk.subarray(start, count)))
          break
        }
        pieces.push(chunk.subarray(start, start + end))
        const line = Buffer.concat(pieces).toString('utf8').trim()
        pieces.length = 0
        start += end + 1
        yield {offset, end:position + start, line}
        offset = position + start
        if (offset - from >= budget) return
      }
      position += count
    }
  } finally { closeSync(descriptor) }
}

// Offline only. Check generation, inode, byte offset, role ceiling and the original text
// before attaching metadata. Missing or rotated transcripts retain their unknowns.
export function repairEvents(db, scope) {
  const metrics = {scannedBytes:0, repaired:0, quotes:0, dated:0, unmatched:0}
  const update = db.prepare(`UPDATE memory_queue SET observed_at=?,origin_kind=?,quotes=?
    WHERE id=? AND origin_kind='unknown' AND (leaseUntil IS NULL OR leaseUntil<=? OR done=1)`)
  for (const cursor of db.prepare('SELECT * FROM transcript_cursor WHERE scope=? AND consumed>0').all(scope)) {
    const rows = db.prepare(`SELECT id,sourceId,text,authorRole FROM memory_queue
      WHERE scope=? AND sourceSessionId=? AND origin_kind='unknown' AND text<>''`).all(scope,cursor.sourceSessionId)
    if (!rows.length) continue
    const index = new Map(rows.map(row => [row.sourceId,row]))
    const changes = []
    for (const {offset,line} of transcriptLines(cursor,0,cursor.consumed,metrics)) {
      const row = index.get(cursor.generation + ':' + offset)
      if (!row) continue
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      const event = parsed && messageOf(parsed,row.authorRole)
      if (event?.text === row.text && event.authorRole === row.authorRole) changes.push([row.id,event])
    }
    metrics.unmatched += rows.length
    transaction(db, () => {
      for (const [id,event] of changes) {
        if (!update.run(event.observedAt,event.originKind,JSON.stringify(event.quotes),id,Date.now()).changes) continue
        metrics.repaired++
        metrics.unmatched--
        metrics.quotes += event.quotes.length
        if (event.observedAt) metrics.dated++
      }
    })
  }
  // Recover the freshness boundary without altering immutable history or claiming direct lineage.
  transaction(db, () => {
    for (const [table, source] of [['long_records','long_records'],['short_items','short_bodies']]) {
      db.prepare(`UPDATE ${table} AS target SET observed_at=(
        SELECT max(q.observed_at) FROM ${source} AS r,json_each(r.sources) AS s
        JOIN memory_queue q ON q.id=json_extract(s.value,'$.id') AND q.scope=r.scope
        WHERE r.scope=target.scope AND r.id=target.id)
        WHERE scope=? AND observed_at IS NULL`).run(scope)
    }
  })
  return metrics
}

// agy can label Broker wake-ups as USER_EXPLICIT. Match only a full UUIDv4/hex token list.
export const brokerWake = /^PA_WAKE(?: (?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}))+ — call pa_read$/

// A first Stop can cover older ordinary conversations. Only the last wake in this
// marked interval is silent, up to the next explicit input. Never match reply text.
function silentTurn(cursor, range, metrics) {
  let from = range.endByte, until = range.endByte
  for (let width = 64*1024; ; width *= 2) {
    const start = Math.max(range.startByte,range.endByte-width)
    for (const {offset,end,line} of transcriptLines(cursor,start,range.endByte,metrics)) {
      if (!line.includes('USER_INPUT') || (offset === start && start > range.startByte)) continue
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      const event = parsed && messageOf(parsed,'owner')
      if (event?.originKind !== 'user_input') continue
      if (brokerWake.test(event.text)) {
        from = end
        until = range.endByte
      } else if (from < range.endByte) until = Math.min(until,offset)
    }
    if (from < range.endByte || start === range.startByte) return {from,until}
  }
}

function ingest(db, cursor, limit, metrics, budget, workSleep) {
  const ranges = db.prepare(`SELECT endByte,authorRole,purposes FROM transcript_ranges
    WHERE scope=? AND sourceSessionId=? AND generation=? AND endByte>? AND endByte<=? ORDER BY endByte`)
    .all(cursor.scope,cursor.sourceSessionId,cursor.generation,cursor.consumed,cursor.captured)
  if (!ranges.length) return
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='transcript_silent'").get()) {
    const silent = db.prepare(`SELECT endByte,startByte FROM transcript_silent
      WHERE scope=? AND sourceSessionId=? AND generation=? AND endByte>?`)
      .all(cursor.scope,cursor.sourceSessionId,cursor.generation,cursor.consumed)
    const starts = new Map(silent.map(row => [row.endByte,row.startByte]))
    for (const range of ranges) range.startByte = starts.get(range.endByte)
  }
  let rangeIndex = 0, consumed = cursor.consumed
  const events = []
  let previous = db.prepare(`SELECT text,origin_kind AS originKind,authorRole,purposes FROM memory_queue
    WHERE scope=? AND sourceSessionId=? AND sourceId LIKE ? ORDER BY id DESC LIMIT 1`)
    .get(cursor.scope,cursor.sourceSessionId,cursor.generation + ':%')
  for (const {offset,end,line} of transcriptLines(cursor,consumed,cursor.captured,metrics,budget)) {
    consumed = end
    if (!line) continue
    let parsed
    try { parsed = JSON.parse(line) } catch {
      process.stderr.write('Skipped invalid transcript JSON at byte ' + offset + '\n')
      continue
    }
    // Keep the least privilege across Stop boundaries.
    while (ranges[rangeIndex].endByte <= offset) rangeIndex++
    let authority = authors.indexOf(ranges[rangeIndex].authorRole)
    let purposes = ranges[rangeIndex].purposes
    while (ranges[rangeIndex].endByte < consumed) {
      rangeIndex++
      authority = Math.max(authority, authors.indexOf(ranges[rangeIndex].authorRole))
      purposes &= ranges[rangeIndex].purposes
    }
    const event = parsed && messageOf(parsed, authors[authority])
    if (!event) continue
    if (event.originKind === 'user_input' && brokerWake.test(event.text)) continue
    const range = ranges[rangeIndex]
    if (event.originKind === 'model_output' && range.startByte !== undefined) {
      const {from,until} = range.silent ??= silentTurn(cursor,range,metrics)
      if (offset >= from && offset < until) continue
    }
    if (event.originKind === 'model_output' && previous?.originKind === 'model_output' &&
        previous.text === event.text && previous.authorRole === event.authorRole && previous.purposes === purposes) continue
    previous = {...event, purposes, sourceId: cursor.generation + ':' + offset}
    events.push(previous)
    if (events.length >= limit) break
  }
  if (consumed === cursor.consumed) return
  transaction(db, () => {
    const advanced = db.prepare(`UPDATE transcript_cursor SET consumed=? WHERE scope=? AND
      sourceSessionId=? AND generation=? AND consumed=?`)
      .run(consumed, cursor.scope, cursor.sourceSessionId, cursor.generation, cursor.consumed)
    if (!advanced.changes) return
    metrics.enqueued += events.length
    metrics.advancedBytes += consumed - cursor.consumed
    for (const event of events) enqueue(db, {...cursor, ...event,workSleep})
    db.prepare('DELETE FROM transcript_ranges WHERE scope=? AND sourceSessionId=? AND generation=? AND endByte<=?')
      .run(cursor.scope,cursor.sourceSessionId,cursor.generation,consumed)
  })
}

// Read-only look-ahead covers both Stop files and already-drained, partially
// consumed ranges. A foreground read must not drain or acknowledge the capture.
function unreadRequest(db,scope,work=false) {
  const cursors = db.prepare(`SELECT c.*,r.endByte,r.authorRole FROM transcript_cursor c JOIN transcript_ranges r
    USING(scope,sourceSessionId,generation) WHERE c.scope=? AND c.consumed<r.endByte ORDER BY r.endByte`).all(scope)
  const ranges = new Map()
  for (const cursor of cursors) {
    const start = ranges.get(cursor.sourceSessionId)?.end ?? cursor.consumed
    ranges.set(cursor.sourceSessionId,{end:cursor.endByte})
    if (cursor.authorRole==='owner' && hasRequest(cursor,start,cursor.endByte,work)) return true
  }
  for (const {marker} of captureMarkers(db,scope)) {
    if (marker.unbound || marker.authorRole!=='owner') continue
    const previous = db.prepare('SELECT * FROM transcript_cursor WHERE scope=? AND sourceSessionId=?')
      .get(scope,marker.sourceSessionId)
    const from = previous?.fileId===marker.identity && previous.captured<=marker.size ? previous.captured : 0
    if (hasRequest({path:marker.transcriptPath,fileId:marker.identity},from,marker.size,work)) return true
  }
  return false
}

// A trusted PreInvocation can see the current input before a Stop exists.
// A later ordinary message in the same interval cannot clear an earlier request.
export function hasNewRequest(db,scope,id,path,work=false) {
  const stat = statSync(path,{bigint:true,throwIfNoEntry:false})
  if (!stat?.isFile()) return false
  const end = Number(stat.size), identity = fileId(stat)
  const prior = db?.prepare('SELECT captured FROM transcript_cursor WHERE scope=? AND sourceSessionId=? AND fileId=?')
    .get(scope,id,identity)
  if(work && captureMarkers(db,scope).some(({marker:m})=>m.sourceSessionId===id && m.identity===identity && m.size>=end))return false
  return hasRequest({path,fileId:identity},prior?.captured<=end ? prior.captured : 0,end,work)
}

function hasRequest(cursor,start,end,work=false) {
  if (end-start>1024*1024) return !work // let the bounded consumer classify a large backlog first
  for (const {line} of transcriptLines(cursor,start,end,{scannedBytes:0})) {
    let parsed
    try { parsed = JSON.parse(line) } catch { continue }
    const event = parsed && messageOf(parsed,'owner')
    if (event?.originKind!=='user_input')continue
    if (work ? !event.quotes.length && priority(event.text,true)===1 : priority(event.text)>=2) return true
  }
  return false
}

// Unlike a revocation, this only fences the dedicated work view. Ordinary
// processing can still claim the event and publish the new current version.
export function workPending(db,scope,destination) {
  return !!db.prepare('SELECT 1 FROM memory_queue WHERE scope=? AND done=0 AND urgent=1 AND (purposes & ?)<>0 LIMIT 1')
    .get(scope,destination) || unreadRequest(db,scope,true)
}

// Earlier v7 consumers used the same priority for remember, correct and forget.
// Protect existing pending requests before the first new consumer can relabel them.
function legacyRequests(db,scope) {
  return db.prepare(`SELECT id,text FROM memory_queue WHERE scope=? AND done=0 AND urgent=1
    AND authorRole='owner' AND origin_kind='user_input'`).all(scope).filter(row=>priority(row.text)===2)
}

export function memoryPending(db,scope) {
  return !!db && (!!db.prepare('SELECT 1 FROM memory_queue WHERE scope=? AND done=0 AND urgent>=2 LIMIT 1')
    .get(scope) || legacyRequests(db,scope).length>0 || foregroundRequest(db,scope) || unreadRequest(db,scope))
}

// Called under the same transaction as the eventual receipt. Losing priority
// yields the lease immediately, without acknowledging or backing off any event.
export function yieldBatch(db,scope,batchId,beforeRelease) {
  const batch = db.prepare('SELECT urgent FROM memory_queue WHERE scope=? AND batchId=? AND done=0 LIMIT 1')
    .get(scope,batchId)
  if (!batch) return true
  const blocked = (!batch.urgent && foregroundBusy(db,scope)) ||
    (batch.urgent<2 && (memoryPending(db,scope) || reviewBusy(db,scope))) ||
    (batch.urgent===2 && (foregroundRequest(db,scope) || unreadRequest(db,scope) ||
      db.prepare('SELECT 1 FROM memory_queue WHERE scope=? AND urgent=3 AND done=0').get(scope)))
  if (!blocked) return false
  beforeRelease?.()
  db.prepare('UPDATE memory_queue SET batchId=NULL,consumerId=NULL,leaseUntil=NULL WHERE scope=? AND batchId=? AND done=0')
    .run(scope,batchId)
  return true
}

export function pendingScopes(db,{scope,destination = LOCAL,captured} = {}) {
  drainCaptures(db,scope,captured)
  const now = Date.now()
  return db.prepare(`SELECT scope FROM memory_queue WHERE done=0 AND retry_after<=? AND (purposes & ?)<>0
    UNION SELECT scope FROM transcript_cursor WHERE consumed<captured
    UNION SELECT scope FROM short_items WHERE status='expired' OR (status IN ('open','done') AND expires_at<=?)
    EXCEPT SELECT scope FROM memory_queue WHERE done=0 AND leaseUntil>?
    ORDER BY scope`).all(now,destination,new Date(now).toISOString(),now).map(row => row.scope)
    .filter(value => !scope || value === scope)
}

const eventColumns = `id, scope, authorRole, sourceSessionId, sourceId, text, origin_kind AS originKind,
  observed_at AS observedAt, quotes, purposes`
const decodeEvent = row => ({...row, quotes: JSON.parse(row.quotes)})

export function requireLease(db, {scope, consumerId, batchId}) {
  const events = db.prepare(`SELECT ${eventColumns} FROM memory_queue
    WHERE scope=? AND consumerId=? AND batchId=? AND leaseUntil>? AND done=0 ORDER BY id`)
    .all(scope, consumerId, batchId, Date.now()).map(decodeEvent)
  if (!events.length) throw new Error('LEASE_LOST')
  return events
}

export function finishBatch(db, batchId) {
  db.prepare('UPDATE memory_queue SET done=1 WHERE batchId=? AND done=0').run(batchId)
}

export function deferBatch(db, batchId, consumerId, delayMs = 30_000) {
  if (!Number.isSafeInteger(delayMs) || delayMs < 1) throw new RangeError('Invalid retry delay')
  const now = Date.now()
  return db.prepare(`UPDATE memory_queue SET batchId=NULL,consumerId=NULL,leaseUntil=NULL,
    retry_after=?+min(3600000, ?*(1 << min(retry_count,22))), retry_count=retry_count+1
    WHERE batchId=? AND consumerId=? AND done=0 AND leaseUntil>?`)
    .run(now,delayMs,batchId,consumerId,now).changes
}

export function pullBatch(db, {scope, consumerId, limit = 16, leaseMs = 120_000, schedule, workSleep=false,
  scanBytes = 1024 * 1024, metrics = {}, destination = LOCAL, groupByRole = false, bindRole = false}) {
  if (!scope || !consumerId || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error('Invalid batch request')
  drainCaptures(db,scope)
  Object.assign(metrics,{scannedBytes:0,advancedBytes:0,enqueued:0})
  if (!Number.isSafeInteger(scanBytes) || scanBytes < 1) throw new RangeError('Invalid scan budget')
  const cursors = db.prepare(`SELECT * FROM transcript_cursor WHERE scope=? AND consumed<captured
    ORDER BY consumed,stamp`).all(scope)
  for (const cursor of cursors) {
    if (metrics.scannedBytes >= scanBytes || metrics.enqueued >= limit) break
    ingest(db,cursor,limit - metrics.enqueued,metrics,scanBytes - metrics.scannedBytes,workSleep)
  }
  return transaction(db, () => {
    const now = Date.now()
    for (const {id} of legacyRequests(db,scope))
      db.prepare('UPDATE memory_queue SET urgent=2 WHERE id=?').run(id)
    let active = db.prepare('SELECT batchId,consumerId,leaseUntil FROM memory_queue WHERE scope=? AND done=0 AND leaseUntil>? LIMIT 1')
      .get(scope, now)
    if (active && yieldBatch(db,scope,active.batchId)) active = null
    if (active && active.consumerId !== consumerId) return null
    const batchId = active?.batchId ?? randomUUID()
    const leaseUntil = active?.leaseUntil ?? now + leaseMs
    if (!active) {
      const pending = db.prepare(`SELECT id,authorRole,urgent,queued_at,(retry_count>0) AS retry,
        length(CAST(json_quote(text) AS BLOB))+length(CAST(quotes AS BLOB)) AS bytes FROM memory_queue
        WHERE scope=? AND done=0 AND retry_after<=? AND (purposes & ?)<>0
        ORDER BY urgent DESC,CASE WHEN urgent=0 THEN (retry_count>0) END,id LIMIT ?`)
        .all(scope,now,destination,groupByRole ? limit * 4 : limit)
      if (!pending.length) return null
      const first = pending[0]
      metrics.urgent = Boolean(first.urgent)
      if (db.prepare('SELECT 1 FROM memory_queue WHERE scope=? AND done=0 AND urgent>?').get(scope,first.urgent>=2 ? 2 : 1) ||
          foregroundRequest(db,scope) || unreadRequest(db,scope)) {
        metrics.waiting = 'request'
        return null
      }
      if (!first.urgent && foregroundBusy(db,scope)) {
        metrics.waiting = 'foreground'
        return null
      }
      if (first.urgent<2 && reviewBusy(db,scope)) {
        metrics.waiting = 'review'
        return null
      }
      if (schedule && !first.urgent && !first.retry && first.queued_at && now-Date.parse(first.queued_at)<schedule.delayMs) {
        metrics.waiting = 'batch'
        return null
      }
      // A deferred poison event retries alone. Independent roles never share a model context.
      const ids = []
      let bytes = 0
      for (const row of pending) {
        if (row.retry !== first.retry || row.urgent !== first.urgent) break
        if (row.authorRole !== first.authorRole) {
          if (groupByRole) continue
          break
        }
        // Never truncate or skip a large first event. It travels alone, via pages on MCP.
        if (groupByRole && ids.length && bytes + row.bytes > 16 * 1024) break
        ids.push(row.id)
        bytes += row.bytes
        if (first.retry || first.urgent || ids.length === limit) break
      }
      if (bindRole) {
        const bound = db.prepare('SELECT * FROM organizer_sessions WHERE consumer_id=?').get(consumerId)
        if (bound && (bound.scope !== scope || bound.author_role !== first.authorRole))
          return {status:'FRESH_ORGANIZER_REQUIRED'}
        db.prepare(`INSERT INTO organizer_sessions(consumer_id,scope,author_role,batch_id) VALUES (?,?,?,?)
          ON CONFLICT(consumer_id) DO UPDATE SET batch_id=excluded.batch_id,page=NULL,opened='[]'`)
          .run(consumerId,scope,first.authorRole,batchId)
      }
      db.prepare(`UPDATE memory_queue SET batchId=?,consumerId=?,leaseUntil=?
        WHERE id IN (${ids.map(() => '?').join(',')})`)
        .run(batchId, consumerId, leaseUntil, ...ids)
    }
    const events = db.prepare(`SELECT ${eventColumns} FROM memory_queue WHERE batchId=? ORDER BY id`).all(batchId).map(decodeEvent)
    if (events.some(event => !(event.purposes & destination))) return null
    return {batchId, scope, events, leaseUntil}
  })
}
