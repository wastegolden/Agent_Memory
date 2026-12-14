import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { hostActive, organizerName, pluginId } from '../src/antigravity/identity.mjs'
import { settings } from '../src/organizer/settings.mjs'
import { runScript, sandbox, stdioClient } from './helpers/host-process.mjs'

const own = 'agent-memory'
const other = 'pa-c-memory'
const pa = own === 'pa-c-memory'

test('plugin, hook, organizer, MCP and storage identify one edition', async t => {
  const {env,dir} = sandbox(t)
  const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8')
  assert.equal(pluginId,own)
  assert.equal(JSON.parse(read('package.json')).name,own)
  assert.equal(JSON.parse(read('plugin.json')).name,own)
  assert.deepEqual(Object.keys(JSON.parse(read('hooks.json'))),[own])
  assert.equal(organizerName,'memory-organizer')
  assert.ok(read('agents/'+organizerName+'.md').includes(own+'_memory'))
  assert.equal(settings({}).databaseFile,join(homedir(),'.'+own,'memory.sqlite'))
  assert.equal(settings(pa ? {MEMORY_DATA_DIR:dir} : {PA_MEMORY_DATA_DIR:dir}).databaseFile,settings({}).databaseFile)
  assert.throws(()=>settings({MEMORY_DATA_DIR:dir,PA_MEMORY_DATA_DIR:join(dir,'a','..')}),/distinct data/)
  const server = stdioClient(t,[],env)
  const {serverInfo} = (await server.request('initialize',{})).result
  assert.equal(serverInfo.name,own)
  assert.equal(serverInfo.version,JSON.parse(read('plugin.json')).version)
  assert.equal(serverInfo.version,JSON.parse(read('package.json')).version)
  assert.ok((await server.request('tools/list',{})).result.tools.some(t=>t.name==='search'))
})

test('only the selected host captures or serves calls, even with both directories configured', async t => {
  const {env,dir} = sandbox(t)
  assert.equal(hostActive({}),!pa)
  assert.equal(hostActive({PA_INITIATIVE:'1'}),!pa)
  assert.equal(hostActive({PA_MEMORY_DATA_DIR:dir}),pa)
  assert.equal(hostActive({PA_MEMORY_PLUGIN_ROOT:dir}),pa)
  assert.equal(hostActive({MEMORY_ACTIVE_PLUGIN:'invalid'}),false)
  assert.equal(hostActive({MEMORY_ACTIVE_PLUGIN:own,MEMORY_ORGANIZER_CHILD:'1'}),false)
  const off = {...env,MEMORY_ACTIVE_PLUGIN:other,MEMORY_CAPACITY:'bad'}
  const payload = {conversationId:'fixture',rootConversationId:'fixture'}
  const hook = async (env,input) => {
    const child = await runScript('src/antigravity/hook.mjs',['--event','start'],env,JSON.stringify(input))
    assert.equal(child.code,0,child.stderr)
    assert.doesNotMatch(child.stderr,/hook unavailable/)
    return JSON.parse(child.stdout)
  }
  assert.deepEqual(await hook(off,payload),{})
  assert.deepEqual(await hook(env,{...payload,agentName:'pa-memory-organizer'}),{})
  const server = stdioClient(t,[],off)
  await server.initialize()
  assert.deepEqual((await server.request('tools/list',{})).result.tools,[])
  assert.equal((await server.call('short_term_list')).error.code,-32602)
  assert.equal(existsSync(join(dir,'memory.sqlite')),false)

  const on = {...env,MEMORY_ACTIVE_PLUGIN:own,MEMORY_MODE:'subagent',
    PA_MEMORY_DATA_DIR:join(dir,'pa'),MEMORY_DATA_DIR:join(dir,'fixed')}
  assert.ok((await hook(on,payload)).injectSteps)
  const active = stdioClient(t,[],on)
  await active.initialize()
  const meta = {'antigravity.google/conversation_id':'child','antigravity.google/root_conversation_id':'fixture',
    'antigravity.google/agent_name':'pa-memory-organizer'}
  for(const name of ['organizer_pull_batch','short_term_list'])
    assert.equal((await active.call(name,{},meta)).status,'FORBIDDEN')
  assert.equal(existsSync(join(dir,pa?'fixed':'pa','memory.sqlite')),false)
})

test('an explicit bridge database cannot target the other edition', async t => {
  const {dir,env}=sandbox(t)
  const target=join(dir,'other','memory.sqlite')
  const opposite=pa ? 'MEMORY_DATA_DIR' : 'PA_MEMORY_DATA_DIR'
  const child=await runScript('src/bridge/register-task-session.mjs',[
    '--scope','demo','--conversation-id','test','--db',target
  ],{...env,[opposite]:join(dir,'other')})
  assert.equal(child.code,1)
  assert.match(child.stderr,/distinct data directories/)
  assert.equal(existsSync(target),false)
})
