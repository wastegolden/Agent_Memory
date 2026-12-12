// Offline experiment. The host owns the database, task binding, limit, action class,
// validation and approval. Only read() and reportConflict() are exposed to a simulated worker.
import { createHash } from 'node:crypto'

const hash = text => createHash('sha256').update(text).digest('hex')

export function bindTask(db,{scope,taskInstance,context,ownerMax,exact = false,clock = Date.now}) {
  const key = [scope,taskInstance,context]
  db.exec(`CREATE TABLE IF NOT EXISTS task_observations (
    scope TEXT, task_instance TEXT, context TEXT, revision INTEGER NOT NULL,
    max_items INTEGER NOT NULL, expires_at INTEGER NOT NULL, template_hash TEXT NOT NULL,
    PRIMARY KEY(scope,task_instance,context)
  )`)
  const current = () => db.prepare(`SELECT revision,max_items AS maxItems,expires_at AS expiresAt,
    template_hash AS templateHash FROM task_observations WHERE scope=? AND task_instance=? AND context=?`).get(...key)
  return {
    observe({maxItems,expiresAt,template}) {
      if (!Number.isSafeInteger(maxItems) || maxItems < 1 || !Number.isSafeInteger(expiresAt) || expiresAt <= clock())
        throw new RangeError('Invalid observation')
      return db.prepare(`INSERT INTO task_observations VALUES (?,?,?,1,?,?,?)
        ON CONFLICT(scope,task_instance,context) DO UPDATE SET revision=revision+1,max_items=excluded.max_items,
        expires_at=excluded.expires_at,template_hash=excluded.template_hash RETURNING revision`)
        .get(...key,maxItems,expiresAt,hash(template)).revision
    },
    startWorker() {
      let seen,receipt
      return {
        worker: {
          read() {
            const state = current()
            seen = state?.revision
            if (!state || state.expiresAt <= clock()) return {status:'OBSERVATION_REQUIRED'}
            return {status:'OK',...state,maxItems:Math.min(ownerMax,state.maxItems),
              needsOwner:exact && state.maxItems < ownerMax}
          },
          reportConflict() {
            seen = undefined
            receipt = undefined
            return {status:'CHECK_REQUESTED'}
          },
        },
        // A local template check confers no permission to publish.
        validate({draft,template,approved = false}) {
          const state = current()
          if (!state || seen !== state.revision || state.expiresAt <= clock() || hash(template) !== state.templateHash ||
              !draft.startsWith(template)) return false
          receipt = {revision:state.revision,hash:hash(draft),approved}
          return true
        },
        beforeAction({effect,items,draft}) {
          if (effect === 'read') return 'ALLOW'
          const state = current()
          if (!state || state.expiresAt <= clock()) return 'OBSERVATION_REQUIRED'
          if (seen !== state.revision) return 'READ_OBSERVATION_REQUIRED'
          if (exact && state.maxItems < ownerMax) return 'OWNER_REQUIRED'
          if (!Number.isSafeInteger(items) || items < 1 || items > Math.min(state.maxItems,ownerMax) ||
              (exact && items !== ownerMax)) return 'LIMIT_VIOLATION'
          if (effect === 'reversible') return 'ALLOW'
          if (effect !== 'external' || receipt?.revision !== state.revision || receipt.hash !== hash(draft))
            return 'VALIDATED_DRAFT_REQUIRED'
          return receipt.approved ? 'ALLOW' : 'OWNER_REQUIRED'
        },
      }
    },
  }
}
