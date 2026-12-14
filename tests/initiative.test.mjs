import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isCueCurrent, listReviewCues, listWakeCues, settleWakeCue, supportsBeliefs } from '../src/bridge/prospective.mjs'
import { organizerDetail } from '../src/organizer/contract.mjs'
import { runDaemon } from '../src/organizer/daemon.mjs'
import { inspectMemory } from '../src/organizer/metamemory.mjs'
import { captureStop, enqueue, pullBatch } from '../src/organizer/queue.mjs'
import { replayOnce } from '../src/organizer/replay.mjs'
import { settings } from '../src/organizer/settings.mjs'
import { MemorySearch } from '../src/retrieval/index.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { openDatabase, readLong } from '../src/storage/database.mjs'
import { hasInitiative, prospectiveRead, recentOwnerOutcomes } from '../src/storage/initiative.mjs'
import { CLOUD, LOCAL } from '../src/storage/policy.mjs'
import { onExit, runScript, sandbox, stdioClient } from './helpers/host-process.mjs'

const scope = 'book'
const event = {scope,sourceSessionId:'root',authorRole:'owner',originKind:'user_input'}
const anchor = {type:'long.put',id:'cover',expectedVersion:0,kind:'fact',title:'风铃画册封面主题色',
  data:{subject:'风铃画册',key:'封面主题色',value:'青色'},verifyKey:'印刷打样色'}
const sample = {type:'long.put',id:'sample',expectedVersion:0,kind:'fact',title:'风铃画册印刷打样色',
  data:{subject:'风铃画册',key:'印刷打样色',value:'蓝色'}}
const revise = (expectedVersion, value) => ({...sample,expectedVersion,data:{...sample.data,value}})
const procedure = {type:'long.put',id:'resume',expectedVersion:0,kind:'procedure',title:'Resume document',
  tags:['screen','transcript'],data:{conditions:[],parameters:[],steps:['Check the displayed line','Resume after it']}}

function fixture(t,config = {}) {
  const {env} = sandbox(t)
  Object.assign(env,{PA_INITIATIVE:'1',MEMORY_SCOPE:scope,...config})
  const options = settings(env)
  const db = openDatabase(options.databaseFile)
  onExit(t,() => db.close())
  db.prepare("INSERT INTO session_roles(conversationId,role,scope) VALUES ('root','owner',?)").run(scope)
  const service = new CommitService(db,options)
  let n = 0
  const commit = (operation,source = {}) => {
    const id = enqueue(db,{...event,sourceId:String(++n),text:'本轮的独立证据 '+n,...source})
    const {batchId} = pullBatch(db,{scope,consumerId:'test'})
    const operations = [operation].flat().map(op => ({...op,sourceIds:[id]}))
    const result = service.commit({scope,batchId,proposalId:batchId,operations},'test')
    assert.equal(result.status,'COMMITTED')
    return result
  }
  return {db,env,commit,identity:{...options,sessionId:'root',authorRole:'owner'}}
}

test('the optional bridge never creates or upgrades a database, and the default proposal contract stays closed',t => {
  const {env} = sandbox(t)
  Object.assign(env,{PA_INITIATIVE:'1',MEMORY_SCOPE:scope})
  assert.deepEqual(listWakeCues(env),[])
  assert.deepEqual(listReviewCues(env),[])
  assert.equal(isCueCurrent(env,'x'),false)
  assert.deepEqual(settleWakeCue(env,'x','wait'),{status:'STALE'})
  assert.equal(existsSync(settings(env).databaseFile),false)
  const db = openDatabase(settings(env).databaseFile)
  onExit(t,() => db.close())
  assert.deepEqual(listWakeCues(env),[])
  assert.deepEqual(listReviewCues(env),[])
  const service = new CommitService(db)
  assert.equal(service.commit({scope,batchId:'b',proposalId:'p',operations:[anchor]},'test').status,'INVALID_PROPOSAL')
  assert.equal(hasInitiative(db),false)
})

test('one opaque cue per change, wait consumes it, done stays current only for the exact evidence versions',t => {
  const {db,env,commit,identity} = fixture(t)
  commit(anchor)
  assert.deepEqual(listWakeCues(env),[])
  commit(sample)
  const [{cueId}] = listWakeCues(env)
  assert.match(cueId,/^[a-f0-9]{24}$/)
  assert.deepEqual(listWakeCues(env),[{cueId}])
  const review = prospectiveRead(db,identity,cueId)
  assert.equal(review.status,'OK')
  assert.equal(review.suggestedOutcome,undefined)
  assert.deepEqual(review.evidence.map(e => [e.id,e.version,e.data.value]),[['cover',1,'青色'],['sample',1,'蓝色']])
  assert.equal(isCueCurrent(env,cueId),true)
  assert.deepEqual(settleWakeCue(env,cueId,'invalid'),{status:'STALE'})
  assert.deepEqual(settleWakeCue(env,cueId,'wait'),{status:'OK'})
  assert.deepEqual(settleWakeCue(env,cueId,'done'),{status:'STALE'})
  assert.equal(isCueCurrent(env,cueId),false)
  assert.deepEqual(listWakeCues(env),[])
  commit(revise(1,'蓝色'))
  assert.deepEqual(listWakeCues(env),[])
  commit(revise(2,'绿色'))
  const [{cueId:next}] = listWakeCues(env)
  assert.notEqual(cueId,next)
  assert.deepEqual(settleWakeCue(env,next,'done'),{status:'OK'})
  assert.deepEqual(listWakeCues(env),[])
  assert.equal(isCueCurrent(env,next),true)
  assert.deepEqual(settleWakeCue(env,next,'wait'),{status:'STALE'})
  assert.deepEqual(prospectiveRead(db,identity,next),{status:'NOT_FOUND'})
  commit(revise(3,'红色'))
  assert.equal(isCueCurrent(env,next),false)
  assert.deepEqual(listWakeCues(env),[])
})

test('scope, context, recipient and live permissions apply to listing, reading, settlement and stored findings',t => {
  const {db,env,commit,identity} = fixture(t,{MEMORY_CONTEXT:'paper'})
  commit({...anchor,context:'paper'},{purposes:LOCAL|CLOUD})
  commit({...sample,context:'paper'})
  const [{cueId}] = listWakeCues(env)
  for (const change of [{PA_INITIATIVE:'0'},{MEMORY_SCOPE:'wrong'},{MEMORY_SCOPE:''},
    {MEMORY_CONTEXT:'elsewhere'},{MEMORY_RECIPIENT:'cloud'}]) {
    const other = {...env,...change}
    assert.deepEqual(listWakeCues(other),[])
    assert.deepEqual(listReviewCues(other),[])
    assert.deepEqual(settleWakeCue(other,cueId,'done'),{status:'STALE'})
    assert.equal(isCueCurrent(other,cueId),false)
  }
  for (const change of [{authorRole:'worker'},{destination:CLOUD},{context:''},{scope:'wrong'}]) {
    assert.deepEqual(prospectiveRead(db,{...identity,...change},cueId),{status:'NOT_FOUND'})
  }
  assert.equal(settleWakeCue(env,cueId,'done').status,'OK')
  assert.equal(isCueCurrent(env,cueId),true)
  commit({type:'long.remove',id:'cover',expectedVersion:1})
  assert.equal(isCueCurrent(env,cueId),false)
})

test('no self-evidence, old observations, worker output, unknown input or mismatched subjects',t => {
  const {env,commit} = fixture(t)
  commit([anchor,sample],{observedAt:'2026-12-01'})
  assert.deepEqual(listWakeCues(env),[])
  commit({...sample,id:'other',data:{...sample.data,subject:'另一本书'}})
  commit({...sample,id:'elsewhere',context:'paper'})
  assert.deepEqual(listWakeCues(env),[])
  const other = fixture(t)
  other.commit(anchor,{observedAt:'2026-12-01'})
  other.commit(sample,{observedAt:'2026-11-01'})
  assert.deepEqual(listWakeCues(other.env),[])
  for (const originKind of ['unknown','model_output']) {
    const f = fixture(t)
    f.commit(anchor)
    f.commit(sample,{originKind})
    assert.deepEqual(listWakeCues(f.env),[])
  }
})

test('changing, withdrawing, expiring or forgetting a basis invalidates pending reviews',t => {
  for (const op of [{...anchor,expectedVersion:1,verifyKey:undefined},{type:'long.remove',id:'cover',expectedVersion:1},
    {type:'long.remove',id:'sample',expectedVersion:1},revise(1,'黄色')]) {
    const {env,db,identity,commit} = fixture(t)
    commit(anchor)
    commit(sample)
    const [{cueId}] = listWakeCues(env)
    commit(op)
    assert.equal(isCueCurrent(env,cueId),false)
    assert.deepEqual(prospectiveRead(db,identity,cueId),{status:'NOT_FOUND'})
    assert.equal(settleWakeCue(env,cueId,'done').status,'STALE')
    assert.equal(listWakeCues(env).length,op.id==='sample' && op.type==='long.put' ? 1 : 0)
  }
  const {env,commit} = fixture(t)
  commit({...anchor,validUntil:'2020-01-01'})
  commit(sample)
  assert.deepEqual(listWakeCues(env),[])
})

