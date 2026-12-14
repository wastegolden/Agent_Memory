import { hostActive, isMemoryAgent } from './identity.mjs'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { openDatabase, listShort } from '../storage/database.mjs'
import { captureStop, drainActivity, hasNewRequest, memoryPending, publishActivity, workPending } from '../organizer/queue.mjs'
import { settings, scopeForSession } from '../organizer/settings.mjs'
import { noCaptureMarker, session } from './sessions.mjs'
import { publicId, LOCAL } from '../storage/policy.mjs'

const inject = text => ({ injectSteps: [{ systemMessage: { systemMessage: text } }] })

function handleHook(db, config, input, event) {
  const id = input.conversationId
  if (typeof id !== 'string' || !id) return {}
  let current = session(db, id)
  // Standard hooks do not guarantee a root ID. A trusted launcher may pin one
  // for the process. Never infer ownership from the absence of a parent.
  const root = input.rootConversationId ?? process.env.MEMORY_ROOT_CONVERSATION_ID
  const attested = root === id && !input.parentConversationId && !input.agentName && !input.subagentDescriptor &&
    !current?.no_capture && !existsSync(noCaptureMarker(config.databaseFile,id))
  if (event === 'stop' && !attested) return stop(db, config, input, current)
  if (!current) {
    // A first SessionStart may have collided with database initialization or a writer.
    // The next PreInvocation can register and deliver the initial list exactly once.
    const scope = scopeForSession(config, input.workspacePaths ?? [], id)
    db.prepare('INSERT OR IGNORE INTO session_roles (conversationId,role,scope) VALUES (?,?,?)')
      .run(id,attested ? 'owner' : 'reader',scope)
    current = session(db, id)
  }
  if (attested && current.role === 'reader') {
    db.prepare("UPDATE session_roles SET role='owner' WHERE conversationId=? AND no_capture=0 AND role='reader'").run(id)
    current = session(db,id)
  }
  if (event === 'stop') return stop(db, config, input, current)
  if (current.role === 'organizer' || (event === 'start' && current.seen_rev >= 0)) return {}
  // Publish a byte boundary only for explicit owner updates. Do not signal a
  // foreground Stop. Repeated PreInvocation and Stop share one source cursor.
  const work=config.workSleep && event==='pre' && current.role==='owner' && !current.no_capture &&
    !input.parentConversationId && !input.agentName && !input.subagentDescriptor && (!root || root===id) &&
    current.scope===config.scope && process.env.PA_INITIATIVE_SILENT!=='1' && !existsSync(noCaptureMarker(config.databaseFile,id))
  if(work && typeof input.transcriptPath==='string' && input.transcriptPath &&
      hasNewRequest(db,current.scope,id,input.transcriptPath.replace(/^~[\\/]/,()=>homedir()+'/'),true)){
    stop(db,config,input,current)
    config.workCaptured=true
  }
  if (memoryPending(db,current.scope)) return inject('Memory update pending. Do not rely on previously recalled information until the request is resolved.')
  if(work && workPending(db,current.scope,config.destination))
    return inject('A work update is pending. Follow the latest direct instructions. Re-read affected records with work_read before relying on stored values.')
  const resume = input.compacted === true || input.resumed === true
  // Both revision counters, the directory and its change log share one read snapshot.
  db.exec('BEGIN')
  const {list_rev, long_rev} = db.prepare(`SELECT
    coalesce((SELECT rev FROM list_revisions WHERE scope=?),0) AS list_rev,
    coalesce((SELECT rev FROM long_revisions WHERE scope=?),0) AS long_rev`).get(current.scope, current.scope)
  if (list_rev === current.seen_rev && long_rev === current.seen_long_rev) {
    db.exec('COMMIT')
    return resume ? inject('Memory resumed. Refresh short_term_list and re-read applicable procedures before acting.') : {}
  }
  const initial = current.seen_rev < 0
  const items = list_rev !== current.seen_rev ? listShort(db,current.scope,config.destination).items
    .filter(row => publicId(row.id)).map(({id,status,updatedAt}) => ({id,status,updatedAt})) : null
  const messages = []
  if (initial) {
    messages.push('Short-term memory (list_rev=' + list_rev + ', organizer=' + config.mode + '). Use short_term_list for details.')
  } else {
    if (items) {
      const summary = shortDiff(items,current.snapshot,list_rev)
      if (summary) messages.push(summary)
    }
    if (long_rev > current.seen_long_rev) {
      const summary = longDiff(db,current.scope,current.seen_long_rev,long_rev,config.destination)
      if (summary) messages.push(summary)
    }
  }
  const won = db.prepare(`UPDATE session_roles SET seen_rev=?,snapshot=?,seen_long_rev=?
    WHERE conversationId=? AND seen_rev=? AND seen_long_rev=?`)
    .run(list_rev, items ? JSON.stringify(items) : current.snapshot, long_rev, id, current.seen_rev, current.seen_long_rev).changes
  db.exec('COMMIT')
  return won && messages.length ? inject(messages.join(' | ')) : {}
}

