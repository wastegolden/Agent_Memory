import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { settings } from '../organizer/settings.mjs'
import { activeCue, currentCue, hasInitiative, listCues, settleCue } from '../storage/initiative.mjs'
import { saveBelief } from '../storage/beliefs.mjs'
import { foregroundBusy, memoryPending, reviewBusy } from '../organizer/queue.mjs'

export const supportsBeliefs = true

const reviewLeaseMs = 120_000
const locked = error=>[5,6].includes(error.errcode & 255)

// Only the holder keeps an idle connection. There is no open transaction
// during transport. Each short renewal and release is fenced by the token.
function reservation(db,scope,token) {
  const renew = db.prepare('UPDATE memory_review_slots SET lease_until=? WHERE scope=? AND token=? AND lease_until>?')
  const drop = db.prepare('DELETE FROM memory_review_slots WHERE scope=? AND token=?')
  let closed = false
  const timer = setInterval(()=>{
    try {
      const now = Date.now()
      if (!renew.run(now+reviewLeaseMs,scope,token,now).changes) release()
    } catch (error) {
      if (!locked(error)) release()
    }
  },reviewLeaseMs/4).unref()

  function release() {
    if (closed) return
    closed = true
    clearInterval(timer)
    function remove(attempt) {
      try { drop.run(scope,token) }
      catch (error) {
        // A foreground write takes priority. Don't block its completion or
        // let a delayed cleanup delete a different holder's reservation.
        if (locked(error) && attempt<4) {
          setTimeout(remove,100 * 2**attempt,attempt+1).unref()
          return
        }
      }
      db.close()
    }
    remove(0)
  }
  return {status:'OK',release}
}

export function tryReserveReview(env) {
  if (env?.PA_INITIATIVE!=='1' || !env.MEMORY_SCOPE?.trim()) return {status:'DISABLED'}
  const {scope,databaseFile} = settings(env)
  let db, held
  try {
    // SQLite mode=rw also prevents recreation if the database disappears during open.
    db = new DatabaseSync(pathToFileURL(databaseFile).href+'?mode=rw',{timeout:50})
    if (db.prepare('PRAGMA user_version').get().user_version!==7) return {status:'NOT_FOUND'}
    // Serialize the decision with pullBatch, not with merely queued material.
    db.exec('BEGIN IMMEDIATE')
    if (memoryPending(db,scope)) return {status:'MEMORY_PENDING'}
    if (foregroundBusy(db,scope) || reviewBusy(db,scope) || db.prepare(`SELECT 1 FROM memory_queue
      WHERE scope=? AND done=0 AND batchId IS NOT NULL AND leaseUntil>? LIMIT 1`).get(scope,Date.now()))
      return {status:'BUSY'}
    const token = randomUUID()
    db.exec(`CREATE TABLE IF NOT EXISTS memory_review_slots (
      scope TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL, lease_until INTEGER NOT NULL
    ) WITHOUT ROWID`)
    db.prepare('INSERT OR REPLACE INTO memory_review_slots(scope,token,pid,lease_until) VALUES(?,?,?,?)')
      .run(scope,token,process.pid,Date.now()+reviewLeaseMs)
    // Hook markers can arrive while we hold the SQLite writer lock.
    if (memoryPending(db,scope)) return {status:'MEMORY_PENDING'}
    if (foregroundBusy(db,scope)) return {status:'BUSY'}
    db.exec('COMMIT')
    held = reservation(db,scope,token)
    return held
  } catch (error) {
    if (locked(error)) return {status:'BUSY'}
    if ([14,26].includes(error.errcode & 255)) return {status:'NOT_FOUND'}
    throw error
  } finally {
    if (db?.isTransaction) db.exec('ROLLBACK')
    if (!held) db?.close()
  }
}

function withCues(env, readOnly, fallback, action) {
  if (env.PA_INITIATIVE !== '1' || !env.MEMORY_SCOPE?.trim()) return fallback
  const config = settings(env)
  if (!existsSync(config.databaseFile)) return fallback
  // Opening the bridge must never initialize or migrate a database.
  const db = new DatabaseSync(config.databaseFile,{readOnly,timeout:100})
  try {
    return hasInitiative(db) && !memoryPending(db,config.scope) ? action(db,config) : fallback
  } finally {
    db.close()
  }
}

export function listWakeCues(env) {
  return withCues(env,true,[],listCues)
}

export function listReviewCues(env) {
  return withCues(env,true,[],(db,config) => listCues(db,config,true))
}

export function isCueCurrent(env, cueId) {
  return typeof cueId === 'string' && withCues(env,true,false,(db,config) => currentCue(db,config,cueId))
}

export function settleWakeCue(env, cueId, outcome, belief, sessionId) {
  if (typeof cueId !== 'string' || !['done','wait'].includes(outcome))
    return {status:belief===undefined ? 'STALE' : 'INVALID_ARGUMENT'}
  if (belief !== undefined && (env.PA_INITIATIVE !== '1' || env.PA_BELIEFS !== '1')) return {status:'INVALID_ARGUMENT'}
  return withCues(env,false,{status:'STALE'},(db,config) => {
    if (belief === undefined) return settleCue(db,config,cueId,outcome)
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = activeCue(db,config,cueId)
      if (!row) return {status:'STALE'}
      const receipt = saveBelief(db,config,row,outcome,belief,sessionId)
      if (!receipt.beliefSaved) return receipt
      const settled = settleCue(db,config,cueId,outcome)
      if (settled.status !== 'OK') return settled
      db.exec('COMMIT')
      return receipt
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK')
    }
  })
}
