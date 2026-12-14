import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { runDaemon } from '../src/organizer/daemon.mjs'
import { enqueue, pullBatch } from '../src/organizer/queue.mjs'
import { MemorySearch } from '../src/retrieval/index.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { openDatabase, readLong } from '../src/storage/database.mjs'
import { CLOUD, LOCAL } from '../src/storage/policy.mjs'
import { onExit, sandbox } from './helpers/host-process.mjs'

const scope = 'private-scope', id = 'fengling-6124-cover-theme-color'
const subject = '风铃画册6124', key = '默认封面主题色代号'
const request = {requests:[{kind:'long',id,version:2}]}

function fixture(t, {purposes = LOCAL | CLOUD, ...event} = {}) {
  const {dir,env} = sandbox(t)
  const db = openDatabase(join(dir,'memory.sqlite'))
  onExit(t,() => db.close())
  const service = new CommitService(db)
  const source = {scope,sourceSessionId:'private-session',authorRole:'owner',originKind:'user_input',purposes}
  for (const [expectedVersion,value] of ['竹青f85750','杏黄562e38'].entries()) {
    const seed = enqueue(db,{...source,sourceId:value,text:subject+key+value,
      observedAt:'2026-12-0'+(expectedVersion+1)+'T00:00:00Z'})
    const {batchId} = pullBatch(db,{scope,consumerId:'seed'})
    const put = {type:'long.put',id,expectedVersion,sourceIds:[seed],kind:'fact',title:subject+key,data:{subject,key,value}}
    assert.equal(service.commit({scope,batchId,proposalId:batchId,operations:[put]},'seed').status,'COMMITTED')
  }
  const evidence = enqueue(db,{...source,sourceId:'forget',text:'请忘记我给风铃画册6124设置的封面主题色代号。',
    purposes:LOCAL|CLOUD,observedAt:'2026-12-03T00:00:00Z',...event})
  const remove = {type:'long.remove',id,expectedVersion:2,sourceIds:[evidence]}
  const calls = [], replies = []
  t.mock.method(globalThis,'fetch',async (_, {body,signal}) => {
    const packet = JSON.parse(JSON.parse(body).messages[1].content)
    const {batchId,done} = db.prepare('SELECT batchId,done FROM memory_queue WHERE id=?').get(evidence)
    calls.push({packet,signal,batchId,done,version:readLong(db,scope,id).version})
    return Response.json({choices:[{message:{content:JSON.stringify(replies.shift())}}]})
  })
  const run = (...answers) => {
    replies.push(...answers)
    return runDaemon({once:true,env:{...env,MEMORY_API_MODEL:'mock',MEMORY_SCOPE:scope,
      MEMORY_ALLOW_CLOUD:'1',MEMORY_API_BASE_URL:'https://organizer.invalid/'}})
  }
  const search = () => new MemorySearch(db).search({text:subject},{scope,sessionId:'check',destination:LOCAL})
  return {db,calls,remove,run,search,owner:event.authorRole!=='worker'}
}

for (const direct of [true,false]) {
  test('forget v2 with '+(direct ? 'a direct removal' : 'an explicit detail request')+' uses one lease', async t => {
    const {db,calls,remove,run,search} = fixture(t)
    const proposal = {operations:[remove]}
    assert.equal(search().status,'MEMORY_PENDING')
    const result = await run(direct ? proposal : request,proposal)
    assert.equal(result.status,'COMMITTED')
    assert.equal(result.scopes[0].completed,1)
    assert.equal(calls.length,2)
    const [first,second] = calls
    assert.equal(first.packet.details,undefined)
    assert.deepEqual(second.packet.events,first.packet.events)
    assert.equal(second.signal,first.signal)
    assert.equal(second.batchId,first.batchId)
    assert.equal(second.done,0)
    assert.equal(second.version,2)
    const [{kind,detail}] = second.packet.details
    assert.deepEqual([kind,detail.id,detail.version,detail.subject,detail.key],['long',id,2,subject,key])
    assert.doesNotMatch(JSON.stringify(second.packet),/杏黄562e38|private-session|private-scope/)
    const record = readLong(db,scope,id)
    assert.deepEqual([record.version,record.deleted,record.directSources.map(s=>s.id)],[3,true,remove.sourceIds])
    assert.equal(search().status,'NO_EVIDENCE')
    assert.equal(db.prepare('SELECT count(*) n FROM receipts').get().n,3)
    assert.equal(db.prepare('SELECT retry_count FROM memory_queue WHERE sourceId=? AND done=1').get('forget').retry_count,0)
  })
}

function assertPending({db,search,owner}) {
  const row = db.prepare("SELECT done,retry_count,batchId FROM memory_queue WHERE sourceId='forget'").get()
  assert.deepEqual([row.done,row.retry_count,row.batchId],[0,1,null])
  assert.equal(db.prepare('SELECT count(*) n FROM receipts').get().n,2)
  const record = readLong(db,scope,id)
  assert.deepEqual([record.version,record.deleted],[2,false])
  assert.equal(search().status,owner ? 'MEMORY_PENDING' : 'OK')
}

for (const [label,options,patch,error] of [
  ['missing evidence',{}, {sourceIds:undefined}, /SOURCE_REQUIRED/],
  ['source outside the lease',{}, {sourceIds:[1]}, /INVALID_PROPOSAL/],
  ['stale evidence',{observedAt:'2026-12-01T12:00:00Z'}, {}, /STALE_EVIDENCE/],
  ['wrong version',{}, {expectedVersion:1}, /VERSION_CONFLICT/],
  ['worker targeting owner',{authorRole:'worker'}, {}, /FORBIDDEN/],
  ['local-only target',{purposes:LOCAL}, {}, /FORBIDDEN/],
  ['target outside the directory',{text:'Forget unrelated.'}, {}, /pending for retry/],
]) {
  test('direct removal sends no details for '+label, async t => {
    const f = fixture(t,options)
    await assert.rejects(f.run({operations:[{...f.remove,...patch}]}),error)
    assert.equal(f.calls.length,1)
    assertPending(f)
  })
}

for (const [label,reply] of [
  ['another request',() => request],
  ['no operations',() => ({operations:[]})],
  ['changed target',op => ({operations:[{...op,id:'other'}]})],
  ['changed source',op => ({operations:[{...op,sourceIds:[1]}]})],
  ['extra write',op => ({operations:[op,{...op,type:'short.archive'}]})],
]) {
  test('removal review stops after two calls on '+label, async t => {
    const f = fixture(t)
    await assert.rejects(f.run({operations:[f.remove]},reply(f.remove)),/pending for retry/)
    assert.equal(f.calls.length,2)
    assertPending(f)
  })
}
