import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { session } from '../src/antigravity/sessions.mjs'
import { exportPromotions } from '../src/bridge/promotions.mjs'
import { registerTaskSession } from '../src/bridge/register-task-session.mjs'
import { enqueue, pullBatch } from '../src/organizer/queue.mjs'
import { scopeForSession } from '../src/organizer/settings.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { openDatabase, readShort } from '../src/storage/database.mjs'
import { onExit, runScript, sandbox, stdioClient } from './helpers/host-process.mjs'

const cli = 'src/bridge/promotions.mjs'
const proc = {id:'deploy', expectedVersion:0, kind:'procedure', title:'Deploy', tags:['release'],
  data:{conditions:[], parameters:[], steps:['PROCEDURE_PRIVATE']}}
const short = (id, status = 'open') => ({type:'short.put', id, title:'Task ' + id, expectedVersion:0, status, body:'BODY_PRIVATE'})
const fact = (id, fields) => ({id, expectedVersion:0, kind:'fact', title:'Service setting', tags:['ops'],
  data:{subject:'service', key:id, value:'FACT_VALUE_PRIVATE'}, ...fields})
const promotion = record => ({type:'short.promote', id:'short-' + record.id, expectedVersion:1, record})

function fixture(t) {
  const {dir,env} = sandbox(t)
  const file = join(dir,'memory.sqlite'), workspace = join(dir,'workspace')
  const scope = scopeForSession({}, [workspace], '')
  const db = openDatabase(file)
  onExit(t, () => db.close())
  const service = new CommitService(db)
  function commit(target, operations) {
    enqueue(db,{scope:target,sourceSessionId:'SOURCE_PRIVATE',sourceId:randomUUID(),authorRole:'owner',text:'QUEUE_PRIVATE'})
    const {batchId,events} = pullBatch(db,{scope:target,consumerId:'organizer'})
    assert.equal(service.commit({scope:target,batchId,proposalId:randomUUID(), operations: operations.map(op => ({...op,sourceIds:[events[0].id]}))},'organizer').status,'COMMITTED')
  }
  const records = [proc, fact('global'), fact('staging',{context:'staging'}), fact('past',{validUntil:'2000-01-01'}),
    fact('future',{validFrom:'2099-01-01'}), fact('removed'), fact('missing'), fact('unset')]
  commit(scope, [...records.flatMap(r => [short('short-' + r.id, r.validFrom ? 'done' : 'open'),promotion(r)]),
    short('open'),short('done','done'),short('expired','expired'),{...proc,type:'long.put',id:'same-title'}])
  commit(scope, [{...proc,type:'long.put',expectedVersion:1}, {type:'long.remove',id:'removed',expectedVersion:1}])
  // Legacy unsafe public label, orphaned pointer, and same ID in another scope.
  db.prepare('UPDATE long_records SET title=? WHERE scope=? AND id=?').run('hidden://LABEL_PRIVATE',scope,'global')
  db.prepare('DELETE FROM long_records WHERE scope=? AND id=?').run(scope,'missing')
  db.prepare('UPDATE short_items SET promoted_to=NULL WHERE scope=? AND id=?').run(scope,'short-unset')
  commit('foreign', [short('short-missing'), promotion(fact('missing'))])
  return {db,file,env,workspace,scope,commit}
}

test('promotions CLI and module export only public metadata for currently visible links', async t => {
  const {db,file,env,workspace,scope} = fixture(t)
  const before = db.prepare('PRAGMA data_version').get().data_version
  const cmd = await runScript(cli,['--workspace',workspace,'--db',file], {...env, MEMORY_CONTEXT:'staging'})
  assert.equal(cmd.code, 0, cmd.stderr)
  assert.doesNotMatch(cmd.stdout, /PRIVATE|sources|handle/)
  const view = JSON.parse(cmd.stdout)
  const expected = (id, kind, title, version, tags) => ({shortId:'short-' + id, shortTitle:'Task short-' + id,
    promotedAt:readShort(db,scope,'short-' + id).updatedAt, longId:id, kind, title, version, tags})
  assert.deepEqual(view, {schemaVersion:1, scope, list_rev:1, long_rev:2, exportedAt:new Date(view.exportedAt).toISOString(),
    items:[expected('deploy','procedure','Deploy',2,['release']),expected('global','fact','情境事实',1,['ops'])]})
  const staged = await runScript(cli,['--scope',scope,'--context','staging','--db',file], env)
  assert.equal(staged.code, 0, staged.stderr)
  assert.deepEqual(JSON.parse(staged.stdout).items, [...view.items, expected('staging','fact','Service setting',1,['ops'])])
  const empty = exportPromotions({scope:'empty',db:file})
  assert.deepEqual([empty.list_rev, empty.long_rev, empty.items], [0,0,[]])
  assert.equal(db.prepare('PRAGMA data_version').get().data_version, before)
  const missing = join(workspace, 'missing.sqlite')
  for (const args of [[], ['--scope',scope,'--workspace',workspace], ['--scope',scope]]) {
    const result = await runScript(cli,[...args,'--db',missing],env)
    assert.notEqual(result.code, 0)
    assert.equal(result.stdout, '')
  }
  assert.equal(existsSync(missing), false)
  db.exec('PRAGMA user_version=4')
  assert.throws(() => exportPromotions({scope,db:file}), {message:'Open the memory database for writing once to upgrade it'})
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4)
})