function shortDiff(items, snapshot, list_rev) {
  const previous = new Map(JSON.parse(snapshot).filter(item => publicId(item.id)).map(item => [item.id,item]))
  const diff = []
  for (const item of items) {
    const old = previous.get(item.id)
    if (!old) diff.push('+')
    else if (old.status !== item.status || old.updatedAt !== item.updatedAt) diff.push('~')
    previous.delete(item.id)
  }
  for (const key of previous.keys()) diff.push('-')
  if (!diff.length) return ''
  const summary = ['+', '~', '-'].map(mark => mark + diff.filter(entry => entry === mark).length).join(' / ')
    + ' (short_term_list)'
  return 'Memory list_rev=' + list_rev + ' ' + summary
}

function longDiff(db, scope, since, revision, destination) {
  const prefix = 'Long memory rev=' + revision + ': '
  const counts = {'+': 0, '~': 0, '-': 0}
  let summary = ''
  const events = db.prepare(`SELECT e.kind,e.id,e.action,e.from_version,e.to_version,r.author_role FROM long_events e
    LEFT JOIN long_records r USING(scope,id) WHERE e.scope=? AND e.rev>? AND e.rev<=?
    AND ((r.purposes & ?)<>0 OR (?=1 AND e.id LIKE '#%')) AND (r.valid_from IS NULL OR r.valid_from<=?)
    ORDER BY e.rev,e.seq`).iterate(scope,since,revision,destination,Number(destination===LOCAL),new Date().toISOString())
  for (const {kind,id,action,from_version,to_version,author_role} of events) {
    counts[action]++
    if (summary === null) continue
    if (!publicId(id) || author_role !== 'owner') {
      summary = null
      continue
    }
    const label = kind === 'procedure' ? 'proc' : 'fact'
    summary += (summary ? ' / ' : '') + action + label + ':' + id
    if (action === '~') summary += '(v' + from_version + '->v' + to_version + ')'
    if (prefix.length + summary.length > 220) summary = null
  }
  return summary === '' ? '' : prefix + (summary ?? Object.entries(counts).map(([action,n]) => action + n).join(' / '))
}

function stop(dbOrFile, config, input, binding) {
  if (binding?.role !== 'organizer' && typeof input.conversationId === 'string' && input.conversationId &&
      typeof input.transcriptPath === 'string' && input.transcriptPath) {
    if (binding?.no_capture || existsSync(noCaptureMarker(config.databaseFile, input.conversationId))) return {}
    const path = input.transcriptPath.replace(/^~[\\/]/, () => homedir() + '/')
    const owner = binding?.role === 'owner' && !input.parentConversationId && !input.agentName && !input.subagentDescriptor &&
      (!input.rootConversationId || input.rootConversationId === input.conversationId)
    captureStop(dbOrFile, { sourceSessionId:input.conversationId, authorRole:owner ? 'owner' : 'worker',
      scope: binding?.scope ?? scopeForSession(config, input.workspacePaths ?? [], input.conversationId),
      silent:config.initiative && process.env.PA_INITIATIVE_SILENT === '1',
      transcriptPath:path,unbound:!binding,purposes:binding?.scope === config.scope ? config.purposes : LOCAL })
  }
  return {}
}

