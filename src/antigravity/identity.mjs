export const pluginId = 'agent-memory'
export const organizerName = 'memory-organizer'

// Both editions may be installed. Decide before opening a DB, claiming a session or advertising tools.
export function hostActive(env = process.env) {
  if (env.MEMORY_ORGANIZER_CHILD === '1') return false
  const selected = env.MEMORY_ACTIVE_PLUGIN?.trim() ||
    (env.PA_MEMORY_PLUGIN_ROOT?.trim() || env.PA_MEMORY_DATA_DIR?.trim() ? 'pa-c-memory' : 'agent-memory')
  return selected === pluginId
}

const reserved = new Set(['memory-organizer', 'pa-memory-organizer', 'memory-curator', 'pa-memory-curator'])
export const isMemoryAgent = name => reserved.has(name)
