import { parseArgs } from 'node:util'
import { scopeForSession, settings } from '../organizer/settings.mjs'
import { lastRemoval, openDatabase } from '../storage/database.mjs'
import { allowed, LOCAL, RSI } from '../storage/policy.mjs'
import { memoryPending } from '../organizer/queue.mjs'

// The v1 bridge is a projection, including nested history. Never spread a stored JSON object.
function procedure(row, destination) {
  const {scope,id,kind,title,data,context,validFrom,validUntil,tags,version,deleted,authorRole,updatedAt} = row
  const {conditions,steps,parameters,outwardSteps} = data
  const sources = destination === LOCAL ? row.sources.map(({id,sourceId,sourceSessionId,authorRole}) =>
    ({id,sourceId,sourceSessionId,authorRole})) : []
  if (![conditions,steps,parameters,tags].every(values => Array.isArray(values) && values.every(v => typeof v === 'string')) ||
      (outwardSteps && !outwardSteps.every(Number.isSafeInteger))) throw new Error('Invalid procedure')
  return {scope,id,kind,title,data:{conditions,steps,parameters,...(outwardSteps && {outwardSteps})},
    context,validFrom,validUntil,tags,sources,version,deleted:Boolean(deleted),authorRole,updatedAt}
}

let db
try {
  const {values} = parseArgs({options: {
    scope: {type: 'string'}, workspace: {type: 'string'}, db: {type: 'string'}, 'since-outcome-id': {type: 'string'},
    purpose: {type:'string',default:'local'},
  }})
  if ((values.scope === undefined) === (values.workspace === undefined) ||
      !(values.scope ?? values.workspace).trim()) throw new Error('Specify one non-empty --scope or --workspace')
  if (values.db !== undefined && !values.db.trim()) throw new Error('--db requires a file path')
  if (!['local','rsi'].includes(values.purpose)) throw new Error('Invalid --purpose')
  const destination = values.purpose === 'local' ? LOCAL : RSI
  const since = values['since-outcome-id']
  if (since !== undefined && (!/^\d+$/u.test(since) || !Number.isSafeInteger(Number(since))))
    throw new Error('--since-outcome-id must be a non-negative safe integer')

  const config = settings()
  const scope = values.scope?.trim() ?? scopeForSession(config, [values.workspace], '')
  db = openDatabase(values.db ?? config.databaseFile, {readOnly: true})
  db.exec('BEGIN')
  if (destination!==LOCAL && memoryPending(db,scope)) throw Error('MEMORY_PENDING')
  // The local snapshot includes the full audit trail. RSI receives active procedures only.
  const procedures = db.prepare(`SELECT scope,id,kind,title,data,context,valid_from AS validFrom,
    valid_until AS validUntil,tags,sources,version,deleted,author_role AS authorRole,updated_at AS updatedAt
    FROM long_records INDEXED BY procedures_by_scope WHERE scope=? AND kind='procedure' AND (purposes & ?)<>0
    ${destination === LOCAL ? '' : 'AND deleted=0'} ORDER BY id`)
    .all(scope,destination).map(row => procedure({...row,data:JSON.parse(row.data),tags:JSON.parse(row.tags),
      sources:JSON.parse(row.sources)},destination))
  const history = db.prepare(`SELECT record FROM long_history INDEXED BY procedure_history_by_scope
    WHERE scope=? AND json_extract(record,'$.kind')='procedure'
    ${destination === LOCAL ? '' : 'AND id=? AND version>?'} ORDER BY id,version`)
  const revisions = destination === LOCAL ? history.all(scope) :
    procedures.flatMap(({id}) => history.all(scope,id,lastRemoval(db,scope,id)))
  const procedureHistory = revisions.map(row => JSON.parse(row.record))
    .filter(row => row.scope === scope && allowed(row.purposes,destination))
    .map(row => procedure(row,destination))
  const versions = new Set(procedureHistory.map(row => JSON.stringify([row.id,row.version])))
  const outcomes = db.prepare(`SELECT id,scope,procedure_id AS procedureId,procedure_version AS procedureVersion,
    status,failed_step AS failedStep,outward_done AS outwardDone,detail,author_role AS authorRole,
    session_id AS sessionId,recorded_at AS recordedAt FROM procedure_outcomes
    WHERE scope=? ${since === undefined ? '' : 'AND id>?'} ORDER BY id`)
    .all(scope, ...(since === undefined ? [] : [Number(since)]))
    .filter(row => destination === LOCAL || versions.has(JSON.stringify([row.procedureId,row.procedureVersion])))
    .map(row => ({...row, ...(destination !== LOCAL && {sessionId:'',detail:''}),
      outwardDone: row.outwardDone === null ? null : Boolean(row.outwardDone)}))
  const cursors = destination !== LOCAL ? [] : db.prepare(`SELECT sourceSessionId,path,fileId,captured FROM transcript_cursor
    WHERE scope=? ORDER BY sourceSessionId`).all(scope)
  process.stdout.write(JSON.stringify({schemaVersion: 1, scope, exportedAt: new Date().toISOString(),
    procedures, procedureHistory, outcomes, cursors}) + '\n')
} catch (error) {
  const message = /^(Specify one|--|Invalid --purpose|Open the memory database)/.test(error.message) ? error.message :
    error.code?.startsWith('ERR_PARSE_ARGS') ? 'Check --scope, --workspace and --since-outcome-id' : 'Export unavailable'
  process.stderr.write('agent-memory export: ' + message + '\n')
  process.exitCode = 1
} finally {
  db?.close()
}
