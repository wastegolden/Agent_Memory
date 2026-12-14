import assert from 'node:assert/strict'
import test from 'node:test'
import { sandbox, stdioClient } from './helpers/host-process.mjs'
import { settings } from '../src/organizer/settings.mjs'
import { runIdleTurn } from '../src/bridge/idle-turn.mjs'
import { pullCrossTask } from '../src/bridge/cross-task.mjs'
import { syncKnowledge } from '../src/bridge/knowledge.mjs'
import { readWork } from '../src/bridge/work.mjs'

const extensions = {
  PA_BELIEFS:'1', PA_BELIEF_INFLUENCE:'1', PA_KNOWLEDGE:'1', PA_CROSS_TASK:'1',
  PA_WORK_SLEEP:'1', PA_REVIEW_REUSE:'1', PA_PATTERNS:'1', PA_EVIDENCE_PROBE:'1'
}
const standalone = ['short_term_list','short_term_read','search','read','report_use','report_outcome']
const optional = ['prospective_read','knowledge_search','work_read']

async function toolsFor(t,env) {
  const client = stdioClient(t,[],env)
  await client.initialize()
  return (await client.request('tools/list',{})).result.tools.map(entry=>entry.name)
}

test('standalone starts with normal memory and no PA review, even with a named scope',async t=>{
  const {env} = sandbox(t)
  for (const key of Object.keys(env)) if (/^PA_/i.test(key)) delete env[key]
  env.MEMORY_SCOPE = 'fixed-office'
  for (const options of [{},extensions,{...extensions,PA_INITIATIVE:'0'}]) {
    const config = {...env,...options}
    const flags = settings(config)
    for (const key of ['initiative','beliefs','influence','crossTask','workSleep','reviewReuse'])
      assert.equal(flags[key],false,key)
    const names = await toolsFor(t,config)
    for (const name of standalone) assert.ok(names.includes(name),name)
    for (const name of optional) assert.ok(!names.includes(name),name)
    for (const read of [pullCrossTask,syncKnowledge,readWork]) assert.equal(read(config).status,'DISABLED')
    const result = await runIdleTurn(config,{signal:new AbortController().signal,shouldYield:()=>false,
      onAttempt:()=>assert.fail('unexpected review'),ask:()=>assert.fail('unexpected model call')})
    assert.equal(result.status,'DISABLED')
  }
})

test('standalone keeps PA tools available on explicit opt-in',async t=>{
  const {env} = sandbox(t)
  const names = await toolsFor(t,{...env,MEMORY_SCOPE:'opt-in',...extensions,PA_INITIATIVE:'1'})
  for (const name of [...standalone,...optional]) assert.ok(names.includes(name),name)
})
