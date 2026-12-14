import {createHash} from 'node:crypto'
import {semanticBoundary} from '../retrieval/knowledge-aliases.mjs'

const digest=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')

// Approved surface forms only. Preserve the proposition, polarity, quantities,
// direction and time. A historical occurrence is never a standing rule.
export function questionForm(text) {
  const raw=text.trim()
  // Remove only a request to check, never a condition on the proposition.
  const q=raw.replace(/[?？。]$/u,'').replace(/^(?:请问|(?:请|需要?)(?:核查|核实|确认))[，, ]?/u,'')
    .replace('按常规是否','是否按常规')
  if(/[?？。；;！!\n]|[“”「」《》]|(?:如果|除非|并非|还是|或者|尚未|未曾|不再|禁止|是否不|曾经|已经|过了|当时|昨天|上次|特批|例外)/u.test(q))
    return ['literal',raw]
  const period='(?:工作日|周末|节假日)(?:的)?(?:早班|晚班|上午|下午|夜间)?'
  const lead=q.match(new RegExp('^('+period+')[，, ](.+)$','u'))
  let body=lead?lead[2]:q
  const when=lead?lead[1]:null
  // Only reorder an explicit time adjunct and a single short subject.
  const marker=body.match(/是否可以|是否允许|可不可以|能不能|能否|允不允许|是否需要|需不需要|是否|可以|允许|需要|能/u)
  if(!marker || !marker.index)return ['literal',raw]
  const m=marker[0], prefix=body.slice(0,marker.index)
  let rest=body.slice(marker.index+m.length)
  if(['可以','允许','需要','能'].includes(m) && !rest.endsWith('吗'))return ['literal',raw]
  rest=rest.replace(/吗$/u,'')
  if(!rest || /[,，：:、]|(?:不|是否|可否|能否|应否|吗)/u.test(prefix+rest))return ['literal',raw]
  const type=m==='是否'?'whether':/需要/u.test(m)?'required':/允许|可以/u.test(m)?'permitted':'possible'
  const inline=prefix.match(new RegExp('^(.{1,24}?)(?:在)?('+period+')$','u'))
  if(when && inline)return ['literal',raw]
  const subject=inline?inline[1]:prefix
  const time=(when??inline?.[2]??'').replace(/的(?=早班|晚班|上午|下午|夜间)/u,'')
  return [type,subject,time,rest]
}

// Part 4's versioned equivalence boundary applies to a question independently
// of its answer. Keep the original checks separate so the view is reversible.
export function rememberWording(db,keys,j,item) {
  const shape=questionForm(item.question)
  const boundary=semanticBoundary({kind:'question',subject:j.id,key:item.judgmentQuote.trim(),
    condition:[...keys,j.version,j.beliefId,j.stamp,shape[0]],exception:false})
  db.prepare('INSERT INTO memory_cross_families(check_id,family) VALUES(?,?)')
    .run(item.checkId,digest([boundary,shape]))
}

export function installReuse(db) {
  db.exec('CREATE TABLE IF NOT EXISTS memory_cross_families ('+
    'check_id TEXT PRIMARY KEY,family TEXT NOT NULL) WITHOUT ROWID;'+
    'CREATE INDEX IF NOT EXISTS cross_family ON memory_cross_families(family,check_id);'+
    'CREATE TABLE IF NOT EXISTS memory_cross_repeat ('+
    'bucket TEXT PRIMARY KEY, total INTEGER NOT NULL, reviewed INTEGER NOT NULL,'+
    'check_id TEXT NOT NULL, event_id INTEGER NOT NULL, stamp TEXT NOT NULL) WITHOUT ROWID')
}

export const revisionSet=judgments=>digest(judgments.map(j=>JSON.stringify([j.id,j.version,j.beliefId,j.stamp])).sort())

