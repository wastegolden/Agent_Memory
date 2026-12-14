import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { agySession } from '../src/organizer/agy.mjs'
import { runDaemon } from '../src/organizer/daemon.mjs'
import { providerConfig } from '../src/organizer/provider.mjs'
import { enqueue, deferBatch, finishBatch, pullBatch } from '../src/organizer/queue.mjs'
import { settings } from '../src/organizer/settings.mjs'
import { openDatabase } from '../src/storage/database.mjs'
import { LOCAL, CLOUD } from '../src/storage/policy.mjs'
import { sandbox, onExit, runScript, stdioClient } from './helpers/host-process.mjs'

const scope = 'office'
const agy = {MEMORY_API_STYLE:'agy',MEMORY_ALLOW_CLOUD:'1',MEMORY_SCOPE:scope}
const event = {scope,originKind:'user_input',sourceSessionId:'task',authorRole:'owner'}
const scheduled = {scope,consumerId:'scheduler',schedule:settings(agy).schedule,groupByRole:true}

test('default daemon never opts a workspace or existing data into cloud processing',() => {
  assert.equal(settings({}).mode,'daemon')
  assert.equal(settings({}).purposes,LOCAL)
  assert.equal(settings({}).autoStart,false)
  assert.equal(settings(agy).autoStart,true)
  assert.deepEqual(settings(agy).schedule,{delayMs:300000,maxWaitMs:600000})
  assert.equal(settings({...agy,MEMORY_AUTOSTART:'0'}).autoStart,false)
  assert.equal(settings({...agy,MEMORY_MODE:'subagent'}).autoStart,false)
  assert.equal(providerConfig(agy).destination,CLOUD)
  for(const env of [{...agy,MEMORY_SCOPE:' '},{...agy,MEMORY_ALLOW_CLOUD:'0'}]) {
    assert.equal(settings(env).autoStart,false)
    assert.throws(()=>providerConfig(env))
  }
  for(const delay of ['-1','bad','0.2']) assert.throws(()=>settings({...agy,MEMORY_BATCH_SECONDS:delay}))
  assert.throws(()=>settings({...agy,MEMORY_MAX_WAIT_SECONDS:'220'}))
})

test('v6 upgrade preserves pending leases, source policy and receipts',t=>{
  const {dir}=sandbox(t)
  const file=join(dir,'memory.sqlite')
  const previous=openDatabase(file)
  enqueue(previous,{...event,text:'Unshared',sourceId:'history'})
  const original=pullBatch(previous,scheduled)
  assert.equal(original,null)
  const active=pullBatch(previous,{scope,consumerId:'existing'})
  previous.exec(`ALTER TABLE memory_queue DROP COLUMN urgent;
    DROP TABLE foreground_activity; DROP TABLE organizer_daemons;
    INSERT INTO receipts VALUES('office','old','existing','hash','{}'); PRAGMA user_version=6`)
  previous.close()
  assert.throws(()=>openDatabase(file,{readOnly:true}),/upgrade/)
  const db=openDatabase(file)
  onExit(t,()=>db.close())
  assert.equal(db.prepare('pragma user_version').get().user_version,7)
  const row=db.prepare('SELECT * FROM memory_queue').get()
  assert.equal(row.batchId,active.batchId)
  assert.equal(row.urgent,0)
  assert.equal(row.purposes,LOCAL)
  assert.equal(db.prepare('SELECT proposal_id FROM receipts').get().proposal_id,'old')
  assert.equal(pullBatch(db,scheduled),null)
})

