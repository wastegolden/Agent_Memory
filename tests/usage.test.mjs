import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { enqueue,pullBatch } from '../src/organizer/queue.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { openDatabase } from '../src/storage/database.mjs'
import { onExit,sandbox,stdioClient } from './helpers/host-process.mjs'

test('search, open, adoption and results are distinct, pinned to the executed revision, and idempotent per run',async t => {
  const {dir,env} = sandbox(t)
  const db = openDatabase(join(dir,'memory.sqlite'))
  onExit(t,() => db.close())
  const scope = 'project'
  db.prepare("INSERT INTO session_roles(conversationId,role,scope) VALUES ('root','owner',?)").run(scope)
  const service = new CommitService(db)
  const revise = expectedVersion => {
    const id = enqueue(db,{scope,sourceSessionId:'root',sourceId:String(expectedVersion),text:'release',authorRole:'owner'})
    const {batchId} = pullBatch(db,{scope,consumerId:'organizer'})
    const record = {type:'long.put',kind:'procedure',id:'deploy',title:'Release',expectedVersion,
      data:{conditions:[],steps:['inspect '+expectedVersion,'publish'],parameters:[],outwardSteps:[2]},sourceIds:[id]}
    assert.equal(service.commit({scope,batchId,proposalId:batchId,operations:[record]},'organizer').status,'COMMITTED')
  }
  revise(0)
  const client = stdioClient(t,[],env)
  await client.initialize()
  const {result} = await client.request('tools/list',{})
  const tool = result.tools.find(t => t.name === 'report_outcome')
  assert.deepEqual(tool.inputSchema.required,['handle','status'])
  assert.deepEqual(tool.inputSchema.properties.status.enum,['ok','failed','fallback'])
  assert.ok(tool.description.includes('report_outcome({handle,runId,status:"ok"})'))
  assert.ok(tool.description.includes('report_outcome({handle,runId,status:"failed",failedStep:1})'))
  const call = (tool,args) => client.call(tool,args,{'antigravity.google/conversation_id':'root'})
  const runId = 'task-1'
  const {handle} = (await call('search',{text:'release',runId})).results[0]
  const stages = () => db.prepare('SELECT stage,version FROM memory_usage WHERE run_id=? ORDER BY stage')
    .all(runId).map(row => [row.stage,row.version])
  assert.deepEqual(stages(),[['recalled',1]])
  assert.equal((await call('report_use',{handle,runId})).status,'READ_REQUIRED')
  await call('read',{handle,runId})
  await call('read',{handle,runId})
  assert.deepEqual(stages(),[['opened',1],['recalled',1]])
  assert.equal((await call('report_use',{handle,runId})).status,'OK')
  assert.equal((await call('report_use',{handle,runId})).status,'OK')
  for (const args of [{outcome:'failed',failedStep:1},{outcome:'ok'},{status:'ok',outcome:'ok'}]) {
    assert.equal((await call('report_outcome',{handle,runId,...args})).status,'INVALID_INPUT')
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM procedure_outcomes').get().n,0)
  assert.deepEqual(stages(),[['opened',1],['recalled',1],['used',1]])
  revise(1)
  assert.equal((await call('read',{handle})).status,'INVALID_HANDLE')
  const report = {handle,runId,status:'failed',failedStep:2,detail:'external failure'}
  assert.equal((await call('report_outcome',{...report,runId:'another'})).status,'INVALID_HANDLE')
  assert.equal((await call('report_outcome',report)).status,'OK')
  assert.equal((await call('report_outcome',report)).status,'OK')
  assert.equal((await call('report_outcome',{...report,detail:'a different story'})).status,'RUN_CONFLICT')
  assert.deepEqual(stages(),[['opened',1],['outcome',1],['recalled',1],['used',1]])
  const head = (await call('search',{text:'release'})).results[0].handle
  const view = await call('read',{handle:head})
  assert.deepEqual([view.lastOutcome,view.recentFailures,view.fallbackVersion],[null,null,null])
  assert.equal((await call('report_outcome',{handle:head,runId,status:'ok'})).status,'RUN_CONFLICT')
  const historical = await call('read',{handle:head,version:1,runId:'fallback'})
  assert.equal((await call('report_use',{handle:historical.executionHandle,runId:'fallback'})).status,'OK')
  assert.equal((await call('report_outcome',{handle:historical.executionHandle,runId:'fallback',status:'ok'})).status,'OK')
  assert.deepEqual(db.prepare('SELECT procedure_version,status,outward_done FROM procedure_outcomes ORDER BY id')
    .all().map(row => [row.procedure_version,row.status,row.outward_done]),[[1,'failed',1],[1,'ok',null]])
})
