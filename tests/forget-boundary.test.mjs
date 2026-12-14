import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { exportPromotions } from '../src/bridge/promotions.mjs'
import { organizerDetail } from '../src/organizer/contract.mjs'
import { inspectMemory } from '../src/organizer/metamemory.mjs'
import { enqueue, pullBatch } from '../src/organizer/queue.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { historyLong, openDatabase, readLong, readShort } from '../src/storage/database.mjs'
import { LOCAL, RSI } from '../src/storage/policy.mjs'
import { onExit, runScript, sandbox, stdioClient } from './helpers/host-process.mjs'

const scope = 'manual', id = 'handoff'
const item = {type:'short.put',id:'draft',expectedVersion:0,title:'Draft',body:'PREVIOUS draft',status:'done'}
const guide = {id,expectedVersion:0,kind:'procedure',title:'PREVIOUS checklist',tags:['PREVIOUS'],
  data:{conditions:[],parameters:[],steps:['PREVIOUS action']}}

async function setup(t) {
  const {env,dir} = sandbox(t)
  const file = join(dir,'memory.sqlite')
  const db = openDatabase(file)
  onExit(t,()=>db.close())
  db.prepare("INSERT INTO session_roles(conversationId,role,scope) VALUES ('root','owner',?)").run(scope)
  const service = new CommitService(db,{initiative:true})
  let seq = 0
  const commit = (...ops)=>{
    const source = enqueue(db,{scope,sourceSessionId:'root',sourceId:String(++seq),authorRole:'owner',
      originKind:'user_input',purposes:LOCAL|RSI,text:ops[0].type==='long.remove'?'请忘记这个流程。':'test '+seq})
    const {batchId}=pullBatch(db,{scope,consumerId:'test'})
    const result=service.commit({scope,batchId,proposalId:batchId,operations:ops.map(op=>({...op,sourceIds:[source]}))},'test')
    assert.equal(result.status,'COMMITTED')
  }
  const client = stdioClient(t,[],{...env,MEMORY_SCOPE:scope,PA_INITIATIVE:'1'})
  await client.initialize()
  const call = (name,args)=>client.call(name,args,{'antigravity.google/conversation_id':'root'})
  const snapshot = async purpose=>{
    const res=await runScript('src/bridge/export.mjs',['--scope',scope,'--db',file,'--purpose',purpose],env)
    assert.equal(res.code,0,res.stderr)
    return JSON.parse(res.stdout)
  }
  return {db,file,commit,call,snapshot}
}

test('retired short items leave MCP, and deletion withdraws a promotion without losing the local audit',async t=>{
  const {db,commit,call}=await setup(t)
  commit(item,{...item,id:'gone',title:'Finished'}, {type:'short.archive',id:'gone',expectedVersion:1},
    {type:'short.promote',id:item.id,expectedVersion:1,record:guide})
  const {promotedTo}=await call('short_term_read',{id:item.id})
  assert.equal((await call('read',{handle:promotedTo.handle})).status,'OK')
  commit({type:'long.remove',id,expectedVersion:1})
  const after=await call('short_term_read',{id:item.id})
  const archived=await call('short_term_read',{id:'gone'})
  assert.deepEqual([after.status,archived.status],['NOT_FOUND','NOT_FOUND'])
  assert.equal((await call('read',{handle:promotedTo.handle})).status,'INVALID_HANDLE')
  assert.equal(readShort(db,scope,item.id).body,item.body)
  assert.deepEqual(historyLong(db,scope,id)[0].data,guide.data)
})

test('a fact removal keeps the previous audit copy and a content-free receipt in its own scope',async t=>{
  const {db,commit,call}=await setup(t)
  const fact={type:'long.put',kind:'fact',id,expectedVersion:0,title:'PREVIOUS color',tags:['PREVIOUS'],
    data:{subject:'PREVIOUS book',key:'PREVIOUS cover',value:'PREVIOUS value'}}
  commit(fact)
  const {handle}=(await call('search',{text:'color'})).results[0]
  commit({type:'long.remove',id,expectedVersion:1})
  assert.equal((await call('read',{handle})).status,'INVALID_HANDLE')
  assert.equal((await call('search',{text:'color'})).status,'NO_EVIDENCE')
  const [original,receipt]=historyLong(db,scope,id)
  assert.equal(original.data.value,fact.data.value)
  assert.equal(receipt.deleted,true)
  assert.deepEqual(receipt.directSources.map(s=>s.id),[2])
  assert.doesNotMatch(JSON.stringify([receipt,readLong(db,scope,id)]),/PREVIOUS/)
  commit({...fact,expectedVersion:2,title:'Current color',tags:[],data:{subject:'book',key:'cover',value:'blue'}})
  assert.deepEqual(readLong(db,scope,id).sources.map(s=>s.id),[3])
})