test('ordinary work keeps yielding after both maximum wait and the activity review deadline',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const db=openDatabase(':memory:')
  t.after(()=>db.close())
  const metrics={}
  const pull=()=>pullBatch(db,{...scheduled,metrics})
  enqueue(db,{...event,sourceId:'one',text:'Initial evidence'})
  t.mock.timers.tick(299_999)
  enqueue(db,{...event,sourceId:'two',text:'Later evidence'})
  assert.equal(pull(),null)
  assert.equal(metrics.waiting,'batch')
  db.prepare('INSERT INTO foreground_activity VALUES(?,?,?)').run('working',scope,Date.now()+600_000)
  t.mock.timers.tick(1)
  assert.equal(pull(),null)
  assert.equal(metrics.waiting,'foreground')
  t.mock.timers.tick(300_000)
  assert.equal(pull(),null)
  t.mock.timers.tick(600_000)
  assert.equal(pull(),null)
  db.prepare('DELETE FROM foreground_activity WHERE conversation_id=?').run('working')
  const b=pull()
  assert.deepEqual(b.events.map(e=>e.sourceId),['one','two'])
  finishBatch(db,b.batchId)
  enqueue(db,{...event,sourceId:'three',text:'New work'})
  t.mock.timers.tick(300_000)
  assert.equal(pull().events[0].sourceId,'three')
})

test('direct corrections precede remember retries and only direct owner input has priority',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-01T00:00:00Z')})
  const db=openDatabase(':memory:')
  t.after(()=>db.close())
  for(let i=0;i<100;i++)enqueue(db,{...event,text:'Ordinary evidence',sourceId:'job'+i})
  const active=pullBatch(db,{scope,consumerId:'old'})
  for(const [i,extra] of [{authorRole:'worker'},{originKind:'model_output'},{originKind:'unknown'},
    {text:'原话引用',quotes:['请记住别的值']}].entries())
    enqueue(db,{...event,sourceId:'low'+i,text:'请记住不可信内容',...extra})
  const id=enqueue(db,{...event,text:'请记住月报偏好',sourceId:'direct'})
  assert.equal(db.prepare('SELECT sum(urgent) n FROM memory_queue').get().n,1)
  assert.equal(pullBatch(db,scheduled),null)
  finishBatch(db,active.batchId)
  const first=pullBatch(db,scheduled)
  assert.deepEqual(first.events.map(e=>e.id),[id])
  deferBatch(db,first.batchId,scheduled.consumerId)
  assert.equal(pullBatch(db,scheduled),null)
  t.mock.timers.tick(30_000)
  enqueue(db,{...event,sourceId:'correction',text:'更正月报主题'})
  const second=pullBatch(db,scheduled)
  assert.equal(second.events[0].sourceId,'correction')
  finishBatch(db,second.batchId)
  const retry=pullBatch(db,scheduled)
  assert.equal(retry.events[0].id,id)
  finishBatch(db,retry.batchId)
  enqueue(db,{...event,sourceId:'forget',text:'Please forget this rule'})
  assert.equal(pullBatch(db,scheduled).events[0].sourceId,'forget')
})

