import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { CLOUD, LOCAL, RSI, CORTEX, TRAINING } from '../storage/policy.mjs'

// A bridge can receive an explicit --db even when the host uses default paths.
export function assertSeparateDirectory(directory, env = process.env) {
  const other = env.PA_MEMORY_DATA_DIR || join(homedir(), '.pa-c-memory')
  if (relative(directory, other) === '' || (existsSync(directory) && existsSync(other) &&
      relative(realpathSync.native(directory), realpathSync.native(other)) === ''))
    throw new Error('PA and standalone memory require distinct data directories')
}

export function settings(env = process.env) {
  // PLUGIN_DATA is injected into MCP servers, but hooks and standalone daemons
  // also need the same default without having to discover a running host.
  const directory = env.MEMORY_DATA_DIR || join(homedir(), '.agent-memory')
  if (!isAbsolute(directory)) throw new Error('MEMORY_DATA_DIR must be absolute')
  assertSeparateDirectory(directory,env)
  const mode = env.MEMORY_MODE || 'daemon'
  if (!['subagent', 'daemon'].includes(mode)) throw new Error('Invalid MEMORY_MODE')
  const capacity = Number(env.MEMORY_CAPACITY || 18)
  if (!Number.isInteger(capacity) || capacity < 15 || capacity > 20) throw new Error('Invalid MEMORY_CAPACITY')
  const scope = env.MEMORY_SCOPE?.trim() || undefined
  const recipient = env.MEMORY_RECIPIENT || 'cloud'
  if (!['local','cloud'].includes(recipient)) throw new Error('Invalid MEMORY_RECIPIENT')
  const grants = new Map([['local',LOCAL],['cloud',CLOUD],['rsi',RSI],['cortex',CORTEX],['training',TRAINING]])
  let purposes = LOCAL
  for (const token of (env.MEMORY_CAPTURE_PURPOSES || 'local').split(',').map(s => s.trim())) {
    if (!grants.has(token)) throw new Error('Invalid MEMORY_CAPTURE_PURPOSES')
    purposes |= grants.get(token)
  }
  if (purposes !== LOCAL && !scope) throw new Error('Shared capture requires MEMORY_SCOPE')
  const dedicated = mode === 'daemon' && env.MEMORY_API_STYLE === 'agy'
  const batchSeconds = Number(env.MEMORY_BATCH_SECONDS ?? (dedicated ? 300 : 0))
  const maxWaitSeconds = Number(env.MEMORY_MAX_WAIT_SECONDS ?? (dedicated ? Math.max(batchSeconds,600) : batchSeconds))
  if (![batchSeconds,maxWaitSeconds].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 86400) ||
      maxWaitSeconds < batchSeconds) throw new Error('Invalid memory scheduling interval')
  const schedule = {delayMs:batchSeconds*1000,maxWaitMs:maxWaitSeconds*1000}
  const autoStart = dedicated && !!scope && env.MEMORY_ALLOW_CLOUD === '1' && env.MEMORY_AUTOSTART !== '0'
  const initiative = env.PA_INITIATIVE === '1'
  const beliefs = initiative && env.PA_BELIEFS === '1'
  return { databaseFile: join(directory, 'memory.sqlite'), mode, capacity, scope, purposes, schedule, autoStart,
    initiative, beliefs, influence: beliefs && env.PA_BELIEF_INFLUENCE === '1', crossTask: beliefs && env.PA_CROSS_TASK === '1',
    workSleep: initiative && env.PA_WORK_SLEEP === '1',
    reviewReuse: beliefs && env.PA_CROSS_TASK==='1' && env.PA_WORK_SLEEP==='1' && env.PA_REVIEW_REUSE==='1',
    destination: recipient === 'local' ? LOCAL : CLOUD, context: env.MEMORY_CONTEXT?.trim() || undefined }
}

export function scopeForSession(config, workspacePaths, conversationId) {
  if (config.scope) return config.scope
  const roots = [...new Set((workspacePaths ?? []).map(path => {
    const absolute = resolve(path)
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute
  }))].sort()
  const label = roots.length ? 'workspace' : 'session'
  const key = roots.length ? JSON.stringify(roots) : conversationId
  return label + '-' + createHash('sha256').update(key).digest('hex')
}
