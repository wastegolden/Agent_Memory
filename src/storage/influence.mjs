import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { beliefHint } from './beliefs.mjs'
import { readLong } from './database.mjs'
import { allowed, publicId, restrictPurposes, visible } from './policy.mjs'

// Append-only evidence. Never recalculate a more favourable verdict by removing
// an expired counterexample. The latest step is the watermark even if hidden.
const exists = db => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_predictions'").get()
const key = ({scope,destination,context=''}) => [scope,destination,context]
const positive = n => Number.isSafeInteger(n) && n>0
const label = s => typeof s==='string' && s && s===s.trim() && Buffer.byteLength(s)<=256
const outcome = s => s==='ok' || s==='failed'
const invalid = {status:'INVALID_ARGUMENT'}, stale = {status:'STALE'}
const ignored = reason => ({status:'IGNORED',reason})

function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_predictions (
      belief_id INTEGER PRIMARY KEY REFERENCES memory_beliefs(id),
      scope TEXT NOT NULL, destination INTEGER NOT NULL, context TEXT NOT NULL,
      procedure_id TEXT NOT NULL, version INTEGER NOT NULL, condition TEXT NOT NULL, expected TEXT NOT NULL,
      bound_at INTEGER NOT NULL, source_floor INTEGER NOT NULL, release_revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS memory_prediction_receipts (
      id INTEGER PRIMARY KEY, belief_id INTEGER NOT NULL REFERENCES memory_predictions(belief_id),
      scope TEXT NOT NULL, destination INTEGER NOT NULL, context TEXT NOT NULL,
      fact_id TEXT NOT NULL, version INTEGER NOT NULL, source_id INTEGER NOT NULL,
      receipt_hash TEXT NOT NULL, occurred_at INTEGER NOT NULL, actual TEXT NOT NULL,
      reviewed_at INTEGER, revision INTEGER, state TEXT,
      UNIQUE(belief_id,receipt_hash), UNIQUE(belief_id,source_id), UNIQUE(belief_id,fact_id),
      UNIQUE(belief_id,revision)
    );
    CREATE INDEX IF NOT EXISTS prediction_pending ON memory_prediction_receipts(scope,destination,context,occurred_at,id)
      WHERE reviewed_at IS NULL;`)
}

function prediction(db, identity, beliefId) {
  return db.prepare(`SELECT * FROM memory_predictions
    WHERE belief_id=? AND scope=? AND destination=? AND context=?`).get(beliefId,...key(identity))
}

function current(db,identity,{procedure_id,version,belief_id},now) {
  const hint = beliefHint(db,identity,procedure_id,version,now)
  return hint?.id===belief_id && hint.verdict==='consistent'
}

export function bindPrediction(db,identity,input,now) {
  const {procedureId,version,beliefId,condition,expected} = input
  if (!publicId(procedureId) || !positive(version) || !positive(beliefId) || !label(condition) || !outcome(expected) ||
      Object.keys(input).length!==5 || !allowed(restrictPurposes(identity.destination,condition),identity.destination)) return invalid
  if (!current(db,identity,{procedure_id:procedureId,version,belief_id:beliefId},now) ||
      readLong(db,identity.scope,procedureId)?.authorRole!=='owner') return stale
  if (!exists(db)) install(db)
  const prior = prediction(db,identity,beliefId)
  if (prior) return prior.condition===condition && prior.expected===expected ? {status:'OK'} : {status:'CONFLICT'}
  const inserted = db.prepare(`INSERT INTO memory_predictions
    (belief_id,scope,destination,context,procedure_id,version,condition,expected,bound_at,source_floor)
    VALUES(?,?,?,?,?,?,?,?,?,(SELECT coalesce(max(id),0) FROM memory_queue)) ON CONFLICT DO NOTHING`)
    .run(beliefId,...key(identity),procedureId,version,condition,expected,now)
  return inserted.changes ? {status:'OK'} : stale
}

function timestamp(value) {
  if (typeof value!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN
  const day = value.slice(0,10)
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day) ? Date.parse(value) : NaN
}

// The operator supplies just a fact reference. The outcome, condition and business
// time have to come from one original owner event, never from a model's verdict.
function receipt(db,identity,ref,now,verifyText) {
  const fact = readLong(db,identity.scope,ref.fact_id)
  if (fact?.version!==ref.version || fact.kind!=='fact' || fact.authorRole!=='owner' ||
      !visible(fact,identity.scope,identity.context,now,identity.destination) || fact.directSources?.length!==1) return
  const [source] = fact.directSources
  if (source.originKind!=='user_input' || source.authorRole!=='owner' || !allowed(source.purposes,identity.destination)) return
  const row = db.prepare(`SELECT q.observed_at${verifyText ? ',q.text' : ''} FROM memory_queue q
    LEFT JOIN session_roles s ON s.conversationId=q.sourceSessionId
    WHERE q.scope=? AND q.id=? AND q.sourceSessionId=? AND q.sourceId=? AND q.authorRole='owner'
      AND q.origin_kind='user_input' AND q.done=1 AND q.quotes='[]' AND (q.purposes & ?)<>0
      AND (s.conversationId IS NULL OR (s.scope=q.scope AND s.no_capture=0 AND s.role='owner'))`)
    .get(identity.scope,source.id,source.sourceSessionId,source.sourceId,identity.destination)
  if (!row) return
  const value = fact.data.value
  if (verifyText) {
    try { if (!isDeepStrictEqual(JSON.parse(row.text),value)) return } catch { return }
  }
  const time = timestamp(value?.occurredAt)
  if (!value || !label(value.receiptId) || !label(value.condition) || !outcome(value.actual) || !Number.isFinite(time) ||
      Object.keys(value).some(k=>!['receiptId','condition','actual','occurredAt','exception','forwarded'].includes(k)) ||
      ['exception','forwarded'].some(k=>k in value && typeof value[k]!=='boolean')) return
  // A forecast in an earlier original does not become an observation by waiting.
  if ([row.observed_at,source.observedAt].some(at=>at!=null && !(time<=Date.parse(at)))) return
  const hash = createHash('sha256').update(value.receiptId.normalize('NFKC').toLowerCase()).digest('hex')
  return {...value,hash,event:source.id,time}
}

export function queueReceipt(db,identity,input,now) {
  const {beliefId,factId,version} = input
  if (!publicId(factId) || !positive(version) || !positive(beliefId) || Object.keys(input).length!==3) return invalid
  const p = exists(db) && prediction(db,identity,beliefId)
  if (!p || !current(db,identity,p,now)) return stale
  const r = receipt(db,identity,{fact_id:factId,version},now,true)
  if (!r) return stale
  if (r.forwarded) return ignored('forwarded')
  if (r.exception) return ignored('exception')
  if (r.condition!==p.condition) return ignored('different_condition')
  if (r.time>now) return ignored('future')
  if (r.event<=p.source_floor || r.time<=p.bound_at) return ignored('historical')
  const inserted = db.prepare(`INSERT INTO memory_prediction_receipts
    (belief_id,scope,destination,context,fact_id,version,source_id,receipt_hash,occurred_at,actual)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .run(beliefId,...key(identity),factId,version,r.event,r.hash,r.time,r.actual)
  return inserted.changes ? {status:'OK'} : ignored('duplicate')
}

