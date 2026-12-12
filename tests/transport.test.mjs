import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import childProcesses from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import { enqueue, pullBatch } from '../src/organizer/queue.mjs'
import { pullPage, frameBudget, toolFrame } from '../src/organizer/pages.mjs'
import { cliArguments, providerConfig } from '../src/organizer/provider.mjs'
import { runDaemon } from '../src/organizer/daemon.mjs'
import { openDatabase, readShort } from '../src/storage/database.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { LOCAL, CLOUD } from '../src/storage/policy.mjs'
import { onExit, sandbox, stdioClient } from './helpers/host-process.mjs'

const scope = 'release', consumerId = 'child', request = {scope,consumerId,destination:LOCAL}
const source = {scope,sourceSessionId:'root',authorRole:'owner'}
const meta = {'antigravity.google/conversation_id':consumerId,'antigravity.google/root_conversation_id':'root',
  'antigravity.google/agent_name':'memory-organizer'}

test('full UTF-8 MCP frames paginate without loss, surviving server restart and refusing an early acknowledgement', async t => {
  const {dir,env} = sandbox(t)
  env.MEMORY_MODE = 'subagent'
  const db = openDatabase(join(dir,'memory.sqlite'))
  onExit(t,() => db.close())
  db.prepare("INSERT INTO session_roles(conversationId,role,scope) VALUES ('root','owner',?)").run(scope)
  const text = '中文🚀\n"\\'.repeat(4000) + 'END'
  enqueue(db,{...source,sourceId:'one',text})
  let client = stdioClient(t,[],env)
  await client.initialize()
  async function pull(args) {
    const frame = await client.request('tools/call',{name:'organizer_pull_batch',arguments:args,_meta:meta})
    assert.ok(Buffer.byteLength(JSON.stringify(frame)+'\n') <= frameBudget)
    assert.deepEqual(JSON.parse(frame.result.content[0].text),frame.result.structuredContent)
    return frame.result.structuredContent
  }
  let {page} = await pull({})
  const {batchId} = page
  const proposal = {batchId,proposalId:'delivered',operations:[]}
  assert.equal((await client.call('organizer_commit',proposal,meta)).status,'PAGE_REQUIRED')
  assert.equal((await pull({batchId,offset:page.next+1})).status,'PAGE_REQUIRED')
  assert.equal((await pull({batchId,kind:'short',id:'unknown',version:1})).status,'PAGE_REQUIRED')
  client = stdioClient(t,[],env)
  await client.initialize()
  let json = page.chunk
  while (page.next !== null) {
    const next = await pull({batchId,offset:page.next})
    assert.equal(next.page.offset,page.next)
    assert.equal(next.page.batchId,batchId)
    page = next.page
    json += page.chunk
  }
  assert.equal(JSON.parse(json).batch.events[0].text,text)
  assert.equal((await client.call('organizer_commit',proposal,meta)).status,'COMMITTED')
  assert.equal((await client.call('organizer_commit',proposal,meta)).status,'COMMITTED')
})

test('the body of a short replacement must be opened completely for this lease and version', t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const commit = new CommitService(db)
  const first = enqueue(db,{...source,text:'first',sourceId:'one'})
  const body = '交接事项\n'.repeat(4000) + 'kept tail'
  const op = {type:'short.put',id:'item',expectedVersion:0,title:'Task',status:'open',body,sourceIds:[first]}
  const seed = pullBatch(db,request)
  assert.equal(commit.commit({scope,batchId:seed.batchId,proposalId:'new',operations:[op]},consumerId).status,'COMMITTED')
  const next = enqueue(db,{...source,text:'done',sourceId:'two'})
  const {batch} = pullPage(db,request,{},1)
  assert.doesNotMatch(JSON.stringify(batch), /kept tail/)
  const proposal = {scope,batchId:batch.batchId,proposalId:'update',operations:[{...op,sourceIds:[next],expectedVersion:1,status:'done'}]}
  assert.equal(commit.commit(proposal,consumerId).status,'DETAIL_REQUIRED')
  const query = {batchId:batch.batchId,kind:'short',id:'item',version:1}
  assert.equal(pullPage(db,request,{...query,version:2},2).status,'NOT_FOUND')
  let json = '',offset = 0
  do {
    const value = pullPage(db,request,{...query,offset},3)
    assert.ok(Buffer.byteLength(toolFrame(3,value))<=frameBudget)
    json += value.page.chunk
    offset = value.page.next
    if (offset) assert.equal(commit.commit(proposal,consumerId).status,'PAGE_REQUIRED')
  } while (offset)
  assert.equal(JSON.parse(json).detail.body,body)
  assert.equal(commit.commit(proposal,consumerId).status,'COMMITTED')
  assert.equal(readShort(db,scope,'item').status,'done')
})

