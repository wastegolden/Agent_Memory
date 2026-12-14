import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { capturePending, foregroundBusy, memoryPending, reviewBusy } from '../organizer/queue.mjs'

function blocked(db,identity,readOnly) {
  const {scope,destination} = identity
  if (memoryPending(db,scope)) return {status:'MEMORY_PENDING'}
  if (!readOnly && (foregroundBusy(db,scope) || reviewBusy(db,scope) || capturePending(db,scope) || db.prepare(`SELECT 1 FROM memory_queue
      WHERE scope=? AND done=0 AND (purposes & ?)<>0
      UNION ALL SELECT 1 FROM transcript_cursor WHERE scope=? AND consumed<captured LIMIT 1`)
    .get(scope,destination,scope))) return {status:'BUSY'}
}

// One brief transaction per call. Never hold a queue lease or SQLite lock while
// a model reviews a batch. The next call rechecks both the foreground and sources.
export function accessMemory(identity,readOnly,operation) {
  if (!identity.scope) return {status:'DISABLED'}
  if (!existsSync(identity.databaseFile)) return {status:'NOT_FOUND'}
  const db = new DatabaseSync(identity.databaseFile,{readOnly,timeout:100})
  try {
    if (db.prepare('PRAGMA user_version').get().user_version!==7) return {status:'NOT_FOUND'}
    db.exec(readOnly?'BEGIN':'BEGIN IMMEDIATE')
    const gate = blocked(db,identity,readOnly)
    if (gate) return gate
    const result = operation(db,identity,Date.now())
    const changed = blocked(db,identity,readOnly)
    if (changed) return changed
    if (result.status==='OK' || result.status==='IDLE') db.exec('COMMIT')
    return result
  } catch (error) {
    if ((error.errcode & 255)===5) return {status:'BUSY'}
    throw error
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}
