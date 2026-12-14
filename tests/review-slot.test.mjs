import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { accessMemory } from '../src/bridge/idle.mjs'
import { listWakeCues, settleWakeCue, tryReserveReview } from '../src/bridge/prospective.mjs'
import { maintain } from '../src/organizer/maintenance.mjs'
import { captureStop, drainActivity, enqueue, publishActivity, pullBatch, reviewBusy } from '../src/organizer/queue.mjs'
import { replayOnce } from '../src/organizer/replay.mjs'
import { settings } from '../src/organizer/settings.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { openDatabase } from '../src/storage/database.mjs'
import { prospectiveRead } from '../src/storage/initiative.mjs'
import { onExit, sandbox } from './helpers/host-process.mjs'

const scope = 'book'
const owner = {scope,authorRole:'owner',sourceSessionId:'root',originKind:'user_input'}

function fixture(t) {
  const {dir,env} = sandbox(t)
  Object.assign(env,{PA_INITIATIVE:'1',MEMORY_SCOPE:scope})
  const identity = {...settings(env),sessionId:'root',authorRole:'owner'}
  const db = openDatabase(identity.databaseFile)
  onExit(t,()=>db.close())
  db.prepare("INSERT INTO session_roles(conversationId,role,scope) VALUES('root','owner',?)").run(scope)
  const reserve = (overrides={})=>{
    const result = tryReserveReview({...env,...overrides})
    if (result.release) onExit(t,result.release)
    return result
  }
  let n = 0
  const post = (text,target=scope)=>enqueue(db,{...owner,scope:target,sourceId:String(++n),text})
  const take = options=>pullBatch(db,{scope,consumerId:'test',...options})
  const service = new CommitService(db,identity)
  const fact = (id,key,value,verifyKey)=>{
    const source = post('画册'+key+value)
    const {batchId} = take()
    const operation = {type:'long.put',id,kind:'fact',expectedVersion:0,title:'画册'+key,
      data:{subject:'画册',key,value},sourceIds:[source],...(verifyKey && {verifyKey})}
    assert.equal(service.commit({scope,batchId,proposalId:batchId,operations:[operation]},'test').status,'COMMITTED')
  }
  return {db,dir,env,identity,reserve,post,take,fact,service}
}

test('review requires opt-in, an explicit scope and an existing v7 database',t=>{
  const {env} = sandbox(t)
  assert.deepEqual(tryReserveReview(env),{status:'DISABLED'})
  env.PA_INITIATIVE = '1'
  assert.deepEqual(tryReserveReview(env),{status:'DISABLED'})
  env.MEMORY_SCOPE = scope
  const {databaseFile} = settings(env)
  assert.deepEqual(tryReserveReview(env),{status:'NOT_FOUND'})
  assert.equal(existsSync(databaseFile),false)
  const db = new DatabaseSync(databaseFile)
  onExit(t,()=>db.close())
  db.exec('PRAGMA user_version=6')
  assert.deepEqual(tryReserveReview(env),{status:'NOT_FOUND'})
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,6)
  assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n,0)
})

test('review and a live organizer batch exclude each other per scope, without holding a writer lock',t=>{
  const {db,reserve,post,take} = fixture(t)
  db.exec('BEGIN IMMEDIATE')
  try { assert.deepEqual(reserve(),{status:'BUSY'}) } finally { db.exec('ROLLBACK') }
  const id = post('普通消息')
  const slot = reserve()
  assert.equal(slot.status,'OK')
  assert.deepEqual(reserve({MEMORY_RECIPIENT:'cloud'}),{status:'BUSY'})
  const metrics = {}
  assert.equal(take({metrics}),null)
  assert.equal(metrics.waiting,'review')
  const other = reserve({MEMORY_SCOPE:'other'})
  assert.equal(other.status,'OK')
  other.release()
  const second = post('其他工作区','other')
  assert.equal(take({scope:'other'}).events[0].id,second)
  slot.release()
  slot.release()
  assert.equal(take().events[0].id,id)
  assert.deepEqual(reserve(),{status:'BUSY'})
  db.prepare('UPDATE memory_queue SET leaseUntil=0 WHERE scope=?').run(scope)
  assert.equal(reserve().status,'OK')
  assert.equal(take(),null)
})

