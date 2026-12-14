import { isDeepStrictEqual } from 'node:util'
import { factKey, hasBeliefUses, readLong } from './database.mjs'
import { allowed, publicId, restrictPurposes, visible } from './policy.mjs'

export const hasBeliefs = db => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_beliefs' AND type='table'").get()

// The MCP reader and the bridge run in separate processes. A view pins only what this
// session actually saw. It never counts as another procedure run or a source event.
export function recordView(db, identity, row, parent, through, evidence) {
  if (!hasBeliefs(db)) db.exec(`
    CREATE TABLE IF NOT EXISTS memory_belief_views (
      scope TEXT NOT NULL, anchor_id TEXT NOT NULL, cue_id TEXT NOT NULL, session_id TEXT NOT NULL,
      destination INTEGER NOT NULL, context TEXT NOT NULL, parent_id INTEGER, through_id INTEGER NOT NULL,
      evidence TEXT NOT NULL, PRIMARY KEY(cue_id,session_id,destination,context),
      FOREIGN KEY(scope,anchor_id) REFERENCES memory_questions(scope,anchor_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS memory_beliefs (
      id INTEGER PRIMARY KEY, scope TEXT NOT NULL, anchor_id TEXT NOT NULL, version INTEGER NOT NULL,
      context TEXT NOT NULL, purposes INTEGER NOT NULL, cue_id TEXT NOT NULL UNIQUE,
      previous_id INTEGER REFERENCES memory_beliefs(id), through_id INTEGER NOT NULL,
      outcome TEXT NOT NULL, proposal TEXT NOT NULL, evidence TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS beliefs_by_record ON memory_beliefs(scope,anchor_id,version,context);
  `)
  const key = [row.cue_id,identity.sessionId,identity.destination,identity.context ?? '']
  const prior = db.prepare(`SELECT parent_id,evidence FROM memory_belief_views
    WHERE cue_id=? AND session_id=? AND destination=? AND context=?`).get(...key)
  const previousId = parent?.id ?? null
  if (prior?.parent_id===previousId) {
    const earlier = JSON.parse(prior.evidence)
    const seen = new Map(earlier.map(r=>[r.reportId,r]))
    const versions = activeVersions(db,identity,earlier,Date.now())
    for (const run of evidence) {
      const old = seen.get(run.reportId)
      if (old && isDeepStrictEqual(old.metrics,run.metrics))
        run.opened = old.opened.filter(ref=>versions.get(ref.id)===ref.version)
    }
    if (prior.evidence===JSON.stringify(evidence)) return
  }
  db.prepare('INSERT OR REPLACE INTO memory_belief_views VALUES(?,?,?,?,?,?,?,?,?)')
    .run(row.scope,row.anchor_id,...key,previousId,through,JSON.stringify(evidence))
}

export function noteOpened(db, identity, cueId, {id,version}) {
  const {scope,destination,sessionId,context=''} = identity
  const view = db.prepare(`SELECT v.rowid,v.evidence FROM memory_belief_views v JOIN memory_questions q
    USING(scope,anchor_id,cue_id) WHERE v.scope=? AND v.cue_id=? AND v.session_id=? AND v.destination=?
      AND v.context=? AND q.closed=0`).get(scope,cueId,sessionId,destination,context)
  if (!view || !publicId(id)) return
  const raw = readLong(db,scope,id)
  if (raw?.version !== version || raw.authorRole !== 'owner' || !raw.directSources?.length ||
      !raw.directSources.every(s=>s.originKind==='user_input' && s.authorRole==='owner')) return
  const evidence = JSON.parse(view.evidence)
  let changed = false
  for (const run of evidence) {
    if (!run.subject || factKey(raw.data.subject)!==factKey(run.subject)) continue
    const independent = run.metrics.every(ref=>{
      const metric = readLong(db,scope,ref.id)
      return metric?.version===ref.version && metric.context===raw.context &&
        !metric.directSources.some(s=>raw.directSources.some(r=>r.id===s.id))
    })
    if (independent) {
      const opened = run.opened.find(r=>r.id===id)
      if (opened?.version===version) continue
      if (opened) opened.version = version
      else run.opened.push({id,version})
      changed = true
    }
  }
  if (changed) db.prepare('UPDATE memory_belief_views SET evidence=? WHERE rowid=?')
    .run(JSON.stringify(evidence),view.rowid)
}