test('offline organizer creates a question and binds later evidence, only the foreground owner can read it over MCP',async t => {
  const {env,db} = fixture(t,{MEMORY_API_BASE_URL:'http://localhost:2345/',MEMORY_API_MODEL:'stub'})
  const ops = [anchor,sample]
  t.mock.method(globalThis,'fetch',async (_,request) => {
    const {messages} = JSON.parse(request.body)
    assert.match(messages[0].content,/verifyKey/)
    const {events} = JSON.parse(messages[1].content)
    const content = JSON.stringify({operations:[{...ops.shift(),sourceIds:[events[0].id]}]})
    return Response.json({choices:[{message:{content}}]})
  })
  for (const text of ['请记住风铃画册的封面主题色是青色，以后和印刷打样色核对。','请记住风铃画册的印刷打样色是蓝色。']) {
    enqueue(db,{...event,text,sourceId:String(ops.length)})
    assert.equal((await runDaemon({env,once:true})).status,'COMMITTED')
    assert.equal(listWakeCues(env).length,ops.length ? 0 : 1)
  }
  const [{cueId}] = listWakeCues(env)
  db.exec("INSERT INTO session_roles(conversationId,role,scope) VALUES ('worker','reader','book')")
  const client = stdioClient(t,[],env)
  await client.initialize()
  const call = who => client.call('prospective_read',{cueId},{'antigravity.google/conversation_id':who})
  assert.deepEqual(await call('worker'),{status:'NOT_FOUND'})
  const trusted = {'antigravity.google/conversation_id':'worker','antigravity.google/root_conversation_id':'worker'}
  assert.equal((await client.call('prospective_read',{cueId},trusted)).status,'OK')
  assert.equal(db.prepare("SELECT role FROM session_roles WHERE conversationId='worker'").get().role,'reader')
  assert.deepEqual(await client.call('prospective_read',{cueId},{...trusted,'antigravity.google/parent_conversation_id':'root'}),
    {status:'NOT_FOUND'})
  const review = await call('root')
  assert.equal(review.status,'OK')
  assert.match(review.question,/封面主题色.*印刷打样色/)
  assert.doesNotMatch(JSON.stringify(review),/sourceSessionId|请记住|runId/)
  assert.deepEqual(listWakeCues(env),[{cueId}])
  assert.equal(readLong(db,scope,'cover').version,1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_queue').get().n,2)
  assert.equal(settleWakeCue(env,cueId,'done').status,'OK')
  assert.deepEqual(await call('root'),{status:'NOT_FOUND'})
})

test('metamemory keeps actual matched terms, a sourced purpose and versions per run without guessing unreported results',t => {
  const {db,identity,commit} = fixture(t)
  const source = {text:'请记住续写程序，避免漏行。',purposes:LOCAL|CLOUD}
  commit({...procedure,purpose:'避免漏行'},source)
  const search = new MemorySearch(db,identity)
  const query = (text,runId) => search.search({text,runId},identity).results[0].handle
  const handle = query('screen unmatchedsecret','first')
  query('screen unmatchedsecret','first')
  query('transcript','second')
  query('screen')
  search.read({handle,runId:'first'},identity)
  assert.equal(search.reportUse(db,{handle,runId:'first'},identity).status,'OK')
  const view = () => inspectMemory(db,identity,{id:'resume'})
  const observed = view()
  assert.deepEqual({...observed.purpose},{text:'避免漏行',eventId:1})
  assert.deepEqual(observed.directEvents,[1])
  assert.equal(observed.runs.length,2)
  const first = observed.runs.find(r => r.runId==='first')
  const second = observed.runs.find(r => r.runId==='second')
  assert.deepEqual(first.cues,[{exact:false,matched:['screen']}])
  assert.deepEqual(second.cues,[{exact:true,matched:['transcript']}])
  assert.deepEqual(Object.keys(first.stages).sort(),['opened','recalled','used'])
  assert.deepEqual(Object.keys(second.stages),['recalled'])
  assert.equal(first.outcome,null)
  assert.equal(second.outcome,null)
  assert.doesNotMatch(JSON.stringify(observed),/unmatchedsecret|请记住/)
  const report = {handle,runId:'first',status:'failed',failedStep:1,detail:'private failure text'}
  assert.equal(search.reportOutcome(db,report,identity).status,'OK')
  assert.equal(search.reportOutcome(db,report,identity).status,'OK')
  const cloud = inspectMemory(db,{...identity,destination:CLOUD},{id:'resume',runId:'first'})
  assert.equal(cloud.runs[0].outcome.status,'failed')
  assert.equal(cloud.runs[0].runRef,first.runRef)
  assert.doesNotMatch(JSON.stringify(cloud),/first|private failure text|root/)
  commit({...procedure,expectedVersion:1,purpose:'推测的动机'},source)
  assert.equal(view().purpose,null)
  assert.deepEqual(view().runs,[])
  const old = inspectMemory(db,identity,{id:'resume',version:1,runId:'first'})
  assert.equal(old.runs[0].outcome.failedStep,1)
  assert.deepEqual(view().directEvents,[2])
  assert.deepEqual(view().sourceEvents,[1,2])
  commit({type:'long.remove',id:'resume',expectedVersion:2})
  assert.deepEqual(inspectMemory(db,identity,{id:'resume',version:1}),{status:'NOT_FOUND'})
})

test('short and long records with the same ID cannot borrow each other’s purpose or usage',t => {
  const {db,identity,commit} = fixture(t)
  commit({...anchor,purpose:'选择印刷颜色'},{text:'选择印刷颜色'})
  commit({type:'short.put',id:'cover',expectedVersion:0,title:'约定',body:'明早确认',status:'open',
    purpose:'准备会议'},{text:'准备会议'})
  new MemorySearch(db,identity).search({text:anchor.title,runId:'long'},identity)
  const short = inspectMemory(db,identity,{id:'cover',kind:'short'})
  assert.equal(short.purpose.text,'准备会议')
  assert.deepEqual(short.runs,[])
  const long = inspectMemory(db,identity,{id:'cover'})
  assert.equal(long.purpose.text,'选择印刷颜色')
  assert.equal(long.verifyKey,anchor.verifyKey)
  assert.equal(long.runs[0].runId,'long')
  assert.deepEqual(inspectMemory(db,{...identity,destination:CLOUD},{id:'cover'}),{status:'NOT_FOUND'})
  assert.deepEqual(inspectMemory(db,{...identity,scope:'wrong'},{id:'cover'}),{status:'NOT_FOUND'})
})

test('the inspect CLI is read-only and silent MCP checks cannot adopt or feed their own evidence',async t => {
  const {env,db,commit} = fixture(t)
  commit(procedure)
  const silent = stdioClient(t,[],{...env,PA_INITIATIVE_SILENT:'1'})
  await silent.initialize()
  const call = (tool,args) => silent.call(tool,args,{'antigravity.google/conversation_id':'root'})
  const runId = 'self-check'
  const {handle} = (await call('search',{text:'screen',runId})).results[0]
  assert.equal((await call('read',{handle,runId})).status,'OK')
  assert.equal((await call('report_use',{handle,runId})).status,'FORBIDDEN')
  assert.equal((await call('report_outcome',{handle,runId,status:'failed'})).status,'FORBIDDEN')
  const inspect = await runScript('src/organizer/maintenance.mjs',['--inspect','resume'],env)
  assert.equal(inspect.code,0,inspect.stderr)
  assert.deepEqual(JSON.parse(inspect.stdout).runs,[])
  assert.equal(db.prepare('SELECT count(*) AS n FROM procedure_outcomes').get().n,0)
  assert.deepEqual(listWakeCues(env),[])
})

function recordedChecks(t, rows, config) {
  const f = fixture(t,config)
  const {db,identity,env,commit} = f
  const search = new MemorySearch(db,identity)
  const shared = {purposes:LOCAL|CLOUD}
  commit(procedure,shared)
  let index = 0
  const run = (planned,actual,status,settings={}) => {
    const i = index++
    const runId = 'run'+i
    const subject = 'check'+i
    const fields = [planned,actual].map((value,n)=>({
      type:'long.put',kind:'fact',expectedVersion:0,title:subject+' number '+n,
      id:'n'+i+'v'+n,tags:['tag'+i+'v'+n],
      data:{subject:n && settings.different?'unrelated':subject,key:n?'actual':'planned',value}
    }))
    if (settings.reuse===undefined)
      commit(fields,{...shared,text:JSON.stringify({subject,planned,actual}),...settings.source})
    const open = term=>{
      const {handle} = search.search({text:term,runId},identity).results[0]
      const args = {handle,runId}
      assert.equal(search.read(args,identity).status,'OK')
      return args
    }
    const args = open('screen')
    for (const index of [0,1]) {
      const fact = open('tag'+(settings.reuse??i)+'v'+index)
      if (index!==1 || !settings.unused) assert.equal(search.reportUse(db,fact,identity).status,'OK')
    }
    assert.equal(search.reportOutcome(db,{...args,status,detail:'not an observation'},identity).status,'OK')
  }
  for (const args of rows) run(...args)
  assert.equal(replayOnce(db,identity,{mode:'sleep'}).questions,1)
  return {...f,run,cueId:listWakeCues(env)[0].cueId}
}

const prediction = {left:'planned',relation:'eq',right:'actual'}
const withBeliefs = {PA_BELIEFS:'1',PA_INITIATIVE_SILENT:'1',PA_EVIDENCE_PROBE:'1'}
const judgment = {claim:'The counts always agree on success and differ on failure.',applicability:'Resume v1',
  verdict:'refuted',supports:[2,3,4],refutes:[1],revision:'Success also requires a valid source line.',
  question:'Is the source line valid across new attempts?'}
const outcomes = [[2,2,'failed'],[3,3,'ok'],[1,0,'failed'],[0,0,'ok']]

function reviewedProcedure(t,first=judgment) {
  const f = recordedChecks(t,outcomes,withBeliefs)
  const {db,identity,cueId,env} = f
  prospectiveRead(db,identity,cueId,prediction)
  assert.equal(settleWakeCue(env,cueId,'wait',first,'root').beliefSaved,true)
  db.exec("INSERT INTO session_roles(conversationId,role,scope) VALUES ('task','owner','book'),('peer','owner','book'),('worker','reader','book')")
  const inspect = runId => inspectMemory(db,identity,{id:'resume',runId})
  const used = runId => db.prepare("SELECT count(*) AS n FROM memory_usage WHERE stage='used' AND run_id=? AND memory_id='resume'").get(runId).n
  const connect = async options=>{
    const client = stdioClient(t,[],{...env,PA_INITIATIVE_SILENT:'0',...options})
    await client.initialize()
    const call = (tool,args,who='task',meta={})=>client.call(tool,args,{'antigravity.google/conversation_id':who,...meta})
    const find = async (who='task',query={text:'screen'})=>(await call('search',query,who)).results[0].handle
    return {call,find,client,handle:await find()}
  }
  return {...f,inspect,used,connect,beliefId:inspect().beliefHistory[0].id}
}

test('belief hints present the exact pending revision and require a real read by the same run, handle and owner',async t=>{
  const {db,connect,used,beliefId,inspect}=reviewedProcedure(t)
  const {call,find,client,handle}=await connect()
  const schema=(await client.request('tools/list',{})).result.tools.find(x=>x.name==='report_use').inputSchema
  assert.deepEqual(schema.required,['handle','runId'])
  assert.deepEqual(schema.properties.beliefDecision.enum,['applied','checked','exception'])
  const expected={id:beliefId,claim:judgment.claim,applicability:judgment.applicability,verdict:'refuted',
    candidate:{claim:judgment.revision,status:'pending'}}
  const read=await call('read',{handle})
  assert.deepEqual(read.beliefHint,expected)
  assert.equal(read.beliefUseGuide,undefined)
  assert.equal(read.beliefHistory,undefined)
  assert.ok(Buffer.byteLength(JSON.stringify(read.beliefHint))<=2048)
  const base={handle,runId:'live',beliefId,beliefDecision:'checked'}
  assert.equal((await call('report_use',base)).status,'READ_REQUIRED')
  const task=await call('read',{handle,runId:base.runId})
  assert.deepEqual(task.beliefHint,expected)
  assert.match(task.beliefUseGuide,/constraints.*allowed options.*no permission.*final recommendation.*"exception"/)
  for (const term of ['report_use','beliefId:'+beliefId,'applied','checked','exception','unused','unknown','report_outcome'])
    assert.ok(task.beliefUseGuide.includes(term),term)
  assert.equal((await call('report_use',base,'peer')).status,'INVALID_HANDLE')
  assert.equal((await call('report_use',base,'task',{'antigravity.google/parent_conversation_id':'peer'})).status,'FORBIDDEN')
  assert.equal((await call('report_use',{...base,handle:await find()})).status,'READ_REQUIRED')
  for (const patch of [{beliefId:beliefId+1},{beliefId:0},{beliefId:undefined},{beliefDecision:undefined},
    {beliefDecision:'applied'},{beliefDecision:'confirmed'},{runId:'unseen'}]) {
    assert.notEqual((await call('report_use',{...base,...patch})).status,'OK')
  }
  assert.equal(used(base.runId),0)
  assert.equal(inspect(base.runId).runs[0].beliefUse,undefined)
  assert.deepEqual(await call('report_use',base),{status:'OK'})
  assert.deepEqual(await call('report_use',base),{status:'OK'})
  assert.equal((await call('report_use',{...base,beliefDecision:'exception'})).status,'RUN_CONFLICT')
  assert.equal(used(base.runId),1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_belief_uses').get().n,1)
  assert.equal(inspect(base.runId).runs[0].outcome,null)
  assert.equal(inspect(base.runId).runs[0].beliefUse.beliefDecision,'checked')
  for (const runId of ['plain','outcome-first']) {
    const args={handle,runId}
    await call('read',args)
    const result=runId==='plain' ? await call('report_use',args) : await call('report_outcome',{...args,status:'ok'})
    assert.equal(result.status,'OK')
    assert.equal((await call('report_use',{...base,runId})).status,'RUN_CONFLICT')
    assert.equal(inspect(runId).runs[0].beliefUse,undefined)
  }
  db.exec("CREATE TRIGGER deny_use BEFORE INSERT ON memory_belief_uses BEGIN SELECT RAISE(ABORT,'blocked'); END")
  await call('read',{handle,runId:'rollback'})
  assert.equal((await call('report_use',{...base,runId:'rollback'})).status,'UNAVAILABLE')
  assert.equal(used('rollback'),0)
})

test('belief hints allow a delayed receipt after reconnecting and reopening the same run, without inventing a result',async t=>{
  const {connect,inspect,used,beliefId}=reviewedProcedure(t)
  const runId='reconnect', query={text:'screen',runId}
  const first=await connect()
  const old=await first.find('task',query)
  const prior=await first.call('read',{handle:old,runId})
  assert.equal(prior.beliefHint.id,beliefId)
  const client=await connect()
  const handle=await client.find('task',query)
  const receipt={handle,runId,beliefId,beliefDecision:'checked'}
  assert.equal((await client.call('report_use',{...receipt,handle:old})).status,'INVALID_HANDLE')
  assert.equal((await client.call('report_use',receipt)).status,'READ_REQUIRED')
  assert.equal(used(runId),0)
  const reopened=await client.call('read',{handle,runId})
  assert.equal(reopened.record.version,prior.record.version)
  assert.deepEqual(reopened.beliefHint,prior.beliefHint)
  assert.equal((await client.call('report_use',receipt)).status,'OK')
  assert.equal(inspect(runId).runs[0].outcome,null)
  assert.equal((await first.call('report_use',{...receipt,handle:old})).status,'OK')
  assert.equal(used(runId),1)
  assert.equal((await client.call('report_outcome',{handle,runId,status:'ok'})).status,'OK')
  const [run]=inspect(runId).runs
  assert.equal(run.beliefUse.beliefDecision,'checked')
  assert.equal(run.outcome.status,'ok')
})

test('belief decisions join real results, exclude exceptions and never turn a declaration into support',async t=>{
  const {db,env,identity,connect,inspect,beliefId}=reviewedProcedure(t)
  const {call,handle}=await connect()
  const review=()=>replayOnce(db,identity,{mode:'sleep'})
  const history=inspect().beliefHistory
  const report=async (runId,beliefDecision,status)=>{
    const {beliefHint}=await call('read',{handle,runId})
    assert.equal((await call('report_use',{handle,runId,beliefId:beliefHint.id,beliefDecision})).status,'OK')
    if (status) {
      const answer={handle,runId,status,...(status==='failed' && {failedStep:1})}
      assert.deepEqual(await call('report_outcome',answer),{status:'OK'})
      assert.deepEqual(await call('report_outcome',answer),{status:'OK'})
    }
  }
  await report('comparison','checked')
  review()
  assert.deepEqual(listWakeCues(env),[])
  assert.equal(inspect('comparison').runs[0].outcome,null)
  await report('exception','exception','failed')
  const read=await call('read',{handle})
  assert.equal(read.lastOutcome.status,'ok')
  assert.equal(read.recentFailures,2)
  assert.equal(read.fallbackVersion,null)
  assert.deepEqual(recentOwnerOutcomes(db,{scope,id:'resume',version:1},16).map(r=>r.id),[4,3,2,1])
  review()
  assert.deepEqual(listWakeCues(env),[])
  assert.deepEqual(inspect().beliefHistory,history)
  const cli=await runScript('src/organizer/maintenance.mjs',['--inspect','resume','--run','exception'],env)
  assert.equal(cli.code,0,cli.stderr)
  const [actual]=JSON.parse(cli.stdout).runs
  assert.deepEqual(actual.beliefUse,{beliefId,beliefDecision:'exception'})
  assert.equal(actual.outcome.id,5)
  assert.equal(actual.outcome.status,'failed')
  assert.equal((await call('report_outcome',{handle,runId:'comparison',status:'ok'})).status,'OK')
  assert.equal(review().questions,1)
  const [{cueId}]=listWakeCues(env)
  const result=prospectiveRead(db,identity,cueId,{})
  assert.deepEqual(result.runs,[{reportId:6,status:'ok',subject:null}])
  assert.deepEqual(result.evidence[0].reports.map(r=>r.id),[3,6])
  const next={claim:judgment.revision,applicability:'Only after a verified line.',verdict:'consistent',
    supports:[6],refutes:[],question:'When might it fail?'}
  assert.equal(settleWakeCue(env,cueId,'wait',{...next,supports:[5]},'root').status,'INVALID_ARGUMENT')
  assert.equal(settleWakeCue(env,cueId,'wait',next,'root').beliefSaved,true)
  const second=inspect().beliefHistory[1]
  assert.deepEqual((await call('read',{handle})).beliefHint,
    {id:second.id,claim:next.claim,applicability:next.applicability,verdict:'consistent'})
  await report('real','applied','failed')
  const [use]=inspect('real').runs
  assert.equal(use.beliefUse.beliefId,second.id)
  assert.equal(use.beliefUse.beliefDecision,'applied')
  assert.equal(use.outcome.id,7)
  assert.equal(review().questions,1)
  const [{cueId:last}]=listWakeCues(env)
  assert.deepEqual(prospectiveRead(db,identity,last,{}).runs,[{reportId:7,status:'failed',subject:null}])
  assert.deepEqual(inspect().beliefHistory[1],second)
  assert.equal(readLong(db,scope,'resume').version,1)
})

test('belief decisions keep exceptional results out of fallback and organizer advice in both directions',t=>{
  for (const status of ['failed','ok','fallback']) {
    const {db,identity,commit,beliefId,run,inspect}=reviewedProcedure(t)
    const search=new MemorySearch(db,identity)
    const find=()=>search.search({text:'screen'},identity).results[0].handle
    // With two successes and two failures, an exceptional success must not break the tie.
    // With a genuine third success, an exceptional failure must not invalidate the fallback.
    if (status==='failed') run(1,1,'ok')
    const args={handle:find(),runId:'exception'}
    const before=search.read(args,identity)
    assert.equal(search.reportUse(db,{...args,beliefId,beliefDecision:'exception'},identity).status,'OK')
    assert.equal(search.reportOutcome(db,{...args,status,outwardDone:false},identity).status,'OK')
    assert.equal(inspect(args.runId).runs[0].outcome.status,status)
+    assert.deepEqual(search.read(args,identity),before)
    commit({...procedure,expectedVersion:1})
    const current={handle:find(),runId:'ordinary'}
    assert.equal(search.read(current,identity).status,'OK')
    assert.equal(search.reportOutcome(db,{...current,status:'failed',outwardDone:false},identity).status,'OK')
    const fallback=status==='failed' ? 1 : null
    assert.equal(search.read(current,identity).fallbackVersion,fallback)
    const query={kind:'long',id:'resume',version:2}
    const detail=organizerDetail(db,{scope,current:{long:[query]},events:[event]},query)
    assert.deepEqual(detail.recentOutcomes.map(r=>r.status),['failed','ok',status==='failed' ? 'ok' : 'failed'])
    assert.equal(detail.failedRevisions[0].lastFailure.status,'failed')
    assert.equal(detail.failedRevisions[0].lastFailure.outwardDone,null)
  }
})

test('belief hints retain only the latest 32 reads per handle, with independent execution handles',t=>{
  const {db,identity,beliefId,used}=reviewedProcedure(t)
  const search=new MemorySearch(db,identity)
  const {handle}=search.search({text:'screen'},identity).results[0]
  const use=(runId,h=handle)=>search.reportUse(db,{handle:h,runId,beliefId,beliefDecision:'checked'},identity).status
  const open=runId=>search.read({handle,runId},identity)
  open('first')
  const {executionHandle}=search.read({handle,version:1,runId:'second'},identity)
  assert.equal(use('first',executionHandle),'READ_REQUIRED')
  for (let n=0;n<30;n++) open('r'+n)
  open('first')
  open('new')
  assert.equal(use('second'),'READ_REQUIRED')
  assert.equal(used('second'),0)
  assert.equal(use('second',executionHandle),'OK')
  assert.equal(use('first'),'OK')
  open('newer')
  assert.equal(use('r0'),'READ_REQUIRED')
  open('r0')
  assert.equal(use('r0'),'OK')
})

test('belief hints never revive superseded judgments when the latest evidence expires or changes',async t=>{
  const {db,env,identity,run,connect,commit,used,beliefId}=reviewedProcedure(t)
  const {call,handle}=await connect()
  const old={handle,runId:'old'}
  await call('read',old)
  run(1,1,'ok')
  replayOnce(db,identity,{mode:'sleep'})
  const [{cueId}]=listWakeCues(env)
  prospectiveRead(db,identity,cueId,{})
  const next={claim:judgment.revision,applicability:'v1',verdict:'consistent',supports:[5],refutes:[]}
  assert.equal(settleWakeCue(env,cueId,'done',next,'root').beliefSaved,true)
  assert.equal((await call('report_use',{...old,beliefId,beliefDecision:'checked'})).status,'STALE_EVIDENCE')
  assert.equal(used(old.runId),0)
  const args={handle,runId:'current'}
  const current=await call('read',{...args,includeBeliefs:true})
  assert.equal(current.beliefHistory.length,2)
  assert.equal(current.beliefHint.id,current.beliefHistory[1].id)
  const use={...args,beliefId:current.beliefHint.id,beliefDecision:'applied'}
  db.prepare("UPDATE long_records SET valid_until='2000-01-01' WHERE id='n4v1'").run()
  assert.equal((await call('read',{handle})).beliefHint,undefined)
  assert.equal((await call('report_use',use)).status,'STALE_EVIDENCE')
  db.prepare("UPDATE long_records SET valid_until=NULL WHERE id='n4v1'").run()
  assert.equal((await call('read',{handle})).beliefHint.id,use.beliefId)
  const correction=enqueue(db,{...event,text:'更正本轮结果。',sourceId:'correct'})
  assert.equal((await call('report_use',use)).status,'MEMORY_PENDING')
  assert.equal((await call('read',{handle})).status,'MEMORY_PENDING')
  const batch=pullBatch(db,{scope,consumerId:'fix'})
  assert.equal(new CommitService(db,identity).commit({scope,batchId:batch.batchId,proposalId:'fix',
    operations:[{type:'long.remove',id:'n4v1',expectedVersion:1,sourceIds:[correction]}]},'fix').status,'COMMITTED')
  assert.equal((await call('read',{handle})).beliefHint,undefined)
  assert.equal((await call('report_use',use)).status,'STALE_EVIDENCE')
  assert.equal(used(args.runId),0)
  commit({...procedure,expectedVersion:1})
  assert.equal((await call('report_use',use)).status,'INVALID_HANDLE')
  const head=(await call('search',{text:'screen'})).results[0].handle
  assert.equal((await call('read',{handle:head,version:1})).beliefHint,undefined)
  assert.equal((await call('read',{handle:head})).beliefHint,undefined)
})

test('belief hints respect context, owner, destination and switches even with shared underlying facts',async t=>{
  const {connect,beliefId,used}=reviewedProcedure(t)
  const {call,find,handle}=await connect()
  for (const [who,query,meta] of [
    ['worker'],['task',{text:'screen',context:'other'}],['task',undefined,{'antigravity.google/parent_conversation_id':'peer'}],
    ['task',undefined,{'antigravity.google/agent_name':'reader'}],['task',{text:'tag0v0'}]
  ]) {
    const args={handle:await find(who,query),runId:'blocked'}
    const view=await call('read',args,who,meta)
    assert.equal(view.status,'OK')
    assert.equal(view.beliefHint,undefined)
    assert.notEqual((await call('report_use',{...args,beliefId,beliefDecision:'checked'},who,meta)).status,'OK')
  }
  for (const options of [{MEMORY_RECIPIENT:'cloud'},{MEMORY_CONTEXT:'unrelated'},{MEMORY_SCOPE:'elsewhere'},
    {PA_BELIEFS:'0'},{PA_INITIATIVE:'0'},{PA_INITIATIVE_SILENT:'1'}]) {
    const {call,handle}=await connect(options)
    const args={handle,runId:'blocked'}
    assert.equal((await call('read',args)).beliefHint,undefined)
    assert.notEqual((await call('report_use',{...args,beliefId,beliefDecision:'checked'})).status,'OK')
  }
  assert.equal(used('blocked'),0)
  assert.equal((await call('read',{handle})).beliefHint.id,beliefId)
})

test('oversized belief hints are omitted whole and insufficient judgments cannot be adopted',async t=>{
  const first={...judgment,revision:'仅限'.repeat(500)+'当日有效。'}
  const large=reviewedProcedure(t,first)
  const {call,handle}=await large.connect()
  const view=await call('read',{handle,runId:'big',includeBeliefs:true})
  assert.equal(view.beliefHint,undefined)
  assert.equal(view.beliefUseGuide,undefined)
  assert.equal(view.beliefHistory[0].candidate.claim,first.revision)
  assert.equal((await call('report_use',{handle,runId:'big',beliefId:large.beliefId,beliefDecision:'checked'})).status,'READ_REQUIRED')
  assert.equal(large.used('big'),0)
  const weak=reviewedProcedure(t,{claim:'uncertain',applicability:'v1',verdict:'insufficient',supports:[],refutes:[],question:'Why?'})
  const client=await weak.connect()
  const args={handle:client.handle,runId:'uncertain'}
  assert.equal((await client.call('read',args)).beliefHint.verdict,'insufficient')
  assert.equal((await client.call('report_use',{...args,beliefId:weak.beliefId,beliefDecision:'applied'})).status,'INVALID_INPUT')
  assert.equal(weak.used(args.runId),0)
})

test('review discovery preserves opaque IDs and order, separating automatic conflicts from requested checks',t=>{
  const {env,commit,cueId,run,db,identity}=recordedChecks(t,outcomes)
  commit(anchor)
  commit(sample)
  const [{cueId:first},{cueId:requested}]=listWakeCues(env)
  assert.equal(first,cueId)
  const automatic={cueId,automatic:true}
  assert.deepEqual(listReviewCues(env),[automatic,{cueId:requested,automatic:false}])
  assert.deepEqual(listWakeCues(env),[{cueId},{cueId:requested}])
  assert.deepEqual(listReviewCues({...env,MEMORY_RECIPIENT:'cloud'}),[automatic])
  assert.deepEqual(listReviewCues({...env,MEMORY_SCOPE:'other'}),[])
  commit({type:'verify.cancel',id:anchor.id,expectedVersion:1})
  assert.deepEqual(listReviewCues(env),[automatic])
  assert.equal(settleWakeCue(env,cueId,'wait').status,'OK')
  assert.deepEqual(listReviewCues(env),[])
  run(3,1,'failed')
  assert.equal(replayOnce(db,identity,{mode:'sleep'}).questions,1)
  const [{cueId:next}]=listWakeCues(env)
  assert.notEqual(next,cueId)
  assert.deepEqual(listReviewCues(env),[{cueId:next,automatic:true}])
  assert.equal(settleWakeCue(env,next,'done').status,'OK')
  assert.deepEqual(listReviewCues(env),[])
})

test('beliefs require a current scoped receipt and cannot consume a cue on a bad claim or unrelated report',t=>{
  const {db,identity,env,cueId,commit} = recordedChecks(t,outcomes,withBeliefs)
  assert.equal(supportsBeliefs,true)
  const settle = (value,who='root',config=env)=>settleWakeCue(config,cueId,'wait',value,who)
  assert.equal(settle(judgment).status,'INVALID_ARGUMENT')
  const peek = prospectiveRead(db,identity,cueId,{})
  assert.equal(peek.belief,null)
  assert.deepEqual(peek.evidence[0].reports.map(r=>r.id),[3,4])
  assert.doesNotMatch(JSON.stringify(peek),/check0|n0v|"value"/)
  const view = prospectiveRead(db,identity,cueId,prediction)
  assert.equal(view.probe.counterexample,1)
  assert.deepEqual(view.runs.map(r=>r.reportId),[1,2,3,4])
  assert.equal(settle(judgment,'elsewhere').status,'INVALID_ARGUMENT')
  assert.equal(settle(judgment,'root',{...env,PA_BELIEFS:'0'}).status,'INVALID_ARGUMENT')
  assert.equal(settle(judgment,'root',{...env,MEMORY_RECIPIENT:'cloud'}).status,'INVALID_ARGUMENT')
  assert.equal(settle(judgment,'root',{...env,MEMORY_SCOPE:'other'}).status,'STALE')
  for (const bad of [{question:''},{revision:judgment.claim},{supports:[1]},{refutes:[99]},{refutes:[]},
    {claim:' '},{verdict:'confirmed'},{supports:['2']},{extra:1},{refutes:[1,1]}]) {
    assert.equal(settle({...judgment,...bad}).status,'INVALID_ARGUMENT')
  }
  commit({type:'long.remove',id:'n0v0',expectedVersion:1})
  assert.equal(settle(judgment).status,'STALE')
  assert.deepEqual(inspectMemory(db,identity,{id:'resume'}).beliefHistory,[])
  assert.deepEqual(listWakeCues(env),[{cueId}])
  const retry = prospectiveRead(db,identity,cueId,prediction)
  assert.deepEqual(retry.runs.map(r=>r.reportId),[2,3,4])
  assert.equal(settle(judgment).status,'INVALID_ARGUMENT')
  assert.deepEqual(settle({claim:'Uncertain',applicability:'v1',verdict:'insufficient',supports:[],refutes:[],
    question:'Which condition is missing?'}),{status:'OK',beliefSaved:true})
  assert.deepEqual(listWakeCues(env),[])
})

test('batch validation checks each cited version, time, scope, context and recipient on every read',t=>{
  const {db,identity,env,cueId,run} = recordedChecks(t,outcomes,withBeliefs)
  prospectiveRead(db,identity,cueId,prediction)
  assert.equal(settleWakeCue(env,cueId,'wait',judgment,'root').beliefSaved,true)
  run(1,1,'ok')
  replayOnce(db,identity,{mode:'sleep'})
  const [{cueId:next}] = listWakeCues(env)
  prospectiveRead(db,identity,next,{})
  const followup = {claim:judgment.revision,applicability:'v1',verdict:'consistent',supports:[5],refutes:[]}
  assert.equal(settleWakeCue(env,next,'done',followup,'root').beliefSaved,true)
  const now = Date.now()
  const count = (at=now)=>inspectMemory(db,identity,{id:'resume'},at).beliefHistory.length
  assert.equal(count(),2)
  // Change only metadata in the test database to exercise expiration without a version bump.
  db.prepare("UPDATE long_records SET valid_until=? WHERE scope=? AND id='n4v0'")
    .run(new Date(now+1).toISOString(),scope)
  assert.equal(count(now+1),1)
  assert.equal(count(now),2)
  for (const change of ["context='other'","scope='other'",'purposes='+CLOUD,'version=version+1','deleted=1',
    "valid_from='2099-01-01T00:00:00.000Z'"]) {
    db.exec('SAVEPOINT change_reference')
    db.prepare("UPDATE long_records SET "+change+" WHERE scope=? AND id='n0v1'").run(scope)
    assert.equal(count(),0,change)
    db.exec('ROLLBACK TO change_reference; RELEASE change_reference')
    assert.equal(count(),2)
  }
})

test('a belief revision needs fresh reports and a correction invalidates a dependent review in progress',t=>{
  const {db,identity,env,cueId,commit,run} = recordedChecks(t,outcomes,withBeliefs)
  prospectiveRead(db,identity,cueId,prediction)
  assert.equal(settleWakeCue(env,cueId,'wait',judgment,'root').status,'OK')
  run(1,0,'failed')
  replayOnce(db,identity,{mode:'sleep'})
  const [{cueId:next}] = listWakeCues(env)
  const continuation = prospectiveRead(db,identity,next,{})
  assert.deepEqual(continuation.runs,[{reportId:5,status:'failed',subject:'check4'}])
  const revised = {claim:judgment.revision,applicability:judgment.applicability,verdict:'refuted',
    supports:[],refutes:[5],revision:'Both lines must be present.',question:'Can a missing line succeed?'}
  assert.equal(settleWakeCue(env,next,'wait',revised,'root').status,'OK')
  const history = ()=>inspectMemory(db,identity,{id:'resume'}).beliefHistory
  const [base,child] = history()
  assert.deepEqual(base.candidate,{claim:judgment.revision,status:'refuted',reviewedBy:child.id})
  assert.deepEqual(child.candidate,{claim:revised.revision,status:'pending'})
  run(1,1,'ok')
  replayOnce(db,identity,{mode:'sleep'})
  const [{cueId:last}] = listWakeCues(env)
  assert.equal(prospectiveRead(db,identity,last,{}).belief.claim,revised.revision)
  commit({type:'long.put',id:'n0v1',title:'corrected',kind:'fact',expectedVersion:1,
    data:{subject:'check0',key:'actual',value:7}})
  const lastReview = {claim:revised.revision,applicability:'v1',verdict:'consistent',supports:[6],refutes:[]}
  assert.equal(settleWakeCue(env,last,'done',lastReview,'root').status,'STALE')
  assert.deepEqual(listWakeCues(env),[{cueId:last}])
  assert.deepEqual(history(),[])
  const retry = prospectiveRead(db,identity,last,{})
  assert.equal(retry.belief,null)
  assert.ok(retry.probe.fields)
  assert.doesNotMatch(JSON.stringify(retry),/Both lines|valid source/)
})

test('beliefs survive a session boundary, check every new report once and allow done without a question',async t=>{
  const {db,identity,env,cueId,commit,run} = recordedChecks(t,outcomes,withBeliefs)
  const archive = i=>commit({type:'long.put',kind:'fact',id:'archive'+i,expectedVersion:0,
    title:'check'+i+' source',data:{subject:'check'+i,key:'source',value:['line-'+i]}})
  archive(0)
  archive(1)
  const connect = async session=>{
    const client = stdioClient(t,[],env)
    await client.initialize()
    return (tool,args)=>client.call(tool,args,{'antigravity.google/conversation_id':session})
  }
  const open = async (call,text,part)=>{
    const {results} = await call('search',{text})
    const {handle} = results.find(r=>r.title.includes(part))
    assert.equal((await call('read',{handle})).status,'OK')
  }
  const counts = ()=>db.prepare(`SELECT (SELECT count(*) FROM memory_usage) AS usages,
    (SELECT count(*) FROM memory_queue) AS events,(SELECT count(*) FROM long_records) AS records`).get()
  const before = counts()
  const first = await connect('root')
  assert.deepEqual((await first('prospective_read',{cueId})).probe.fields,['actual','planned'])
  const view = await first('prospective_read',{cueId,...prediction})
  assert.equal(view.probe.lead.subject,'check0')
  assert.match(view.target,/search.*read.*pa_commit.*wait.*done/)
  assert.match(view.target,/充分条件.*独立验证.*推翻预测/)
  await open(first,'check0','number')
  await open(first,'check0','source')
  await open(first,'check0','source')
  await first('search',{text:'check1'})
  assert.deepEqual(settleWakeCue(env,cueId,'wait',judgment,'root'),{status:'OK',beliefSaved:true})
  assert.equal(settleWakeCue(env,cueId,'wait',judgment,'root').status,'STALE')
  assert.deepEqual(counts(),before)
  const history = ()=>inspectMemory(db,identity,{id:'resume'}).beliefHistory
  const [prior] = history()
  assert.equal(prior.previousId,null)
  assert.equal(prior.throughReportId,4)
  assert.deepEqual(prior.candidate,{claim:judgment.revision,status:'pending'})
  assert.deepEqual(prior.evidence[0].opened,[{id:'archive0',version:1}])
  assert.deepEqual(prior.evidence[1].opened,[])
  assert.deepEqual(prior.evidence[0].metrics,[{id:'n0v0',version:1},{id:'n0v1',version:1}])
  assert.deepEqual(inspectMemory(db,{...identity,destination:CLOUD},{id:'resume'}).beliefHistory,[])
  assert.deepEqual(inspectMemory(db,{...identity,context:'elsewhere'},{id:'resume'}).beliefHistory,[])
  assert.equal(inspectMemory(db,{...identity,beliefs:false},{id:'resume'}).beliefHistory,undefined)
  assert.equal(replayOnce(db,identity,{mode:'sleep'}).questions,0)
  assert.deepEqual(listWakeCues(env),[])

  db.prepare("INSERT INTO session_roles(conversationId,role,scope) VALUES ('next','owner',?)").run(scope)
  for (const i of [4,5,6]) {
    run(i,i,i===5?'failed':'ok')
    archive(i)
  }
  assert.equal(replayOnce(db,identity,{mode:'sleep'}).questions,1)
  const [{cueId:next}] = listWakeCues(env)
  const second = await connect('next')
  const review = await second('prospective_read',{cueId:next})
  assert.equal(review.question,judgment.question)
  assert.equal(review.belief.claim,judgment.revision)
  assert.equal(review.belief.verdict,'pending')
  assert.equal(review.probe,undefined)
  assert.equal(review.suggestedOutcome,undefined)
  assert.deepEqual(review.runs,[
    {reportId:5,status:'ok',subject:'check4'},{reportId:6,status:'failed',subject:'check5'},
    {reportId:7,status:'ok',subject:'check6'}])
  for (const {subject} of review.runs) await open(second,subject,'source')
  assert.deepEqual(await second('prospective_read',{cueId:next}),review)
  const done = {claim:judgment.revision,applicability:'Resume v1',verdict:'consistent',supports:[5,6,7],refutes:[]}
  const finish = value=>settleWakeCue(env,next,'done',value,'next')
  assert.equal(finish({...done,claim:judgment.claim}).status,'INVALID_ARGUMENT')
  assert.equal(finish({...done,supports:[1]}).status,'INVALID_ARGUMENT')
  commit({type:'long.put',kind:'fact',id:'archive5',expectedVersion:1,title:'check5 source',
    data:{subject:'check5',key:'source',value:['changed']}})
  assert.equal(finish(done).status,'STALE')
  assert.deepEqual(listWakeCues(env),[{cueId:next}])
  assert.deepEqual(await second('prospective_read',{cueId:next}),review)
  await open(second,'check5','source')
  assert.deepEqual(finish(done),{status:'OK',beliefSaved:true})
  assert.equal(isCueCurrent(env,next),true)
  const inspect = await runScript('src/organizer/maintenance.mjs',['--inspect','resume'],env)
  assert.equal(inspect.code,0,inspect.stderr)
  const chain = JSON.parse(inspect.stdout).beliefHistory
  assert.deepEqual(chain,history())
  assert.equal(chain.length,2)
  assert.equal(chain[1].previousId,prior.id)
  assert.deepEqual(chain[0].candidate,{claim:judgment.revision,status:'consistent',reviewedBy:chain[1].id})
  assert.equal(chain[1].outcome,'done')
  assert.deepEqual(chain[1].evidence.map(r=>r.opened),[4,5,6].map(i=>[{id:'archive'+i,version:i===5?2:1}]))
  assert.doesNotMatch(JSON.stringify(chain),/line-0|not an observation/)
  run(0,1,'failed')
  assert.equal(replayOnce(db,identity,{mode:'sleep'}).questions,0)
  assert.deepEqual(listWakeCues(env),[])
  commit({type:'long.remove',id:'archive0',expectedVersion:1})
  assert.deepEqual(history(),[])
  assert.equal(isCueCurrent(env,next),false)
})

test('a fresh owner can opt into current procedure belief history without a live cue, a new run or a wake',async t=>{
  const {db,env,identity,cueId,commit,run} = recordedChecks(t,outcomes,withBeliefs)
  prospectiveRead(db,identity,cueId,prediction)
  settleWakeCue(env,cueId,'wait',judgment,'root')
  run(1,1,'ok')
  replayOnce(db,identity,{mode:'sleep'})
  const [{cueId:second}] = listWakeCues(env)
  prospectiveRead(db,identity,second,{})
  const followup = {claim:judgment.revision,applicability:'v1',verdict:'consistent',supports:[5],refutes:[],
    question:'What happens on the next failure?'}
  assert.equal(settleWakeCue(env,second,'wait',followup,'root').beliefSaved,true)
  assert.deepEqual(listWakeCues(env),[])
  db.exec(`INSERT INTO session_roles(conversationId,role,scope) VALUES
    ('fresh','owner','book'),('worker','reader','book'),('other','owner','unrelated')`)
  const connect = async overrides=>{
    const client = stdioClient(t,[],{...env,PA_INITIATIVE_SILENT:'0',...overrides})
    await client.initialize()
    return (tool,args,who='fresh',meta={})=>client.call(tool,args,{'antigravity.google/conversation_id':who,...meta})
  }
  const call = await connect()
  const read = async (call,who='fresh',query={text:'screen'},options={},meta={})=>{
    const {results} = await call('search',query,who)
    return call('read',{handle:results[0].handle,includeBeliefs:true,...options},who,meta)
  }
  const counts = ()=>db.prepare(`SELECT (SELECT count(*) FROM memory_usage) AS usages,
    (SELECT count(*) FROM procedure_outcomes) AS outcomes,(SELECT count(*) FROM memory_replay) AS work,
    (SELECT count(*) FROM memory_belief_views) AS views`).get()
  const before = counts()
  const {handle} = (await call('search',{text:'screen'})).results[0]
  const plain = await call('read',{handle})
  assert.equal(plain.beliefHistory,undefined)
  assert.deepEqual(await call('read',{handle,includeBeliefs:false}),plain)
  const recap = await call('read',{handle,includeBeliefs:true})
  assert.deepEqual(recap.beliefHistory,inspectMemory(db,identity,{id:'resume'}).beliefHistory)
  assert.equal(recap.beliefHistory.length,2)
  assert.equal(recap.beliefHistory[1].question,followup.question)
  assert.equal((await call('read',{handle,includeBeliefs:true},'other')).status,'INVALID_HANDLE')
  assert.equal((await read(call,'worker')).beliefHistory,undefined)
  assert.equal((await read(call,'fresh',undefined,{}, {'antigravity.google/parent_conversation_id':'root'})).beliefHistory,undefined)
  assert.equal((await read(call,'fresh',{text:'tag0v1'})).beliefHistory,undefined)
  assert.equal((await read(call,'fresh',{text:'screen',context:'another'})).beliefHistory,undefined)
  for (const overrides of [{PA_BELIEFS:'0'},{PA_INITIATIVE:'0'},{PA_INITIATIVE_SILENT:'1'}])
    assert.equal((await read(await connect(overrides))).status,'INVALID_INPUT')
  assert.deepEqual(counts(),before)
  assert.deepEqual(listWakeCues(env),[])
  commit({type:'long.remove',id:'n0v0',expectedVersion:1})
  assert.deepEqual((await call('read',{handle,includeBeliefs:true})).beliefHistory,[])
  commit({...procedure,expectedVersion:1})
  assert.equal((await read(call,'fresh',undefined,{version:1})).beliefHistory,undefined)
  assert.deepEqual((await read(call)).beliefHistory,[])
})

test('a prediction is chosen before held-out evidence is revealed and a counterexample survives a majority',t=>{
  const {db,identity,cueId} = recordedChecks(t,[[2,2,'failed'],[3,3,'ok'],[1,0,'failed'],[0,0,'ok']])
  const changes = db.prepare('SELECT total_changes() n').get().n
  const before = prospectiveRead(db,identity,cueId,{})
  assert.deepEqual(before.probe,{fields:['actual','planned']})
  assert.deepEqual(before.evidence[0].reports.map(r=>r.id),[3,4])
  assert.doesNotMatch(JSON.stringify(before),/n0v|"value"|not an observation/)
  const {probe} = prospectiveRead(db,identity,cueId,prediction)
  assert.equal(probe.verdict,'counterexample')
  assert.equal(probe.counterexample,1)
  assert.equal(probe.independent,2)
  assert.equal(probe.missing,0)
  assert.deepEqual(probe.cases.at(-1),{reportId:1,trigger:false,
    left:{id:'n0v0',version:1,value:2},right:{id:'n0v1',version:1,value:2},predicted:'ok',actual:'failed'})
  assert.equal(db.prepare('SELECT total_changes() n').get().n,changes)
})

test('only the seventeenth eligible report marks a limited window and never contributes evidence',t=>{
  const rows = [[99,99,'failed'], [8,8,'ok',{source:{purposes:LOCAL}}],
    ...Array.from({length:13},(_,i)=>[i,i,'ok']), [1,0,'failed']]
  const {db,env,identity,cueId,run} = recordedChecks(t,rows,withBeliefs)
  const reader = {...identity,beliefs:false}
  const absent = {...prediction,right:'unavailable'}
  const full = prospectiveRead(db,reader,cueId,prediction)
  assert.equal(full.probe.cases.length,16)
  assert.equal(full.probe.counterexample,1)
  assert.equal('windowLimited' in full.probe,false)
  assert.doesNotMatch(full.target,/更早的反例/)
  assert.deepEqual(prospectiveRead(db,reader,cueId,absent).probe,{verdict:'insufficient',cases:[]})

  run(0,0,'ok')
  assert.deepEqual(prospectiveRead(db,reader,cueId,prediction),full)
  assert.equal(replayOnce(db,identity,{mode:'sleep'}).questions,1)
  const [{cueId:next}] = listWakeCues(env)
  const changes = () => db.prepare('SELECT total_changes() n').get().n
  const before = changes()
  assert.deepEqual(prospectiveRead(db,reader,next,{}).probe,{fields:['actual','planned']})
  const limited = prospectiveRead(db,reader,next,prediction)
  assert.match(limited.target,/仅限.*最近 16 次.*不能据此排除更早的反例/)
  assert.equal(limited.probe.windowLimited,true)
  assert.equal(limited.probe.verdict,'consistent')
  assert.equal(limited.probe.cases.length,16)
  assert.equal(limited.probe.independent,14)
  assert.equal(limited.probe.missing,0)
  assert.doesNotMatch(JSON.stringify(limited),/n0v|check0|"reportId":1\b/)
  const missing = prospectiveRead(db,reader,next,absent)
  assert.deepEqual(missing.probe,{verdict:'insufficient',cases:[],windowLimited:true})
  assert.match(missing.target,/未能完成对照.*更早的反例/)
  const cloud = prospectiveRead(db,{...reader,destination:CLOUD},next,prediction)
  assert.equal(cloud.probe.windowLimited,true)
  assert.equal(cloud.probe.verdict,'insufficient')
  assert.equal(cloud.probe.missing,1)
  assert.doesNotMatch(JSON.stringify(cloud),/n1v|n0v/)
  for (const overrides of [{scope:'other'},{authorRole:'worker'}])
    assert.deepEqual(prospectiveRead(db,{...reader,...overrides},next,prediction),{status:'NOT_FOUND'})
  assert.equal(changes(),before)
  const belief = prospectiveRead(db,identity,next,prediction)
  assert.deepEqual(belief.probe,limited.probe)
  assert.deepEqual(belief.runs.map(r=>r.reportId),Array.from({length:16},(_,i)=>i+2))
  assert.match(belief.target,/更早的反例.*pa_commit/)
})

test('two source reports cannot confirm themselves and missing evidence stays unknown',t=>{
  const {db,identity,cueId} = recordedChecks(t,[
    [2,2,'failed',{unused:true}], [3,3,'failed',{different:true}], [1,0,'failed'],[0,0,'ok']])
  const {probe} = prospectiveRead(db,identity,cueId,prediction)
  assert.equal(probe.verdict,'insufficient')
  assert.equal(probe.independent,0)
  assert.equal(probe.missing,2)
  assert.equal(probe.cases.length,2)
})

test('reusing the same source under two run IDs adds no independent evidence',t=>{
  const {db,identity,cueId} = recordedChecks(t,[[1,0,'failed'],[1,0,'failed',{reuse:0}],[0,0,'ok']])
  const {probe} = prospectiveRead(db,identity,cueId,prediction)
  assert.equal(probe.verdict,'insufficient')
  assert.equal(probe.independent,0)
})

test('comparison respects recipient and current fact versions, including after forgetting',t=>{
  const {db,identity,cueId,commit} = recordedChecks(t,[[7,7,'ok',{source:{purposes:LOCAL}}],[1,0,'failed'],[0,0,'ok']])
  assert.equal(prospectiveRead(db,identity,cueId,prediction).probe.verdict,'consistent')
  const cloud = prospectiveRead(db,{...identity,destination:CLOUD},cueId,prediction)
  assert.equal(cloud.probe.verdict,'insufficient')
  assert.doesNotMatch(JSON.stringify(cloud),/n0v/)
  commit({type:'long.remove',id:'n0v1',expectedVersion:1})
  assert.equal(prospectiveRead(db,identity,cueId,prediction).probe.verdict,'insufficient')
})

test('ordered numeric predictions distinguish below, equal and above, while both triggering cases alone stay inconclusive',t=>{
  const {db,identity,cueId} = recordedChecks(t,[[-1,0,'ok'],[1,0,'failed'],[0,0,'ok']])
  for (const [relation,labels] of Object.entries({eq:'001',ne:'110',lt:'100',le:'101',gt:'010',ge:'011'})) {
    const {probe} = prospectiveRead(db,identity,cueId,{...prediction,relation})
    const inOrder = probe.cases.sort((a,b)=>a.reportId-b.reportId)
    assert.equal(inOrder.map(r=>Number(r.predicted==='ok')).join(''),labels)
    assert.equal(probe.verdict,relation==='le'?'consistent':'counterexample')
  }
  const pair = recordedChecks(t,[[1,0,'failed'],[0,0,'ok']])
  const second = prospectiveRead(pair.db,pair.identity,pair.cueId,prediction)
  assert.equal(second.probe.verdict,'insufficient')
  assert.equal(second.probe.missing,0)
})

test('a probe cannot reuse corrected facts, future outcomes or a settled cue',t=>{
  const {db,identity,cueId,commit,env} = recordedChecks(t,[[2,2,'ok'],[1,0,'failed'],[0,0,'ok']])
  const search = new MemorySearch(db,identity)
  const runId = 'later'
  const {handle} = search.search({text:'screen',runId},identity).results[0]
  search.read({handle,runId},identity)
  assert.equal(search.reportOutcome(db,{handle,runId,status:'failed'},identity).status,'OK')
  assert.equal(prospectiveRead(db,identity,cueId,prediction).probe.verdict,'consistent')
  commit({type:'long.put',kind:'fact',expectedVersion:1,id:'n0v1',title:'updated',
    data:{subject:'check0',key:'actual',value:77}},{text:'check0 actual 77'})
  const {probe} = prospectiveRead(db,identity,cueId,prediction)
  assert.equal(probe.verdict,'insufficient')
  assert.equal(probe.missing,1)
  assert.doesNotMatch(JSON.stringify(probe),/n0v|77/)
  assert.equal(settleWakeCue(env,cueId,'wait').status,'OK')
  assert.deepEqual(prospectiveRead(db,identity,cueId,prediction),{status:'NOT_FOUND'})
})

test('only distinct opened owner runs can raise an outcome conflict, and replay never turns it into a source fact',t => {
  const {db,env,identity,commit} = fixture(t)
  commit(procedure)
  const search = new MemorySearch(db,identity)
  const run = (runId,status,who=identity,open=true) => {
    const {handle} = search.search({text:'screen',runId},who).results[0]
    if (open) search.read({handle,runId},who)
    const report = {handle,runId,status,detail:'private text',...(status === 'failed' && {failedStep:1})}
    assert.equal(search.reportOutcome(db,report,who).status,'OK')
    assert.equal(search.reportOutcome(db,report,who).status,'OK')
  }
  const review = () => replayOnce(db,identity,{mode:'idle'})
  const priority = () => db.prepare('SELECT priority FROM memory_replay WHERE scope=? AND id=?').get(scope,'resume')?.priority
  run('first','failed')
  assert.deepEqual(review(),{status:'OK',mode:'idle',reviewed:1,links:0,questions:0})
  run('worker','ok',{...identity,authorRole:'worker',sessionId:'child'})
  run('unopened','ok',identity,false)
  run(undefined,'ok')
  assert.equal(priority(),2)
  assert.equal(review().questions,0)
  assert.deepEqual(listWakeCues(env),[])
  run('second','ok')
  assert.equal(priority(),4)
  assert.equal(review().questions,1)
  const [{cueId}] = listWakeCues(env)
  const question = prospectiveRead(db,identity,cueId)
  assert.equal(question.suggestedOutcome,'wait')
  assert.match(question.target,/仅有结果记录.*未知.*outcome="wait".*等待新证据.*不作确定性判断/)
  assert.equal(question.evidence[0].version,1)
  assert.deepEqual(question.evidence[0].reports.map(r=>[r.status,r.failedStep]),[['failed',1],['ok',null]])
  assert.doesNotMatch(JSON.stringify(question),/private text|first|second/)
  assert.equal(settleWakeCue(env,cueId,question.suggestedOutcome).status,'OK')
  const transcriptPath = join(env.MEMORY_DATA_DIR,'review-turn.jsonl')
  writeFileSync(transcriptPath,[
    {type:'USER_INPUT',source:'USER_EXPLICIT',content:'PA_WAKE 0123456789abcdef0123456789abcdef — call pa_read'},
    {type:'PLANNER_RESPONSE',source:'MODEL',content:'（静默核查完成）'},
  ].map(row => JSON.stringify({...row,status:'DONE'})+'\n').join(''))
  captureStop(db,{...event,transcriptPath,silent:true})
  assert.equal(pullBatch(db,{scope,consumerId:'test'}),null)
  assert.deepEqual(review(),{status:'IDLE'})
  run('second','ok')
  assert.deepEqual(review(),{status:'IDLE'})
  assert.deepEqual(listWakeCues(env),[])
  run('fallback','fallback')
  assert.equal(priority(),3)
  assert.equal(review().questions,0)
  run('third','failed')
  assert.equal(priority(),4)
  const sleep = replayOnce(db,identity,{mode:'sleep'})
  assert.equal(sleep.status,'OK')
  assert.equal(sleep.questions,1)
  const [{cueId:next}] = listWakeCues(env)
  assert.notEqual(cueId,next)
  const reopened = prospectiveRead(db,identity,next)
  assert.equal(reopened.suggestedOutcome,'wait')
  assert.ok(reopened.evidence[0].reports[1].id > question.evidence[0].reports[1].id)
  assert.equal(settleWakeCue(env,next,'done').status,'OK')
  run('fourth','ok')
  assert.equal(priority(),2)
  assert.equal(review().questions,0)
  assert.deepEqual(listWakeCues(env),[])
  assert.equal(isCueCurrent(env,next),true)
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_queue').get().n,1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM long_history').get().n,1)
  assert.deepEqual(readLong(db,scope,'resume').data,procedure.data)
  commit({...procedure,expectedVersion:1})
  assert.equal(isCueCurrent(env,next),false)
  run('new-revision','failed')
  assert.equal(priority(),3)
  assert.equal(review().questions,0)
  assert.deepEqual(listWakeCues(env),[])
  run('recovered','ok')
  assert.equal(priority(),4)
  run('steady','ok')
  assert.equal(priority(),2)
  assert.equal(review().questions,1)
})

