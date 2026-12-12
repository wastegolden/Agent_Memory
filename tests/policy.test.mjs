import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'
import { pullForOrganizer } from '../src/organizer/contract.mjs'
import { enqueue,pullBatch } from '../src/organizer/queue.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { readLong,readShort,openDatabase,recordProcedureOutcome } from '../src/storage/database.mjs'
import { LOCAL,CLOUD,RSI } from '../src/storage/policy.mjs'
import { MemorySearch } from '../src/retrieval/index.mjs'
import { onExit,sandbox,runScript,stdioClient } from './helpers/host-process.mjs'

const scope = 'release',consumerId = 'local'
const fact = {type:'long.put',kind:'fact',id:'limit',title:'Limit',expectedVersion:0,data:{subject:'api',key:'limit',value:10}}
const procedure = {type:'long.put',kind:'procedure',id:'publish',title:'Publish',expectedVersion:0,
  data:{steps:['Check input'],conditions:[],parameters:['limit']}}
const short = {type:'short.put',id:'todo',title:'Review',expectedVersion:0,body:'Work',status:'open'}

function setup(t) {
  const {dir,env} = sandbox(t)
  const file = join(dir,'memory.sqlite')
  const db = openDatabase(file)
  onExit(t,() => db.close())
  const service = new CommitService(db)
  const post = (options={}) => enqueue(db,{scope,sourceSessionId:'private-session',sourceId:randomUUID(),text:'Observation',
    authorRole:'owner',...options})
  function commit(operations,options={}) {
    const id = post(options)
    const {batchId} = pullBatch(db,{scope,consumerId})
    const submit = operations => service.commit({scope,batchId,proposalId:batchId,operations},consumerId)
    const result = submit(operations.map(op=>({...op,sourceIds:[id]})))
    if (result.status !== 'COMMITTED') assert.equal(submit([]).status,'COMMITTED')
    return result.status
  }
  return {env:{...env,MEMORY_SCOPE:scope},db,file,post,commit}
}

test('future replacements cannot hide an active fact by update, remove/recreate or promotion',t => {
  const {db,commit} = setup(t)
  assert.equal(commit([fact,short]),'COMMITTED')
  const future = {...fact,id:'next',validFrom:'2099-12-01'}
  const {type,...record} = future
  assert.equal(commit([{...future,id:fact.id,expectedVersion:1}]),'FUTURE_REPLACEMENT')
  assert.equal(commit([{type:'long.remove',id:fact.id,expectedVersion:1},future]),'FUTURE_REPLACEMENT')
  assert.equal(commit([{type:'long.remove',id:fact.id,expectedVersion:1},
    {type:'short.promote',id:short.id,expectedVersion:1,record}]),'FUTURE_REPLACEMENT')
  assert.equal(readLong(db,scope,fact.id).deleted,false)
  assert.equal(readShort(db,scope,short.id).status,'open')
  assert.equal(readLong(db,scope,'next'),null)
})

test('untrusted output cannot elevate itself, and both organizer directions isolate current metadata and history',t => {
  const {db,commit,post} = setup(t)
  assert.equal(commit([short,procedure]),'COMMITTED')
  assert.equal(commit([fact],{originKind:'model_output'}),'COMMITTED')
  assert.equal(readLong(db,scope,'limit').authorRole,'worker')
  recordProcedureOutcome(db,{scope,procedureId:'publish',procedureVersion:1,status:'failed',authorRole:'worker',
    detail:'dangerous content',sessionId:'outside'})
  post({text:'limit publish',authorRole:'owner'})
  const batch = pullForOrganizer(db,{scope,consumerId,includeDetails:true})
  assert.deepEqual(batch.current.long.map(r=>r.id),['publish'])
  assert.deepEqual(batch.current.long[0].recentOutcomes,[])
  assert.equal(new CommitService(db).commit({scope,batchId:batch.batchId,proposalId:'finish',operations:[]},consumerId).status,'COMMITTED')
  post({text:'limit publish',authorRole:'worker'})
  const other = pullForOrganizer(db,{scope,consumerId,includeDetails:true})
  assert.deepEqual(other.current.short,[])
  assert.deepEqual(other.current.long.map(r=>r.id),['limit'])
  assert.doesNotMatch(JSON.stringify(other.current),/dangerous content|Check input/)
})

