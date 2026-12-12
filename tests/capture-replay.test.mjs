import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { openDatabase, readLong, historyLong } from '../src/storage/database.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { captureStop, enqueue, pullBatch, repairEvents, finishBatch } from '../src/organizer/queue.mjs'
import { backlog, maintain } from '../src/organizer/maintenance.mjs'
import { sandbox, onExit, runScript } from './helpers/host-process.mjs'

const scope = 'replay', consumerId = 'local'
const source = {scope, authorRole:'owner', sourceSessionId:'chat'}
const line = (content, created_at, type = 'USER_INPUT') => JSON.stringify({
  content, created_at, type, source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL', status:'DONE',
}) + '\n'

test('quoted text stays ordered and separate from user authority and unrelated host metadata', t => {
  const {dir} = sandbox(t)
  const db = openDatabase(join(dir, 'memory.sqlite'))
  onExit(t, () => db.close())
  const transcriptPath = join(dir, 'sample.jsonl')
  const input = '<USER_REQUEST>将 @[Quote] 改为 @[Quote]</USER_REQUEST>\r\n<ADDITIONAL_METADATA>\r\n' +
    'private current file\r\n@[Quote] is a [Text Block]:\r\n原文\n第二行\r\n\r\n' +
    '@[Quote] is a [Text Block]:\r\n替换文\r\n@[other] is a [File]:\r\nprivate\r\n</ADDITIONAL_METADATA>'
  writeFileSync(transcriptPath, line(input, '2026-12-01T12:01:00+08:00') +
    line('unchanged response', '2026-12-01T04:02:00Z', 'PLANNER_RESPONSE').repeat(2) +
    line('继续', '2026-12-01T04:03:00Z').repeat(2))
  captureStop(db, {...source, transcriptPath})
  const batch = pullBatch(db, {scope, consumerId})
  const [event] = batch.events
  assert.equal(event.text, '将 @[Quote] 改为 @[Quote]')
  assert.deepEqual(event.quotes, ['原文\n第二行','替换文'])
  assert.equal(event.observedAt, '2026-12-01T04:01:00.000Z')
  assert.equal(event.originKind, 'user_input')
  assert.doesNotMatch(JSON.stringify(batch), /private/)
  assert.deepEqual(db.prepare('SELECT authorRole,origin_kind FROM memory_queue ORDER BY id').all()
    .map(r=>[r.authorRole,r.origin_kind]), [['owner','user_input'],['worker','model_output'],
      ['owner','user_input'],['owner','user_input']])
})

test('a newer CAS version cannot make delayed old evidence current', t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const service = new CommitService(db)
  const apply = (day, value, expectedVersion) => {
    const observedAt = '2026-12-' + day + 'T01:00:00.000Z'
    const id = enqueue(db, {...source, sourceId:day, observedAt, originKind:'user_input', text:String(value)})
    const {batchId} = pullBatch(db, {scope, consumerId})
    return service.commit({scope,batchId,proposalId:day,operations:[{type:'long.put',kind:'fact',
      id:'limit',title:'Limit',expectedVersion,sourceIds:[id],data:{subject:'api',key:'limit',value}}]},consumerId)
  }
  assert.equal(apply('10', 20, 0).status, 'COMMITTED')
  assert.equal(apply('11', 10, 1).status, 'COMMITTED')
  assert.equal(apply('01', 100, 2).status, 'STALE_EVIDENCE')
  assert.equal(readLong(db, scope, 'limit').data.value, 10)
  const versions = historyLong(db, scope, 'limit')
  assert.deepEqual(versions.map(v => v.directSources.map(s => s.id)), [[1],[2]])
  assert.deepEqual(versions[1].sources.map(s => s.id), [1,2])
  assert.equal(versions[1].observedAt, '2026-12-11T01:00:00.000Z')
})

