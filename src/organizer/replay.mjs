import { randomBytes } from 'node:crypto'
import { hasInitiative, recentOwnerOutcomes } from '../storage/initiative.mjs'
import { pendingInfluence, reviewReceipts } from '../storage/influence.mjs'
import { publicId } from '../storage/policy.mjs'
import { foregroundBusy, memoryPending, reviewBusy } from './queue.mjs'

// The two receipts belong to independent, opened owner runs of this exact revision.
// A failure prioritizes review. It cannot, by itself, justify a conflicting-outcomes question.
function reviewOutcomes(db, {scope,id,version,purposes}) {
  const previous = db.prepare(`SELECT q.closed,p.latest_id FROM memory_questions q
    JOIN memory_outcome_pairs p ON p.scope=q.scope AND p.id=q.anchor_id AND p.version=q.anchor_version
    WHERE q.scope=? AND q.anchor_id=? AND q.anchor_version=?`).get(scope,id,version)
  if (previous?.closed) return 0
  const outcomes = recentOwnerOutcomes(db,{scope,id,version},16)
  const latest = outcomes[0]
  const opposite = outcomes.find(o => o.status !== latest.status)
  if (!opposite || previous?.latest_id >= latest.id) return 0
  db.prepare('INSERT OR REPLACE INTO memory_outcome_pairs VALUES(?,?,?,?,?)')
    .run(scope,id,version,opposite.id,latest.id)
  db.prepare(`INSERT OR REPLACE INTO memory_questions
    (scope,anchor_id,anchor_version,purposes,evidence_id,evidence_version,cue_id) VALUES(?,?,?,?,?,?,?)`)
    .run(scope,id,version,purposes,id,version,randomBytes(12).toString('hex'))
  return 1
}

// Reuse J2's foreground, fresh-input, cooldown and one-night gates without adding a timer.
// The durable work set is consumed in the same transaction as its derived links and questions.
export function replayOnce(db, identity, {mode = 'auto',now = Date.now()} = {}) {
  const {initiative,scope,destination,context = ''} = identity
  if (!initiative || !scope) return {status:'DISABLED'}
  if (!['auto','idle','sleep'].includes(mode)) throw Error('Unknown review mode')
  if (reviewBusy(db,scope)) return {status:'BUSY'}
  if (!hasInitiative(db)) return {status:'IDLE'}
  const hasReceipts = pendingInfluence(db,identity,1).length>0
  if (!hasReceipts && !db.prepare('SELECT 1 FROM memory_replay WHERE scope=? LIMIT 1').get(scope))
    return {status:'IDLE'}
  if (foregroundBusy(db,scope) || memoryPending(db,scope) ||
    db.prepare(`SELECT 1 FROM memory_queue WHERE scope=? AND done=0 AND (purposes & ?)<>0
    UNION ALL SELECT 1 FROM transcript_cursor WHERE scope=? AND consumed<captured LIMIT 1`)
    .get(scope,destination,scope)) return {status:'BUSY'}
  const date = new Date(now)
  const day = [date.getFullYear(),date.getMonth()+1,date.getDate()].join('-')
  const sleep = mode === 'sleep' || (mode === 'auto' && date.getHours() >= 2 && date.getHours() < 6)
  const cycle = db.prepare('SELECT * FROM memory_cycles WHERE scope=? AND destination=? AND context=?')
    .get(scope,destination,context)
  if (mode === 'auto') {
    if (sleep ? cycle?.night === day : now - cycle?.started < 60*60_000) return {status:'COOLDOWN'}
    const last = db.prepare(`SELECT queued_at FROM memory_queue WHERE scope=? AND authorRole='owner'
      AND origin_kind='user_input' AND (purposes & ?)<>0 ORDER BY id DESC LIMIT 1`).get(scope,destination)
    // The existing auto-started consumer exits after ten idle minutes.
    if (now - Date.parse(last?.queued_at) < 5*60_000) return {status:'RECENT_INPUT'}
  }
  const eligible = `r.scope=$scope AND r.author_role='owner' AND r.deleted=0 AND (r.purposes & $destination)<>0
    AND (r.context='' OR r.context=$context) AND (r.valid_from IS NULL OR r.valid_from<=$at)
    AND (r.valid_until IS NULL OR r.valid_until>$at)`
  const params = {scope,destination,context,at:date.toISOString()}
  const work = db.prepare(`SELECT r.scope,r.id,r.version,r.kind,r.purposes,r.fact_subject,r.context
    FROM memory_replay p JOIN long_records r USING(scope,id,version)
    WHERE ${eligible} ORDER BY p.priority DESC,p.rowid LIMIT ?`).all(params,sleep ? 16 : 4)
  if (!work.length && !hasReceipts) return {status:'IDLE'}
  const link = db.prepare('INSERT OR IGNORE INTO memory_links VALUES(?,?,?,?,?,?,?,?)')
  const consume = db.prepare('DELETE FROM memory_replay WHERE scope=? AND id=? AND version=?')
  const result = {status:'OK',mode:sleep ? 'sleep' : 'idle',reviewed:0,links:0,questions:0}
  db.exec('BEGIN IMMEDIATE')
  try {
    // A review may have reserved the scope while replay selected its work.
    if (reviewBusy(db,scope)) return {status:'BUSY'}
    if (hasReceipts) {
      const receipts = pendingInfluence(db,identity,sleep ? 16 : 4)
      if (receipts.length) result.influence = reviewReceipts(db,identity,receipts,now)
    }
    for (const row of work) {
      const {id,version} = row
      if (!consume.run(scope,id,version).changes) continue
      result.reviewed++
      if (row.kind === 'procedure') result.questions += reviewOutcomes(db,row)
      const peers = db.prepare(`WITH uses AS (
          SELECT u.session_id,u.run_id FROM memory_usage u JOIN session_roles s
            ON s.conversationId=u.session_id AND s.scope=u.scope AND s.role='owner' AND s.no_capture=0
          WHERE u.scope=$scope AND u.memory_id=$id AND u.version=$version
            AND u.stage='used' ORDER BY u.recorded_at DESC LIMIT 8)
        SELECT r.id,r.version,u.session_id,u.run_id,'co_used' AS relation FROM uses
        JOIN memory_usage u USING(session_id,run_id)
        JOIN long_records r ON r.scope=u.scope AND r.id=u.memory_id AND r.version=u.version
        WHERE ${eligible} AND u.stage='used' AND r.id<>$id LIMIT 4`).all({...params,id,version})
      if (row.kind === 'fact') peers.push(...db.prepare(`SELECT r.id,r.version,'same_subject' AS relation
        FROM long_records r WHERE ${eligible} AND r.kind='fact' AND r.fact_subject=$subject
        AND r.context=$sameContext AND r.id<>$id ORDER BY r.fact_key LIMIT 4`)
        .all({...params,id,subject:row.fact_subject,sameContext:row.context}))
      for (const peer of peers) {
        if (!publicId(peer.id)) continue
        const pair = id < peer.id ? [id,version,peer.id,peer.version] : [peer.id,peer.version,id,version]
        result.links += link.run(scope,...pair,peer.relation,peer.session_id ?? null,peer.run_id ?? null).changes
      }
    }
    db.prepare('INSERT OR REPLACE INTO memory_cycles VALUES(?,?,?,?,?)')
      .run(scope,destination,context,now,sleep ? day : cycle?.night ?? null)
    // Hook markers may arrive after the initial gate while the writer holds SQLite.
    if (hasReceipts && (foregroundBusy(db,scope) || memoryPending(db,scope))) return {status:'BUSY'}
    db.exec('COMMIT')
    return result
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
}
