import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { openDatabase } from '../storage/database.mjs'
import { CommitService } from '../storage/commit.mjs'
import { hasInitiative } from '../storage/initiative.mjs'
import { detailKey, organizerDetail, pullForOrganizer } from './contract.mjs'
import { deferBatch, pendingScopes, yieldBatch } from './queue.mjs'
import { settings } from './settings.mjs'
import { providerConfig, propose } from './provider.mjs'
import { agySession } from './agy.mjs'
import { backlog, maintain } from './maintenance.mjs'
import { replayOnce } from './replay.mjs'

export async function runDaemon({env = process.env, once = false, auto = false, signal, onRound} = {}) {
  const config = settings(env)
  if (config.mode !== 'daemon') throw new Error('Set MEMORY_MODE=daemon to run this consumer')
  const provider = providerConfig(env)
  const {destination} = provider
  const db = openDatabase(config.databaseFile)
  const service = new CommitService(db,{capacity:config.capacity,destination,isolated:true,initiative:config.initiative,
    crossTask:config.crossTask,workSleep:config.workSleep,context:config.context})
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
        let batch, watch, interrupted
        try {
          metrics.before = backlog(db,scope)
          metrics.expired = maintain(db,scope).expired
          batch = pullForOrganizer(db,{scope,consumerId,context:config.context,destination,groupByRole:true,
            initiative:config.initiative,workSleep:config.workSleep,schedule:once ? undefined : config.schedule,metrics})
          if (batch) {
            if (provider.style === 'agy') provider.session ??= agySession(provider.model)
            const signals = [AbortSignal.timeout(90_000)]
            if (signal) signals.push(signal)
            // The one serial agy slot should not wait out a slow reply after the
            // foreground has already reclaimed this lease. Only watch this call.
            if (provider.style==='agy') {
              interrupted = new AbortController()
              signals.push(interrupted.signal)
              const leased = db.prepare('SELECT 1 FROM memory_queue WHERE batchId=? AND done=0 LIMIT 1')
              watch = setInterval(()=>{
                if (!leased.get(batch.batchId)) interrupted.abort()
              },500)
            }
            const timeout = AbortSignal.any(signals)
            const submit = (answer, opened = []) => {
              if (!Array.isArray(answer?.operations) || answer.requests !== undefined)
                throw new Error('Invalid organizer response')
              const proposal = {scope,batchId:batch.batchId,proposalId:batch.batchId,operations:answer.operations}
              let result = service.commit(proposal,consumerId,{opened})
              // A re-leased batch may contain both superseded and independent work.
              // Only drop operations proved stale by the persisted owner cutoff.
              while (result.status==='STALE_EVIDENCE' && result.path==='superseded') {
                proposal.operations = proposal.operations.filter((_,i)=>i!==result.opIndex)
                result = service.commit(proposal,consumerId,{opened})
              }
              return result
            }
            const first = await propose(batch,provider,timeout,metrics)
            let requests = first?.requests, result
            if (requests === undefined) {
              result = submit(first)
              // DETAIL_REQUIRED follows the evidence, authority and version checks. The write rolled back.
              const [op] = first.operations
              if (result.status === 'DETAIL_REQUIRED' && first.operations.length === 1 &&
                  ['long.remove','verify.cancel'].includes(op.type)) {
                requests = [{kind:'long',id:op.id,version:op.expectedVersion}]
                batch.instructions += `\nThe operation has not been applied. Verify it against the supplied details and evidence. Return the same ${op.type} only if supported. Otherwise return {"operations":[]}.`
              }
            } else if (!Array.isArray(requests) || !requests.length || requests.length > 32 ||
                first.operations !== undefined) throw new Error('Invalid detail request')
            if (requests && yieldBatch(db,scope,batch.batchId)) {
              result = {status:'LEASE_LOST'}
            } else if (requests) {
              const details = requests.map(query => {
                const detail = organizerDetail(db,{...batch,scope},query,destination)
                if (!detail) throw new Error('Unknown detail')
                return {kind:query.kind,detail}
              })
              const reviewed = await propose(batch,provider,timeout,metrics,details)
              if (result?.status === 'DETAIL_REQUIRED' && !isDeepStrictEqual(reviewed?.operations,first.operations))
                throw new Error('Removal not confirmed')
              result = submit(reviewed,requests.map(detailKey))
            }
            if (result.status==='LEASE_LOST') {
              metrics.waiting = 'yielded'
              await provider.session?.discard()
            } else {
              if (result.status !== 'COMMITTED') throw new Error('Organizer commit ' + result.status)
              metrics.completed = batch.events.length
            }
          }
        } catch (error) {
          if (batch) deferBatch(db,batch.batchId,consumerId)
          await provider.session?.discard()
          if (signal?.aborted) throw error
          if (interrupted?.signal.aborted) metrics.waiting = 'yielded'
          else {
            // Model output, URLs, paths and raw parser errors stay out of logs.
            const reason = /^Organizer commit [A-Z_]+$/.test(error.message) ? error.message : 'Organizer batch pending for retry'
            metrics.error = reason
            firstError ??= new Error(reason)
          }
        } finally {
          clearInterval(watch)
        }
        metrics.after = backlog(db,scope)
        metrics.netConsumed = metrics.completed - (metrics.enqueued ?? 0)
        reports.push(metrics)
      }
      if (config.initiative && !signal?.aborted && hasInitiative(db)) {
        const waiting = config.scope ? [config.scope] :
          db.prepare('SELECT DISTINCT scope FROM memory_replay ORDER BY scope').all().map(row => row.scope)
        for (const scope of waiting) {
          const review = replayOnce(db,{...config,scope},{mode:once ? 'idle' : 'auto'})
          if (review.status !== 'OK') continue
          const report = reports.find(row => row.scope === scope)
          if (report) report.review = review
          else reports.push({scope,completed:0,calls:0,review})
          break
        }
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
