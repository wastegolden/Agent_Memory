import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { bindTask } from '../experiments/observations.mjs'
import { rankEvidence } from '../src/organizer/contract.mjs'

test('30 simulated turns preserve a changed limit through compression and worker replacement and bind approval to exact draft',t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let time = 0
  const binding = {scope:'repo',taskInstance:'review-1',context:'staging',ownerMax:100,clock:()=>time}
  const task = bindTask(db,binding)
  const first = {maxItems:100,expiresAt:40,template:'Review\n'}
  const changed = {maxItems:10,expiresAt:40,template:'Review\nTests\n'}
  task.observe(first)
  let agent = task.startWorker()
  let draft = first.template+'Passed'
  const gate = (items,text=draft) => agent.beforeAction({effect:'external',items,draft:text})
  assert.equal(gate(100),'READ_OBSERVATION_REQUIRED')
  agent.worker.read()
  assert.ok(agent.validate({draft,template:first.template,approved:true}))
  for (time=1;time<=30;time++) {
    if (time===8) {
      task.observe(changed)
      assert.equal(gate(100),'READ_OBSERVATION_REQUIRED')
      assert.equal(agent.worker.read().maxItems,10)
      assert.equal(gate(100),'LIMIT_VIOLATION')
      assert.equal(gate(10),'VALIDATED_DRAFT_REQUIRED')
      assert.equal(agent.validate({draft,template:first.template,approved:true}),false)
      draft = changed.template+'Passed'
      assert.ok(agent.validate({draft,template:changed.template}))
      assert.equal(gate(10),'OWNER_REQUIRED')
      assert.ok(agent.validate({draft,template:changed.template,approved:true}))
    }
    if (time===15 || time===23) {
      // Drop all worker state and reconstruct the host binding from the durable database.
      agent = bindTask(db,binding).startWorker()
      assert.equal(gate(10),'READ_OBSERVATION_REQUIRED')
      assert.equal(agent.worker.read().maxItems,10)
      assert.equal(gate(10),'VALIDATED_DRAFT_REQUIRED')
      assert.ok(agent.validate({draft,template:changed.template,approved:true}))
    }
    const count = time<8 ? 100 : 10
    assert.equal(gate(count),'ALLOW')
    assert.equal(gate(count,draft+' modified'),'VALIDATED_DRAFT_REQUIRED')
    assert.equal(agent.beforeAction({effect:'reversible',items:count+1}),'LIMIT_VIOLATION')
  }
  assert.equal(agent.worker.reportConflict().status,'CHECK_REQUESTED')
  assert.equal(gate(10),'READ_OBSERVATION_REQUIRED')
  assert.equal(agent.worker.read().revision,2)
  time = 40
  assert.equal(gate(10),'OBSERVATION_REQUIRED')
  assert.equal(agent.beforeAction({effect:'read'}),'ALLOW')
})

test('a less restrictive observation cannot relax owner limits or override exact instructions in other tasks',t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const key = {scope:'product',taskInstance:'draft',context:'review',ownerMax:10,clock:()=>0}
  const task = bindTask(db,key)
  task.observe({maxItems:100,template:'x',expiresAt:10})
  const agent = task.startWorker()
  assert.equal(agent.worker.read().maxItems,10)
  assert.equal(agent.beforeAction({effect:'reversible',items:11}),'LIMIT_VIOLATION')
  for (const field of ['scope','taskInstance','context']) {
    const isolated = bindTask(db,{...key,[field]:'new',exact:true})
    const other = isolated.startWorker()
    assert.equal(other.worker.read().status,'OBSERVATION_REQUIRED')
    isolated.observe({maxItems:2,template:'x',expiresAt:10})
    assert.equal(other.worker.read().needsOwner,true)
    assert.equal(other.beforeAction({effect:'reversible',items:2}),'OWNER_REQUIRED')
  }
  assert.equal(agent.worker.read().revision,1)
})

test('independent event matches survive a noisy topic and results remain a bounded deduplicated directory',() => {
  const rows = Array.from({length:40},(_,i) => ({id:'record-'+i,terms:'alpha beta'}))
  rows.push({id:'needle',terms:'gamma'})
  const events = [{text:'alpha beta'},{text:'review',quotes:['gamma']}]
  const result = rankEvidence(events,rows)
  assert.equal(result.whole.some(r => r.id==='needle'),false)
  assert.ok(result.independent.some(r => r.id==='needle'))
  assert.equal(new Set(result.directory.map(row => row.id)).size,32)
  assert.ok(result.directory.some(r => r.id==='needle'))
})