test('a removed procedure cannot feed RSI, including through previously granted revisions and outcomes',async t=>{
  const {db,commit,call,snapshot}=await setup(t)
  commit({...guide,type:'long.put'})
  const {handle}=(await call('search',{text:'checklist'})).results[0]
  assert.equal((await call('report_outcome',{handle,status:'ok'})).status,'OK')
  assert.equal((await snapshot('rsi')).procedures.length,1)
  commit({type:'long.remove',id,expectedVersion:1})
  const rsi=await snapshot('rsi')
  assert.deepEqual([rsi.procedures.length,rsi.procedureHistory.length,rsi.outcomes.length],[0,0,0])
  assert.doesNotMatch(JSON.stringify([readLong(db,scope,id),historyLong(db,scope,id).at(-1)]),/PREVIOUS/)
  assert.equal((await snapshot('local')).procedureHistory[0].data.steps[0],'PREVIOUS action')
})

test('reusing an ID starts a new history for active reads, suggested fallbacks, feedback, promotions and RSI',async t=>{
  const {db,file,commit,call,snapshot}=await setup(t)
  commit(item,{type:'short.promote',id:item.id,expectedVersion:1,record:guide})
  const {handle:old}=(await call('search',{text:'checklist'})).results[0]
  const runId='unfinished'
  assert.equal((await call('read',{handle:old,runId})).status,'OK')
  assert.equal((await call('report_use',{handle:old,runId})).status,'OK')
  for(const status of ['failed','ok','ok']) assert.equal((await call('report_outcome',{handle:old,status})).status,'OK')
  commit({type:'long.remove',id,expectedVersion:1})
  const fresh={type:'long.put',id,expectedVersion:2,kind:'procedure',title:'Fresh checklist',
    data:{conditions:[],parameters:[],steps:['Fresh action']}}
  commit(fresh)
  const {handle}=(await call('search',{text:'Fresh'})).results[0]
  assert.equal((await call('report_outcome',{handle,status:'failed',outwardDone:false})).status,'OK')
  const view=await call('read',{handle})
  const previous=await call('read',{handle,version:1})
  const late=await call('report_outcome',{handle:old,runId,status:'ok'})
  const inspect=inspectMemory(db,{scope,destination:LOCAL,initiative:true},{id,version:1})
  const detail=organizerDetail(db,{scope,current:{long:[{id,version:3}]},events:[{authorRole:'owner'}]},
    {kind:'long',id,version:3})
  const rsi=await snapshot('rsi')
  const promotions=exportPromotions({scope,db:file,purpose:'rsi'})
  const draft=await call('short_term_read',{id:item.id})
  assert.deepEqual({fallback:view.fallbackVersion,previous:previous.status,late:late.status,inspect:inspect.status,
    sources:view.sources.map(s=>s.id),failed:detail.failedRevisions?.length ?? 0,
    recent:detail.recentOutcomes.map(r=>r.procedureVersion),rsi:rsi.procedureHistory.map(r=>r.version),
    outcomes:rsi.outcomes.map(r=>r.procedureVersion),promotions:promotions.items.length,draft:draft.status},
    {fallback:null,previous:'NOT_FOUND',late:'INVALID_HANDLE',inspect:'NOT_FOUND',sources:[3],
      failed:0,recent:[3],rsi:[3],outcomes:[3],promotions:0,draft:'NOT_FOUND'})
  assert.doesNotMatch(JSON.stringify(rsi),/PREVIOUS/)
  assert.equal((await call('report_outcome',{handle,status:'ok'})).status,'OK')
  assert.equal((await call('report_outcome',{handle,status:'ok'})).status,'OK')
  commit({...fresh,expectedVersion:3})
  const current=(await call('search',{text:'Fresh'})).results[0]
  await call('report_outcome',{handle:current.handle,status:'failed',outwardDone:false})
  assert.equal((await call('read',{handle:current.handle})).fallbackVersion,3)
})
