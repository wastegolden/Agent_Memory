import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { openDatabase } from '../storage/database.mjs'
import { CommitService } from '../storage/commit.mjs'
import { detailKey, organizerDetail, pullForOrganizer } from './contract.mjs'
import { deferBatch, pendingScopes } from './queue.mjs'
import { settings } from './settings.mjs'
import { providerConfig, propose } from './provider.mjs'
import { agySession } from './agy.mjs'
import { backlog, maintain } from './maintenance.mjs'

export async function runDaemon({env = process.env, once = false, auto = false, signal, onRound} = {}) {
  const config = settings(env)
  if (config.mode !== 'daemon') throw new Error('Set MEMORY_MODE=daemon to run this consumer')
  const provider = providerConfig(env)
  const {destination} = provider
  const db = openDatabase(config.databaseFile)
  const service = new CommitService(db,{capacity:config.capacity,destination,isolated:true})
  const consumerId = 'daemon-' + randomUUID()
  let renewAt = 0, idleSince = Date.now()
  try {
    do {
      let scopes
      const captured = new Map()
      try {
        // Several work conversations can wake the same consumer. Only its owner opens agy.
        const now = Date.now()
        if (provider.style === 'agy' && renewAt &&
            !db.prepare('SELECT 1 FROM organizer_daemons WHERE scope=? AND consumer_id=?').get(config.scope,consumerId)) break
        if (provider.style === 'agy' && now >= renewAt) {
          const lease = db.prepare(`INSERT INTO organizer_daemons VALUES(?,?,?)
            ON CONFLICT(scope) DO UPDATE SET consumer_id=excluded.consumer_id,active_until=excluded.active_until
            WHERE consumer_id=excluded.consumer_id OR active_until<=?`)
            .run(config.scope,consumerId,now+120_000,now)
          if (!lease.changes) return {status:'BUSY'}
          renewAt = now+20_000
        }
        scopes = pendingScopes(db,{scope:config.scope,destination,captured})
        if (scopes.length) idleSince = now
        if (auto && now-idleSince >= 600_000 && !db.prepare(`SELECT 1 FROM memory_queue
          WHERE done=0 AND scope=? AND (purposes & ?)<>0 LIMIT 1`).get(config.scope,destination)) break
      } catch (error) {
        if ((error.errcode & 255) !== 5 || once) throw error
        await sleep(2_000,undefined,{signal})
        continue
      }
      const reports = []
      let firstError
      // One batch per eligible scope, including --once. A failed scope cannot starve its neighbors.
      for (const scope of scopes) {
        if (signal?.aborted) break
        const metrics = {scope,stopsDrained:captured.get(scope) ?? 0,calls:0,requestBytes:0,modelBytes:0,completed:0}
        let batch
        try {
          metrics.before = backlog(db,scope)
          metrics.expired = maintain(db,scope).expired
          batch = pullForOrganizer(db,{scope,consumerId,context:config.context,destination,groupByRole:true,
            schedule:once ? undefined : config.schedule,metrics})
          if (batch) {
            if (provider.style === 'agy') provider.session ??= agySession(provider.model)
            const deadline = AbortSignal.timeout(90_000)
            const timeout = signal ? AbortSignal.any([signal,deadline]) : deadline
            const opened = []
            let answer = await propose(batch,provider,timeout,metrics)
            if (answer?.requests) {
              if (!Array.isArray(answer.requests) || !answer.requests.length || answer.requests.length > 32 ||
                  answer.operations !== undefined) throw new Error('Invalid detail request')
              const details = answer.requests.map(query => {
                const detail = organizerDetail(db,{...batch,scope},query,destination)
                if (!detail) throw new Error('Unknown detail')
                opened.push(detailKey(query))
                return {kind:query.kind,detail}
              })
              answer = await propose(batch,provider,timeout,metrics,details)
            }
            if (!Array.isArray(answer?.operations) || answer.requests !== undefined)
              throw new Error('Invalid organizer response')
            const result = service.commit({scope,batchId:batch.batchId,proposalId:batch.batchId,
              operations:answer.operations},consumerId,{opened})
            if (result.status !== 'COMMITTED') throw new Error('Organizer commit ' + result.status)
            metrics.completed = batch.events.length
          }
        } catch (error) {
          if (batch) deferBatch(db,batch.batchId,consumerId)
          await provider.session?.discard()
          if (signal?.aborted) throw error
          // Model output, URLs, paths and raw parser errors stay out of logs.
          const reason = /^Organizer commit [A-Z_]+$/.test(error.message) ? error.message : 'Organizer batch pending for retry'
          metrics.error = reason
          firstError ??= new Error(reason)
        }
        metrics.after = backlog(db,scope)
        metrics.netConsumed = metrics.completed - (metrics.enqueued ?? 0)
        reports.push(metrics)
      }
      if (reports.length) onRound?.(reports)
      if (once) {
        if (firstError) throw firstError
        return reports.length ? {status:reports.some(row => row.completed) ? 'COMMITTED' : 'IDLE',scopes:reports} : {status:'IDLE'}
      }
      if (!signal?.aborted) await sleep(2_000,undefined,{signal})
    } while (!signal?.aborted)
  } finally {
    if (provider.style === 'agy')
      db.prepare('DELETE FROM organizer_daemons WHERE scope=? AND consumer_id=?').run(config.scope,consumerId)
    db.close()
    await provider.session?.close()
  }
}

async function main() {
  if (process.argv.includes('--stop')) {
    const config = settings()
    if (!config.scope) throw Error('A scope is required')
    const db = openDatabase(config.databaseFile)
    const stopped = db.prepare('DELETE FROM organizer_daemons WHERE scope=?').run(config.scope).changes
    db.close()
    return {status:stopped ? 'STOP_REQUESTED' : 'IDLE'}
  }
  const stop = new AbortController()
  process.once('SIGTERM', () => stop.abort())
  process.once('SIGINT', () => stop.abort())
  const once = process.argv.includes('--once')
  return runDaemon({once,auto:process.argv.includes('--auto'),signal:stop.signal,onRound:reports => {
    if (reports.some(r => r.error || (!once && !r.waiting))) console.error(JSON.stringify({scopes:reports}))
  }}).catch(error => { if (!stop.signal.aborted) throw error })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main()
    .then(result => { if (result) console.log(JSON.stringify(result)) })
    .catch(() => {
      // JSON parser errors may quote model-produced text.
      console.error('Organizer unavailable. Check mode, endpoint, scope and permissions.')
      process.exitCode = 1
    })
}