test('foreground activity wins before and after drain, including requests seen before Stop',t=>{
  const {db,reserve,identity} = fixture(t)
  const signal = (active,hold=false)=>publishActivity(identity.databaseFile,scope,'root',active,0,hold)
  signal(true)
  assert.deepEqual(reserve(),{status:'BUSY'})
  drainActivity(db,scope)
  assert.deepEqual(reserve(),{status:'BUSY'})
  signal(false)
  drainActivity(db,scope)
  const slot = reserve()
  assert.equal(slot.status,'OK')
  signal(true,true)
  assert.deepEqual(reserve(),{status:'MEMORY_PENDING'})
  drainActivity(db,scope)
  assert.deepEqual(reserve(),{status:'MEMORY_PENDING'})
  assert.equal(reviewBusy(db,scope),true)
})

for (const text of ['更正，西门十点开。','请忘掉西门时间。','撤销云端授权。']) {
  test('review still allows Stop capture and immediate request processing for '+text,t=>{
    const {db,dir,reserve,take} = fixture(t)
    const slot = reserve()
    assert.equal(slot.status,'OK')
    const transcriptPath = join(dir,'current.jsonl')
    const line = content=>JSON.stringify({type:'USER_INPUT',source:'USER_EXPLICIT',content})+'\n'
    writeFileSync(transcriptPath,line('普通消息')+line(text))
    captureStop(db,{...owner,transcriptPath})
    assert.deepEqual(reserve(),{status:'MEMORY_PENDING'})
    if (text==='撤销云端授权。') {
      // Revocation stays on the local operator path and cannot be leased to a model.
      const metrics = {}
      assert.equal(take({metrics}),null)
      assert.equal(metrics.waiting,'request')
      assert.equal(db.prepare('SELECT text FROM memory_queue WHERE urgent=3 AND batchId IS NULL').get().text,text)
    } else assert.deepEqual(take().events.map(e=>e.text),[text])
    assert.deepEqual(reserve(),{status:'MEMORY_PENDING'})
    assert.equal(db.prepare('SELECT batchId FROM memory_queue WHERE text=?').get('普通消息').batchId,null)
  })
}

test('review allows its cue read and settlement, defers only background writes and replay',t=>{
  const {db,env,identity,reserve,fact} = fixture(t)
  fact('cover','封面主题色','青色','印刷打样色')
  fact('sample','印刷打样色','蓝色')
  const slot = reserve()
  assert.equal(slot.status,'OK')
  publishActivity(identity.databaseFile,scope,'root',true,600000)
  drainActivity(db,scope)
  const [{cueId}] = listWakeCues(env)
  assert.equal(prospectiveRead(db,identity,cueId).status,'OK')
  assert.deepEqual(settleWakeCue(env,cueId,'wait'),{status:'OK'})
  assert.deepEqual(listWakeCues(env),[])
  publishActivity(identity.databaseFile,scope,'root',false,600000)
  drainActivity(db,scope)
  assert.deepEqual(accessMemory(identity,false,()=>assert.fail()),{status:'BUSY'})
  assert.deepEqual(accessMemory(identity,true,()=>({status:'OK'})),{status:'OK'})
  assert.equal(maintain(db,scope,{clearDone:true}).status,'BUSY')
  assert.deepEqual(replayOnce(db,identity,{mode:'sleep'}),{status:'BUSY'})
  slot.release()
  assert.equal(accessMemory(identity,false,()=>({status:'OK'})).status,'OK')
  assert.equal(replayOnce(db,identity,{mode:'sleep'}).reviewed,2)
  assert.equal(maintain(db,scope,{clearDone:true}).cleared,2)
})

