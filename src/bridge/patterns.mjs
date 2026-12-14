import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { brokerWake } from '../organizer/queue.mjs'
import { settings } from '../organizer/settings.mjs'
import { judgment } from '../storage/cross-task.mjs'
import { readLong } from '../storage/database.mjs'
import { allowed, publicId, restrictPurposes } from '../storage/policy.mjs'
import { accessMemory } from './idle.mjs'

const fields = ['claim','scope','limits','supports','counterexamples']
const object = v=>v && typeof v==='object' && !Array.isArray(v)
const short = v=>typeof v==='string' && v.length<=640 && [...v].length<=320 && /\p{Script=Han}/u.test(v)
const exists = (db,name)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
const digest = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const enabled = env=>env?.PA_PATTERNS==='1' && env.PA_INITIATIVE==='1' && env.PA_KNOWLEDGE==='1' &&
  !!env.MEMORY_SCOPE?.trim()

// Rebuild a plain, ordered payload. Never accept model-supplied evidence
// text, source identity, permissions, a decision or an action in a ticket.
function payload(input,checking) {
  if (!object(input) || Object.keys(input).some(k=>!fields.includes(k) && !(checking && k==='id'))) return
  if (checking && (typeof input.id!=='string' || !/^[0-9a-f]{32}$/.test(input.id) ||
      fields.some(k=>!Object.hasOwn(input,k)))) return
  const {claim,scope,limits='',supports,counterexamples=[]} = input
  if (!short(claim) || !short(scope) || (limits!=='' && !short(limits))) return
  if (!Array.isArray(supports) || supports.length<2 || supports.length>12 ||
      !Array.isArray(counterexamples) || counterexamples.length>12) return
  const ids = new Set()
  for (const ref of [...supports,...counterexamples]) {
    if (!object(ref) || Object.keys(ref).some(k=>k!=='id' && k!=='version') ||
        !publicId(ref.id) || !Number.isSafeInteger(ref.version) || ref.version<1 || ids.has(ref.id)) return
    ids.add(ref.id)
  }
  const copy = ({id,version})=>({id,version})
  return {claim,scope,limits,supports:supports.map(copy),counterexamples:counterexamples.map(copy)}
}

function verify(db,identity,now,body,checking) {
  const {scope,destination,context=''} = identity
  if (!allowed(restrictPurposes(destination,[body.claim,body.scope,body.limits].join('\n')),destination))
    return {status:'STALE'}
  const tracked = exists(db,'memory_cross_inputs')
  const sources = new Set(), rows = [], proofs = []
  for (const ref of [...body.supports,...body.counterexamples]) {
    const record = readLong(db,scope,ref.id)
    if (record?.kind!=='fact') return {status:'STALE'}
    const proof = judgment(db,identity,ref,now,{record,tracked})
    if (!proof || brokerWake.test(proof.text.trim().replace(/^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/u,'$1')))
      return {status:'STALE'}
    const [sourceId] = proof.sourceIds
    // The queue event, not a fact key or a passage, is the unit of provenance.
    if (sources.has(sourceId)) return {status:checking ? 'STALE' : 'INVALID_ARGUMENT'}
    sources.add(sourceId)
    // Other facts in the very same message may have been withdrawn. Bind
    // the complete original, but disclose only this fact's verbatim passage.
    const text = record.data.value
    rows.push({...ref,sourceId,text,...(text!==proof.text && {excerpt:true})})
    proofs.push([proof.stamp,record.data,record.title,record.context,record.validFrom,record.validUntil,record.tags])
  }
  return {binding:digest([scope,destination,context,body,proofs]),rows}
}

function view(body,rows) {
  return {status:'OK',kind:'hypothesis',...body,
    supports:rows.slice(0,body.supports.length),counterexamples:rows.slice(body.supports.length)}
}

function pattern(env,input,checking) {
  if (!enabled(env)) return {status:'DISABLED'}
  const body = payload(input,checking)
  if (!body) return {status:'INVALID_ARGUMENT'}
  // Both operations require the idle gate and a stable snapshot. Checking
  // only reads, including when the registry does not yet exist.
  return accessMemory(settings(env),false,(db,identity,now)=>{
    if (checking && (!exists(db,'knowledge_pattern_tickets') ||
        !db.prepare('SELECT 1 FROM knowledge_pattern_tickets WHERE id=?').get(input.id))) return {status:'STALE'}
    const result = verify(db,identity,now,body,checking)
    if (result.status) return result
    const {binding,rows} = result
    if (checking) {
      if (!db.prepare('SELECT 1 FROM knowledge_pattern_tickets WHERE id=? AND binding=?')
        .get(input.id,binding)) return {status:'STALE'}
      return view(body,rows)
    }
    db.exec(`CREATE TABLE IF NOT EXISTS knowledge_pattern_tickets (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL UNIQUE
    ) WITHOUT ROWID`)
    db.prepare('INSERT INTO knowledge_pattern_tickets(id,binding) VALUES(?,?) ON CONFLICT(binding) DO NOTHING')
      .run(randomBytes(16).toString('hex'),binding)
    const {id} = db.prepare('SELECT id FROM knowledge_pattern_tickets WHERE binding=?').get(binding)
    return {status:'OK',ticket:{id,...body}}
  })
}

