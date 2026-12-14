import { createHash } from 'node:crypto'
import { activeRevision, readLong, readShort } from '../storage/database.mjs'
import { hasInitiative } from '../storage/initiative.mjs'
import { beliefHint, beliefHistory, beliefUse } from '../storage/beliefs.mjs'
import { influenceFor } from '../storage/influence.mjs'
import { memoryPending } from './queue.mjs'
import { allowed, LOCAL, publicId } from '../storage/policy.mjs'
import { visible } from '../retrieval/index.mjs'

// Run IDs are caller-supplied. Keep them local and distinguish equal IDs in separate sessions.
function runRef({session_id,run_id}, destination) {
  const ref = createHash('sha256').update(JSON.stringify([session_id,run_id])).digest('hex').slice(0,24)
  return {runRef:ref,...(destination === LOCAL && {runId:run_id})}
}

export function inspectMemory(db, identity, {id,kind = 'long',version,runId}, now = Date.now()) {
  const {scope,context,destination,initiative,beliefs} = identity
  const missing = {status:'NOT_FOUND'}
  if (!initiative || !scope || !publicId(id) || !['short','long'].includes(kind)) return missing
  if (memoryPending(db,scope)) return {status:'MEMORY_PENDING'}
  let record
  if (kind === 'short') {
    record = readShort(db,scope,id)
    if (!record || !allowed(record.purposes,destination) || !['open','done'].includes(record.status) ||
        Date.parse(record.expiresAt) <= now) return missing
  } else {
    record = readLong(db,scope,id)
    if (!visible(record,scope,context,now,destination)) return missing
    if (version && version !== record.version && record.kind === 'procedure') {
      record = activeRevision(db,scope,id,version)
      if (!visible(record,scope,context,now,destination)) return missing
    }
  }
  if (version !== undefined && version !== record.version) return missing
  const enabled = hasInitiative(db)
  const key = [scope,id,record.version]
  const result = {status:'OK',id,kind:record.kind ?? kind,version:record.version,purpose:null,
    sourceEvents:record.sources.map(s => s.id),directEvents:record.directSources?.map(s => s.id) ?? null,
    links:[],runs:[]}
  if (enabled) {
    result.purpose = db.prepare(`SELECT purpose AS text,source_event AS eventId FROM memory_retention
      WHERE scope=? AND id=? AND version=? AND kind=? AND (purposes & ?)<>0`)
      .get(...key,result.kind,destination) ?? null
  }
  if (kind === 'short') return result
  if (beliefs && record.kind === 'procedure') {
    result.beliefHistory = beliefHistory(db,identity,id,record.version,now)
    if (identity.influence) {
      const hint = beliefHint(db,identity,id,record.version,now,result.beliefHistory)
      const influence = influenceFor(db,identity,hint,now,true)
      if (influence) result.beliefInfluence = influence
    }
  }
  if (enabled) {
    const pending = db.prepare(`SELECT target_key AS verifyKey FROM memory_questions
      WHERE scope=? AND anchor_id=? AND anchor_version=? AND closed=0 AND (purposes & ?)<>0`).get(...key,destination)
    if (pending?.verifyKey) result.verifyKey = pending.verifyKey
    const links = db.prepare(`SELECT relation,session_id,run_id,
      CASE WHEN a=$id THEN b ELSE a END AS other,CASE WHEN a=$id THEN bv ELSE av END AS revision
      FROM memory_links WHERE scope=$scope AND ((a=$id AND av=$version) OR (b=$id AND bv=$version))
      ORDER BY rowid DESC LIMIT 32`).all({scope,id,version:record.version})
    for (const link of links) {
      const peer = readLong(db,scope,link.other)
      if (peer?.version !== link.revision || !visible(peer,scope,context,now,destination)) continue
      result.links.push({relation:link.relation,id:peer.id,version:peer.version,
        ...(link.run_id && runRef(link,destination))})
    }
  }
  const runs = db.prepare(`SELECT session_id,run_id,json_group_object(stage,recorded_at) AS stages,
    max(outcome_id) AS outcomeId FROM memory_usage
    WHERE scope=? AND memory_id=? AND version=? AND (? IS NULL OR run_id=?)
    GROUP BY session_id,run_id ORDER BY max(recorded_at) DESC,session_id,run_id LIMIT 20`)
    .all(...key,runId ?? null,runId ?? null)
  const visibleBeliefs = new Set(result.beliefHistory?.map(entry=>entry.id))
  for (const run of runs) {
    const cues = enabled ? db.prepare(`SELECT cue FROM memory_recall WHERE scope=? AND memory_id=? AND version=?
      AND session_id=? AND run_id=? ORDER BY rowid LIMIT 8`).all(...key,run.session_id,run.run_id)
      .map(row => JSON.parse(row.cue)) : []
    const outcome = run.outcomeId && db.prepare(`SELECT id,status,failed_step AS failedStep,outward_done AS outwardDone
      FROM procedure_outcomes WHERE scope=? AND procedure_id=? AND procedure_version=? AND id=? AND session_id=?`)
      .get(...key,run.outcomeId,run.session_id)
    if (outcome && outcome.outwardDone !== null) outcome.outwardDone = Boolean(outcome.outwardDone)
    const use = visibleBeliefs.size && beliefUse(db,{sessionId:run.session_id,destination},record,run.run_id)
    if (use && !identity.influence) delete use.influenceRevision
    result.runs.push({...runRef(run,destination),stages:JSON.parse(run.stages),cues,
      ...(use && visibleBeliefs.has(use.beliefId) && {beliefUse:use}),outcome:outcome ?? null})
  }
  return result
}
