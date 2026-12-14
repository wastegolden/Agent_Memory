import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspectCrossTask, pullCrossTask, submitCrossTask } from '../src/bridge/cross-task.mjs'
import { listWakeCues, settleWakeCue } from '../src/bridge/prospective.mjs'
import { drainActivity, enqueue, publishActivity, pullBatch } from '../src/organizer/queue.mjs'
import { replayOnce } from '../src/organizer/replay.mjs'
import { settings } from '../src/organizer/settings.mjs'
import { MemorySearch } from '../src/retrieval/index.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { openDatabase, readLong } from '../src/storage/database.mjs'
import { prospectiveRead } from '../src/storage/initiative.mjs'
import { CLOUD, LOCAL } from '../src/storage/policy.mjs'
import { onExit, runScript, sandbox, stdioClient } from './helpers/host-process.mjs'

const scope='projects'
const earlier='成品画册可以在侧厅直接交接，无需提前登记。'
const later='明天要把春季画册送去侧厅。会务发来消息说现场交接需要提前一天登记，帮我整理明天的清单。'
const unrelated='请把会议室的茶水费列入本月报账，保留票号。'
const fact=(id,value=earlier)=>({type:'long.put',id,expectedVersion:0,kind:'fact',title:'画册交接',
  tags:[id],data:{subject:id,key:'交接条件',value}})
const procedure={type:'long.put',id:'printing',expectedVersion:0,kind:'procedure',title:'印前检查',
  tags:['printreview'],data:{conditions:[],steps:['确认文件规格'],parameters:[]}}
const claim='封面文件符合印前要求时可直接试印。'

function setup(t,options={}) {
  const {env}=sandbox(t)
  Object.assign(env,{MEMORY_SCOPE:scope,PA_INITIATIVE:'1',PA_BELIEFS:'1',PA_CROSS_TASK:'1'},options)
  const identity={...settings(env),sessionId:'root',authorRole:'owner'}
  const db=openDatabase(identity.databaseFile)
  onExit(t,()=>db.close())
  db.exec("INSERT INTO session_roles(conversationId,role,scope) VALUES ('root','owner','projects'),('next','owner','projects')")
  let n=0
  const write=(text,ops=[],source={},config=identity)=>{
    const eventId=enqueue(db,{scope,sourceSessionId:'root',sourceId:'item'+(++n),authorRole:'owner',
      originKind:'user_input',text,purposes:LOCAL|CLOUD,...source})
    const batch=pullBatch(db,{scope,consumerId:'organizer',destination:config.destination})
    const operations=[ops].flat().map(op=>({...op,sourceIds:[eventId]}))
    const result=new CommitService(db,config).commit({scope,batchId:batch.batchId,proposalId:'p'+n,operations},'organizer')
    assert.equal(result.status,'COMMITTED',JSON.stringify(result))
    return eventId
  }
  const search=new MemorySearch(db,identity)
  const read=text=>{
    const {handle}=search.search({text},identity).results[0]
    return search.read({handle},identity)
  }
  const pull=()=>pullCrossTask(env)
  const submit=({batchId},...findings)=>submitCrossTask(env,{batchId,findings})
  const inspect=()=>inspectCrossTask(env)
  return {db,env,identity,write,pull,submit,inspect,read,search}
}

const finding=(batch,eventId)=>({eventId,key:batch.judgments.find(r=>r.text===earlier).key,
  taskQuote:'现场交接需要提前一天登记',judgmentQuote:'无需提前登记',
  reason:'同一交接地点有两种登记要求。',question:'新要求仅限本次活动，还是适用于之后的交接？'})

test('unpaired direct task and fact originals produce an auditable pending check without granting authority',t=>{
  const {db,env,write,pull,submit,inspect,read}=setup(t)
  const old=write(earlier,fact('booklet'))
  write(unrelated)
  const id=write(later,[],{sourceSessionId:'next'})
  const before=read('booklet')
  const batch=pull()
  assert.equal(batch.status,'OK')
  assert.deepEqual(batch.tasks,[{eventId:id-1,text:unrelated},{eventId:id,text:later}])
  const [{key}]=batch.judgments
  assert.deepEqual(batch.judgments,[{key,kind:'fact',text:earlier}])
  assert.deepEqual(pull(),batch)
  const item=finding(batch,id)
  for (const change of [{eventId:old},{eventId:id-1},{key:'unseen'},{judgmentQuote:'登记不必要'},
    {taskQuote:'  '},{question:''},{reason:'界'.repeat(321)},{status:'confirmed'}]) {
    assert.equal(submit(batch,item,{...item,...change}).status,'INVALID_ARGUMENT')
    assert.deepEqual(inspect().findings,[])
  }
  assert.deepEqual(pull(),batch)
  const response=submit(batch,item)
  assert.equal(response.status,'OK')
  assert.equal(response.findings.length,1)
  const [check]=response.findings
  assert.equal(check.recordId,'booklet')
  assert.equal(check.state,'pending')
  assert.deepEqual(check.sourceIds,[old])
  assert.deepEqual(inspect(),response)
  assert.deepEqual(read('booklet'),{...before,pendingChecks:[check]})
  assert.equal(submit(batch,item).status,'STALE')
  assert.equal(pull().status,'IDLE')
  write(later)
  assert.equal(pull().status,'IDLE')
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_cross_checks').get().n,1)
  assert.equal(readLong(db,scope,'booklet').version,1)
  assert.deepEqual(listWakeCues(env),[])
})

