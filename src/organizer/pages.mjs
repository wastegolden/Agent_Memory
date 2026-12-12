import { createHash } from 'node:crypto'
import { detailKey, organizerDetail, organizerView, pullForOrganizer } from './contract.mjs'
import { requireLease } from './queue.mjs'
import { allowed } from '../storage/policy.mjs'

export const frameBudget = 24 * 1024
export const toolFrame = (id,value,isError = false) => JSON.stringify({jsonrpc:'2.0',id,result:{
  content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value,isError,
}}) + '\n'

// One lease carries one ordered stream at a time. Regenerate it from local data and verify
// the digest on resume, so a model cannot acknowledge a changed snapshot by skipping pages.
export function pullPage(db, request, args, id) {
  const {scope,consumerId,destination} = request
  const {batchId,kind,version,offset = 0} = args
  let batch, state, value, key = 'batch'
  if (!batchId) {
    if (Object.keys(args).length) return {status:'INVALID_INPUT'}
    batch = pullForOrganizer(db,{...request,bindRole:true,groupByRole:true})
    if (!batch || batch.status) return batch ?? {batch:null}
    value = {batch}
  } else {
    const events = requireLease(db,{scope,consumerId,batchId})
    if (events.some(e => !allowed(e.purposes,destination))) return {status:'FORBIDDEN'}
    const view = organizerView(db,{batchId,scope,events,leaseUntil:db.prepare(
      'SELECT leaseUntil FROM memory_queue WHERE id=?').get(events[0].id).leaseUntil},request)
    batch = view
    value = {batch}
  }
  const binding = db.prepare('SELECT * FROM organizer_sessions WHERE consumer_id=? AND batch_id=?')
    .get(consumerId,batch.batchId)
  if (!binding || binding.scope !== scope || binding.author_role !== batch.events[0].authorRole)
    return {status:'FRESH_ORGANIZER_REQUIRED'}
  state = JSON.parse(binding.page)
  if (kind) {
    if (!args.id || !version || !batchId) return {status:'INVALID_INPUT'}
    key = detailKey(args)
    if (state && state.key !== key) return {status:'PAGE_REQUIRED'}
    const detail = organizerDetail(db,{...batch,scope},args,destination)
    if (!detail) return {status:'NOT_FOUND'}
    value = {batchId,kind,detail}
  } else if (args.id || version) return {status:'INVALID_INPUT'}
  if (offset && (state?.key !== key || state.next !== offset)) return {status:'PAGE_REQUIRED'}

  const opened = new Set(JSON.parse(binding.opened))
  let nextPage = null
  if (offset || Buffer.byteLength(toolFrame(id,value)) > frameBudget) {
    const json = JSON.stringify(value)
    const digest = createHash('sha256').update(json).digest('hex')
    if (offset && state.digest !== digest) return {status:'PAGE_CHANGED'}
    const page = end => ({page:{batchId:batch.batchId,offset,next:end < json.length ? end : null,
      chunk:json.slice(offset,end), ...(kind && {kind,id:args.id,version})}})
    // Count the full wire frame, including escaping of the text inside both MCP result fields.
    let low = offset, high = Math.min(json.length,offset + frameBudget)
    while (low < high) {
      const mid = Math.ceil((low + high)/2)
      if (Buffer.byteLength(toolFrame(id,page(mid))) <= frameBudget) low = mid
      else high = mid - 1
    }
    if (/[\uD800-\uDBFF]/u.test(json[low-1])) low--
    if (low <= offset) return {status:'INVALID_INPUT'}
    value = page(low)
    if (low < json.length) nextPage = JSON.stringify({key,digest,next:low})
  }
  if (kind && !nextPage) opened.add(key)
  db.prepare('UPDATE organizer_sessions SET page=?,opened=? WHERE consumer_id=? AND batch_id=?')
    .run(nextPage,JSON.stringify([...opened]),consumerId,batch.batchId)
  return value
}
