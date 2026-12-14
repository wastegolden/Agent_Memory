import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { foregroundBusy, memoryPending } from '../organizer/queue.mjs'
import { settings } from '../organizer/settings.mjs'
import { hasInitiative } from '../storage/initiative.mjs'
import { bindPrediction, queueReceipt } from '../storage/influence.mjs'

// Local operator API only. Neither the foreground MCP nor a proposal can set a state.
function write(env, input, {now = Date.now()} = {}, operation) {
  const config = settings(env)
  if (!config.influence || !config.scope) return {status:'DISABLED'}
  if (!input || !Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime()))
    return {status:'INVALID_ARGUMENT'}
  if (!existsSync(config.databaseFile)) return {status:'STALE'}
  const db = new DatabaseSync(config.databaseFile,{timeout:100})
  try {
    db.exec('BEGIN IMMEDIATE')
    if (!hasInitiative(db)) return {status:'STALE'}
    if (memoryPending(db,config.scope)) return {status:'MEMORY_PENDING'}
    if (operation===bindPrediction && foregroundBusy(db,config.scope)) return {status:'BUSY'}
    const result = operation(db,config,input,now)
    if (result.status!=='OK') return result
    if (memoryPending(db,config.scope) || (operation===bindPrediction && foregroundBusy(db,config.scope)))
      return {status:'BUSY'}
    db.exec('COMMIT')
    return result
  } catch (error) {
    if ((error.errcode & 255)===5) return {status:'BUSY'}
    throw error
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}

export function bindBeliefPrediction(env, prediction, options) {
  return write(env,prediction,options,bindPrediction)
}

export function submitBeliefReceipt(env, reference, options) {
  return write(env,reference,options,queueReceipt)
}
