import { dirname, resolve } from 'node:path'
import { assertSeparateDirectory, scopeForSession, settings } from '../organizer/settings.mjs'

export const bridgeOptions = {
  scope: {type: 'string'}, workspace: {type: 'string'}, db: {type: 'string'}, context: {type: 'string'},
}

export function bridgeTarget({scope, workspace, db, context = ''}) {
  if ((scope === undefined) === (workspace === undefined) || typeof (scope ?? workspace) !== 'string' ||
      !(scope ?? workspace).trim()) throw new Error('Specify one non-empty --scope or --workspace')
  if (db !== undefined && (typeof db !== 'string' || !db.trim())) throw new Error('--db requires a file path')
  if (typeof context !== 'string') throw new Error('--context requires a string')
  const config = settings()
  if (db && db !== ':memory:') assertSeparateDirectory(dirname(resolve(db)))
  return {scope: scope?.trim() ?? scopeForSession(config, [workspace], ''), databaseFile: db ?? config.databaseFile,
    context: context.trim()}
}
