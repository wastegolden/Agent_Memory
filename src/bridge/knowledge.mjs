import { createHash } from 'node:crypto'
import { settings } from '../organizer/settings.mjs'
import { knowledgeIndex } from '../retrieval/knowledge.mjs'
import { isPublicTitle } from '../retrieval/terms.mjs'
import { hasBeliefs } from '../storage/beliefs.mjs'
import { judgment } from '../storage/cross-task.mjs'
import { readLong } from '../storage/database.mjs'
import { accessMemory } from './idle.mjs'

// Isolated experiments use a caller-owned SQLite database. No application
// memory, models, background work or MCP handles are involved.
export function createKnowledgeIndex(db) {
  return knowledgeIndex(db)
}

const exists = (db,name)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)

// Only explicitly classified originals can share a display key. Keep any
// extra wording around the verified value, unless it is just the receipt key.
function classification(record,text) {
  const {key,value} = record.data
  const groups = record.tags.filter(tag=>tag.startsWith('knowledge:group:'))
  const category = groups.length===1 && groups[0].slice('knowledge:group:'.length).trim()
  const exception = record.tags.includes('knowledge:exception')
  if (!isPublicTitle(category)) return {key,text,exception}
  const at = text.indexOf(value)
  const rest = text.slice(0,at)+text.slice(at+value.length)
  const plain = !rest.replace(key,'').replace(/[\s:：,，。;；-]/gu,'')
  return {key:category,originalKey:key,text:plain ? value : text,originalText:text,exception}
}

// A live query always goes back to the source. Neither the term index nor a
// pinned revision can grant access or supply a previous version as a fallback.
function reader(db,identity,beliefs) {
  const {scope,context=''} = identity
  const tracked = exists(db,'memory_cross_inputs')
  const head = beliefs && db.prepare(`SELECT id,created_at FROM memory_beliefs
    WHERE scope=? AND anchor_id=? AND version=? AND context=? ORDER BY id DESC LIMIT 1`)
  return ({id,version},now,record=readLong(db,scope,id))=>{
    if (!record || record.version!==version || record.deleted) return
    const belief = record.kind==='procedure' && head && head.get(scope,id,version,context)
    if (record.kind==='procedure' && !belief) return
    const ref = belief ? {id,version,beliefId:belief.id} : {id,version}
    const proof = judgment(db,identity,ref,now,{record,tracked})
    if (!proof) return
    const {kind,hint,influence,stamp} = proof
    const base = {...ref,kind,sourceId:proof.sourceIds[0],stamp}
    if (hint) return {...base,subject:record.title,key:'程序判断',text:hint.claim,observedAt:belief.created_at,
      condition:[hint.applicability,influence?.condition].filter(Boolean).join('\n')}
    return {...base,subject:record.data.subject,...classification(record,proof.text),condition:record.context,
      observedAt:record.observedAt ?? record.updatedAt,validFrom:record.validFrom,validUntil:record.validUntil}
  }
}

function access(env,readOnly,fn) {
  if (env?.PA_KNOWLEDGE!=='1' || env.PA_INITIATIVE!=='1') return {status:'DISABLED'}
  return accessMemory(settings(env),readOnly,(db,identity,now)=>{
    const {scope,destination,context='',beliefs,influence} = identity
    const pool = createHash('sha256').update(JSON.stringify([scope,destination,context,beliefs,influence])).digest('hex')
    const enabled = beliefs && hasBeliefs(db)
    if (readOnly && (!exists(db,'knowledge_sync') || !db.prepare('SELECT 1 FROM knowledge_sync WHERE pool=?').get(pool)))
      return {status:'NOT_INDEXED'}
    const resolve = reader(db,identity,enabled)
    const index = knowledgeIndex(db,{pool,readOnly,resolve})
    return fn({db,scope,context,pool,now,enabled,resolve,index})
  })
}