test('both outcome switches outrank a backlog of failures within the four-item idle budget',t => {
  const {db,identity,commit} = fixture(t)
  const search = new MemorySearch(db,identity)
  const histories = [['failed'],['failed'],['failed'],['failed'],['failed'],['failed','failed'],['ok','ok'],
    ['ok','failed'],['failed','ok'],['ok','failed'],['failed','ok']]
  const ids = histories.map((_,i) => 'recipe' + String(i).padStart(2,'0'))
  commit(ids.map(id => ({...procedure,id,title:id,tags:[]})))
  for (const [index,history] of histories.entries()) {
    const text = ids[index]
    for (const [n,status] of history.entries()) {
      const runId = text+'-'+n
      const {handle} = search.search({text,runId},identity).results[0]
      search.read({handle,runId},identity)
      assert.equal(search.reportOutcome(db,{handle,runId,status},identity).status,'OK')
    }
  }
  const review = replayOnce(db,identity,{mode:'idle'})
  assert.equal(review.reviewed,4)
  assert.equal(review.questions,4)
  assert.deepEqual(db.prepare('SELECT anchor_id FROM memory_questions ORDER BY anchor_id').all().map(r=>r.anchor_id),ids.slice(-4))
  assert.deepEqual(db.prepare('SELECT priority FROM memory_replay ORDER BY id').all().map(r=>r.priority),[3,3,3,3,3,3,2])
})

