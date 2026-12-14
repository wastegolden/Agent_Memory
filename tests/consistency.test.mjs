import assert from 'node:assert/strict'
import test from 'node:test'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runDaemon } from '../src/organizer/daemon.mjs'
import { captureStop, deferBatch, enqueue, memoryPending, pendingScopes, publishActivity, pullBatch } from '../src/organizer/queue.mjs'
import { MemorySearch, SQLiteMemoryIndexer } from '../src/retrieval/index.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { historyLong, openDatabase, readLong } from '../src/storage/database.mjs'
import { CLOUD, LOCAL } from '../src/storage/policy.mjs'
import { onExit, runScript, sandbox, stdioClient } from './helpers/host-process.mjs'

const scope='hours', consumerId='curator', sessionId='root', id='west'
const owner={scope,sourceSessionId:sessionId,authorRole:'owner',originKind:'user_input',purposes:LOCAL|CLOUD}
const identity={scope,authorRole:'owner',sessionId,destination:LOCAL}
const line = content=>JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',content})+'\n'
const put = (source,version,value,subject='西门')=>({type:'long.put',kind:'fact',title:subject+'开放时间',
  id:subject==='西门'?id:'east',expectedVersion:version,sourceIds:[source],data:{subject,key:'开放时间',value}})

function setup(t) {
  const {dir,env}=sandbox(t)
  Object.assign(env,{MEMORY_SCOPE:scope,MEMORY_API_STYLE:'agy',MEMORY_AUTOSTART:'0',
    MEMORY_BATCH_SECONDS:'0',MEMORY_MAX_WAIT_SECONDS:'0',MEMORY_CAPTURE_PURPOSES:'local,cloud'})
  const db=openDatabase(join(dir,'memory.sqlite'))
  onExit(t,()=>db.close())
  db.prepare("INSERT INTO session_roles(conversationId,scope,role) VALUES(?,?,'owner')").run(sessionId,scope)
  const service=new CommitService(db)
  const post=(sourceId,text,extra)=>enqueue(db,{...owner,sourceId,text,...extra})
  const pull=(options={})=>pullBatch(db,{scope,consumerId,...options})
  const commit=({batchId},...operations)=>service.commit({scope,batchId,proposalId:batchId,operations},consumerId)
  const first=post('seed','西门九点半开。')
  const seed=pull()
  assert.equal(commit(seed,put(first,0,'09:30')).status,'COMMITTED')
  const transcriptPath=join(dir,'current.jsonl')
  const hook=async(phase,extra={})=>{
    const result=await runScript('src/antigravity/hook.mjs',['--event',phase],env,
      JSON.stringify({conversationId:sessionId,rootConversationId:sessionId,transcriptPath,...extra}))
    assert.equal(result.code,0,result.stderr)
    assert.equal(result.stderr,'')
  }
  return {db,env,post,pull,commit,hook,seed,transcriptPath}
}

for (const active of [true,false]) test('owner correction preempts a leased mixed batch, active='+active,t=>{
  const {db,post,pull,commit,seed}=setup(t)
  const old=post('old','西门八点开。'), other=post('other','东门七点开。')
  const original=pull()
  const search=new MemorySearch(db)
  const {handle}=search.search({text:'西门'},identity).results[0]
  assert.equal(search.read({handle},identity).record.data.value,'09:30')
  db.prepare('INSERT INTO foreground_activity VALUES(?,?,?)').run(sessionId,scope,Date.now()-1)
  const correction=post('correct','更正，西门十点开。')
  if (!active) db.exec('DELETE FROM foreground_activity')
  assert.equal(search.read({handle},identity).status,'MEMORY_PENDING')
  assert.equal(commit(original,put(old,1,'08:00')).status,'LEASE_LOST')
  assert.deepEqual(pendingScopes(db),[scope])
  assert.equal(readLong(db,scope,id).data.value,'09:30')
  const priority=pull()
  assert.deepEqual(priority.events.map(e=>e.id),[correction])
  assert.equal(commit(priority).status,'UNRESOLVED_REQUEST')
  assert.equal(commit(priority,put(old,1,'08:00')).status,'INVALID_PROPOSAL')
  assert.equal(commit(priority,put(correction,0,'10:00')).status,'VERSION_CONFLICT')
  const result=commit(priority,put(correction,1,'10:00'))
  assert.equal(result.status,'COMMITTED')
  assert.deepEqual(commit(priority,put(correction,1,'10:00')),result)
  assert.equal(commit(priority,put(correction,1,'11:00')).status,'PROPOSAL_CONFLICT')
  assert.equal(commit(seed,put(1,0,'09:30')).status,'COMMITTED')
  assert.equal(search.read({handle},identity).status,'INVALID_HANDLE')
  if (active) assert.equal(pull(),null)
  db.exec('DELETE FROM foreground_activity')
  const retry=pull()
  assert.deepEqual(retry.events.map(e=>e.id),[old,other])
  assert.equal(commit(retry,put(other,0,'07:00','东门'),put(old,2,'08:00')).status,'STALE_EVIDENCE')
  assert.equal(readLong(db,scope,'east'),null)
  assert.equal(commit(retry,put(other,0,'07:00','东门')).status,'COMMITTED')
  assert.deepEqual(historyLong(db,scope,id).map(r=>r.data.value),['09:30','10:00'])
  assert.equal(pull(),null)
})