test('remote dispatch requires explicit scope, authorization and TLS, and never leases local-only evidence', t => {
  const api = {MEMORY_API_STYLE:'openai',MEMORY_API_MODEL:'example',MEMORY_API_BASE_URL:'https://example.invalid'}
  assert.throws(() => providerConfig(api))
  assert.throws(() => providerConfig({...api,MEMORY_ALLOW_CLOUD:'1'}))
  const shared = {...api,MEMORY_SCOPE:scope,MEMORY_ALLOW_CLOUD:'1'}
  assert.throws(() => providerConfig({...shared,MEMORY_API_BASE_URL:'http://example.invalid'}))
  assert.equal(providerConfig(shared).destination,CLOUD)
  assert.equal(providerConfig({...api,MEMORY_API_BASE_URL:'http://[::1]:8080'}).destination,LOCAL)
  assert.equal(providerConfig({...shared,MEMORY_API_STYLE:'claude'}).destination,CLOUD)
  const args = cliArguments('fixed contract')
  assert.equal(args[args.indexOf('--tools')+1],'')
  assert.equal(args[args.indexOf('--setting-sources')+1],'')
  assert.ok(args.includes('--no-session-persistence') && args.includes('--strict-mcp-config'))
  assert.equal(JSON.parse(args[args.indexOf('--settings')+1]).disableAllHooks,true)
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  enqueue(db,{...source,sourceId:'local',text:'LOCAL_ONLY'})
  const id = enqueue(db,{...source,sourceId:'sessionPath',text:'shared',purposes:LOCAL|CLOUD})
  const {batch} = pullPage(db,{...request,destination:CLOUD,context:'private context'},{},1)
  assert.deepEqual(batch.events.map(e => e.id),[id])
  assert.doesNotMatch(JSON.stringify(batch),/LOCAL_ONLY|sessionPath|private context|sourceSessionId/)
  const result = new CommitService(db,{destination:CLOUD}).commit({scope,batchId:batch.batchId,proposalId:'p',
    operations:[{type:'short.put',id:'test',title:'Task',status:'open',body:'[REDACTED]',expectedVersion:0,sourceIds:[id]}]},consumerId)
  assert.equal(result.status,'REDACTED_VALUE')
  assert.equal(readShort(db,scope,'test'),null)
  assert.equal(db.prepare("SELECT batchId FROM memory_queue WHERE sourceId='local'").get().batchId,null)
})