// Pin the change-feed cursors before seeding. Concurrent changes to records
// already visited, including new judgments on the same version, are not lost.
export function syncKnowledge(env,{limit=64,refresh=false}={}) {
  if (!Number.isSafeInteger(limit) || limit<1 || limit>256 || typeof refresh!=='boolean')
    return {status:'INVALID_ARGUMENT'}
  return access(env,false,({db,scope,context,pool,now,enabled,resolve,index})=>{
    db.exec(`CREATE TABLE IF NOT EXISTS knowledge_sync (
      pool TEXT PRIMARY KEY, seed TEXT, rev INTEGER NOT NULL, seq INTEGER NOT NULL, belief INTEGER NOT NULL)`)
    if (enabled) db.exec('CREATE INDEX IF NOT EXISTS cross_beliefs ON memory_beliefs(scope,context,id DESC)')
    let cursor = db.prepare('SELECT * FROM knowledge_sync WHERE pool=?').get(pool)
    if (!cursor || refresh) {
      const event = db.prepare('SELECT rev,seq FROM long_events WHERE scope=? ORDER BY rev DESC,seq DESC LIMIT 1').get(scope)
      const latest = enabled && db.prepare('SELECT id FROM memory_beliefs WHERE scope=? AND context=? ORDER BY id DESC LIMIT 1')
        .get(scope,context)
      cursor = {seed:'',rev:event?.rev ?? 0,seq:event?.seq ?? 0,belief:latest?.id ?? 0}
    }
    const pending = new Set()
    let more = false, processed = 0, removed = 0
    function page(sql,args,advance) {
      const rows = db.prepare(sql).all(...args,limit-processed+1)
      for (const row of rows) {
        if (processed===limit) { more = true; break }
        pending.add(row.id)
        advance(row)
        processed++
      }
    }
    if (cursor.seed!==null) {
      page('SELECT id FROM long_records WHERE scope=? AND id>? ORDER BY id LIMIT ?',
        [scope,cursor.seed],row=>{cursor.seed=row.id})
      if (!more) cursor.seed = null
    }
    if (!more) page(`SELECT id,rev,seq FROM long_events WHERE scope=? AND (rev,seq)>(?,?) ORDER BY rev,seq LIMIT ?`,
      [scope,cursor.rev,cursor.seq],row=>{cursor.rev=row.rev;cursor.seq=row.seq})
    if (!more && enabled) page(`SELECT anchor_id AS id,id AS belief FROM memory_beliefs
      WHERE scope=? AND context=? AND id>? ORDER BY belief LIMIT ?`,
      [scope,context,cursor.belief],row=>{cursor.belief=row.belief})
    const rows = []
    for (const id of pending) {
      const record = readLong(db,scope,id)
      if (!record) continue
      const row = resolve(record,now,record)
      if (row) rows.push(row)
      else if (index.remove(id,record.version).result==='removed') removed++
    }
    const {indexed} = index.upsert(rows)
    db.prepare('INSERT OR REPLACE INTO knowledge_sync(pool,seed,rev,seq,belief) VALUES(?,?,?,?,?)')
      .run(pool,cursor.seed,cursor.rev,cursor.seq,cursor.belief)
    return {status:'OK',processed,indexed,removed,more}
  })
}

export function searchKnowledge(env,text,options={}) {
  return access(env,true,({index,now})=>index.query(text,{...options,now}))
}

function changeGroups(env,groups,revoke) {
  return access(env,false,({index,db,pool})=>{
    if (!exists(db,'knowledge_sync') || !db.prepare('SELECT 1 FROM knowledge_sync WHERE pool=?').get(pool))
      return {status:'NOT_INDEXED'}
    return revoke ? index.ungroup(groups) : index.group(groups)
  })
}

export function groupKnowledge(env,groups) {
  return changeGroups(env,groups,false)
}

export function ungroupKnowledge(env,groups) {
  return changeGroups(env,groups,true)
}
