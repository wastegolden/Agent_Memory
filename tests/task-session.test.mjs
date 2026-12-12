import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { noCaptureMarker, session } from '../src/antigravity/sessions.mjs'
import { registerTaskSession } from '../src/bridge/register-task-session.mjs'
import { scopeForSession } from '../src/organizer/settings.mjs'
import { captureStop, enqueue, pendingScopes, pullBatch } from '../src/organizer/queue.mjs'
import { openDatabase } from '../src/storage/database.mjs'
import { onExit, runScript, sandbox } from './helpers/host-process.mjs'

const cli = 'src/bridge/register-task-session.mjs'

test('task pre-registration preserves a reader binding, retires temporary captures and rejects conflicts', async t => {
  const {dir, env} = sandbox(t)
  const file = join(dir, 'alternate.sqlite')
  const workspace = join(dir, 'project')
  const scope = scopeForSession({}, [workspace], '')
  const db = openDatabase(file)
  onExit(t, () => db.close())
  const conversationId = '../任务/..\\CON:task?%'
  const register = (id, target = scope) => registerTaskSession({conversationId:id, scope:target, db:file})
  const bind = db.prepare('INSERT INTO session_roles(conversationId,role,scope,seen_rev) VALUES (?,?,?,7)')
  bind.run(conversationId, 'reader', scope)
  db.prepare('INSERT INTO transcript_cursor VALUES (?,?,?,?,?,?,?,?)').run(scope, conversationId,'t','g','f',5,0,'s')
  db.prepare('INSERT INTO transcript_ranges(scope,sourceSessionId,generation,endByte,authorRole) VALUES (?,?,?,?,?)').run(scope, conversationId,'g',5,'worker')
  const first = await runScript(cli, ['--workspace',workspace,'--db',file,'--context','preview','--conversation-id',conversationId], env)
  assert.equal(first.code, 0, first.stderr)
  const expected = {status:'OK', scope, conversationId}
  assert.deepEqual(JSON.parse(first.stdout), expected)
  const marker = noCaptureMarker(file, conversationId)
  assert.equal(dirname(marker), join(dir,'no-capture',basename(file)))
  assert.match(basename(marker), /^[a-f0-9]{64}$/)
  assert.deepEqual(readdirSync(dirname(marker)), [basename(marker)])
  assert.equal(existsSync(noCaptureMarker(join(dir,'other.sqlite'), conversationId)), false)
  assert.deepEqual(register(conversationId), expected)
  const bound = session(db, conversationId)
  assert.deepEqual([bound.role,bound.scope,bound.seen_rev,bound.no_capture], ['reader',scope,7,1])
  for (const table of ['transcript_cursor','transcript_ranges'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
  assert.throws(() => register(conversationId, 'foreign'), /scope/)
  for (const [id,role,target] of [['owner','owner',scope],['organizer','organizer',scope],['mismatch','reader','elsewhere']]) {
    bind.run(id,role,target)
    assert.throws(() => register(id), /role or scope/)
    assert.equal(existsSync(noCaptureMarker(file,id)), false)
    assert.equal(session(db,id).no_capture, 0)
  }
  enqueue(db,{sourceSessionId:'queued',scope:'elsewhere',authorRole:'worker',sourceId:'old',text:'old'})
  db.exec('UPDATE memory_queue SET done=1')
  assert.throws(() => register('queued'), /queued evidence/)
  assert.equal(session(db,'queued'), undefined)
  assert.equal(existsSync(noCaptureMarker(file,'queued')), false)
  db.prepare('INSERT INTO transcript_cursor VALUES (?,?,?,?,?,?,?,?)').run(scope,'consumed','t','g','f',5,5,'s')
  assert.throws(() => register('consumed'), /consumed transcript/)
  assert.equal(db.prepare('SELECT consumed FROM transcript_cursor').get().consumed, 5)
  for (const args of [['--scope',scope], ['--conversation-id','id'], ['--conversation-id','id','--scope',scope,'--workspace',workspace]]) {
    const result = await runScript(cli, [...args,'--db',file], env)
    assert.notEqual(result.code, 0)
    assert.equal(result.stdout, '')
  }
})

test('a marker publication failure rolls back the reader flag and provisional cursor cleanup', t => {
  const {dir} = sandbox(t)
  const file = join(dir,'memory.sqlite'), scope = 'project', conversationId = 'reader'
  const db = openDatabase(file)
  onExit(t, () => db.close())
  db.prepare("INSERT INTO session_roles(conversationId,scope,role) VALUES (?,?,'reader')").run(conversationId,scope)
  db.prepare('INSERT INTO transcript_cursor VALUES (?,?,?,?,?,?,?,?)').run(scope,conversationId,'t','g','f',5,0,'s')
  db.prepare('INSERT INTO transcript_ranges(scope,sourceSessionId,generation,endByte,authorRole) VALUES (?,?,?,?,?)').run(scope,conversationId,'g',5,'worker')
  writeFileSync(join(dir,'no-capture'), 'occupied')
  assert.throws(() => registerTaskSession({conversationId,scope,db:file}), e => ['ENOTDIR','ENOENT','EEXIST'].includes(e.code))
  assert.equal(session(db,conversationId).no_capture, 0)
  assert.equal(db.prepare('SELECT captured FROM transcript_cursor').get().captured, 5)
  assert.equal(db.prepare('SELECT endByte FROM transcript_ranges').get().endByte, 5)
})

test('a no-MCP task turn, an unreadable locked database and an old pending Stop never ingest task input', async t => {
  const {dir,env} = sandbox(t)
  const file = join(dir,'memory.sqlite'), scope = 'tasks', conversationId = 'background'
  const transcriptPath = join(dir,'turn.jsonl')
  writeFileSync(transcriptPath, JSON.stringify({type:'USER_INPUT', source:'USER_EXPLICIT', content:'Task input'}) + '\n')
  const payload = {conversationId, transcriptPath}
  const hook = async (event, input = payload) => {
    const result = await runScript('src/antigravity/hook.mjs', ['--event',event], {...env,MEMORY_SCOPE:scope}, JSON.stringify(input))
    assert.equal(result.code, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /hook unavailable/)
    return JSON.parse(result.stdout)
  }
  const register = () => registerTaskSession({conversationId,scope,db:file})
  register()
  assert.match((await hook('start')).injectSteps[0].systemMessage.systemMessage, /list_rev/)
  assert.deepEqual(await hook('pre'), {})
  const directory = join(dir,'pending-stops',basename(file))
  rmSync(noCaptureMarker(file,conversationId))
  assert.deepEqual(await hook('stop'), {}) // Exercises the database flag alone.
  assert.equal(existsSync(directory), false)
  register() // Recreates the marker before the exclusive-lock fallback.
  const db = openDatabase(file)
  onExit(t, () => db.close())
  // An ordinary WAL writer still permits reads. Force SQLITE_BUSY at openDatabase itself.
  db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE')
  try {
    assert.throws(() => openDatabase(file,{busyTimeout:0}), e => (e.errcode & 255) === 5)
    assert.deepEqual(await hook('stop'), {})
    assert.equal(existsSync(directory), false)
    assert.deepEqual(await hook('stop', {...payload,conversationId:'ordinary'}), {})
    const [ordinary] = readdirSync(directory)
    assert.equal(JSON.parse(readFileSync(join(directory,ordinary),'utf8')).unbound, true)
  } finally { db.exec('ROLLBACK') }
  // Simulate an older host's marker already on disk, including obsolete owner authority.
  captureStop(file,{scope,authorRole:'owner',sourceSessionId:conversationId,transcriptPath})
  assert.equal(readdirSync(directory).length, 2)
  pendingScopes(db)
  assert.deepEqual(readdirSync(directory), [])
  const batch = pullBatch(db,{scope,consumerId:'organizer'})
  assert.deepEqual(batch.events.map(e => [e.sourceSessionId,e.authorRole]), [['ordinary','worker']])
  for (const table of ['memory_queue','transcript_cursor','transcript_ranges'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE sourceSessionId=?').get(conversationId).n, 0)
})
