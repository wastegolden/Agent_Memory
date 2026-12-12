import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { openDatabase } from '../storage/database.mjs'
import { CommitService } from '../storage/commit.mjs'
import { detailKey, organizerDetail, pullForOrganizer } from './contract.mjs'
import { deferBatch, pendingScopes } from './queue.mjs'
import { settings } from './settings.mjs'
import { providerConfig, propose } from './provider.mjs'
import { backlog, maintain } from './maintenance.mjs'

export async function runDaemon({env = process.env, once = false, signal, onRound} = {}) {
  const config = settings(env)
  if (config.mode !== 'daemon') throw new Error('Set MEMORY_MODE=daemon to run this consumer')
  const provider = providerConfig(env)
  const {destination} = provider
  const db = openDatabase(config.databaseFile)
  const service = new CommitService(db,{capacity:config.capacity,destination,isolated:true})
  const consumerId = 'daemon-' + randomUUID()
  try {
    do {
      let scopes
      const captured = new Map()
      try { scopes = pendingScopes(db,{scope:config.scope,destination,captured}) }
      catch (error) {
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
          batch = pullForOrganizer(db,{scope,consumerId,context:config.context,destination,groupByRole:true,metrics})
          if (batch) {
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
          if (signal?.aborted) throw error
          if (batch) deferBatch(db,batch.batchId,consumerId)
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
  } finally { db.close() }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const stop = new AbortController()
  process.once('SIGTERM', () => stop.abort())
  process.once('SIGINT', () => stop.abort())
  const once = process.argv.includes('--once')
  runDaemon({once,signal:stop.signal,onRound:reports => {
    if (!once || reports.some(r => r.error)) console.error(JSON.stringify({scopes:reports}))
  }})
    .then(result => { if (result) console.log(JSON.stringify(result)) })
    .catch(error => {
      if (stop.signal.aborted) return
      // JSON parser errors may quote model-produced text.
      console.error('Organizer unavailable. Check mode, endpoint, scope and permissions.')
      process.exitCode = 1
    })
}