function evidence(db,identity,p,row,now) {
  const r = receipt(db,identity,row,now,false)
  if (!r || r.forwarded || r.exception || r.condition!==p.condition || r.hash!==row.receipt_hash ||
      r.event!==row.source_id || r.time!==row.occurred_at || r.actual!==row.actual || r.time>now) return
  return {receiptId:r.receiptId,factId:row.fact_id,version:row.version,sourceId:r.event,
    occurredAt:r.occurredAt,actual:r.actual}
}

const releaseReason = '连续两份独立回单与预测相反，暂停使用。'

// A single pointer pins the last transition, not the most recent two failures.
// Losing permission on either source invalidates the whole explanation.
function lastRelease(db,identity,p,now) {
  if (!p.release_revision) return
  const rows = db.prepare(`SELECT * FROM memory_prediction_receipts WHERE belief_id=? AND revision BETWEEN ? AND ?
    ORDER BY revision`).all(p.belief_id,p.release_revision-1,p.release_revision)
  if (rows.length!==2 || rows[1].state!=='dormant' || rows.some(r=>r.actual===p.expected)) return
  const pair = rows.map(row=>evidence(db,identity,p,row,now))
  if (pair.every(Boolean)) return {revision:p.release_revision,reason:releaseReason,
    reviewedAt:new Date(rows[1].reviewed_at).toISOString(),evidence:pair}
}