function establish(f) {
  const {db,env,identity,write,search}=f
  write('试印前应检查文件规格。',procedure)
  const {handle}=search.search({text:'printreview'},identity).results[0]
  for (const status of ['failed','ok']) {
    const runId='seed-'+status
    search.read({handle,runId},identity)
    assert.equal(search.reportOutcome(db,{handle,runId,status},identity).status,'OK')
  }
  assert.equal(replayOnce(db,identity,{mode:'sleep'}).questions,1)
  const [{cueId}]=listWakeCues(env)
  const {runs}=prospectiveRead(db,identity,cueId)
  const belief={claim,applicability:'画册封面',verdict:'consistent',supports:[runs[1].reportId],refutes:[]}
  assert.equal(settleWakeCue(env,cueId,'done',belief,'root').beliefSaved,true)
}

test('an unbound procedure belief is discoverable beside facts and a comparison never becomes a report or a repair',t=>{
  const f=setup(t)
  const {db,write,pull,submit,read,env,inspect}=f
  establish(f)
  write(earlier,fact('booklet'))
  const id=write('这次封面已经通过文件检查，印厂仍拒绝试印，请帮忙整理进度。')
  const before=read('printreview')
  const counts=()=>db.prepare(`SELECT (SELECT count(*) FROM memory_usage) AS uses,
    (SELECT count(*) FROM procedure_outcomes) AS reports,(SELECT count(*) FROM memory_beliefs) AS beliefs,
    (SELECT count(*) FROM memory_queue) AS events,(SELECT count(*) FROM memory_replay) AS replay`).get()
  const previous=counts()
  const batch=pull()
  const old=batch.judgments.find(x=>x.kind==='belief')
  assert.ok(old.text.includes(claim))
  assert.equal(batch.judgments.some(x=>x.kind==='fact'),true)
  for (const r of batch.tasks) assert.deepEqual(Object.keys(r).sort(),['eventId','text'])
  for (const r of batch.judgments) assert.deepEqual(Object.keys(r).sort(),['key','kind','text'])
  const result=submit(batch,{eventId:id,key:old.key,taskQuote:'印厂仍拒绝试印',judgmentQuote:'可直接试印',
    reason:'通过文件检查后仍未获准试印。',question:'这次是否还有额外工艺要求？'})
  assert.equal(result.status,'OK')
  assert.equal(result.findings[0].beliefId,before.beliefHint.id)
  assert.deepEqual(read('printreview'),{...before,pendingChecks:result.findings})
  assert.equal(read('booklet').pendingChecks,undefined)
  assert.deepEqual(counts(),previous)
  assert.deepEqual(listWakeCues(env),[])
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_predictions'").get(),undefined)
  write('更新试印前检查。',{...procedure,expectedVersion:1})
  assert.deepEqual(inspect().findings,[])
  assert.equal(read('printreview').pendingChecks,undefined)
})

test('legacy empty proposals survive first opt-in, empty findings spend a task and repeated originals stay spent',t=>{
  const {identity,write,pull,submit,inspect,read}=setup(t)
  const previous={...identity,crossTask:false}
  write(earlier,fact('booklet'),{},previous)
  const id=write(later,[],{},previous)
  const batch=pull()
  assert.deepEqual(batch.tasks,[{eventId:id,text:later}])
  assert.deepEqual(submit(batch),{status:'OK',findings:[]})
  assert.deepEqual(inspect().findings,[])
  write('  '+later+'  ',[],{sourceSessionId:'next'})
  assert.equal(pull().status,'IDLE')
  assert.equal(read('booklet').pendingChecks,undefined)
})