for (const interruption of ['pre','stop']) test('a late '+interruption+' rolls back even an indexed write and its receipt',t=>{
  const {db,post,pull,transcriptPath}=setup(t)
  const old=post('old','西门八点开。')
  const {batchId}=pull()
  const indexer=new SQLiteMemoryIndexer(db)
  const original=indexer.upsert.bind(indexer)
  indexer.upsert=record=>{
    original(record)
    if (interruption==='pre') publishActivity(db.prepare('PRAGMA database_list').get().file,scope,sessionId,true,600000)
    else {
      writeFileSync(transcriptPath,line('更正，西门十点开。'))
      captureStop(db,{...owner,transcriptPath})
    }
  }
  const service=new CommitService(db,{indexer,initiative:true})
  const result=service.commit({batchId,scope,proposalId:batchId,operations:[put(old,1,'08:00')]},consumerId)
  assert.equal(result.status,'LEASE_LOST')
  assert.equal(readLong(db,scope,id).data.value,'09:30')
  assert.equal(historyLong(db,scope,id).length,1)
  assert.equal(db.prepare('SELECT version FROM memory_search_terms').get().version,1)
  assert.equal(db.prepare('SELECT rev FROM long_revisions').get().rev,1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get().n,1)
  const row=db.prepare('SELECT * FROM memory_queue WHERE id=?').get(old)
  assert.deepEqual([row.done,row.batchId,row.leaseUntil,row.retry_count],[0,null,null,0])
})

test('a pending Stop wins before drain, after drain and between bounded scans, even for an old handle',t=>{
  const {db,post,pull,commit,transcriptPath}=setup(t)
  const old=post('old','西门八点开。'), lease=pull()
  const search=new MemorySearch(db)
  const {handle}=search.search({text:'西门'},identity).results[0]
  const pending=()=>assert.equal(search.read({handle},identity).status,'MEMORY_PENDING')
  writeFileSync(transcriptPath,line('晚安')+line('<USER_REQUEST>请忘掉西门时间。</USER_REQUEST>'))
  captureStop(db,{...owner,transcriptPath})
  pending()
  assert.equal(commit(lease,put(old,1,'08:00')).status,'LEASE_LOST')
  pendingScopes(db)
  pending()
  assert.equal(pull({limit:1}),null)
  pending()
  const urgent=pull({limit:1})
  const remove={type:'long.remove',id,expectedVersion:1,sourceIds:[urgent.events[0].id]}
  assert.equal(commit(urgent,remove).status,'COMMITTED')
  const retry=pull()
  assert.equal(commit(retry,put(old,2,'08:00')).status,'STALE_EVIDENCE')
  assert.equal(commit(retry,{...put(old,0,'08:00'),id:'west-alias'}).status,'STALE_EVIDENCE')
  assert.equal(readLong(db,scope,id).deleted,true)
  assert.equal(commit(retry).status,'COMMITTED')
  const fresh=post('new','重新记下西门十一点开。')
  assert.equal(commit(pull(),put(fresh,2,'11:00')).status,'COMMITTED')
})

test('a v7 request queued before the upgrade is protected before consumption and retains its original source',t=>{
  const {db,post,pull,commit}=setup(t)
  const remember=post('remember','请记住东门时间。')
  const update=post('update','更正，西门十点开。')
  db.prepare('UPDATE memory_queue SET urgent=1 WHERE id=?').run(update)
  assert.equal(memoryPending(db,scope),true)
  const batch=pull()
  assert.equal(batch.events[0].id,update)
  assert.equal(commit(batch,put(update,1,'10:00')).status,'COMMITTED')
  assert.equal(memoryPending(db,scope),false)
  assert.equal(pull().events[0].id,remember)
})