test('cloud visibility is applied before rank and at handle resolution, grants shrink through edits and promotion',async t => {
  const {env,db,commit,post} = setup(t)
  const granted = {purposes:LOCAL|CLOUD|RSI}
  assert.equal(commit([short,procedure]),'COMMITTED')
  const publicRecord = {...procedure,id:'allowed',title:'Shared procedure'}
  assert.equal(commit([publicRecord],granted),'COMMITTED')
  assert.equal(commit([{...short,id:'private',title:'Confidential',body:'10.0.0.1'}],granted),'COMMITTED')
  assert.equal(readShort(db,scope,'private').purposes,LOCAL)
  const {type,...record} = fact
  assert.equal(commit([{type:'short.promote',id:short.id,expectedVersion:1,record}],granted),'COMMITTED')
  assert.equal(readLong(db,scope,fact.id).purposes,LOCAL)
  const search = new MemorySearch(db)
  const identity = {sessionId:'g',scope,destination:CLOUD}
  const hits = search.search({text:'limit'},identity)
  assert.deepEqual(hits.results.map(r=>r.title),['Shared procedure'])
  assert.equal(commit([{...publicRecord,expectedVersion:1}]),'COMMITTED')
  assert.equal(readLong(db,scope,'allowed').purposes,LOCAL)
  assert.equal(search.read(hits.results[0],identity).status,'INVALID_HANDLE')
  assert.equal(commit([{...publicRecord,expectedVersion:2}],granted),'COMMITTED')
  assert.equal(readLong(db,scope,'allowed').purposes,LOCAL)
  post({...granted,quotes:['password=secret']})
  post({...granted,text:'C:\\Users\\someone\\private'})
  post({...granted,text:'192.168.1.10'})
  assert.equal(pullBatch(db,{scope,consumerId,destination:CLOUD}),null)
  db.prepare("INSERT INTO session_roles(conversationId,role,scope) VALUES ('g','owner',?)").run(scope)
  const client = stdioClient(t,[],{...env,MEMORY_RECIPIENT:'cloud'})
  await client.initialize()
  const call = (tool,args) => client.call(tool,args,{'antigravity.google/conversation_id':'g'})
  assert.deepEqual((await call('short_term_list',{})).items,[])
  assert.equal((await call('short_term_read',{id:'private'})).status,'NOT_FOUND')
  assert.equal((await call('search',{text:'limit'})).status,'NO_EVIDENCE')
})

test('an RSI-purpose snapshot omits non-granted records, paths, session fields, outcome prose and unrecognized history keys',async t => {
  const {env,db,file,commit} = setup(t)
  assert.equal(commit([procedure],{purposes:LOCAL|RSI}),'COMMITTED')
  assert.equal(commit([{...procedure,id:'private-deploy'}]),'COMMITTED')
  db.exec(`UPDATE long_history SET record=json_set(record,'$.unexpected','PRIVATE_FIELD','$.data.extra','PRIVATE_FIELD');
    INSERT INTO transcript_cursor VALUES ('release','private-session','PRIVATE_PATH','g','file',1,1,'stamp')`)
  recordProcedureOutcome(db,{scope,procedureId:'publish',procedureVersion:1,status:'failed',
    authorRole:'worker',sessionId:'private-session',detail:'PRIVATE_DETAIL'})
  const result = await runScript('src/bridge/export.mjs',['--scope',scope,'--db',file,'--purpose','rsi'],env)
  assert.equal(result.code,0,result.stderr)
  assert.doesNotMatch(result.stdout,/private/i)
  const view = JSON.parse(result.stdout)
  assert.deepEqual(view.procedures.map(r=>r.id),['publish'])
  assert.deepEqual(view.procedureHistory.map(r=>r.id),['publish'])
  assert.deepEqual(view.cursors,[])
  assert.deepEqual(view.outcomes.map(o=>o.status),['failed'])
})