// A decision depends on at most the last two consecutive results. Never skip
// an invalidated step and fall back to a previous run of favourable evidence.
function snapshot(db,identity,p,now,detail=false) {
  const rows = db.prepare(`SELECT * FROM memory_prediction_receipts WHERE belief_id=? AND revision IS NOT NULL
    ORDER BY revision DESC LIMIT ?`).all(p.belief_id,detail ? 8 : 2)
  const records = rows.map(row=>evidence(db,identity,p,row,now))
  const [last,previous] = rows
  const unavailable = p.bound_at>now || (last && (!records[0] ||
    (last.state!=='check' && last.actual===previous?.actual && !records[1])))
  const state = unavailable ? 'dormant' : last?.state ?? 'active'
  const reason = unavailable ? '依据已变化或不可用，等待新的独立回单。'
    : state==='dormant' ? releaseReason
    : state==='check' ? last.actual===p.expected ? '恢复期仅有一份新回单支持预测，仍需核对。'
      : '新的独立回单与预测相反，适用性存疑。'
    : last ? '近期独立回单支持预测。' : '原判断已有支持，尚无新回单。'
  const result = {beliefId:p.belief_id,state,revision:last?.revision ?? 0,condition:p.condition,expected:p.expected,reason}
  if (detail) {
    result.procedureId = p.procedure_id
    result.version = p.version
    result.boundAt = new Date(p.bound_at).toISOString()
    result.recheck = '同条件下有更晚、独立的原始回单时重查。暂停后首次支持只供核对，连续两次支持才恢复。'
    const release = lastRelease(db,identity,p,now)
    if (release) result.lastRelease = release
    result.evidence = rows.flatMap((row,i)=>records[i] ? [{...records[i],revision:row.revision,
      reviewedAt:new Date(row.reviewed_at).toISOString(),state:row.state}] : []).reverse()
  }
  return {result,latestTime:last?.occurred_at ?? p.bound_at,actual:unavailable ? undefined : last?.actual}
}

// Only called after verifying the latest visible judgment and its evidence chain.
export function influenceFor(db,identity,hint,now,detail=false) {
  if (!identity.influence || hint?.verdict!=='consistent' || !exists(db)) return
  const p = prediction(db,identity,hint.id)
  if (p) return snapshot(db,identity,p,now,detail).result
}

export function pendingInfluence(db,identity,limit) {
  if (!identity.beliefs || !identity.influence || !exists(db)) return []
  return db.prepare(`SELECT * FROM memory_prediction_receipts WHERE scope=? AND destination=? AND context=?
    AND reviewed_at IS NULL ORDER BY occurred_at,id LIMIT ?`).all(...key(identity),limit)
}

// Only idle replay calls this, under its write transaction. Neither a read nor
// elapsed time can manufacture confirmation. Stale queued references are spent.
export function reviewReceipts(db,identity,rows,now) {
  // Early phase-2 databases have the journal but no release pointer. Migrate
  // only under idle replay's write lock. Read-only recall never upgrades a DB.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('memory_predictions') WHERE name='release_revision'").get())
    db.exec('ALTER TABLE memory_predictions ADD COLUMN release_revision INTEGER')
  let advanced = 0
  const finish = db.prepare(`UPDATE memory_prediction_receipts SET reviewed_at=?,revision=?,state=?
    WHERE id=? AND reviewed_at IS NULL`)
  for (const row of rows) {
    const p = prediction(db,identity,row.belief_id)
    const previous = p && current(db,identity,p,now) && evidence(db,identity,p,row,now) && snapshot(db,identity,p,now)
    if (!previous || row.occurred_at<=previous.latestTime) {
      finish.run(now,null,null,row.id)
      continue
    }
    const target = row.actual===p.expected ? 'active' : 'dormant'
    const next = previous.result.state===target || previous.actual===row.actual ? target : 'check'
    const revision = previous.result.revision+1
    advanced += finish.run(now,revision,next,row.id).changes
    if (next==='dormant' && previous.result.state!=='dormant')
      db.prepare('UPDATE memory_predictions SET release_revision=? WHERE belief_id=?').run(revision,p.belief_id)
  }
  return {processed:rows.length,advanced}
}
