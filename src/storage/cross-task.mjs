import { createHash, randomBytes } from 'node:crypto'
import { brokerWake } from '../organizer/queue.mjs'
import { tokenize } from '../retrieval/terms.mjs'
import { readLong, readShort } from './database.mjs'
import { beliefHint, beliefHistory, hasBeliefs } from './beliefs.mjs'
import { influenceFor } from './influence.mjs'
import { allowed, publicId, restrictPurposes, visible } from './policy.mjs'
import { installReuse, prepareReuse, rememberWording, revisionSet, settleReuse } from './review-reuse.mjs'

const partition = ({scope,destination,context=''}) => [scope,destination,context]
const token = () => randomBytes(12).toString('hex')
const hash = text => createHash('sha256').update(text).digest('hex')
const fingerprint = text => hash(text.normalize('NFKC').trim().replace(/\s+/gu,' '))
// Keep the pinned event representation independent of metadata used only for access checks.
const originalFields = ({id,text,observed_at,batchId,sourceSessionId,sourceId}) =>
  ({id,text,observed_at,batchId,sourceSessionId,sourceId})
const hasTable = (db,name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
const invalid = {status:'INVALID_ARGUMENT'}, stale = {status:'STALE'}

// Keep version references, not another copy of the original. A superseded or
// forgotten task source must not be re-exported from an old queue entry.
function installInputs(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_cross_inputs (
    event_id INTEGER PRIMARY KEY, context TEXT NOT NULL, refs TEXT NOT NULL
  )`)
}

export function trackTaskSources(db,context,events,operations) {
  installInputs(db)
  const insert = db.prepare('INSERT OR IGNORE INTO memory_cross_inputs VALUES(?,?,?)')
  for (const event of events) {
    if (event.authorRole!=='owner' || event.originKind!=='user_input') continue
    const refs = []
    for (const op of operations) {
      if (!op.sourceIds.includes(event.id)) continue
      if (!['long.put','short.put','short.promote'].includes(op.type)) { refs.push(null); break }
      const target = op.record ?? op
      refs.push({id:target.id,version:target.expectedVersion+1,kind:target.kind ?? 'short'})
    }
    insert.run(event.id,context,JSON.stringify(refs))
  }
}

function install(db) {
  installInputs(db)
  db.exec(`CREATE INDEX IF NOT EXISTS cross_empty_batch ON receipts(scope,fingerprint);
    CREATE INDEX IF NOT EXISTS cross_facts ON long_records(scope,updated_at DESC,id)
      WHERE kind='fact' AND author_role='owner' AND deleted=0;
    CREATE TABLE IF NOT EXISTS memory_cross_scan (
      scope TEXT NOT NULL, destination INTEGER NOT NULL, context TEXT NOT NULL,
      cursor INTEGER NOT NULL DEFAULT 0, batch_id TEXT UNIQUE, refs TEXT,
      PRIMARY KEY(scope,destination,context)
    );
    CREATE TABLE IF NOT EXISTS memory_cross_seen (
      scope TEXT NOT NULL, destination INTEGER NOT NULL, context TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(scope,destination,context,digest)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS memory_cross_checks (
      id INTEGER PRIMARY KEY, scope TEXT NOT NULL, destination INTEGER NOT NULL, context TEXT NOT NULL,
      check_id TEXT UNIQUE NOT NULL, record_id TEXT NOT NULL, version INTEGER NOT NULL,
      task TEXT NOT NULL, judgment TEXT NOT NULL, finding TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cross_by_record ON memory_cross_checks(scope,destination,context,record_id,version,id DESC);
    CREATE INDEX IF NOT EXISTS cross_by_scope ON memory_cross_checks(scope,destination,context,id DESC);`)
  if (hasBeliefs(db)) db.exec('CREATE INDEX IF NOT EXISTS cross_beliefs ON memory_beliefs(scope,context,id DESC)')
}

function original(db,identity,eventId,tracked=true) {
  // A knowledge-only installation may never have run the cross-task collector.
  const inputs = tracked ? 'memory_cross_inputs' : '(SELECT NULL AS event_id,NULL AS refs,NULL AS context)'
  return db.prepare(`SELECT q.id,q.text,q.observed_at,q.batchId,q.sourceSessionId,q.sourceId,q.urgent,i.refs FROM memory_queue q
    LEFT JOIN session_roles s ON s.conversationId=q.sourceSessionId
    LEFT JOIN ${inputs} i ON i.event_id=q.id
    WHERE q.id=? AND q.scope=? AND q.done=1 AND q.authorRole='owner' AND q.origin_kind='user_input'
      AND q.quotes='[]' AND q.text<>'' AND (q.purposes & ?)<>0
      AND (i.context IS NULL OR i.context=?)
      AND (s.conversationId IS NULL OR (s.scope=q.scope AND s.no_capture=0 AND s.role='owner'))`)
    .get(eventId,...partition(identity))
}

function task(db,identity,eventId,now) {
  const row = original(db,identity,eventId)
  if (!row || row.urgent>=2 || Buffer.byteLength(row.text)>4096 || brokerWake.test(row.text.trim())) return
  // Structured observations already have their own review path.
  if (/^\s*(?:\{|\[)/.test(row.text)) {
    try { JSON.parse(row.text); return } catch {}
  }
  if (row.refs) {
    for (const ref of JSON.parse(row.refs)) {
      if (!ref || !publicId(ref.id)) return
      const isShort = ref.kind==='short'
      const record = (isShort ? readShort : readLong)(db,identity.scope,ref.id)
      if (record?.version!==ref.version || record.authorRole!=='owner' || !allowed(record.purposes,identity.destination)) return
      if (isShort ? !['open','done'].includes(record.status) || Date.parse(record.expiresAt)<=now :
        !visible(record,identity.scope,identity.context,now,identity.destination)) return
    }
  } else {
    // Legacy queues lack a context and references. A committed empty proposal
    // proves the task did not create a record that may since have been erased.
    if (identity.context || !row.batchId || !db.prepare('SELECT 1 FROM receipts WHERE scope=? AND fingerprint=?')
      .get(identity.scope,hash(JSON.stringify({batchId:row.batchId,operations:[]})))) return
  }
  return {eventId,text:row.text,time:row.observed_at,digest:fingerprint(row.text),stamp:hash(JSON.stringify(originalFields(row)))}
}

export function judgment(db,identity,ref,now,live) {
  const {scope,context,destination} = identity
  const {id,version,beliefId} = ref
  if (!publicId(id)) return
  const record = live?.record ?? readLong(db,scope,id)
  if (record?.version!==version || record.authorRole!=='owner' || !visible(record,scope,context,now,destination)) return
  const sources = new Map()
  function addSources(item) {
    if (!item.directSources?.length) return false
    for (const source of item.directSources) {
      if (source.authorRole!=='owner' || source.originKind!=='user_input' || !allowed(source.purposes,destination)) return false
      sources.set(source.id,source)
    }
    return sources.size<=96
  }
  if (!addSources(record)) return
  let text, hint, influence
  if (beliefId) {
    if (record.kind!=='procedure') return
    const history = beliefHistory(db,identity,id,version,now)
    hint = beliefHint(db,identity,id,version,now,history)
    if (hint?.id!==beliefId || hint.verdict!=='consistent') return
    influence = influenceFor(db,identity,hint,now)
    if (influence?.state==='dormant' || (live && influence?.state==='check')) return
    text = hint.claim+'\n'+hint.applicability
    const seen = new Set()
    for (const entry of history) for (const run of entry.evidence) {
      for (const item of [...run.metrics,...run.opened]) {
        if (seen.has(item.id)) continue
        const evidence = readLong(db,scope,item.id)
        if (evidence?.version!==item.version || !addSources(evidence)) return
        seen.add(item.id)
      }
    }
  } else if (record.kind!=='fact' || sources.size!==1 ||
             typeof record.data.value!=='string' || !record.data.value.trim()) return
  const originals = []
  for (const source of sources.values()) {
    const row = original(db,identity,source.id,live?.tracked)
    if (!row || row.sourceSessionId!==source.sourceSessionId || row.sourceId!==source.sourceId) return
    originals.push(originalFields(row))
  }
  if (!beliefId) {
    text = originals[0].text
    if (!text.includes(record.data.value)) return
  }
  if (Buffer.byteLength(text)>2048 || !allowed(restrictPurposes(destination,text),destination)) return
  const time = originals.map(r=>r.observed_at).filter(Boolean).sort().at(-1)
  return {...ref,kind:beliefId?'belief':'fact',text,sourceIds:[...sources.keys()],time,
    ...(live && {hint,influence}),
    digests:new Set([...originals.map(r=>fingerprint(r.text)),fingerprint(text)]),
    stamp:hash(JSON.stringify([text,originals]))}
}

function pool(db,identity,now) {
  const {scope,context='',destination} = identity
  const facts = db.prepare(`SELECT id,version FROM long_records WHERE scope=? AND kind='fact'
    AND deleted=0 AND author_role='owner' AND (context='' OR context=?) AND (purposes & ?)<>0
    ORDER BY updated_at DESC,id LIMIT 48`).all(scope,context,destination)
  const beliefs = hasBeliefs(db) ? db.prepare(`SELECT anchor_id AS id,version,id AS beliefId FROM memory_beliefs
    WHERE scope=? AND context=? AND (purposes & ?)<>0 ORDER BY id DESC LIMIT 48`).all(scope,context,destination) : []
  const choices = []
  for (let i=0;i<Math.max(facts.length,beliefs.length);i++) {
    for (const ref of [beliefs[i],facts[i]]) {
      if (!ref) continue
      const item = judgment(db,identity,{...ref,key:token()},now)
      if (item) choices.push(item)
    }
  }
  return choices
}

function independent(input,prior) {
  return input.eventId>Math.max(...prior.sourceIds) && !prior.digests.has(input.digest) &&
    (!input.time || !prior.time || input.time>prior.time)
}

// Only rank already authorized material. Keep the original order even when
// a stronger match earns one of the six places reserved for older judgments.
function selectJudgments(db,identity,choices,tasks) {
  if (choices.length<=24) return choices
  const index = db.prepare('SELECT terms FROM memory_search_terms WHERE scope=? AND id=? AND version=?')
  const frequency = new Map()
  const terms = choices.map(item=>{
    const metadata = index.get(identity.scope,item.id,item.version)?.terms ?? ''
    const words = tokenize(item.text+'\n'+metadata)
    for (const word of words) frequency.set(word,(frequency.get(word) ?? 0)+1)
    return words
  })
  const queries = tasks.map(t=>new Set(tokenize(t.text)))
  const scores = choices.slice(18).map((item,i)=>{
    const score = Math.max(...queries.map((query,n)=>independent(tasks[n],item)
      ? terms[i+18].reduce((sum,word)=>sum+(query.has(word) ? 1/frequency.get(word) : 0),0) : 0))
    return {item,score}
  })
  const selected = new Set(scores.sort((a,b)=>b.score-a.score).slice(0,6).map(r=>r.item))
  return choices.filter((item,i)=>i<18 || selected.has(item))
}

function restore(db,identity,refs,now) {
  const tasks = refs.tasks.map(r=>task(db,identity,r.eventId,now))
  const judgments = refs.judgments.map(r=>judgment(db,identity,r,now))
  if (tasks.some((t,i)=>t?.stamp!==refs.tasks[i].stamp) ||
      judgments.some((j,i)=>j?.stamp!==refs.judgments[i].stamp)) return
  return {tasks,judgments}
}

function present(batchId,{tasks,judgments},plan) {
  const active=plan?tasks.filter(t=>!plan.skip.has(t.eventId)):tasks
  return {status:'OK',batchId,...(plan && {reused:plan.skip.size}),tasks:active.map(({eventId,text})=>({eventId,text})),
    judgments:judgments.map(({key,kind,text})=>({key,kind,text}))}
}

const reusePlan=(db,identity,batch,now)=>prepareReuse(db,partition(identity),batch,
  id=>task(db,identity,id,now),independent)
const seenKey=(digest,revision)=>revision ? hash(JSON.stringify([revision,digest])) : digest

export function pullTasks(db,identity,now) {
  install(db)
  if(identity.reviewReuse)installReuse(db)
  const keys = partition(identity)
  const where = 'scope=? AND destination=? AND context=?'
  db.prepare('INSERT OR IGNORE INTO memory_cross_scan(scope,destination,context) VALUES(?,?,?)').run(...keys)
  const scan = db.prepare('SELECT * FROM memory_cross_scan WHERE '+where).get(...keys)
  if (scan.batch_id) {
    const saved=JSON.parse(scan.refs)
    const current = restore(db,identity,saved,now)
    if(current && !identity.reviewReuse && !saved.reuse)return present(scan.batch_id,current)
    if(current && identity.reviewReuse && saved.reuse && saved.revision===revisionSet(pool(db,identity,now))){
      const plan=reusePlan(db,identity,current,now)
      if(plan.seal===saved.reuse)return present(scan.batch_id,current,plan)
    }
    db.prepare('UPDATE memory_cross_scan SET batch_id=NULL,refs=NULL WHERE '+where).run(...keys)
  }
  const inputs = db.prepare(`SELECT id FROM memory_queue WHERE scope=? AND done=1 AND id>? AND urgent<2
    AND authorRole='owner' AND origin_kind='user_input' AND (purposes & ?)<>0 ORDER BY id LIMIT 128`)
    .all(identity.scope,scan.cursor,identity.destination)
  if (!inputs.length) return {status:'IDLE'}
  const choices = pool(db,identity,now)
  if (!choices.length) return {status:'IDLE'}
  const revision=identity.reviewReuse ? revisionSet(choices) : undefined
  const seen = db.prepare('SELECT 1 FROM memory_cross_seen WHERE '+where+' AND digest=?')
  const tasks = []
  let cursor = scan.cursor
  for (const row of inputs) {
    cursor = row.id
    const t = task(db,identity,row.id,now)
    if (!t || tasks.some(other=>other.digest===t.digest) || seen.get(...keys,seenKey(t.digest,revision))) continue
    if (choices.some(j=>independent(t,j))) tasks.push(t)
    if (tasks.length===12) break
  }
  if (!tasks.length) {
    if (cursor>scan.cursor) db.prepare('UPDATE memory_cross_scan SET cursor=? WHERE '+where).run(cursor,...keys)
    return {status:'IDLE',...(inputs.length===128 && {more:true})}
  }
  const judgments = selectJudgments(db,identity,choices,tasks)
  const plan=identity.reviewReuse ? reusePlan(db,identity,{tasks,judgments},now) : null
  const refs = {cursor,revision,reuse:plan?.seal,tasks:tasks.map(({eventId,stamp})=>({eventId,stamp})),
    judgments:judgments.map(({key,id,version,beliefId,stamp})=>({key,id,version,beliefId,stamp}))}
  const batchId = token()
  db.prepare('UPDATE memory_cross_scan SET batch_id=?,refs=? WHERE '+where).run(batchId,JSON.stringify(refs),...keys)
  return present(batchId,{tasks,judgments},plan)
}

function audit(checkId,prior,finding,createdAt) {
  return {checkId,state:'pending',...finding,recordId:prior.id,version:prior.version,kind:prior.kind,
    ...(prior.beliefId && {beliefId:prior.beliefId}),sourceIds:prior.sourceIds,createdAt}
}

const fields = ['eventId','key','taskQuote','judgmentQuote','reason','question']
const excerpt = text => typeof text==='string' && text.trim() && [...text].length<=320

// The condition in the question and the exact challenged clause are part of
// its identity. Group paraphrases only at read time. Keep the first
// position in the queue so repeating a question does not raise its priority.
function groupEvidence(db,keys) {
  db.exec('CREATE TABLE IF NOT EXISTS memory_cross_support ('+
    'topic TEXT NOT NULL, check_id TEXT NOT NULL, event_id INTEGER NOT NULL, stamp TEXT NOT NULL,'+
    'offset INTEGER NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL,'+
    'PRIMARY KEY(topic,event_id)) WITHOUT ROWID;'+
    'CREATE INDEX IF NOT EXISTS cross_support_check ON memory_cross_support(check_id,event_id)')
  const find=db.prepare('SELECT check_id FROM memory_cross_support WHERE topic=? LIMIT 1')
  const add=db.prepare('INSERT INTO memory_cross_support VALUES(?,?,?,?,?,?,?)')
  return (item,j,input)=>{
    const topic=hash(JSON.stringify([...keys,j.id,j.version,j.beliefId,j.stamp,
      item.judgmentQuote.trim(),item.question.trim()]))
    const existing=find.get(topic)
    if(existing)item.checkId=existing.check_id
    add.run(topic,item.checkId,input.eventId,input.stamp,input.text.indexOf(item.taskQuote),
      item.taskQuote.length,item.createdAt)
    return !!existing
  }
}

// If the representative event has been revoked, use only an independently
// valid supporting event. Never reuse the withdrawn quotation or rationale.
function otherEvidence(db,identity,now,row,ref) {
  if(!hasTable(db,'memory_cross_support'))return
  const prior=judgment(db,identity,ref,now)
  if(!prior || prior.stamp!==ref.stamp)return
  const original=JSON.parse(row.finding)
  const candidates=db.prepare('SELECT * FROM memory_cross_support WHERE check_id=? AND event_id<>? ORDER BY event_id DESC LIMIT 32')
    .all(row.check_id,original.eventId)
  for(const candidate of candidates){
    const input=task(db,identity,candidate.event_id,now)
    if(!input || input.stamp!==candidate.stamp || !independent(input,prior))continue
    const taskQuote=input.text.slice(candidate.offset,candidate.offset+candidate.size)
    return audit(row.check_id,prior,{...original,eventId:input.eventId,taskQuote,
      reason:'另一份仍有效的记录提出了同一疑问，需核对适用条件。'},candidate.created_at)
  }
}

export function submitTasks(db,identity,request,now) {
  const {batchId,findings} = request ?? {}
  if (typeof batchId!=='string' || !Array.isArray(findings) || findings.length>12 ||
      Object.keys(request).length!==2) return invalid
  if (!hasTable(db,'memory_cross_scan')) return stale
  const keys = partition(identity)
  const row = db.prepare(`SELECT refs FROM memory_cross_scan WHERE scope=? AND destination=? AND context=?
    AND batch_id=?`).get(...keys,batchId)
  if (!row) return stale
  const refs = JSON.parse(row.refs)
  const batch = restore(db,identity,refs,now)
  if (!batch) return stale
  if(Boolean(refs.reuse)!==Boolean(identity.reviewReuse))return stale
  if(refs.reuse && refs.revision!==revisionSet(pool(db,identity,now)))return stale
  const plan=refs.reuse ? reusePlan(db,identity,batch,now) : null
  if(plan && refs.reuse!==plan.seal)return stale
  const results = []
  const createdAt = new Date(now).toISOString()
  for (const finding of findings) {
    if (!finding || typeof finding!=='object' || Object.keys(finding).some(k=>!fields.includes(k)) ||
        !fields.slice(2).every(k=>excerpt(finding[k]))) return invalid
    const {eventId,key,taskQuote,judgmentQuote} = finding
    if(plan?.skip.has(eventId))return invalid
    const input = batch.tasks.find(t=>t.eventId===eventId)
    const prior = batch.judgments.find(j=>j.key===key)
    if (!input || !prior || !independent(input,prior) || !input.text.includes(taskQuote) ||
        !prior.text.includes(judgmentQuote) || results.some(r=>r.eventId===eventId && r.key===key) ||
        !allowed(restrictPurposes(identity.destination,JSON.stringify(finding)),identity.destination)) return invalid
    results.push(audit(token(),prior,finding,createdAt))
  }
  const insert = db.prepare(`INSERT INTO memory_cross_checks
    (scope,destination,context,check_id,record_id,version,task,judgment,finding,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
  const group=identity.workSleep && results.length && groupEvidence(db,keys)
  for (const [i,item] of results.entries()) {
    const t = refs.tasks.find(t=>t.eventId===item.eventId)
    const j = refs.judgments.find(j=>j.key===item.key)
    if(group && group(item,j,batch.tasks.find(input=>input.eventId===item.eventId)))continue
    insert.run(...keys,item.checkId,item.recordId,item.version,JSON.stringify(t),JSON.stringify(j),
      JSON.stringify(findings[i]),createdAt)
    if(plan)rememberWording(db,keys,j,item)
  }
  if(plan)settleReuse(db,plan,results,createdAt)
  const seen = db.prepare('INSERT INTO memory_cross_seen VALUES(?,?,?,?)')
  for (const input of batch.tasks) seen.run(...keys,seenKey(input.digest,refs.revision))
  db.prepare('UPDATE memory_cross_scan SET cursor=?,batch_id=NULL,refs=NULL WHERE batch_id=?').run(refs.cursor,batchId)
  return {status:'OK',findings:results}
}

function* questionRows(db,identity,record){
  const where='c.scope=? AND c.destination=? AND c.context=?'+(record?' AND c.record_id=? AND c.version=?':'')
  const bindings=[...partition(identity),...(record?[record.id,record.version]:[])]
  const limit=record?12:48
  if(!identity.reviewReuse || !hasTable(db,'memory_cross_families')){
    for(const row of db.prepare('SELECT c.* FROM memory_cross_checks c WHERE '+where+' ORDER BY c.id DESC LIMIT ?')
      .all(...bindings,limit))yield [row]
    return
  }
  // Qualifying paraphrases share a slot before the limit. A change of wording
  // does not advance the first occurrence, and every member is re-authorized.
  const heads=db.prepare('SELECT min(c.id) AS firstId,f.family FROM memory_cross_checks c '+
    'LEFT JOIN memory_cross_families f USING(check_id) WHERE '+where+
    ' GROUP BY coalesce(f.family,c.check_id) ORDER BY firstId DESC LIMIT ?').all(...bindings,limit)
  const group=db.prepare('SELECT c.* FROM memory_cross_families f JOIN memory_cross_checks c USING(check_id) '+
    'WHERE f.family=? AND '+where+' ORDER BY c.id DESC LIMIT 32')
  const single=db.prepare('SELECT * FROM memory_cross_checks WHERE id=?')
  for(const head of heads)yield head.family?group.all(head.family,...bindings):single.all(head.firstId)
}

export function crossChecks(db,identity,now,record) {
  if (!identity.crossTask || !hasTable(db,'memory_cross_checks')) return []
  const findings = []
  for (const rows of questionRows(db,identity,record)) {
    for (const row of rows) {
      const refs = {tasks:[JSON.parse(row.task)],judgments:[JSON.parse(row.judgment)]}
      const current = restore(db,identity,refs,now)
      const finding=current ? audit(row.check_id,current.judgments[0],JSON.parse(row.finding),row.created_at)
        : otherEvidence(db,identity,now,row,refs.judgments[0])
      if (!finding) continue
      findings.push(finding)
      break
    }
    if (findings.length===(record?3:24)) break
  }
  return findings
}