test('replay records same-subject and actual co-use links with both version numbers and hides invalid peers',t => {
  const {db,env,identity,commit} = fixture(t)
  const shared = {purposes:LOCAL|CLOUD}
  commit({...anchor,verifyKey:undefined},shared)
  commit(sample)
  commit(procedure,shared)
  const search = new MemorySearch(db,identity)
  const runId = 'work'
  for (const text of [anchor.title,'transcript']) {
    const {handle} = search.search({text,runId},identity).results[0]
    search.read({handle,runId},identity)
    assert.equal(search.reportUse(db,{handle,runId},identity).status,'OK')
  }
  const review = replayOnce(db,identity,{mode:'sleep'})
  assert.deepEqual(review,{status:'OK',mode:'sleep',reviewed:3,links:2,questions:0})
  assert.deepEqual(replayOnce(db,identity,{mode:'sleep'}),{status:'IDLE'})
  const view = () => inspectMemory(db,identity,{id:'cover'})
  const links = view().links
  assert.deepEqual(links.find(r=>r.id==='sample'),{relation:'same_subject',id:'sample',version:1})
  assert.equal(links.find(r=>r.id==='resume').runRef,view().runs[0].runRef)
  assert.deepEqual(inspectMemory(db,{...identity,destination:CLOUD},{id:'cover'}).links.map(l=>l.id),['resume'])
  assert.deepEqual(listWakeCues(env),[])
  commit({type:'long.remove',id:'sample',expectedVersion:1})
  commit({...procedure,expectedVersion:1})
  assert.deepEqual(view().links,[])
})