test('overflow keeps a relevant older judgment without exposing scores or recording a search',t=>{
  const {db,identity,write,pull,submit}=setup(t)
  const prior={...identity,crossTask:false}
  const original='北廊展架的包装限高为一米八。'
  write(original,fact('rack',original),{},prior)
  const ops=[]
  for (let i=0;i<24;i++) {
    const text='本周第'+i+'场读书会在图书馆举行。'
    const event=enqueue(db,{scope,sourceSessionId:'root',sourceId:'other'+i,authorRole:'owner',originKind:'user_input',text})
    ops.push({...fact('room'+i,text),sourceIds:[event]})
  }
  const {batchId}=pullBatch(db,{scope,consumerId:'other',limit:24})
  assert.equal(new CommitService(db,prior).commit({scope,batchId,proposalId:batchId,operations:ops},'other').status,'COMMITTED')
  const request='北廊展架这批包装高度是两米，请安排入场。'
  const eventId=write(request)
  const batch=pull()
  assert.equal(batch.judgments.length,24)
  assert.deepEqual(batch.tasks,[{eventId,text:request}])
  const recovered=batch.judgments.find(j=>j.text===original)
  assert.ok(recovered)
  for (const j of batch.judgments) assert.deepEqual(Object.keys(j).sort(),['key','kind','text'])
  assert.deepEqual(pull(),batch)
  assert.equal(submit(batch,{eventId,key:recovered.key,taskQuote:'包装高度是两米',judgmentQuote:'包装限高为一米八',
    reason:'两条材料的高度可能不相容。',question:'本次是否换了运输通道？'}).status,'OK')
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_usage').get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_recall').get().n,0)
})

test('Stop, empty organizer_commit, persistent owner MCP read and pre-ingestion withdrawal use one safety boundary',async t=>{
  const {env,db,identity,write,pull,submit,inspect}=setup(t,{MEMORY_MODE:'subagent'})
  write(earlier,fact('booklet'))
  const transcriptPath=join(env.MEMORY_DATA_DIR,'work.jsonl')
  const user=text=>JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',
    content:'<USER_REQUEST>'+text+'</USER_REQUEST>'})+'\n'
  const stop=async text=>{
    writeFileSync(transcriptPath,user(text),{flag:'a'})
    const input=JSON.stringify({conversationId:'next',rootConversationId:'next',transcriptPath})
    const result=await runScript('src/antigravity/hook.mjs',['--event','stop'],env,input)
    assert.equal(result.code,0,result.stderr)
  }
  await stop(later)
  assert.equal(pull().status,'BUSY')
  const client=stdioClient(t,[],env)
  await client.initialize()
  const root={'antigravity.google/conversation_id':'next','antigravity.google/root_conversation_id':'next'}
  const organizer={...root,'antigravity.google/conversation_id':'org','antigravity.google/agent_name':'memory-organizer'}
  const {batch}=await client.call('organizer_pull_batch',{},organizer)
  assert.deepEqual(batch.events.map(r=>r.text),[later])
  assert.equal((await client.call('organizer_commit',{batchId:batch.batchId,proposalId:'owner-task',operations:[]},organizer)).status,'COMMITTED')
  const {handle}=(await client.call('search',{text:'booklet'},root)).results[0]
  const read=(meta=root)=>client.call('read',{handle},meta)
  assert.equal((await read()).pendingChecks,undefined)
  const pulled=pull()
  assert.equal(pulled.status,'OK')
  const check=submit(pulled,finding(pulled,pulled.tasks[0].eventId))
  assert.equal(check.status,'OK')
  assert.deepEqual((await read()).pendingChecks,check.findings)
  assert.equal((await read({...root,'antigravity.google/parent_conversation_id':'root'})).pendingChecks,undefined)
  assert.equal((await read({...root,'antigravity.google/agent_name':'helper'})).pendingChecks,undefined)
  const usage=db.prepare('SELECT count(*) AS n FROM memory_usage').get().n
  assert.equal(usage,0)
  assert.equal(identity.influence,false)
  await stop('请忘记画册交接规定。')
  assert.equal((await read()).status,'MEMORY_PENDING')
  assert.equal(inspect().status,'MEMORY_PENDING')
  assert.equal(pull().status,'MEMORY_PENDING')
})

test('unretired batches give way to foreground work, and stale originals cannot be submitted or rediscovered',t=>{
  const {db,write,identity,pull,submit,inspect}=setup(t)
  write(earlier,fact('booklet'))
  const id=write(later,[],{sourceSessionId:'next'})
  const batch=pull()
  const choice=finding(batch,id)
  const activity=active=>publishActivity(identity.databaseFile,scope,'root',active,1)
  activity(true)
  assert.equal(pull().status,'BUSY')
  assert.equal(submit(batch,choice).status,'BUSY')
  activity(false)
  drainActivity(db,scope)
  assert.deepEqual(pull(),batch)
  db.prepare("UPDATE session_roles SET no_capture=1 WHERE conversationId='next'").run()
  assert.equal(submit(batch,choice).status,'STALE')
  assert.equal(pull().status,'IDLE')
  assert.deepEqual(inspect().findings,[])
  db.prepare("UPDATE session_roles SET no_capture=0 WHERE conversationId='next'").run()
  const next=write(later+'请尽早核实。')
  const fresh=pull()
  assert.notEqual(fresh.batchId,batch.batchId)
  assert.deepEqual(fresh.tasks.map(t=>t.eventId),[next])
  write('更正这条流程，现在要提前登记。',{...fact('booklet','现在要提前登记'),expectedVersion:1})
  assert.equal(submit(fresh,finding(fresh,next)).status,'STALE')
  assert.equal(pull().status,'IDLE')
  assert.equal(submit(fresh).status,'STALE')
  assert.deepEqual(inspect().findings,[])
})

