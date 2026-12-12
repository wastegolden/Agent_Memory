import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { openDatabase, listShort, readShort } from '../storage/database.mjs'
import { CommitService } from '../storage/commit.mjs'
import { MemorySearch } from '../retrieval/index.mjs'
import { frameBudget, pullPage, toolFrame } from '../organizer/pages.mjs'
import { allowed } from '../storage/policy.mjs'
import { settings } from '../organizer/settings.mjs'
import { agentNameOf, organizerSession, session } from './sessions.mjs'

const string = { type: 'string', minLength: 1 }
const runId = {...string,maxLength:128}
const schema = (properties = {}, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })
const tools = process.env.MEMORY_ORGANIZER_CHILD === '1' ? [] : [
  { name: 'short_term_list', description: 'List the current scoped short-term directory.', inputSchema: schema() },
  { name: 'short_term_read', description: 'Read a scoped short-term item by ID.', inputSchema: schema({ id: string }) },
  { name: 'search', description: 'Search for short titles and session-bound handles. On REFINE_QUERY, search one specific term at a time. Stop on NO_EVIDENCE.',
    inputSchema: schema({ text: { type: 'string', maxLength: 256 }, scope: string, context: { type: 'string' },runId }, ['text']) },
  { name: 'read', description: 'Read authorized evidence for a handle returned by search.',
    inputSchema: schema({ handle: string, version: { type: 'integer', minimum: 1 },runId }, ['handle']) },
  { name: 'report_use', description: 'Pin an opened memory version actually used by this run. Read with the same runId first.',
    inputSchema: schema({handle:string,runId}) },
  { name: 'report_outcome', description: 'Report a procedure run using its search handle. Mark outwardDone if a step with external effects was reached.',
    inputSchema: schema({ handle: string, runId, status: { type: 'string', enum: ['ok','failed','fallback'] },
      failedStep: { type: 'integer', minimum: 1 }, outwardDone: { type: 'boolean' },
      detail: { type: 'string', maxLength: 240 } }, ['handle','status']) },
  { name: 'organizer_pull_batch', description: 'Organizer only. Claim evidence and receive the current proposal contract.',
    inputSchema: schema({batchId:string, kind:{type:'string',enum:['short','long']},id:string,
      version:{type:'integer',minimum:1},offset:{type:'integer',minimum:0}},[]) },
  { name: 'organizer_commit', description: 'Organizer only. Commit a proposal for the batch under its lease. Follow the operation contract returned by organizer_pull_batch.',
    inputSchema: schema({ batchId: string, proposalId: string, operations: { type: 'array', items: { type: 'object' } } }) },
]

const config = settings()
let reader, search, writer, attestor, commits
let initialized = false
const forbidden = { status: 'FORBIDDEN' }

function publicIdentity(db, id, meta) {
  let bound = session(db, id)
  if (bound?.role === 'reader' && !bound.no_capture && !agentNameOf(meta) &&
      meta['antigravity.google/root_conversation_id'] === id && !meta['antigravity.google/parent_conversation_id']) {
    try {
      const writable = db === writer ? writer : (attestor ??= openDatabase(config.databaseFile, { busyTimeout: 50 }))
      writable.prepare("UPDATE session_roles SET role='owner' WHERE conversationId=? AND role='reader' AND no_capture=0").run(id)
      bound = session(writable, id)
    } catch (error) {
      // Reads can proceed while another writer holds the lock.
      if ((error.errcode & 255) !== 5) throw error
    }
  }
  if (!bound || bound.role === 'organizer') return null
  const owner = bound.role === 'owner' && !bound.no_capture && !agentNameOf(meta)
  return { sessionId: id, scope: bound.scope, context: config.context, authorRole: owner ? 'owner' : 'worker',
    destination:config.destination, noCapture:Boolean(bound.no_capture) }
}