export function pinPattern(env,input) {
  return pattern(env,input,false)
}

export function checkPattern(env,ticket) {
  return pattern(env,ticket,true)
}

// The ordered list includes the *original* binding for every clause, including
// ones whose evidence may be unavailable later. Authenticate it as a whole
// before deciding which clauses can be disclosed. No standalone tickets are
// issued for members, and the database never stores their text.
const audience = ({databaseFile,scope,destination,context=''})=>
  JSON.stringify(['pattern-parts/v1',realpathSync.native(databaseFile),scope,destination,context])

export function pinPatternParts(env,parts) {
  if (!enabled(env)) return {status:'DISABLED'}
  if (!Array.isArray(parts) || parts.length<1 || parts.length>8) return {status:'INVALID_ARGUMENT'}
  const bodies = []
  for (const part of parts) {
    const body = payload(part,false)
    if (!body || !Object.hasOwn(part,'limits') || typeof part.limits!=='string') return {status:'INVALID_ARGUMENT'}
    bodies.push(body)
  }
  return accessMemory(settings(env),false,(db,identity,now)=>{
    const entries = []
    for (const body of bodies) {
      const result = verify(db,identity,now,body,false)
      if (result.status) return result
      entries.push([body,result.binding])
    }
    const target = audience(identity)
    const binding = digest([target,entries])
    db.exec(`CREATE TABLE IF NOT EXISTS knowledge_pattern_parts (
      id TEXT PRIMARY KEY, binding TEXT NOT NULL UNIQUE, secret BLOB NOT NULL
    ) WITHOUT ROWID`)
    // One key and random nonce per immutable message. An identical re-pin
    // returns the same envelope. A change to any byte gets its own key.
    db.prepare('INSERT INTO knowledge_pattern_parts(id,binding,secret) VALUES(?,?,?) ON CONFLICT(binding) DO NOTHING')
      .run(randomBytes(12).toString('hex'),binding,randomBytes(32))
    const {id,secret} = db.prepare('SELECT id,secret FROM knowledge_pattern_parts WHERE binding=?').get(binding)
    const cipher = createCipheriv('aes-256-gcm',secret,Buffer.from(id,'hex'))
    cipher.setAAD(Buffer.from(target))
    const bytes = Buffer.concat([cipher.update(JSON.stringify(entries),'utf8'),cipher.final(),cipher.getAuthTag()])
    return {status:'OK',ticket:{id,seal:bytes.toString('base64url')}}
  })
}

function openParts(db,identity,ticket) {
  if (!object(ticket) || Object.keys(ticket).length!==2 || !Object.hasOwn(ticket,'id') ||
      !Object.hasOwn(ticket,'seal') || typeof ticket.id!=='string' ||
      !/^[0-9a-f]{24}$/.test(ticket.id) || typeof ticket.seal!=='string' ||
      ticket.seal.length>192*1024 || !exists(db,'knowledge_pattern_parts')) return
  const row = db.prepare('SELECT binding,secret FROM knowledge_pattern_parts WHERE id=?').get(ticket.id)
  if (!row) return
  const bytes = Buffer.from(ticket.seal,'base64url')
  if (bytes.length<=16 || bytes.toString('base64url')!==ticket.seal) return
  const target = audience(identity)
  try {
    const cipher = createDecipheriv('aes-256-gcm',row.secret,Buffer.from(ticket.id,'hex'))
    cipher.setAAD(Buffer.from(target))
    cipher.setAuthTag(bytes.subarray(-16))
    const plain = Buffer.concat([cipher.update(bytes.subarray(0,-16)),cipher.final()])
    const entries = JSON.parse(plain.toString('utf8'))
    if (digest([target,entries])===row.binding) return entries
  } catch {
    // Wrong audience, a corrupt ticket or a non-matching database key.
  }
}

export function checkPatternParts(env,ticket) {
  if (!enabled(env)) return {status:'DISABLED'}
  return accessMemory(settings(env),false,(db,identity,now)=>{
    const entries = openParts(db,identity,ticket)
    if (!entries) return {status:'STALE'}
    const parts = entries.map(([body,binding])=>{
      const result = verify(db,identity,now,body,true)
      return result.binding===binding ? view(body,result.rows) : null
    })
    return parts.some(Boolean) ? {status:'OK',parts} : {status:'STALE'}
  })
}
