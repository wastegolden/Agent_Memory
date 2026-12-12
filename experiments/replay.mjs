import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { openDatabase } from '../src/storage/database.mjs'
import { indexTerms } from '../src/retrieval/index.mjs'
import { rankEvidence } from '../src/organizer/contract.mjs'

// Only aggregate counters leave this process. Work from completed batches and the last
// revision strictly before each write, never from the present-day index or future versions.
export function replay(db) {
  const counts = {revisions:0,excluded:0,batchTop4:0,batchEqualBudget:0,independent:0,directory:0,candidateSlots:0}
  const targets = db.prepare('SELECT scope,id,record FROM long_history WHERE version>1 ORDER BY scope,id,version').all()
  const eventById = db.prepare('SELECT batchId FROM memory_queue WHERE scope=? AND id=? AND done=1')
  const batch = db.prepare('SELECT text,quotes,authorRole FROM memory_queue WHERE scope=? AND batchId=? ORDER BY id')
  const before = db.prepare(`SELECT record FROM long_history WHERE scope=? AND json_extract(record,'$.updatedAt')<?
    ORDER BY json_extract(record,'$.updatedAt') DESC,id,version DESC`)
  for (const {scope,id,record} of targets) {
    const revision = JSON.parse(record)
    const snapshot = new Map()
    for (const row of before.iterate(scope,revision.updatedAt)) {
      const old = JSON.parse(row.record)
      if (!snapshot.has(old.id)) snapshot.set(old.id,old)
    }
    const previous = snapshot.get(id)
    const priorIds = new Set(previous?.sources.map(source => source.id))
    const added = revision.directSources ?? revision.sources.filter(source => !priorIds.has(source.id))
    const batches = new Set(added.map(source => eventById.get(scope,source.id)?.batchId))
    const [batchId] = batches
    if (!batchId || batches.size !== 1 || previous?.version !== revision.version-1) {
      counts.excluded++
      continue
    }
    const events = batch.all(scope,batchId).map(row => ({...row,quotes:JSON.parse(row.quotes)}))
    if (events.some(e => !e.text || e.authorRole !== revision.authorRole)) {
      counts.excluded++
      continue
    }
    const rows = [...snapshot.values()].filter(r => !r.deleted && r.authorRole === revision.authorRole &&
      (!r.validFrom || r.validFrom <= revision.updatedAt) && (!r.validUntil || r.validUntil > revision.updatedAt))
      .map(row => ({id:row.id,terms:indexTerms(row)}))
    const {whole,independent,directory} = rankEvidence(events,rows)
    const has = list => Number(list.some(hit => hit.id === id))
    const slots = Math.min(32,independent.length)
    counts.revisions++
    counts.candidateSlots += slots
    counts.batchTop4 += has(whole.slice(0,4))
    counts.batchEqualBudget += has(whole.slice(0,slots))
    counts.independent += has(independent.slice(0,slots))
    counts.directory += has(directory)
  }
  return counts
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const {values} = parseArgs({options:{db:{type:'string'}}})
  if (!values.db) throw new Error('Supply a v6 snapshot via --db')
  const db = openDatabase(values.db,{readOnly:true})
  try {
    db.exec('BEGIN')
    console.log(JSON.stringify(replay(db)))
  } finally { db.close() }
}