test('a withdrawal, changed source version, revoked grant or cleared text hides the pending check on both read paths',t=>{
  const {db,write,read,pull,submit,inspect}=setup(t)
  write(earlier,fact('booklet'))
  const taskFact={...fact('delivery',later),title:'次日工作',data:{subject:'次日',key:'提醒',value:later}}
  const id=write(later,taskFact,{sourceSessionId:'next'})
  const batch=pull()
  assert.equal(submit(batch,finding(batch,id)).status,'OK')
  assert.equal(inspect().findings.length,1)
  assert.equal(read('booklet').pendingChecks.length,1)
  for (const target of ['delivery','booklet']) {
    db.prepare('UPDATE long_records SET purposes=? WHERE id=?').run(CLOUD,target)
    assert.deepEqual(inspect().findings,[])
    db.prepare('UPDATE long_records SET purposes=? WHERE id=?').run(LOCAL|CLOUD,target)
  }
  db.prepare("UPDATE memory_queue SET purposes=? WHERE id=?").run(CLOUD,id)
  assert.equal(read('booklet').pendingChecks,undefined)
  assert.deepEqual(inspect().findings,[])
  db.prepare("UPDATE memory_queue SET purposes=? WHERE id=?").run(LOCAL|CLOUD,id)
  assert.equal(inspect().findings.length,1)
  db.prepare("UPDATE memory_queue SET text='' WHERE id=?").run(id)
  assert.equal(read('booklet').pendingChecks,undefined)
  assert.deepEqual(inspect().findings,[])
  db.prepare('UPDATE memory_queue SET text=? WHERE id=?').run(later,id)
  write('请忘记次日提醒。',{type:'long.remove',id:'delivery',expectedVersion:1})
  assert.equal(read('booklet').pendingChecks,undefined)
  assert.deepEqual(inspect().findings,[])
  assert.equal(pull().status,'IDLE')
})

test('cross-task is opt-in, isolated by purpose and context, and excludes quoted, self-generated or recycled material',t=>{
  const {env}=sandbox(t)
  assert.equal(pullCrossTask(env).status,'DISABLED')
  assert.equal(inspectCrossTask(env).status,'DISABLED')
  assert.equal(existsSync(settings(env).databaseFile),false)
  const f=setup(t,{MEMORY_CONTEXT:'meeting'})
  const {write,pull,inspect,submit}=f
  write(earlier,fact('booklet'),{observedAt:'2026-06-09T00:00:00Z'})
  const different={...f.identity,context:'private'}
  write('另一个情境的私人工作记录。',[],{},different)
  assert.equal(pullCrossTask({...f.env,MEMORY_CONTEXT:'private'}).status,'IDLE')
  write('旧邮件里的同一原话。',[],{observedAt:'2025-06-01T00:00:00Z'})
  write('这段只有转引。',[],{quotes:[later]})
  write('自检的模型结论。',[],{originKind:'model_output'})
  write('PA_WAKE '+'f'.repeat(32)+' — call pa_read')
  write(JSON.stringify({receiptId:'not-a-task',actual:'ok'}))
  write('x'.repeat(4097))
  write(earlier,[],{sourceSessionId:'next'})
  const id=write(later,[],{purposes:LOCAL})
  const batch=pull()
  assert.deepEqual(batch.tasks,[{eventId:id,text:later}])
  for (const changed of [{MEMORY_CONTEXT:'other'},{MEMORY_SCOPE:'other'},{MEMORY_RECIPIENT:'cloud'},
    {PA_INITIATIVE:'0'},{PA_BELIEFS:'0'},{PA_CROSS_TASK:'0'}]) {
    const other={...f.env,...changed}
    assert.notEqual(pullCrossTask(other).status,'OK')
    assert.notEqual(submitCrossTask(other,{batchId:batch.batchId,findings:[]}).status,'OK')
  }
  assert.equal(submit(batch,finding(batch,id)).status,'OK')
  assert.equal(inspect().findings.length,1)
  assert.deepEqual(inspectCrossTask({...f.env,MEMORY_RECIPIENT:'cloud'}).findings,[])
  assert.deepEqual(inspectCrossTask({...f.env,MEMORY_CONTEXT:'other'}).findings,[])
})
