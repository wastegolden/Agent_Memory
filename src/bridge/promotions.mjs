import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { publicTitle, visible } from '../retrieval/index.mjs'
import { isPublicTitle } from '../retrieval/terms.mjs'
import { LOCAL, RSI, publicId } from '../storage/policy.mjs'
import { openDatabase } from '../storage/database.mjs'
import { bridgeOptions, bridgeTarget } from './options.mjs'
import { memoryPending } from '../organizer/queue.mjs'

export function exportPromotions(options) {
  const purpose = options.purpose ?? 'local'
  if (!['local','rsi'].includes(purpose)) throw new Error('Invalid --purpose')
  const destination = purpose === 'local' ? LOCAL : RSI
  const {databaseFile, scope, context} = bridgeTarget(options)
  const db = openDatabase(databaseFile, {readOnly: true})
  try {
    db.exec('BEGIN')
    if (memoryPending(db,scope)) throw Error('MEMORY_PENDING')
    const {list_rev, long_rev} = db.prepare(`SELECT
      coalesce((SELECT rev FROM list_revisions WHERE scope=?),0) AS list_rev,
      coalesce((SELECT rev FROM long_revisions WHERE scope=?),0) AS long_rev`).get(scope, scope)
    const now = Date.now()
    const items = []
    const rows = db.prepare(`SELECT s.id AS shortId,s.title AS shortTitle,s.updated_at AS promotedAt,
      r.id AS longId,r.scope,r.kind,r.title,r.version,r.tags,r.deleted,r.context,r.purposes,
      r.valid_from AS validFrom,r.valid_until AS validUntil
      FROM short_items s JOIN long_records r ON r.scope=s.scope AND r.id=s.promoted_to
      WHERE s.scope=? AND s.status='promoted' AND s.promoted_to IS NOT NULL AND (s.purposes & ?)<>0 ORDER BY s.id`)
      .iterate(scope,destination)
    for (const row of rows) {
      if (!visible(row,scope,context,now,destination) || !publicId(row.shortId) || !publicId(row.longId)) continue
      const {shortId, shortTitle, promotedAt, longId, kind, version} = row
      items.push({shortId, shortTitle:isPublicTitle(shortTitle) ? shortTitle : 'Task', promotedAt, longId,
        kind, title:publicTitle(row), version, tags:JSON.parse(row.tags).filter(tag => typeof tag === 'string')})
    }
    db.exec('COMMIT')
    return {schemaVersion: 1, scope, list_rev, long_rev, exportedAt: new Date(now).toISOString(), items}
  } finally { db.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values} = parseArgs({options: {...bridgeOptions,purpose:{type:'string'}}})
    process.stdout.write(JSON.stringify(exportPromotions(values)) + '\n')
  } catch (error) {
    process.stderr.write('agent-memory promotions: snapshot unavailable\n')
    process.exitCode = 1
  }
}