// A serial is removable only in a recognized, delimited receipt header.
// Do not strip other numbers, dates, parties, conditions or free text.
export function receiptBody(text) {
  const match=/^(报销件|签收单|签收回单|回单|报销凭证|收件凭证|入库单|交接回执)[ \t]*([A-Za-z]{0,6}\d{1,10}(?:-\d{1,9})?)[，,：:]\s*([^\r\n]+)$/u.exec(text)
  if(!match || [...match[3]].length>320 || /^(?:19|20)\d\d(?:-|$|\d{2}(?:\d{2})?$)/u.test(match[2]) ||
    /(?:今天|昨日|昨天|明天|本次|本周|上次|当天|即日|临时|特批|例外|更正|撤回|撤销|改为|请|指令|[?？])/u.test(match[3]))return
  const series=match[2].replace(/\d+/gu,'#')
  return {kind:match[1],series,body:match[3],offset:text.length-match[3].length}
}

// Plan twice, at claim and inside the final write transaction. No cost or
// evidence is committed by merely constructing a prompt or cancelling it.
export function prepareReuse(db,keys,batch,load,independent) {
  const groups=new Map(), skip=new Set()
  const revision=revisionSet(batch.judgments)
  const get=db.prepare('SELECT * FROM memory_cross_repeat WHERE bucket=?')
  for(const t of batch.tasks){
    const receipt=receiptBody(t.text)
    if(!receipt)continue
    const eligible=batch.judgments.filter(j=>independent(t,j))
    if(!eligible.length || eligible.some(j=>j.text.includes(receipt.kind)))continue
    const id=digest(['repeat-v2',keys,revision,revisionSet(eligible),receipt.kind,receipt.series,receipt.body])
    if(!groups.has(id))groups.set(id,{id,receipt,inputs:[]})
    groups.get(id).inputs.push(t)
  }
  for(const g of groups.values()){
    const prior=get.get(g.id)
    const prev=prior && load(prior.event_id)
    const header=prev && receiptBody(prev.text)
    const valid=prev && prev.stamp===prior.stamp && header?.kind===g.receipt.kind &&
      header.series===g.receipt.series && header.body===g.receipt.body &&
      db.prepare('SELECT 1 FROM memory_cross_support WHERE check_id=? AND event_id=? AND stamp=?')
        .get(prior.check_id,prior.event_id,prior.stamp)
    g.total=(valid?prior.total:0)+g.inputs.length
    if(!valid || g.total>=2*prior.reviewed)continue
    g.hit=prior.check_id
    for(const t of g.inputs)skip.add(t.eventId)
  }
  const seal=digest([...groups.values()].map(g=>[g.id,g.total,g.hit,g.inputs.map(t=>t.eventId)]))
  return {groups,skip,seal}
}

export function settleReuse(db,plan,results,createdAt) {
  for(const g of plan.groups.values()){
    if(g.hit){
      const add=db.prepare('INSERT INTO memory_cross_support(topic,check_id,event_id,stamp,offset,size,created_at) '+
        'SELECT topic,check_id,?,?,?,?,? FROM memory_cross_support WHERE check_id=? LIMIT 1')
      for(const t of g.inputs){
        const {body,offset}=receiptBody(t.text)
        add.run(t.eventId,t.stamp,offset,body.length,createdAt,g.hit)
      }
      db.prepare('UPDATE memory_cross_repeat SET total=? WHERE bucket=?').run(g.total,g.id)
      continue
    }
    // Only a complete, unambiguous positive comparison can authorize reuse.
    // An unverified omission or an empty answer must not suppress the next try.
    const matches=g.inputs.map(t=>results.filter(r=>r.eventId===t.eventId))
    const check=matches[0][0]?.checkId
    if(!check || !matches.every(list=>list.length===1 && list[0].checkId===check &&
      !/\d|编号|单号|这份|此次|该次|当时|特批|例外/u.test(list[0].question) &&
      (g.receipt.body.includes(list[0].taskQuote) || list[0].taskQuote.includes(g.receipt.body)))){
      db.prepare('DELETE FROM memory_cross_repeat WHERE bucket=?').run(g.id)
      continue
    }
    const sample=g.inputs.at(-1)
    db.prepare('INSERT OR REPLACE INTO memory_cross_repeat VALUES(?,?,?,?,?,?)')
      .run(g.id,g.total,g.total,check,sample.eventId,sample.stamp)
  }
}