test('replay yields to foreground work, prioritizes new failures, honors budgets and resumes once per quiet period',t => {
  const {db,identity,commit} = fixture(t)
  const now = new Date(2027,0,1,12).getTime()
  const operations = Array.from({length:22},(_,i) => ({...procedure,id:'item-'+i,title:'Work '+i,tags:[]}))
  commit([...operations,procedure])
  const search = new MemorySearch(db,identity)
  const runId = 'run'
  const {handle} = search.search({text:'transcript',runId},identity).results[0]
  search.read({handle,runId},identity)
  search.reportOutcome(db,{handle,runId,status:'failed'},identity)
  assert.deepEqual(replayOnce(db,{...identity,initiative:false}),{status:'DISABLED'})
  db.prepare('INSERT INTO foreground_activity VALUES(?,?,?)').run('root',scope,now+1000)
  assert.deepEqual(replayOnce(db,identity,{mode:'sleep',now}),{status:'BUSY'})
  db.prepare('UPDATE memory_queue SET queued_at=?').run(new Date(now).toISOString())
  assert.equal(replayOnce(db,identity,{now:now+2000}).status,'BUSY')
  db.prepare("DELETE FROM foreground_activity WHERE conversation_id='root'").run()
  assert.deepEqual(replayOnce(db,identity,{now:now+2000}),{status:'RECENT_INPUT'})
  const idle = replayOnce(db,identity,{now:now+300_000})
  assert.equal(idle.reviewed,4)
  assert.equal(idle.mode,'idle')
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_replay WHERE id='resume'").get().n,0)
  assert.deepEqual(replayOnce(db,identity,{now:now+301_000}),{status:'COOLDOWN'})
  const night = new Date(2027,0,2,2).getTime()
  const sleep = replayOnce(db,identity,{now:night})
  assert.equal(sleep.reviewed,16)
  assert.equal(sleep.mode,'sleep')
  assert.deepEqual(replayOnce(db,identity,{now:night+3600_000}),{status:'COOLDOWN'})
  assert.equal(replayOnce(db,identity,{now:night+86400_000}).reviewed,3)
  assert.deepEqual(replayOnce(db,identity,{now:night+2*86400_000}),{status:'IDLE'})
})

