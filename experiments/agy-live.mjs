// Opt-in only. Sends synthetic inputs to the signed-in agy account.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { openDatabase } from '../src/storage/database.mjs'
import { enqueue } from '../src/organizer/queue.mjs'
import { onExit, runScript, sandbox, stdioClient } from '../tests/helpers/host-process.mjs'

test('real agy via automatic daemon, Stop, scoped MCP reads and delayed normal work', {timeout:540_000}, async t => {
  const {dir,env} = sandbox(t)
  const scope = 'synthetic-' + randomUUID()
  Object.assign(env, {MEMORY_SCOPE:scope,MEMORY_API_STYLE:'agy',MEMORY_ALLOW_CLOUD:'1',
    MEMORY_CAPTURE_PURPOSES:'local,cloud',MEMORY_RECIPIENT:'cloud'})
  const db = openDatabase(join(dir,'memory.sqlite'))
  onExit(t,() => db.close())
  onExit(t,async () => {
    await runScript('src/organizer/daemon.mjs',['--stop'],env)
    await sleep(2600)
  })
  const client = stdioClient(t,[],env)
  await client.initialize()
  const reader = randomUUID()
  const meta = {'antigravity.google/conversation_id':reader,'antigravity.google/root_conversation_id':reader}
  async function hook(event,id,path) {
    const input = {conversationId:id,rootConversationId:id,transcriptPath:path,workspacePaths:[dir]}
    const result = await runScript('src/antigravity/hook.mjs',['--event',event],env,JSON.stringify(input))
    assert.equal(result.code,0)
    assert.equal(result.stderr,'')
    return JSON.parse(result.stdout)
  }
  async function send(text) {
    const id = randomUUID(), path = join(dir,id+'.jsonl')
    await hook('start',id,path)
    await hook('pre',id,path)
    const turn = {type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',created_at:new Date().toISOString(),
      content:'<USER_REQUEST>'+text+'</USER_REQUEST>'}
    writeFileSync(path,JSON.stringify(turn)+'\n')
    const at = Date.now()
    await hook('stop',id,path)
    return {id,at}
  }
  async function committed(request,limit) {
    const get = db.prepare('SELECT done,retry_count,urgent FROM memory_queue WHERE sourceSessionId=?')
    while(Date.now()-request.at < limit) {
      const row = get.get(request.id)
      if (row?.done) {
        const seconds = (Date.now()-request.at)/1000
        t.diagnostic(JSON.stringify({seconds,urgent:row.urgent,retries:row.retry_count}))
        return {seconds,...row}
      }
      await sleep(200)
    }
    assert.fail('No commit by deadline '+JSON.stringify(get.get(request.id)))
  }
  async function read() {
    const result = await client.call('search',{text:'月报'},meta)
    if (result.status==='NO_EVIDENCE') return null
    assert.equal(result.status,'OK')
    assert.equal(result.results.length,1)
    return client.call('read',{handle:result.results[0].handle},meta)
  }
  const local = enqueue(db,{scope,sourceSessionId:'local',sourceId:'one',authorRole:'owner',
    text:'Local fixture',originKind:'user_input'})
  await hook('start',reader)
  const regular = await send('临时进度，本轮检查完成。')
  const first = await send('请记住我的长期偏好，月报的默认主题色是松石绿。')
  const record = await committed(first,100_000)
  assert.equal(record.urgent,1)
  const consumer = db.prepare('SELECT consumer_id FROM organizer_daemons WHERE scope=?')
  const leader = consumer.get(scope).consumer_id
  assert.match(JSON.stringify(await read()),/松石绿/)
  const correction = await send('更正一下，月报的默认主题色改为珊瑚橙，原先的松石绿不再适用。')
  await committed(correction,100_000)
  const result = JSON.stringify(await read())
  assert.match(result,/珊瑚橙/)
  assert.doesNotMatch(result,/松石绿/)
  const remove = await send('请忘记月报的默认主题色，删除这条长期偏好。')
  await committed(remove,100_000)
  assert.equal(await read(),null)
  assert.equal(consumer.get(scope).consumer_id,leader)
  assert.equal(db.prepare('SELECT done FROM memory_queue WHERE sourceSessionId=?').get(regular.id).done,0)
  const delayed = await committed(regular,430_000)
  assert.equal(delayed.urgent,0)
  assert.ok(delayed.seconds>=300)
  assert.equal(db.prepare('SELECT done FROM memory_queue WHERE id=?').get(local).done,0)
  assert.equal(db.prepare('SELECT count(*) n FROM memory_queue').get().n,5)
  assert.equal(db.prepare("SELECT count(*) n FROM session_roles WHERE role='organizer'").get().n,0)
  assert.equal(db.prepare('SELECT count(*) n FROM long_history').get().n,3)
  assert.equal(db.prepare('SELECT count(*) n FROM receipts').get().n,4)
})