test('the daemon commits independent work in the same re-leased batch as a superseded operation',async t=>{
  const {db,post,pull,commit,env}=setup(t)
  const old=post('old','西门八点开。'), other=post('other','东门七点开。')
  pull()
  const update=post('update','更正西门开放时间为十点。')
  assert.equal(commit(pull(),put(update,1,'10:00')).status,'COMMITTED')
  t.mock.method(globalThis,'fetch',async()=>Response.json({choices:[{message:{
    content:JSON.stringify({operations:[put(old,2,'08:00'),put(other,0,'07:00','东门')]})}}]}))
  const result=await runDaemon({once:true,env:{...env,MEMORY_API_STYLE:'openai',MEMORY_API_MODEL:'fake',
    MEMORY_API_BASE_URL:'http://127.0.0.1:9999/'}})
  assert.equal(result.status,'COMMITTED')
  assert.equal(readLong(db,scope,'east').data.value,'07:00')
  assert.equal(readLong(db,scope,id).data.value,'10:00')
  assert.equal(pull(),null)
})

test('a foreground return blocks retries and releases the old lease across Stop, including writer contention',async t=>{
  const {db,post,pull,commit,hook,transcriptPath,env}=setup(t)
  const old=post('old','西门八点开。'), batch=pull()
  writeFileSync(transcriptPath,line('一般问题'))
  db.exec('BEGIN IMMEDIATE')
  await hook('pre')
  db.exec('COMMIT')
  assert.equal(commit(batch,put(old,1,'08:00')).status,'LEASE_LOST')
  assert.equal(pull(),null)
  assert.equal(memoryPending(db,scope),false)
  await hook('stop',{fullyIdle:false})
  assert.equal(pull(),null)
  await hook('stop',{fullyIdle:true})
  const retry=pull()
  deferBatch(db,retry.batchId,consumerId)
  db.exec('UPDATE memory_queue SET retry_after=0')
  await hook('pre')
  assert.equal(pull(),null)
  const result=await runScript('src/organizer/maintenance.mjs',['--release-foreground',sessionId],env)
  assert.equal(JSON.parse(result.stdout).status,'RELEASED')
  assert.ok(pull())
})

for (const request of ['更正，西门十点开。','请忘记西门开放时间。','请撤销之前的云端授权。']) {
  test('persistent MCP protects PreInvocation, Stop, queue and local resolution for '+request,async t=>{
    const {db,hook,transcriptPath,pull,env}=setup(t)
    const client=stdioClient(t,[],env)
    await client.initialize()
    const call=(tool,args)=>client.call(tool,args,{'antigravity.google/conversation_id':sessionId})
    const {handle}=(await call('search',{text:'西门'})).results[0]
    const blocked=async()=>{
      for (const [name,args] of [['search',{text:'西门'}],['read',{handle}],['short_term_list',{}],
        ['short_term_read',{id:'draft'}],['report_use',{handle,runId:'unsafe'}]])
        assert.deepEqual(await call(name,args),{status:'MEMORY_PENDING'})
      assert.equal(memoryPending(db,'other'),false)
    }
    writeFileSync(transcriptPath,line('普通问候'))
    await hook('pre')
    assert.equal((await call('read',{handle})).status,'OK')
    await hook('stop')
    appendFileSync(transcriptPath,line('<USER_REQUEST>'+request+'</USER_REQUEST>')+line('还有一件事，我等会儿要出门。'))
    await hook('pre')
    await blocked()
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_queue').get().n,1)
    await hook('stop')
    await blocked()
    const batch=pull()
    await blocked()
    if (request.includes('授权')) {
      assert.equal(batch,null)
      const inspect=async(args,config=env)=>runScript('src/organizer/maintenance.mjs',args,config)
      const [{id:ticket,kind}]=JSON.parse((await inspect([])).stdout).pendingRequests
      assert.equal(kind,'authorization')
      const args=['--resolve-request',String(ticket)]
      assert.notEqual((await inspect(args,{...env,MEMORY_RECIPIENT:'cloud'})).code,0)
      await blocked()
      assert.equal(JSON.parse((await inspect(args)).stdout).status,'RESOLVED')
      assert.equal(JSON.parse((await inspect(args)).stdout).status,'NOT_PENDING')
      appendFileSync(transcriptPath,line('普通问题'))
      await hook('pre')
      assert.equal((await call('read',{handle})).record.data.value,'09:30')
    } else {
      assert.equal(batch.events[0].text,request)
      deferBatch(db,batch.batchId,consumerId)
      assert.equal(pull(),null)
      await blocked()
    }
  })
}