// Version checks need visibility metadata only. Never reuse this snapshot across calls.
function activeVersions(db, {scope,context,destination}, runs, now) {
  const ids = new Set()
  for (const {metrics,opened} of runs) {
    for (const ref of metrics) ids.add(ref.id)
    for (const ref of opened) ids.add(ref.id)
  }
  const versions = new Map()
  if (!ids.size) return versions
  const rows = db.prepare(`SELECT scope,id,version,kind,context,deleted,purposes,
    valid_from AS validFrom,valid_until AS validUntil FROM long_records
    WHERE scope=? AND id IN (SELECT value FROM json_each(?))`).iterate(scope,JSON.stringify([...ids]))
  for (const row of rows) {
    if (visible(row,scope,context,now,destination)) versions.set(row.id,row.version)
  }
  return versions
}

function currentEvidence(evidence, versions) {
  const current = ref=>versions.get(ref.id)===ref.version
  return evidence.every(run=>run.metrics.every(current) && run.opened.every(current))
}

export function beliefHistory(db, identity, id, version, now = Date.now()) {
  if (!hasBeliefs(db)) return []
  const {scope,context='',destination} = identity
  const procedure = readLong(db,scope,id)
  if (procedure?.version!==version || !visible(procedure,scope,context,now,destination)) return []
  const rows = db.prepare(`SELECT id,previous_id AS previousId,through_id AS throughReportId,
    outcome,proposal,evidence,created_at AS createdAt FROM memory_beliefs
    WHERE scope=? AND anchor_id=? AND version=? AND context=? AND (purposes & ?)<>0 ORDER BY id`)
    .all(scope,id,version,context,destination)
  for (const row of rows) row.evidence = JSON.parse(row.evidence)
  const versions = activeVersions(db,identity,rows.flatMap(row=>row.evidence),now)
  const history = []
  for (const {proposal,evidence,...entry} of rows) {
    if (entry.previousId && history.at(-1)?.id!==entry.previousId) continue
    if (!currentEvidence(evidence,versions)) continue
    const judgment = JSON.parse(proposal)
    const parent = entry.previousId && history.at(-1)
    if (parent?.candidate) {
      parent.candidate.status = judgment.verdict
      parent.candidate.reviewedBy = entry.id
    }
    history.push({...entry,procedure:{id,version},...judgment,evidence,
      ...(judgment.revision && {candidate:{claim:judgment.revision,status:'pending'}})})
  }
  return history
}

// An inaccessible or invalid successor must not turn a superseded prediction
// back into advice. Check the actual head as well as the complete evidence chain.
export function beliefHint(db, identity, id, version, now, history) {
  if (!hasBeliefs(db)) return
  const {scope,context='',destination} = identity
  const head = db.prepare(`SELECT id,purposes FROM memory_beliefs
    WHERE scope=? AND anchor_id=? AND version=? AND context=? ORDER BY id DESC LIMIT 1`)
    .get(scope,id,version,context)
  if (!head || !allowed(head.purposes,destination)) return
  const latest = (history ?? beliefHistory(db,identity,id,version,now)).at(-1)
  if (latest?.id!==head.id) return
  const {claim,applicability,verdict,candidate} = latest
  const hint = {id:head.id,claim,applicability,verdict,...(candidate && {candidate})}
  return boundedHint(hint)
}

export function boundedHint(hint) {
  if (Buffer.byteLength(JSON.stringify(hint))<=2048) return hint
}