test('a correction can commit during a review and immediately invalidates its previous evidence',t=>{
  const {env,reserve,post,take,fact,service} = fixture(t)
  fact('cover','封面主题色','青色','印刷打样色')
  fact('sample','印刷打样色','蓝色')
  const [{cueId}] = listWakeCues(env)
  const slot = reserve()
  assert.equal(slot.status,'OK')
  const source = post('更正，画册印刷打样色是绿色。')
  assert.deepEqual(settleWakeCue(env,cueId,'wait'),{status:'STALE'})
  const {batchId} = take()
  const operation = {type:'long.put',id:'sample',kind:'fact',expectedVersion:1,title:'画册印刷打样色',
    data:{subject:'画册',key:'印刷打样色',value:'绿色'},sourceIds:[source]}
  assert.equal(service.commit({scope,batchId,proposalId:batchId,operations:[operation]},'test').status,'COMMITTED')
  assert.deepEqual(settleWakeCue(env,cueId,'wait'),{status:'STALE'})
  assert.deepEqual(reserve(),{status:'BUSY'})
})

test('replay rechecks a reservation acquired between selecting work and taking the write lock',t=>{
  const {db,identity,reserve,fact} = fixture(t)
  fact('sample','印刷打样色','蓝色')
  let slot
  const exec = db.exec.bind(db)
  t.mock.method(db,'exec',sql=>{
    if (sql==='BEGIN IMMEDIATE' && !slot) slot = reserve()
    return exec(sql)
  })
  assert.deepEqual(replayOnce(db,identity,{mode:'idle'}),{status:'BUSY'})
  assert.equal(slot.status,'OK')
  assert.equal(db.isTransaction,false)
  slot.release()
  assert.equal(replayOnce(db,identity,{mode:'idle'}).reviewed,1)
})

test('an expired or dead holder cannot release a newer review',t=>{
  const {db,reserve} = fixture(t)
  const old = reserve()
  db.exec('UPDATE memory_review_slots SET lease_until=0')
  const second = reserve()
  assert.equal(second.status,'OK')
  old.release()
  old.release()
  assert.deepEqual(reserve(),{status:'BUSY'})
  const pid = process.pid+1
  db.prepare('UPDATE memory_review_slots SET pid=?').run(pid)
  const alive = t.mock.method(process,'kill',()=>{throw Object.assign(Error(),{code:'ESRCH'})})
  const third = reserve()
  assert.deepEqual(alive.mock.calls.map(c=>c.arguments),[[pid,0]])
  assert.equal(third.status,'OK')
  second.release()
  assert.deepEqual(reserve(),{status:'BUSY'})
  third.release()
  assert.equal(reviewBusy(db,scope),false)
})

test('releasing during a foreground write retries once the writer finishes',t=>{
  const {db,reserve} = fixture(t)
  const slot = reserve()
  let retry
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    retry = ()=>fn(...args)
    return {unref(){}}
  })
  db.exec('BEGIN IMMEDIATE')
  try {
    slot.release()
    slot.release()
    assert.equal(reviewBusy(db,scope),true)
  } finally { db.exec('COMMIT') }
  retry()
  assert.equal(reviewBusy(db,scope),false)
})

test('renewals extend only a live lease and never revive an expired one',t=>{
  const {db,reserve,post,take} = fixture(t)
  let tick
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn; return {unref(){return this}}})
  const slot = reserve()
  assert.equal(slot.status,'OK')
  const expires = ()=>db.prepare('SELECT lease_until AS end FROM memory_review_slots').get().end
  const end = expires()
  t.mock.method(Date,'now',()=>end-1000)
  tick()
  assert.ok(expires()>end)
  db.exec('UPDATE memory_review_slots SET lease_until=0')
  const id = post('稍后的工作')
  assert.equal(take().events[0].id,id)
  tick()
  assert.equal(reviewBusy(db,scope),false)
  slot.release()
})