async function run() {
  let raw = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) raw += chunk
  const input = JSON.parse(raw)
  if (isMemoryAgent(input.agentName) || isMemoryAgent(input.subagentDescriptor?.typeName)) return {}
  const args = process.argv.slice(2)
  const inferred = 'terminationReason' in input || 'executionNum' in input || 'fullyIdle' in input ? 'stop'
    : 'invocationNum' in input ? 'pre' : 'start'
  const event = args.length === 0 ? inferred : args.length === 2 && args[0] === '--event' ? args[1] : undefined
  if (!['start','pre','stop'].includes(event)) throw new Error('Invalid hook event')
  const config = settings()
  const id = input.conversationId
  const track = typeof id==='string' && id && config.mode==='daemon' &&
    (process.env.MEMORY_API_STYLE==='agy' || config.schedule.maxWaitMs>config.schedule.delayMs) &&
    !input.parentConversationId && !input.agentName && !input.subagentDescriptor &&
    !existsSync(noCaptureMarker(config.databaseFile,id))
  const activity = (db,active) => {
    const binding = db && session(db,id)
    if (binding?.no_capture || binding?.role==='organizer') return
    const scope = binding?.scope ?? scopeForSession(config,input.workspacePaths ?? [],id)
    const root = input.rootConversationId ?? process.env.MEMORY_ROOT_CONVERSATION_ID
    const owner = root===id || (!root && binding?.role==='owner')
    const hold = active && owner && typeof input.transcriptPath==='string' && input.transcriptPath &&
      hasNewRequest(db,scope,id,input.transcriptPath.replace(/^~[\\/]/,()=>homedir()+'/'))
    publishActivity(config.databaseFile,scope,id,active,config.schedule.maxWaitMs,Boolean(hold))
    if (db) drainActivity(db,scope)
  }
  let db, handled = false
  try {
    db = openDatabase(config.databaseFile, { busyTimeout: 25 })
    if (track && event==='pre') activity(db,true)
    const result = handleHook(db, config, input, event)
    handled = true
    // Publish Stop with its original authority before competing for a write lock.
    if (track && event==='stop') activity(db,input.fullyIdle===false)
    if (config.autoStart && (event === 'start' || event === 'stop' || config.workCaptured) &&
        !db.prepare('SELECT 1 FROM organizer_daemons WHERE scope=? AND active_until>?').get(config.scope,Date.now())) {
      const daemon = fileURLToPath(new URL('../organizer/daemon.mjs',import.meta.url))
      const child = spawn(process.execPath,[daemon,'--auto'],{detached:true,windowsHide:true,stdio:'ignore'})
      child.on('error',() => process.stderr.write('agent-memory: daemon unavailable\n'))
      child.unref()
    }
    return result
  } catch (error) {
    if ((error.errcode & 255) !== 5) throw error
    // If even the database could not open, preserve the boundary at worker authority.
    if (!handled && event==='stop') stop(config.databaseFile,config,input,null)
    if (!db && track && event!=='start') activity(null,event==='pre' || input.fullyIdle===false)
    return {}
  } finally {
    db?.close()
  }
}

// A plugin fault must not cancel a host model turn. Keep transcript data and local paths out of diagnostics.
const result = !hostActive() ? {} : await run().catch(() => {
  process.stderr.write('agent-memory: hook unavailable\n')
  return {}
})
process.stdout.write(JSON.stringify(result) + '\n')