test('legacy repair checks byte origins and content, skips leases and never rewrites a capture cursor', t => {
  const {dir} = sandbox(t)
  const file = join(dir,'memory.sqlite')
  const db = openDatabase(file)
  onExit(t,() => db.close())
  const transcriptPath = join(dir,'legacy.jsonl')
  const body = '<USER_REQUEST>审阅 @[Quote]</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\n文档\n</ADDITIONAL_METADATA>'
  writeFileSync(transcriptPath,line(body,'2026-10-11T00:00:00Z')+line('two','2026-10-11T00:01:00Z'))
  captureStop(file,{...source,transcriptPath})
  assert.equal(backlog(db,scope).stops,1)
  const metrics = {}
  const first = pullBatch(db,{scope,consumerId,scanBytes:80,metrics})
  assert.equal(first.events.length,1)
  assert.ok(metrics.advancedBytes>80)
  const next = pullBatch(db,{scope,consumerId})
  assert.equal(next.batchId,first.batchId)
  const cursor = db.prepare('SELECT * FROM transcript_cursor').get()
  db.exec("UPDATE memory_queue SET origin_kind='unknown',observed_at=NULL,quotes='[]'; UPDATE memory_queue SET text='different' WHERE id=2")
  assert.equal(repairEvents(db,scope).repaired,0)
  finishBatch(db,first.batchId)
  const repaired = repairEvents(db,scope)
  assert.deepEqual([repaired.repaired,repaired.dated,repaired.quotes,repaired.unmatched],[1,1,1,1])
  assert.equal(repairEvents(db,scope).repaired,0)
  assert.deepEqual(db.prepare('SELECT * FROM transcript_cursor').get(),cursor)
  assert.equal(db.prepare('SELECT observed_at FROM memory_queue WHERE id=2').get().observed_at,null)
  const dedup = db.prepare('SELECT sourceId FROM memory_queue WHERE id=1').get()
  assert.equal(maintain(db,scope,{clearDone:true}).cleared,1)
  assert.equal(enqueue(db,{...source,...dedup,text:'replayed'}),1)
  assert.deepEqual(db.prepare('SELECT text FROM memory_queue ORDER BY id').all().map(row=>row.text),['','different'])
})

test('old fingerprints are replayable before stricter admission, new writes return redacted indexed errors', t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const service = new CommitService(db)
  const legacy = {batchId:'legacy',operations:[{type:'short.put',id:'unsafe text',expectedVersion:0,
    title:'Legacy',body:'private',status:'open',expiresAt:null}]}
  const fingerprint = createHash('sha256').update(JSON.stringify(legacy,(_,v) =>
    v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v)).digest('hex')
  db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?)').run(scope,'old',consumerId,fingerprint,'{"status":"COMMITTED","changes":[]}')
  assert.equal(service.commit({...legacy,scope,proposalId:'old'},consumerId).status,'COMMITTED')
  const id = enqueue(db,{...source,sourceId:'one',text:'private'})
  const {batchId} = pullBatch(db,{scope,consumerId})
  const apply = operations => service.commit({scope,batchId,proposalId:'new',operations},consumerId)
  const op = {...legacy.operations[0],id:'public',sourceIds:[id]}
  assert.deepEqual(apply([op,legacy.operations[0]]),{status:'SOURCE_REQUIRED',code:'SOURCE_REQUIRED',opIndex:1,path:'sourceIds'})
  assert.equal(apply([{...op,id:'invalid\nprivate'}]).status,'INVALID_ID')
  assert.equal(apply(Array(65).fill(op)).status,'TOO_MANY_OPERATIONS')
  const invalid = apply([op,{...op,body:42}])
  assert.equal(invalid.opIndex,1)
  assert.doesNotMatch(JSON.stringify(invalid),/private/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM short_items').get().n,0)
  assert.equal(apply([{...op,expiresAt:'2000-01-01'}]).status,'COMMITTED')
  assert.equal(maintain(db,scope).expired,1)
  assert.equal(maintain(db,scope).expired,0)
  assert.equal(db.prepare('SELECT rev FROM list_revisions').get().rev,2)
})

test('trusted root identity is available before a silent first Stop, never inherited by children', async t => {
  const {dir,env} = sandbox(t)
  const config = {...env,MEMORY_ROOT_CONVERSATION_ID:'root',MEMORY_SCOPE:scope}
  for (const [id,extra] of [['root',{}],['child',{parentConversationId:'root'}],
    ['agent',{rootConversationId:'agent',agentName:'memory-organizer'}],['unconfirmed',{}]]) {
    const path = join(dir,id+'.jsonl')
    writeFileSync(path,line('Input '+id,'2026-09-11T00:00:00Z'))
    for (const event of ['start','stop']) {
      const result = await runScript('src/antigravity/hook.mjs',['--event',event],config,
        JSON.stringify({conversationId:id,transcriptPath:path,...extra}))
      assert.equal(result.code,0,result.stderr)
      if (id === 'agent') assert.deepEqual(JSON.parse(result.stdout),{})
    }
  }
  const db = openDatabase(join(dir,'memory.sqlite'))
  onExit(t,() => db.close())
  pullBatch(db,{scope,consumerId})
  assert.deepEqual(db.prepare('SELECT sourceSessionId,authorRole FROM memory_queue ORDER BY sourceSessionId').all()
    .map(r=>[r.sourceSessionId,r.authorRole]),[['child','worker'],['root','owner'],['unconfirmed','worker']])
})