test('one daemon round reaches later scopes after a failure and follows an explicit body request', async t => {
  const {dir,env} = sandbox(t)
  const db = openDatabase(join(dir,'memory.sqlite'))
  onExit(t,() => db.close())
  const commit = new CommitService(db)
  const id = enqueue(db,{...source,sourceId:'seed',text:'seed'})
  const seed = pullBatch(db,request)
  const item = {type:'short.put',id:'check',title:'Review',status:'open',body:'preserve this body',expectedVersion:0,sourceIds:[id]}
  assert.equal(commit.commit({scope,batchId:seed.batchId,proposalId:'initial',operations:[item]},consumerId).status,'COMMITTED')
  for (const name of ['a',scope,'z']) enqueue(db,{...source,scope:name,sourceId:'job',text:'mark done'})
  const calls = []
  const api = createServer(async (req,res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks))
    const input = JSON.parse(payload.messages[1].content)
    calls.push(input)
    if (input.scope==='a') return res.writeHead(500).end()
    let reply = {operations:[]}
    if (input.scope===scope) reply = input.details
      ? {operations:[{...item,sourceIds:[input.events[0].id],expectedVersion:1,status:'done',body:input.details[0].detail.body}]}
      : {requests:[{id:'check',version:1,kind:'short'}]}
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(reply)}}]}))
  })
  api.listen(0,'127.0.0.1')
  await once(api,'listening')
  onExit(t,() => new Promise(resolve => api.close(resolve)))
  let reports
  await assert.rejects(runDaemon({env:{...env,MEMORY_MODE:'daemon',MEMORY_API_MODEL:'test',
    MEMORY_API_BASE_URL:'http://127.0.0.1:'+api.address().port},once:true,onRound:r => {reports=r}}), /pending/)
  assert.deepEqual(calls.map(i=>i.scope),['a',scope,scope,'z'])
  assert.doesNotMatch(JSON.stringify(calls[1]),/preserve this body/)
  assert.equal(calls[2].details[0].detail.body,item.body)
  assert.deepEqual(reports.map(r => [r.scope,r.completed,r.after.queued,r.calls]),[['a',0,1,1],[scope,1,0,2],['z',1,0,1]])
  assert.equal(reports[0].after.retrying,1)
  assert.ok(reports[1].requestBytes>reports[1].modelBytes)
  assert.equal(readShort(db,scope,item.id).status,'done')
})

test('subscription transport starts a fresh restricted child and delivers only permitted evidence on stdin',async t => {
  const {dir,env} = sandbox(t)
  const db = openDatabase(join(dir,'memory.sqlite'))
  onExit(t,() => db.close())
  enqueue(db,{...source,sourceId:'local',text:'LOCAL_ONLY'})
  const spawn = childProcesses.spawn
  const directories = []
  // Exercise a real stdin/stdout round trip without sending fixtures to any provider.
  const stub = t.mock.method(childProcesses,'spawn',(file,args,options) => {
    assert.equal(file,'claude')
    assert.equal(options.shell,false)
    assert.deepEqual(readdirSync(options.cwd),[])
    assert.doesNotMatch(JSON.stringify(args),/LOCAL_ONLY|shared evidence/)
    assert.ok(!Object.keys(options.env).some(key => /^(MEMORY_|PLUGIN_|ANTHROPIC_API_KEY)/.test(key)))
    directories.push(options.cwd)
    return spawn(process.execPath,['--input-type=module','-e',`
      let raw = ''
      for await (const chunk of process.stdin.setEncoding('utf8')) raw += chunk
      const input = JSON.parse(raw)
      if (input.events.length !== 1 || input.events[0].text !== 'shared evidence' ||
          /LOCAL_ONLY|sourceSessionId|private-scope|private-context|sourceId/.test(raw)) process.exit(1)
      console.log(JSON.stringify({result:JSON.stringify({operations:[]})}))
    `],options)
  })
  syncBuiltinESMExports()
  try {
    for (const id of ['a','b']) {
      enqueue(db,{...source,sourceId:id,text:'shared evidence',purposes:LOCAL|CLOUD})
      const result = await runDaemon({once:true,env:{...env,MEMORY_MODE:'daemon',MEMORY_API_STYLE:'claude',
        MEMORY_SCOPE:scope,MEMORY_CONTEXT:'private-context',MEMORY_ALLOW_CLOUD:'1'}})
      assert.equal(result.status,'COMMITTED')
    }
  } finally {
    stub.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal(new Set(directories).size,2)
  assert.ok(directories.every(path => !existsSync(path)))
  assert.equal(db.prepare("SELECT done FROM memory_queue WHERE sourceId='local'").get().done,0)
})