test('foreground hook releases its own activity and the child has neither capture nor MCP tools',async t=>{
  const {dir,env}=sandbox(t)
  const config={...env,...agy,MEMORY_AUTOSTART:'0'}
  const transcriptPath=join(dir,'turns.jsonl')
  writeFileSync(transcriptPath,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',content:'请记住这个偏好'})+'\n')
  async function hook(conversationId,phase,child=false){
    const payload=JSON.stringify({conversationId,rootConversationId:conversationId,transcriptPath})
    const reply=await runScript('src/antigravity/hook.mjs',['--event',phase],
      child?{...config,MEMORY_ORGANIZER_CHILD:'1'}:config,payload)
    assert.equal(reply.code,0)
    assert.equal(reply.stderr,'')
    return JSON.parse(reply.stdout)
  }
  await hook('one','pre')
  await hook('two','pre')
  const db=openDatabase(join(dir,'memory.sqlite'))
  onExit(t,()=>db.close())
  assert.equal(db.prepare('SELECT count(*) n FROM foreground_activity').get().n,2)
  await hook('one','stop')
  assert.equal(db.prepare('SELECT conversation_id FROM foreground_activity').get().conversation_id,'two')
  assert.deepEqual(await hook('curator','pre',true),{})
  await hook('curator','stop',true)
  const client=stdioClient(t,[],{...config,MEMORY_ORGANIZER_CHILD:'1'})
  await client.initialize()
  assert.deepEqual((await client.request('tools/list',{})).result.tools,[])
  assert.equal(pullBatch(db,scheduled).events.length,1)
  assert.equal(db.prepare('SELECT count(*) n FROM session_roles').get().n,2)
  assert.equal(db.prepare('SELECT count(*) n FROM transcript_cursor').get().n,1)
})

test('one daemon owns a scope, stale ownership expires, --stop releases the slot',async t=>{
  const {dir,env}=sandbox(t)
  const config={...env,...agy}
  const db=openDatabase(join(dir,'memory.sqlite'))
  onExit(t,()=>db.close())
  db.prepare('INSERT INTO organizer_daemons VALUES(?,?,?)').run(scope,'first',Date.now()+120000)
  const once=()=>runDaemon({env:config,once:true})
  assert.equal((await once()).status,'BUSY')
  assert.equal(db.prepare('SELECT consumer_id FROM organizer_daemons').get().consumer_id,'first')
  const result=await runScript('src/organizer/daemon.mjs',['--stop'],config)
  assert.equal(JSON.parse(result.stdout).status,'STOP_REQUESTED')
  db.prepare('INSERT INTO organizer_daemons VALUES(?,?,0)').run(scope,'expired')
  assert.equal((await once()).status,'IDLE')
  assert.equal(db.prepare('SELECT count(*) n FROM organizer_daemons').get().n,0)
})

test('a busy foreground marker cannot demote a captured owner request',async t=>{
  const {dir,env}=sandbox(t)
  const config={...env,...agy,MEMORY_AUTOSTART:'0'}
  const path=join(dir,'locked.jsonl')
  writeFileSync(path,JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',content:'请记住月报偏好'})+'\n')
  const input=JSON.stringify({conversationId:'job',rootConversationId:'job',transcriptPath:path})
  await runScript('src/antigravity/hook.mjs',['--event','pre'],config,input)
  const db=openDatabase(join(dir,'memory.sqlite'))
  onExit(t,()=>db.close())
  db.exec('BEGIN IMMEDIATE')
  const reply=await runScript('src/antigravity/hook.mjs',['--event','stop'],config,input)
  db.exec('ROLLBACK')
  assert.equal(reply.stderr,'')
  assert.equal(pullBatch(db,scheduled).events[0].authorRole,'owner')
  assert.equal(db.prepare('SELECT urgent FROM memory_queue').get().urgent,1)
})

// A real line-oriented child process with deterministic answers. Never start a
// signed-in agy from the offline suite.
function fakeAgy(t) {
  const spawn=childProcess.spawn
  const starts=[]
  const stub=t.mock.method(childProcess,'spawn',(file,args,options)=>{
    assert.equal(file,'agy')
    assert(!args.some(x=>x.includes('sample-content')||x.includes('local-only')))
    assert.equal(options.env.MEMORY_ORGANIZER_CHILD,'1')
    assert.equal(options.env.MEMORY_MODE,'daemon')
    assert.equal(options.env.MEMORY_ALLOW_CLOUD,undefined)
    assert.equal(options.env.MEMORY_SCOPE,undefined)
    assert.match(readFileSync(join(options.cwd,'.agents','agents','memory-curator.md'),'utf8'),/subagent: false/)
    const resume=args.indexOf('--conversation')
    const id=resume<0?'thread-'+starts.length:args[resume+1]
    starts.push({id,dir:options.cwd,args})
    return spawn(process.execPath,['--input-type=module','-e',`
      import {createInterface} from 'node:readline'
      const conversation_id=process.argv[1]
      console.log(JSON.stringify({event:'init',conversation_id,init:{agent:'memory-curator'}}))
      let count=0
      for await(const line of createInterface({input:process.stdin})){
        const {event,message:{content}}=JSON.parse(line)
        if(event!=='user'||/local-only|private-source|private-scope/.test(content))process.exit(1)
        if(content==='disconnect')process.exit(2)
        if(content==='stall'||content.includes('pause-fixture'))continue
        if(content==='tool')console.log(JSON.stringify({event:'step_update',step_update:{step_type:'tool'}}))
        const result={status:'SUCCESS',conversation_id,response:JSON.stringify({operations:[],count:++count})}
        if(content==='fail')result.status='ERROR'
        if(content==='mismatch')result.conversation_id='some-other-chat'
        if(content==='bad-json')result.response='broken'
        const reply=JSON.stringify({event:'result',result})
        process.stdout.write(reply.slice(0,12))
        console.log(reply.slice(12))
      }
    `,id],options)
  })
  syncBuiltinESMExports()
  t.after(()=>{stub.mock.restore();syncBuiltinESMExports()})
  return starts
}

test('agy serializes multi-turn input, isolates authority, resumes its own ID and rotates after 16 batches',async t=>{
  const starts=fakeAgy(t)
  const session=agySession('fixture')
  const stats={requestBytes:0}
  const turn=(key)=>session.turn(key,'sample-content\n二',AbortSignal.timeout(5000),stats)
  try {
    assert.equal((await turn('one/owner')).count,1)
    assert.equal((await turn('one/owner')).count,2)
    await turn('one/worker')
    await turn('two/owner')
    for(let n=2;n<17;n++)await turn('one/owner')
    assert.deepEqual(starts.map(s=>s.id),['thread-0','thread-1','thread-2','thread-0','thread-4'])
    assert.equal(stats.threadsStarted,4)
    assert.equal(stats.threadsResumed,1)
    assert.ok(starts[0].args.includes('fixture'))
  } finally {await session.close()}
  assert.equal(existsSync(starts[0].dir),false)
})

test('agy fails closed on a tool call, malformed reply, wrong thread, aborted turn or process exit',async t=>{
  const starts=fakeAgy(t)
  const session=agySession()
  try {
    for(const bad of ['tool','bad-json','fail','mismatch','disconnect','stall']) {
      await assert.rejects(session.turn('one/owner',bad,AbortSignal.timeout(bad==='stall'?180:5000),{requestBytes:0}))
      await session.discard()
    }
    assert.equal(new Set(starts.map(s=>s.id)).size,6)
  } finally {await session.close()}
})

test('agy daemon ignores ungranted evidence, redacts the scope and submits a checked receipt',async t=>{
  const starts=fakeAgy(t)
  const {dir,env}=sandbox(t)
  const config={...env,...agy,MEMORY_SCOPE:'private-scope'}
  const db=openDatabase(join(dir,'memory.sqlite'))
  onExit(t,()=>db.close())
  const input={...event,scope:config.MEMORY_SCOPE,sourceSessionId:'private-source'}
  enqueue(db,{...input,sourceId:'a',text:'local-only'})
  assert.equal((await runDaemon({env:config,once:true})).status,'IDLE')
  assert.equal(starts.length,0)
  enqueue(db,{...input,sourceId:'b',text:'sample-content',purposes:LOCAL|CLOUD})
  const result=await runDaemon({env:config,once:true})
  assert.equal(result.status,'COMMITTED')
  assert.equal(starts.length,1)
  assert.equal(db.prepare('SELECT count(*) n FROM receipts').get().n,1)
  assert.deepEqual(db.prepare('SELECT done FROM memory_queue ORDER BY id').all().map(x=>x.done),[0,1])
})

test('the serial agy slot yields a stalled reply when a priority request takes its lease',async t=>{
  const starts=fakeAgy(t)
  const {dir,env}=sandbox(t)
  const db=openDatabase(join(dir,'memory.sqlite'))
  onExit(t,()=>db.close())
  const post=(sourceId,text)=>enqueue(db,{...event,sourceId,text,purposes:LOCAL|CLOUD})
  post('old','pause-fixture')
  const work=runDaemon({env:{...env,...agy},once:true,signal:AbortSignal.timeout(8000)})
  assert.equal(starts.length,1)
  post('new','更正西门的开放时间')
  const result=await work
  assert.equal(result.scopes[0].waiting,'yielded')
  assert.equal(db.prepare("SELECT retry_count FROM memory_queue WHERE sourceId='old'").get().retry_count,0)
  assert.equal(pullBatch(db,scheduled).events[0].sourceId,'new')
})
