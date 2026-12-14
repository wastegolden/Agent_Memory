import { createHash } from 'node:crypto'
import { tokenize } from './terms.mjs'
import { installAliases, aliasWriter, aliasReader } from './knowledge-aliases.mjs'

// Each mode has the same term, materialization and wire budgets. A live index
// stores opaque terms and version references. The experiment may own its text.
const budgets = {maxTerms:[12,32],maxCandidates:[64,256],maxCards:[6,24],maxBytes:[4096,32768]}
const digest = text=>createHash('sha256').update(text).digest('hex')
const bytes = value=>Buffer.byteLength(JSON.stringify(value))
const identifier = value=>Number.isSafeInteger(value) ||
  (typeof value==='string' && value.trim().length>0 && value.length<=256)

function limits(options) {
  const result = {mode:options.mode ?? 'indexed'}
  if (!['recent','indexed','compact','diverse','semantic'].includes(result.mode)) throw new RangeError('Unknown knowledge mode')
  for (const [name,[fallback,cap]] of Object.entries(budgets)) {
    const value = options[name] ?? fallback
    if (!Number.isSafeInteger(value) || value<(name==='maxBytes'?2:1) || value>cap) throw new RangeError(name)
    result[name] = value
  }
  return result
}

function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_docs (
      doc INTEGER PRIMARY KEY, pool TEXT NOT NULL, item TEXT NOT NULL, version INTEGER NOT NULL,
      observed INTEGER NOT NULL, body TEXT, terms TEXT, UNIQUE(pool,item)
    );
    CREATE INDEX IF NOT EXISTS knowledge_recent ON knowledge_docs(pool,observed DESC,doc DESC) WHERE body IS NOT NULL;
    CREATE TABLE IF NOT EXISTS knowledge_postings (
      pool TEXT NOT NULL, term TEXT NOT NULL, weight INTEGER NOT NULL, observed INTEGER NOT NULL, doc INTEGER NOT NULL,
      masked INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(pool,term,weight DESC,observed DESC,doc DESC)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS knowledge_by_doc ON knowledge_postings(doc);
    CREATE TABLE IF NOT EXISTS knowledge_frequency (
      pool TEXT NOT NULL, term TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(pool,term)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS knowledge_members (
      doc INTEGER PRIMARY KEY, label TEXT NOT NULL, observed INTEGER NOT NULL, origin TEXT, ref TEXT,
      sample INTEGER NOT NULL DEFAULT 0, sources INTEGER NOT NULL DEFAULT 0, family INTEGER
    );
    CREATE INDEX IF NOT EXISTS knowledge_lead ON knowledge_members(label,observed DESC,doc DESC);
    CREATE INDEX IF NOT EXISTS knowledge_origin ON knowledge_members(label,origin,observed DESC,doc DESC);
    CREATE INDEX IF NOT EXISTS knowledge_samples ON knowledge_members(label,observed DESC,doc DESC) WHERE sample=1;`)
  installAliases(db)
}

function document(row) {
  const {id,version,subject='',key='',text,sourceId=null,condition='',exception=false,observedAt,
    validFrom,validUntil,kind,beliefId,stamp,originalKey,originalText} = row
  if (!identifier(id) || !Number.isSafeInteger(version) || version<1 ||
      !(sourceId===null || identifier(sourceId)) || typeof exception!=='boolean' ||
      ![subject,key,text,condition].every(s=>typeof s==='string') || !text.trim() ||
      !Number.isFinite(Date.parse(observedAt)) ||
      [validFrom,validUntil].some(t=>t!=null && !Number.isFinite(Date.parse(t)))) throw new TypeError('Invalid knowledge row')
  return {id,version,subject,key,text,sourceId,condition,exception,observedAt,validFrom,validUntil,kind,beliefId,stamp,
    originalKey,originalText}
}

function termsFor(row,encode) {
  const words = new Map()
  for (const [text,weight] of [[row.subject+'\n'+row.key+'\n'+row.condition,2],[row.text,1]]) {
    for (const word of tokenize(text)) {
      if (words.size>=64) break
      if (word.length<=128 && !words.has(word)) words.set(word,weight)
    }
  }
  return JSON.stringify(Object.fromEntries(Array.from(words,([word,weight])=>[encode(word),weight])))
}

// A separate posting list contains just the newest member of each exact
// statement. Updating a document only touches its old and new statement.
// The experiment caches one reference per source. Real references and counts
// must instead come from records checked under the current read transaction.
function membership(db,pool,live,aliases) {
  const distinct = 'distinct:'+pool
  const member = db.prepare('SELECT label,origin FROM knowledge_members WHERE doc=?')
  const head = db.prepare('SELECT doc,sources FROM knowledge_members WHERE label=? ORDER BY observed DESC,doc DESC LIMIT 1')
  const sample = db.prepare(`SELECT doc FROM knowledge_members WHERE label=? AND origin=?
    ORDER BY observed DESC,doc DESC LIMIT 1`)
  const mark = db.prepare('UPDATE knowledge_members SET sample=? WHERE doc=?')
  const count = db.prepare('UPDATE knowledge_members SET sources=? WHERE doc=?')
  const put = db.prepare('INSERT INTO knowledge_members(doc,label,observed,origin,ref) VALUES(?,?,?,?,?)')
  const drop = db.prepare('DELETE FROM knowledge_members WHERE doc=?')
  const unpost = db.prepare('DELETE FROM knowledge_postings WHERE doc=? AND pool=?')
  const promote = db.prepare(`INSERT INTO knowledge_postings(pool,term,weight,observed,doc) SELECT ?,term,weight,observed,doc
    FROM knowledge_postings WHERE doc=? AND pool=?`)

  return (doc,row)=>{
    const entry = row ? {label:digest(pool+'\n'+statement(row)),
      origin:live || row.sourceId===null ? null : JSON.stringify(row.sourceId)} : member.get(doc)
    if (!entry) return
    const {label,origin} = entry
    const prior = head.get(label)
    const before = origin && sample.get(label,origin)
    if (row) put.run(doc,label,Date.parse(row.observedAt),origin,live ? null : JSON.stringify(reference(row)))
    else drop.run(doc)
    const next = head.get(label)
    if (prior?.doc!==next?.doc) {
      if (prior) unpost.run(prior.doc,distinct)
      if (next) promote.run(distinct,next.doc,pool)
    }
    aliases.refresh(label)
    if (!next || live) return
    const after = origin && sample.get(label,origin)
    if (before?.doc!==after?.doc) {
      if (before && row) mark.run(0,before.doc)
      if (after) mark.run(1,after.doc)
    }
    const n = (prior?.sources ?? 0) + Number(!!after) - Number(!!before)
    if (next.sources!==n) count.run(n,next.doc)
  }
}

function writer(db,pool,live,encode,resolveRow) {
  const aliases = aliasWriter(db,pool,live,resolveRow,reference)
  const updateGroup = membership(db,pool,live,aliases)
  const previous = db.prepare(`SELECT d.doc,d.version,d.terms,d.body,m.doc AS grouped FROM knowledge_docs d
    LEFT JOIN knowledge_members m ON m.doc=d.doc WHERE d.pool=? AND d.item=?`)
  const put = db.prepare(`INSERT INTO knowledge_docs(pool,item,version,observed,body,terms) VALUES(?,?,?,?,?,?)
    ON CONFLICT(pool,item) DO UPDATE SET version=excluded.version,observed=excluded.observed,
      body=excluded.body,terms=excluded.terms RETURNING doc`)
  const drop = db.prepare('DELETE FROM knowledge_postings WHERE doc=?')
  const subtract = db.prepare(`UPDATE knowledge_frequency SET n=n-1 WHERE pool=? AND term IN (SELECT key FROM json_each(?))`)
  const add = db.prepare(`INSERT INTO knowledge_frequency SELECT ?,key,1 FROM json_each(?) WHERE true
    ON CONFLICT(pool,term) DO UPDATE SET n=n+1`)
  const post = db.prepare('INSERT INTO knowledge_postings(pool,term,weight,observed,doc) SELECT ?,key,value,?,? FROM json_each(?)')

  function change(id,version,row,batch) {
    if (!identifier(id) || !Number.isSafeInteger(version) || version<1) throw new TypeError('Invalid knowledge version')
    const item = String(id)
    const old = previous.get(pool,item)
    if (!old && live && !row) return 'unchanged'
    if (old?.version>version) return 'stale'
    const json = row && JSON.stringify(row)
    const body = live && row ? JSON.stringify({id,version,digest:digest(json)}) : json
    if (old?.version===version) {
      if (old.body===body) {
        if (row && !old.grouped) updateGroup(old.doc,row)
        return 'unchanged'
      }
      if (!live && row) return 'stale'
    }
    if (old?.terms) {
      aliases.release(old.doc,batch)
      updateGroup(old.doc,null)
      drop.run(old.doc)
      subtract.run(pool,old.terms)
    }
    const at = row ? Date.parse(row.observedAt) : 0
    const terms = row && termsFor(row,encode)
    const {doc} = put.get(pool,item,version,at,body,terms)
    if (row) {
      add.run(pool,terms)
      post.run(pool,at,doc,terms)
      updateGroup(doc,row)
    }
    return row?'indexed':'removed'
  }

  function transaction(fn) {
    db.exec('SAVEPOINT knowledge_write')
    try {
      const batch = {changed:new Set(),sets:[]}
      const result = fn(batch)
      if (batch.sets.length) aliases.retain(batch)
      db.exec('RELEASE knowledge_write')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK TO knowledge_write; RELEASE knowledge_write')
      throw error
    }
  }

  return {
    group(groups) {
      return transaction(()=>aliases.group(groups))
    },
    ungroup(groups) {
      return transaction(()=>aliases.group(groups,true))
    },
    upsert(rows) {
      return transaction(batch=>{
        const result = {status:'OK',indexed:0,unchanged:0,stale:0}
        for (const raw of rows) {
          const row = document(raw)
          result[change(row.id,row.version,row,batch)]++
        }
        return result
      })
    },
    remove(id,version) {
      return transaction(batch=>({status:'OK',result:change(id,version,null,batch)}))
    }
  }
}

function statement({kind,subject,key,text,condition,exception,validFrom,validUntil,originalKey}) {
  return JSON.stringify([kind,subject,key,text,condition,exception,validFrom,validUntil,originalKey!=null])
}

function reference({id,version,sourceId,observedAt,beliefId,originalKey}) {
  return {id,version,sourceId,observedAt,...(beliefId && {beliefId}),...(originalKey && {key:originalKey})}
}

// Keep complete statements with their conditions. Do not vote across
// contradictory statements, and never count multiple echoes of one source.
function render(ranked,{mode,maxCards,maxBytes},summary) {
  const groups = new Map()
  for (const {row,doc,alias} of ranked) {
    const merge = mode==='compact' || mode==='diverse' || mode==='semantic'
    const {subject,condition,exception,kind,id,sourceId,validFrom,validUntil} = row
    const key = !merge && row.originalKey || row.key
    const text = !merge && row.originalText || row.text
    const label = alias ? doc : merge ? statement(row) : id
    if (!groups.has(label)) groups.set(label,{card:{subject,key,text,condition,exception,...(kind && {kind}),
      ...(validFrom && {validFrom}),...(validUntil && {validUntil})},
      doc,alias,sources:new Set(),refs:[]})
    const group = groups.get(label)
    if (group.sources.has(sourceId)) continue
    group.sources.add(sourceId)
    if (group.refs.length<3) group.refs.push(reference(row))
  }
  const cards = [], extras = []
  let used = 2
  for (const {doc,card,sources,refs,alias} of groups.values()) {
    sources.delete(null)
    const aggregated = alias ?? summary?.(doc)
    if (alias) card.memberCount = alias.total
    card.sourceCount = aggregated?.sources ?? sources.size
    card.refs = [refs[0]]
    const cost = bytes(card)+Number(cards.length>0)
    if (used+cost>maxBytes) continue
    used += cost
    cards.push(card)
    extras.push(aggregated ? aggregated.extras() : refs.slice(1))
    if (cards.length>=maxCards) break
  }
  // A second citation should not displace a different conclusion or an exception.
  for (const [i,refs] of extras.entries()) for (const ref of refs) {
    const cost = bytes(ref)+1
    if (used+cost<=maxBytes) {
      cards[i].refs.push(ref)
      used += cost
    }
  }
  return cards
}

export function knowledgeIndex(db,{pool='experiment',readOnly=false,resolve}={}) {
  const live = !!resolve
  const encode = live ? digest : term=>term
  if (!readOnly) install(db)
  const aliases = aliasReader(db,pool,live,reference)
  const frequency = db.prepare('SELECT n FROM knowledge_frequency WHERE pool=? AND term=?')
  const recent = db.prepare(`SELECT * FROM knowledge_docs WHERE pool=? AND body IS NOT NULL
    ORDER BY observed DESC,doc DESC LIMIT ?`)
  const posting = db.prepare(`SELECT doc FROM knowledge_postings WHERE pool=? AND term=?
    AND doc NOT IN (SELECT value FROM json_each(?)) ORDER BY weight DESC,observed DESC,doc DESC LIMIT ?`)
  // A WHERE doc IN (...) plan may walk the entire pool index on an unanalyzed
  // database. Drive the join from the bounded list of rowids instead.
  const fetch = db.prepare('SELECT d.* FROM json_each(?) j CROSS JOIN knowledge_docs d ON d.doc=j.value WHERE d.pool=?')
  const member = db.prepare('SELECT label,sources FROM knowledge_members WHERE doc=?')
  const samples = db.prepare(`SELECT ref FROM knowledge_members WHERE label=? AND sample=1 AND doc<>?
    ORDER BY observed DESC,doc DESC LIMIT 2`)
  const siblings = db.prepare(`SELECT doc FROM knowledge_members WHERE label=? AND doc<>?
    ORDER BY observed DESC,doc DESC LIMIT ?`)
  function summary(doc,semantic) {
    const {label,sources} = member.get(doc)
    if (semantic) {
      const remaining = aliases.unbound(label)
      if (remaining) return remaining
    }
    return {sources,extras:()=>samples.all(label,doc).map(r=>JSON.parse(r.ref))}
  }

  function resolveRow(candidate,now) {
    if (!candidate.body) return
    const stored = JSON.parse(candidate.body)
    const raw = live ? resolve(stored,now) : stored
    const row = live && raw ? document(raw) : raw
    if (!row || (live && digest(JSON.stringify(row))!==stored.digest) ||
        Date.parse(row.validFrom)>now || Date.parse(row.validUntil)<=now) return
    return row
  }

  function query(text,options={}) {
    const budget = limits(options)
    const {mode,maxTerms,maxCandidates} = budget
    const now = options.now ?? Date.now()
    const terms = tokenize(text).filter(term=>term.length<=128)
      .sort((a,b)=>Number(b.length>1)-Number(a.length>1)).slice(0,maxTerms).map(encode)
    const hits = terms.map(term=>({term,n:frequency.get(pool,term)?.n ?? 0})).filter(h=>h.n)
      .sort((a,b)=>a.n-b.n)
    const weights = new Map(hits.map(({term,n})=>[term,1/Math.log2(n+1)]))
    const ids = []
    const semantic = mode==='semantic' && aliases
    const matched = semantic && live && new Map()
    const distinct = mode==='diverse' || mode==='semantic'
    let candidates, plan
    if (!hits.length) candidates = []
    else if (mode==='recent') candidates = recent.all(pool,maxCandidates)
    else {
      const list = distinct ? 'distinct:'+pool : pool
      for (const [i,{term}] of hits.entries()) {
        if (ids.length>=maxCandidates) break
        const quota = Math.ceil((maxCandidates-ids.length)/(hits.length-i))
        const matches = semantic ? aliases.post(term,ids,quota) : posting.all(list,term,JSON.stringify(ids),quota)
        for (const hit of matches) {
          ids.push(hit.doc)
          if (matched && hit.doc<0) matched.set(hit.doc,term)
        }
      }
      // No cached count can prove a live source is still readable. Use only
      // spare candidate slots to recheck other members of the selected groups.
      if (semantic) plan = aliases.plan(ids,maxCandidates,matched)
      else if (live && distinct) {
        const leaders = ids.length
        for (let i=0;i<leaders && ids.length<maxCandidates;i++) {
          const quota = Math.ceil((maxCandidates-ids.length)/(leaders-i))
          const {label} = member.get(ids[i])
          for (const hit of siblings.all(label,ids[i],quota)) ids.push(hit.doc)
        }
      }
      candidates = fetch.all(JSON.stringify(plan?.docs ?? ids),pool)
    }
    const ranked = [], visible = new Map()
    for (const candidate of candidates) {
      const row = resolveRow(candidate,now)
      if (row) visible.set(candidate.doc,{row,doc:candidate.doc,at:candidate.observed,fields:JSON.parse(candidate.terms)})
    }
    if (plan) aliases.collapse(visible,plan.sets,terms)
    for (const entry of visible.values()) {
      const {fields} = entry
      let score = 0
      for (const [word,weight] of weights) if (Object.hasOwn(fields,word)) score += fields[word]*weight
      if (score>0) ranked.push({...entry,score})
    }
    ranked.sort((a,b)=>b.score-a.score || b.at-a.at || b.doc-a.doc)
    const cards = render(ranked,budget,distinct && !live ? doc=>summary(doc,semantic) : undefined)
    const stats = {terms:terms.length,postings:ids.length,candidates:candidates.length,
      matched:ranked.length,cards:cards.length,bytes:bytes(cards)}
    return {status:'OK',cards,stats}
  }
  return {query,...(!readOnly && writer(db,pool,live,encode,resolveRow))}
}