function call(tool, args, meta, rpcId) {
  const id = meta?.['antigravity.google/conversation_id']
  if (typeof id !== 'string' || !id) return forbidden
  const organizes = tool.name.startsWith('organizer_')
  const agentName = agentNameOf(meta)
  if (organizes ? (config.mode !== 'subagent' || agentName !== 'memory-organizer') : agentName === 'memory-organizer')
    return forbidden
  const shape = tool.inputSchema
  const invalid = { status: tool.name === 'search' ? 'INVALID_ARGUMENT' : 'INVALID_INPUT' }
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(shape.properties, key)) ||
      shape.required.some(key => !Object.hasOwn(args, key))) return invalid
  for (const [key, value] of Object.entries(args)) {
    const field = shape.properties[key]
    if (field.type === 'string' && (typeof value !== 'string' || (field.minLength && !value.trim()) ||
        (field.maxLength && [...value].length > field.maxLength))) return invalid
    if (field.type === 'array' && !Array.isArray(value)) return invalid
    if (field.enum && !field.enum.includes(value)) return invalid
    if (field.type === 'integer' && (!Number.isInteger(value) || value < field.minimum)) return invalid
    if (field.type === 'boolean' && typeof value !== 'boolean') return invalid
  }
  // SessionStart owns initialization. Usage recording requires an explicit run ID.
  if (!existsSync(config.databaseFile)) return forbidden
  if (organizes) {
    writer ??= openDatabase(config.databaseFile)
    const child = organizerSession(writer, meta)
    if (!child) return forbidden
    if (tool.name === 'organizer_pull_batch') {
      return pullPage(writer,{scope:child.scope,consumerId:id,context:config.context,destination:config.destination},args,rpcId)
    }
    commits ??= new CommitService(writer, { capacity: config.capacity, destination:config.destination, isolated:true })
    return commits.commit({ ...args, scope: child.scope }, id)
  }
  reader ??= openDatabase(config.databaseFile, { readOnly: true })
  search ??= new MemorySearch(reader,{usageWriter:() => writer ??= openDatabase(config.databaseFile)})
  if (tool.name === 'report_outcome' || tool.name === 'report_use') {
    writer ??= openDatabase(config.databaseFile)
    writer.exec('BEGIN IMMEDIATE')
    try {
      const identity = publicIdentity(writer, id, meta)
      if (!identity) return forbidden
      const result = tool.name === 'report_use' ? search.reportUse(writer,args,identity) : search.reportOutcome(writer,args,identity)
      writer.exec('COMMIT')
      return result
    } finally {
      if (writer.isTransaction) writer.exec('ROLLBACK')
    }
  }
  const identity = publicIdentity(reader, id, meta)
  if (!identity) return forbidden
  switch (tool.name) {
    case 'short_term_list': return listShort(reader, identity.scope,identity.destination)
    case 'short_term_read': {
      const item = readShort(reader, identity.scope, args.id)
      if (!item || !allowed(item.purposes,identity.destination)) return { status: 'NOT_FOUND' }
      const result = { id: item.id, title: item.title, status: item.status, updatedAt: item.updatedAt, body: item.body,
        sources: item.sources.map(source => ({ kind: 'event', id: source.id })) }
      if (item.status === 'promoted' && item.promotedTo) {
        const target = search.promotion(item.promotedTo, identity)
        if (target) result.promotedTo = target
      }
      return result
    }
    case 'search':
      return search.search(args, identity)
    case 'read':
      return search.read(args, identity)
  }
}

const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n')
const fail = (id, code, message) => send(id, { error: { code, message } })
try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let request
    try { request = JSON.parse(line) } catch { fail(null, -32700, 'Parse error'); continue }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      fail(null, -32600, 'Invalid Request')
      continue
    }
    if (!Object.hasOwn(request, 'id')) continue
    const { id, method, params } = request
    if (method === 'initialize') {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
      const protocolVersion = versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0]
      initialized = true
      send(id, { result: { protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'agent-memory', version: '0.3.0' } } })
    } else if (method === 'ping') send(id, { result: {} })
    else if (!initialized) fail(id, -32002, 'Server not initialized')
    else if (method === 'tools/list') send(id, { result: {
      tools:config.mode === 'daemon' ? tools.filter(tool => !tool.name.startsWith('organizer_')) : tools,
    } })
    else if (method === 'tools/call') {
      const tool = tools.find(entry => entry.name === params?.name)
      if (!tool) { fail(id, -32602, 'Unknown tool'); continue }
      let value
      try { value = await call(tool, params.arguments ?? {}, params._meta,id) }
      catch (error) {
        value = { status: error.message === 'LEASE_LOST' ? 'LEASE_LOST' : (error.errcode & 255) === 5 ? 'BUSY' : 'UNAVAILABLE' }
      }
      const isError = ['FORBIDDEN','INVALID_INPUT','INVALID_ARGUMENT','INVALID_PROPOSAL','INVALID_HANDLE','NOT_FOUND','UNAVAILABLE',
        'LEASE_LOST','VERSION_CONFLICT','PROPOSAL_CONFLICT','CAPACITY_REACHED','UNFINISHED','BUSY',
        'PAGE_REQUIRED','PAGE_CHANGED','DETAIL_REQUIRED','FRESH_ORGANIZER_REQUIRED','SOURCE_REQUIRED','INVALID_ID',
        'TOO_MANY_OPERATIONS','STALE_EVIDENCE','FUTURE_REPLACEMENT','REDACTED_VALUE','RUN_CONFLICT','READ_REQUIRED'].includes(value.status)
      let frame = toolFrame(id,value,isError)
      if (tool.name === 'organizer_commit' && value.changes && Buffer.byteLength(frame) > frameBudget)
        frame = toolFrame(id,{status:value.status,changeCount:value.changes.length})
      process.stdout.write(frame)
    } else fail(id, -32601, 'Method not found')
  }
} finally {
  reader?.close()
  attestor?.close()
  writer?.close()
}