test('a commit between the revision and item queries first appears in the next promotion snapshot', t => {
  const {scope,db,file,commit} = fixture(t)
  const prepare = DatabaseSync.prototype.prepare
  let committed = false
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (!committed && this !== db && /FROM short_items/i.test(sql)) {
      committed = true
      commit(scope, [short('later'), {...proc,type:'long.put',expectedVersion:2,title:'New title'}])
    }
    return prepare.call(this, sql)
  })
  const during = exportPromotions({scope,db:file})
  assert.equal(committed, true)
  const after = exportPromotions({scope,db:file})
  for (const [view,list,long,version,title] of [[during,1,2,2,'Deploy'],[after,2,3,3,'New title']]) {
    const target = view.items.find(item => item.longId === 'deploy')
    assert.deepEqual([view.list_rev,view.long_rev,target.version,target.title], [list,long,version,title])
  }
})

test('short-term promotion pointers authorize only their caller; registered tasks remain workers', async t => {
  const {scope,db,file,env} = fixture(t)
  registerTaskSession({conversationId:'task',scope,db:file})
  db.prepare("INSERT INTO session_roles(conversationId,scope,role) VALUES (?,?,'reader')").run('foreground',scope)
  const client = stdioClient(t, [], {...env, MEMORY_CONTEXT:'staging'})
  await client.initialize()
  const meta = (id, root = id, name) => ({'antigravity.google/conversation_id':id,'antigravity.google/root_conversation_id':root,
    ...(name && {'antigravity.google/agent_name':name})})
  const task = meta('task'), foreground = meta('foreground')
  const call = (tool, args, who = task) => client.call(tool,args,who)
  const getShort = (id, who) => call('short_term_read',{id},who)
  const report = (handle, who) => call('report_outcome',{handle,status:'ok'},who)
  for (const [id,role] of [['task','reader'],['foreground','reader']]) assert.equal(session(db,id).role, role)
  assert.equal((await call('short_term_list',{})).list_rev, 1)
  const hits = await call('search',{text:'Deploy'})
  assert.equal(hits.results.length, 2) // The title alone cannot identify the promoted procedure.
  assert.equal((await call('search',{text:'Deploy',scope:'foreign'})).status, 'FORBIDDEN')
  const taskItem = await getShort('short-deploy'), ownerItem = await getShort('short-deploy',foreground)
  const {handle, ...pointer} = taskItem.promotedTo
  const ownerHandle = ownerItem.promotedTo.handle
  assert.deepEqual(pointer, {longId:'deploy', kind:'procedure', title:'Deploy', version:2})
  assert.notEqual(handle, ownerHandle)
  assert.equal((await call('read',{handle})).record.version, 2)
  assert.equal((await call('read',{handle:ownerHandle},foreground)).record.version, 2)
  assert.equal((await call('read',{handle},foreground)).status, 'INVALID_HANDLE')
  assert.equal((await report(ownerHandle,task)).status, 'INVALID_HANDLE')
  assert.equal((await report(handle,foreground)).status, 'INVALID_HANDLE')
  assert.equal((await report(handle,task)).status, 'OK')
  assert.deepEqual({...db.prepare('SELECT author_role, session_id, procedure_id, procedure_version FROM procedure_outcomes').get()},
    {author_role:'worker', session_id:'task', procedure_id:'deploy', procedure_version:2})
  assert.equal((await report(hits.results[0].handle,task)).status, 'OK')
  assert.equal(db.prepare('SELECT author_role FROM procedure_outcomes ORDER BY id DESC').get().author_role,'worker')
  assert.equal((await report(ownerHandle,meta('foreground','foreground','reviewer'))).status, 'OK')
  assert.equal(db.prepare('SELECT author_role FROM procedure_outcomes ORDER BY id DESC').get().author_role,'worker')
  const current = await getShort('short-staging')
  assert.equal((await call('read',{handle:current.promotedTo.handle})).record.context, 'staging')
  assert.equal((await getShort('short-global')).promotedTo.title, '情境事实')
  db.prepare("UPDATE long_records SET context='hidden' WHERE scope=? AND id='staging'").run(scope)
  assert.equal((await call('read',{handle:current.promotedTo.handle})).status, 'INVALID_HANDLE')
  for (const id of ['short-past','short-future','short-removed','short-missing','short-unset','short-staging']) {
    assert.deepEqual(await getShort(id),{status:'NOT_FOUND'})
  }
  for (const id of ['open','done','expired','short-deploy']) {
    const {title,status,updatedAt,body,sources} = readShort(db,scope,id)
    const expected = {id,title,status,updatedAt,body,sources:sources.map(s => ({kind:'event',id:s.id}))}
    const item = id === 'short-deploy' ? taskItem : await getShort(id)
    if (id === 'short-deploy') expected.promotedTo = {handle,...pointer}
    assert.deepEqual(item, expected)
  }
  const organizer = (id, root) => meta(id,root,'memory-organizer')
  for (const who of [task,organizer('child','task'),organizer('task','foreground')]) {
    assert.equal((await call('organizer_pull_batch',{},who)).status, 'FORBIDDEN')
    assert.equal((await call('organizer_commit',{batchId:'b',proposalId:'p',operations:[]},who)).status, 'FORBIDDEN')
  }
  assert.equal(session(db,'child'), undefined)
  assert.deepEqual([session(db,'task').role,session(db,'task').no_capture,session(db,'foreground').role], ['reader',1,'owner'])
})
