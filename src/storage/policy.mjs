// Only a local host can grant purposes. Unknown and pre-v6 evidence stays local.
export const LOCAL = 1, CLOUD = 2, RSI = 4, CORTEX = 8, TRAINING = 16
export const allPurposes = LOCAL | CLOUD | RSI | CORTEX | TRAINING
export const publicId = id => typeof id === 'string' && /^[\p{L}\p{N}_.-]{1,60}$/u.test(id)

export function allowed(purposes, destination) {
  return Boolean((purposes ?? LOCAL) & destination)
}

export function visible(record, scope, context, now, destination = LOCAL) {
  if (!record || record.deleted || record.scope !== scope || !allowed(record.purposes,destination)) return false
  if (record.kind !== 'fact') return record.kind === 'procedure'
  return (!record.context || record.context === context)
    && (!record.validFrom || Date.parse(record.validFrom) <= now)
    && (!record.validUntil || now < Date.parse(record.validUntil))
}

export function inheritedPurposes(sources, ...records) {
  return [...sources, ...records].reduce((mask, row) => row ? mask & (row.purposes ?? LOCAL) : mask, allPurposes)
}

// Explicit grants are necessary even when no pattern matches. Keep known local literals
// intact on disk and withhold the whole item instead of generating writable placeholders.
const privateLiteral = /(?:\b(?:10|127)\.\d{1,3}\.|\b192\.168\.|\b172\.(?:1[6-9]|2\d|3[01])\.|\b[A-Za-z]:[\\/]|\/(?:home|Users)\/|\b(?:password|api[_-]?key|access[_-]?token)["']?\s*[:=]\s*\S|(?:密码|口令)\s*[:：=]\s*\S|Bearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu
export function restrictPurposes(purposes, content) {
  return purposes !== LOCAL && privateLiteral.test(content) ? LOCAL : purposes
}