// The receipt describes a decision about one execution. Its result lives only
// in the existing outcome ledger, keyed by that same session, run and revision.
export function recordBeliefUse(db,identity,record,runId,beliefId,decision,influenceRevision) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_belief_uses (
    scope TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL,
    memory_id TEXT NOT NULL, version INTEGER NOT NULL, destination INTEGER NOT NULL,
    belief_id INTEGER NOT NULL REFERENCES memory_beliefs(id),
    decision TEXT NOT NULL CHECK(decision IN ('applied','checked','exception')), influence_revision INTEGER,
    PRIMARY KEY(scope,session_id,run_id,memory_id)
  ) WITHOUT ROWID`)
  const values = [record.scope,identity.sessionId,runId,record.id,record.version,identity.destination,beliefId,decision]
  const tracked = influenceRevision!==undefined
  if (tracked) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('memory_belief_uses') WHERE name='influence_revision'").get())
      db.exec('ALTER TABLE memory_belief_uses ADD COLUMN influence_revision INTEGER')
    values.push(influenceRevision)
  }
  db.prepare(`INSERT INTO memory_belief_uses
    (scope,session_id,run_id,memory_id,version,destination,belief_id,decision${tracked?',influence_revision':''})
    VALUES(?,?,?,?,?,?,?,?${tracked?',?':''})`).run(...values)
}

export function beliefUse(db,identity,record,runId) {
  if (!hasBeliefUses(db)) return
  const row = db.prepare(`SELECT * FROM memory_belief_uses
    WHERE scope=? AND session_id=? AND run_id=? AND memory_id=? AND version=? AND destination=?`)
    .get(record.scope,identity.sessionId,runId,record.id,record.version,identity.destination)
  if (row) return {beliefId:row.belief_id,beliefDecision:row.decision,
    ...(row.influence_revision!=null && {influenceRevision:row.influence_revision})}
}

// Called inside the bridge settlement transaction. A failed check consumes nothing.
export function saveBelief(db, identity, row, outcome, belief, sessionId) {
  const invalid = {status:'INVALID_ARGUMENT'}, stale = {status:'STALE'}
  const {scope,context='',destination} = identity
  const cueId = row.cue_id
  if (row.target_key!==null || !hasBeliefs(db) || typeof sessionId!=='string' || !belief || typeof belief!=='object')
    return invalid
  const {claim,applicability,verdict,supports,refutes,revision,question} = belief
  const text = value => typeof value==='string' && value.trim()
  if (Object.keys(belief).some(k=>!['claim','applicability','verdict','supports','refutes','revision','question'].includes(k)) ||
      !text(claim) || !text(applicability) || !['refuted','consistent','insufficient'].includes(verdict) ||
      !Array.isArray(supports) || !Array.isArray(refutes) ||
      (verdict==='consistent' && (!supports.length || refutes.length)) ||
      (verdict==='refuted' && !refutes.length) ||
      (revision!==undefined && (verdict!=='refuted' || !text(revision) || revision.trim()===claim.trim())) ||
      ((outcome==='wait' || question!==undefined) && !text(question))) return invalid
  const view = db.prepare(`SELECT v.* FROM memory_belief_views v JOIN session_roles s
    ON s.scope=v.scope AND s.conversationId=v.session_id AND s.no_capture=0 AND s.role IN ('reader','owner')
    WHERE v.scope=? AND v.cue_id=? AND v.session_id=? AND v.destination=? AND v.context=?`)
    .get(scope,cueId,sessionId,destination,context)
  if (!view) return invalid
  const previous = beliefHistory(db,identity,row.anchor_id,row.anchor_version).at(-1)
  if ((previous?.id ?? null)!==view.parent_id) return stale
  if (previous && claim!==(previous.revision ?? previous.claim)) return invalid
  const ids = new Set([...supports,...refutes])
  if (ids.size!==supports.length+refutes.length || ![...ids].every(Number.isSafeInteger)) return invalid
  const runs = JSON.parse(view.evidence)
  if (!runs.length || runs.filter(r=>ids.has(r.reportId)).length!==ids.size) return invalid
  // An opened source can inform the review without being classified as support or rebuttal.
  const evidence = ids.size ? runs.filter(r=>ids.has(r.reportId) || r.opened.length) : runs
  if (!currentEvidence(evidence,activeVersions(db,identity,evidence,Date.now()))) return stale
  const proposal = JSON.stringify(belief)
  const purposes = restrictPurposes(row.purposes,proposal) & destination
  if (!allowed(purposes,destination)) return invalid
  db.prepare(`INSERT INTO memory_beliefs(scope,anchor_id,version,context,purposes,cue_id,previous_id,
    through_id,outcome,proposal,evidence,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(scope,row.anchor_id,row.anchor_version,context,purposes,cueId,view.parent_id,view.through_id,
      outcome,proposal,JSON.stringify(evidence),new Date().toISOString())
  db.prepare('DELETE FROM memory_belief_views WHERE cue_id=?').run(cueId)
  return {status:'OK',beliefSaved:true}
}