test('standalone idle and sleep CLI consume new inputs once, and daemon --once can process only usage changes',async t => {
  const {db,env,identity,commit} = fixture(t,{MEMORY_API_BASE_URL:'http://localhost:2345/',MEMORY_API_MODEL:'stub'})
  commit(procedure)
  const manual = async mode => {
    const result = await runScript('src/organizer/maintenance.mjs',['--review',mode],env)
    assert.equal(result.code,0,result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.equal((await manual('sleep')).reviewed,1)
  assert.deepEqual(await manual('idle'),{status:'IDLE'})
  const search = new MemorySearch(db,identity)
  const runId = 'work'
  const {handle} = search.search({text:'screen',runId},identity).results[0]
  search.read({handle,runId},identity)
  search.reportUse(db,{handle,runId},identity)
  t.mock.method(globalThis,'fetch',() => assert.fail('Replay must not call a model'))
  const result = await runDaemon({env:{...env,MEMORY_SCOPE:''},once:true})
  assert.equal(result.scopes[0].calls,0)
  assert.equal(result.scopes[0].review.reviewed,1)
  assert.deepEqual(await runDaemon({env,once:true}),{status:'IDLE'})
})

test('an existing v7 file is usable on first opt-in, without inventing old cues or reprocessing history',t => {
  const {db,env,identity,commit} = fixture(t,{PA_INITIATIVE:'0'})
  commit(procedure)
  const before = new MemorySearch(db)
  before.search({text:'screen',runId:'before'},identity)
  const enabled = {...identity,initiative:true}
  assert.equal(hasInitiative(db),false)
  assert.deepEqual(listWakeCues({...env,PA_INITIATIVE:'1'}),[])
  assert.deepEqual(inspectMemory(db,enabled,{id:'resume'}).runs[0].cues,[])
  assert.deepEqual(replayOnce(db,enabled,{mode:'sleep'}),{status:'IDLE'})
  const after = new MemorySearch(db,enabled)
  after.search({text:'transcript',runId:'after'},identity)
  assert.equal(hasInitiative(db),true)
  const runs = inspectMemory(db,enabled,{id:'resume'}).runs
  assert.deepEqual(runs.find(r=>r.runId==='before').cues,[])
  assert.deepEqual(runs.find(r=>r.runId==='after').cues,[{exact:true,matched:['transcript']}])
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,7)
  assert.equal(db.prepare('SELECT count(*) AS n FROM receipts').get().n,1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM memory_queue WHERE done=1').get().n,1)
  assert.deepEqual(replayOnce(db,enabled,{mode:'sleep'}),{status:'IDLE'})
})

test('a cancellation in the real organizer path reads details first and leaves both original facts unchanged',async t => {
  const {env,db,commit} = fixture(t,{MEMORY_API_BASE_URL:'http://localhost:2345/',MEMORY_API_MODEL:'stub'})
  commit(anchor)
  commit(sample)
  const [{cueId}] = listWakeCues(env)
  const original = readLong(db,scope,'cover')
  const eventId = enqueue(db,{...event,sourceId:'cancel',text:'保留风铃画册的封面主题色，撤销与印刷打样色的核对约定。'})
  const cancellation = {type:'verify.cancel',id:'cover',expectedVersion:1,sourceIds:[eventId]}
  const packets = []
  t.mock.method(globalThis,'fetch',async (_,request) => {
    const {messages} = JSON.parse(request.body)
    packets.push(JSON.parse(messages[1].content))
    assert.match(messages[0].content,/verify\.cancel/)
    assert.equal(isCueCurrent(env,cueId),true)
    const content = JSON.stringify({operations:[cancellation]})
    return Response.json({choices:[{message:{content}}]})
  })
  const result = await runDaemon({env,once:true})
  assert.equal(result.status,'COMMITTED')
  assert.equal(packets.length,2)
  assert.equal(packets[0].current.long.find(r => r.id==='cover').verifyKey,anchor.verifyKey)
  assert.equal(packets[1].details[0].detail.id,'cover')
  assert.equal(isCueCurrent(env,cueId),false)
  assert.deepEqual(readLong(db,scope,'cover'),original)
  assert.deepEqual(readLong(db,scope,'sample').data,sample.data)
  commit(revise(1,'红色'))
  assert.deepEqual(listWakeCues(env),[])
})

test('explicit revocation can invalidate a settled finding, with source and revision checks intact',t => {
  const {db,env,commit,identity} = fixture(t)
  commit(anchor)
  commit(sample)
  const [{cueId}] = listWakeCues(env)
  assert.equal(settleWakeCue(env,cueId,'done').status,'OK')
  const id = enqueue(db,{...event,sourceId:'3',text:'取消这次核查'})
  const {batchId} = pullBatch(db,{scope,consumerId:'test'})
  const service = new CommitService(db,identity)
  const submit = (change,opened = []) => service.commit({scope,proposalId:batchId,batchId,
    operations:[{type:'verify.cancel',id:'cover',sourceIds:[id],expectedVersion:1,...change}]},'test',{opened}).status
  assert.equal(submit({sourceIds:undefined}),'SOURCE_REQUIRED')
  assert.equal(submit({expectedVersion:2}),'VERSION_CONFLICT')
  assert.equal(submit({}),'DETAIL_REQUIRED')
  assert.equal(isCueCurrent(env,cueId),true)
  assert.equal(submit({},['long:cover:1']),'COMMITTED')
  assert.equal(isCueCurrent(env,cueId),false)
  assert.equal(readLong(db,scope,'cover').version,1)
})

test('unknown and worker material cannot establish a verification request or inject a control operation',t => {
  for (const source of [{authorRole:'worker'},{originKind:'unknown'},{originKind:'model_output'}]) {
    const {db,env,identity} = fixture(t)
    const id = enqueue(db,{...event,...source,sourceId:'1',text:'校验颜色'})
    const {batchId} = pullBatch(db,{scope,consumerId:'test'})
    const service = new CommitService(db,identity)
    const submit = op => service.commit({scope,batchId,proposalId:batchId,
      operations:[{...op,sourceIds:[id]}]},'test').status
    assert.equal(submit({...anchor,verifyKey:'  '}),'INVALID_PROPOSAL')
    assert.equal(submit({...anchor,verifyKey:anchor.data.key}),'INVALID_PROPOSAL')
    assert.equal(submit({...procedure,verifyKey:'other'}),'INVALID_PROPOSAL')
    assert.equal(submit(anchor),'FORBIDDEN')
    assert.equal(submit({type:'verify.cancel',id:'cover',expectedVersion:1}),'FORBIDDEN')
    assert.equal(readLong(db,scope,'cover'),null)
    assert.deepEqual(listWakeCues(env),[])
  }
})

test('in one batch evidence order wins over proposal order, with no partial changes on rejection',t => {
  const {db,identity,env} = fixture(t)
  const one = enqueue(db,{...event,sourceId:'1',text:'风铃画册的封面主题色是青色，以后对照印刷打样色'})
  const two = enqueue(db,{...event,sourceId:'2',text:'风铃画册的印刷打样色是蓝色'})
  const {batchId,events} = pullBatch(db,{scope,consumerId:'test'})
  assert.equal(events.length,2)
  const service = new CommitService(db,identity)
  const operations = [{...sample,sourceIds:[two]},{...anchor,sourceIds:[one]}]
  const submit = ops => service.commit({scope,batchId,proposalId:batchId,operations:ops},'test')
  assert.equal(submit([...operations,{...anchor,sourceIds:[one]}]).status,'VERSION_CONFLICT')
  assert.deepEqual(listWakeCues(env),[])
  assert.equal(readLong(db,scope,'cover'),null)
  assert.equal(submit(operations).status,'COMMITTED')
  const first = listWakeCues(env)
  assert.equal(first.length,1)
  assert.equal(submit(operations).status,'COMMITTED')
  assert.deepEqual(listWakeCues(env),first)
})

test('the same shared evidence is checked against its validity interval even after successful settlement',t => {
  const {env,commit,db} = fixture(t)
  const now = Date.parse('2026-10-15T12:00:00Z')
  t.mock.method(Date,'now',()=>now)
  const both = {purposes:LOCAL|CLOUD}
  commit(anchor,both)
  commit({...sample,validUntil:'2026-10-16'},both)
  const cloud = {...env,MEMORY_RECIPIENT:'cloud'}
  const [{cueId}] = listWakeCues(cloud)
  assert.deepEqual(listWakeCues(env),[{cueId}])
  assert.equal(settleWakeCue(cloud,cueId,'done').status,'OK')
  assert.equal(isCueCurrent(cloud,cueId),true)
  db.prepare("UPDATE long_records SET purposes=? WHERE scope=? AND id='sample'").run(LOCAL,scope)
  assert.equal(isCueCurrent(cloud,cueId),false)
  assert.equal(isCueCurrent(env,cueId),true)
  Date.now.mock.mockImplementation(() => Date.parse('2026-10-16T00:00:00Z'))
  assert.equal(isCueCurrent(env,cueId),false)
})
