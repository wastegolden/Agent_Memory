// Version-pinned equivalence sets, separate from exact statement membership.
// Only the caller of group() can create one. None of a document's own fields
// can opt it in. A revision never inherits its predecessor's membership.
const invalid = {status:'INVALID_ARGUMENT'}, stale = {status:'STALE'}
const allowedFields = new Set(['id','version','sourceId','observedAt','beliefId','key'])
export const semanticBoundary = row=>JSON.stringify([row.kind,row.subject,row.key,row.condition,row.exception,
  row.validFrom,row.validUntil,row.originalKey!=null])

export function installAliases(db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_aliases'").get()) return
  // Older indexes keep all their postings. Only the writer installs the
  // partial indexes, never a search, and no document needs retokenizing.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('knowledge_postings') WHERE name='masked'").get())
    db.exec('ALTER TABLE knowledge_postings ADD COLUMN masked INTEGER NOT NULL DEFAULT 0')
  if (!db.prepare("SELECT 1 FROM pragma_table_info('knowledge_members') WHERE name='family'").get())
    db.exec('ALTER TABLE knowledge_members ADD COLUMN family INTEGER')
  db.exec(`CREATE INDEX IF NOT EXISTS knowledge_unmasked ON knowledge_postings(pool,term,weight DESC,observed DESC,doc DESC)
      WHERE masked=0 AND pool GLOB 'distinct:*';
    CREATE INDEX IF NOT EXISTS knowledge_free ON knowledge_members(label,observed DESC,doc DESC) WHERE family IS NULL;
    CREATE INDEX IF NOT EXISTS knowledge_bound ON knowledge_members(family,label) WHERE family IS NOT NULL;
    CREATE TABLE IF NOT EXISTS knowledge_alias_labels (
      label TEXT PRIMARY KEY, n INTEGER NOT NULL, alternate INTEGER
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS knowledge_aliases (
      id INTEGER PRIMARY KEY, pool TEXT NOT NULL, members TEXT NOT NULL,
      sources INTEGER, refs TEXT
    )`)
}

export function aliasWriter(db,pool,live,resolveRow,reference) {
  const distinct='distinct:'+pool, extra='semantic:'+pool
  const lookup=db.prepare(`SELECT d.*,m.label,m.family FROM knowledge_docs d
    JOIN knowledge_members m ON m.doc=d.doc WHERE d.pool=? AND d.item=?`)
  const current=db.prepare('SELECT doc,family FROM knowledge_members WHERE label=? ORDER BY observed DESC,doc DESC LIMIT 1')
  const free=db.prepare(`SELECT doc FROM knowledge_members WHERE label=? AND family IS NULL
    ORDER BY observed DESC,doc DESC LIMIT 1`)
  const labelState=db.prepare('SELECT n,alternate FROM knowledge_alias_labels WHERE label=?')
  const mask=db.prepare('UPDATE knowledge_postings SET masked=? WHERE doc=? AND pool=?')
  const remove=db.prepare('DELETE FROM knowledge_postings WHERE doc=? AND pool=?')
  const promote=db.prepare(`INSERT INTO knowledge_postings(pool,term,weight,observed,doc)
    SELECT ?,term,weight,observed,doc FROM knowledge_postings WHERE doc=? AND pool=?`)
  const remember=db.prepare('UPDATE knowledge_alias_labels SET alternate=? WHERE label=?')
  const forget=db.prepare('DELETE FROM knowledge_alias_labels WHERE label=?')
  const linked=db.prepare('SELECT family FROM knowledge_members WHERE doc=?')
  const labels=db.prepare('SELECT label,count(*) AS n FROM knowledge_members WHERE family=? GROUP BY label')
  const unlink=db.prepare('UPDATE knowledge_members SET family=NULL WHERE family=?')
  const subtract=db.prepare('UPDATE knowledge_alias_labels SET n=n-? WHERE label=?')
  const erase=db.prepare('DELETE FROM knowledge_aliases WHERE id=? AND pool=?')
  const existing=db.prepare('SELECT members FROM knowledge_aliases WHERE id=? AND pool=?')
  const originals=db.prepare(`SELECT d.*,m.label FROM json_each(?) j CROSS JOIN knowledge_docs d
    CROSS JOIN knowledge_members m WHERE d.doc=j.value AND d.pool=? AND m.doc=d.doc AND m.family IS NULL`)
  const insert=db.prepare('INSERT INTO knowledge_aliases(pool,members,sources,refs) VALUES(?,?,?,?)')
  const post=db.prepare(`INSERT INTO knowledge_postings(pool,term,weight,observed,doc)
    SELECT ?,key,value,?,? FROM json_each(?)`)
  const attach=db.prepare('UPDATE knowledge_members SET family=? WHERE doc=?')
  const add=db.prepare(`INSERT INTO knowledge_alias_labels(label,n) VALUES(?,1) ON CONFLICT(label) DO UPDATE SET n=n+1`)

  // Mask only in the semantic view. An unconfirmed copy of the same wording
  // still needs its own representative, even when the newest copy is bound.
  function refresh(label) {
    const state=labelState.get(label)
    if (!state) return
    if (state.alternate) remove.run(state.alternate,extra)
    const head=current.get(label)
    if (head) mask.run(Number(!!head.family),head.doc,distinct)
    if (!state.n) { forget.run(label); return }
    const alternate=head?.family ? free.get(label)?.doc : null
    if (alternate) promote.run(extra,alternate,pool)
    remember.run(alternate ?? null,label)
  }

  function dissolve(family) {
    const affected=labels.all(family)
    remove.run(-family,extra)
    erase.run(family,pool)
    unlink.run(family)
    for (const {label,n} of affected) {
      subtract.run(n,label)
      refresh(label)
    }
  }

  function release(doc,batch) {
    batch.changed.add(doc)
    const family=linked.get(doc)?.family
    if (!family) return
    batch.sets.push(JSON.parse(existing.get(family,pool).members))
    dissolve(family)
  }

  // Approval covers every pair within the original set. A subset is valid
  // without a new inference. Rebuild it once after the entire write batch,
  // never including a replacement, even if it reuses the same SQLite rowid.
  function retain(batch) {
    const now=Date.now()
    for (const members of batch.sets) {
      const kept=members.filter(doc=>!batch.changed.has(doc))
      if (kept.length<2) continue
      const items=originals.all(JSON.stringify(kept),pool).map(stored=>({stored,row:resolveRow(stored,now)}))
        .filter(item=>item.row)
      items.sort((a,b)=>b.stored.observed-a.stored.observed || b.stored.doc-a.stored.doc)
      if (items.length>1) save(items)
    }
  }

  function save(items) {
    const words=new Map(), sources=new Set(), refs=[]
    for (const {stored,row} of items) {
      for (const [term,weight] of Object.entries(JSON.parse(stored.terms)))
        words.set(term,Math.max(weight,words.get(term) ?? 0))
      if (sources.has(row.sourceId)) continue
      sources.add(row.sourceId)
      if (refs.length<3) refs.push(reference(row))
    }
    sources.delete(null)
    const terms=JSON.stringify(Object.fromEntries(words))
    const members=JSON.stringify(items.map(item=>item.stored.doc))
    const family=insert.run(pool,members,live ? null : sources.size,live ? null : JSON.stringify(refs)).lastInsertRowid
    // Positive IDs are always documents. A negative ID occupies one candidate
    // position for the whole set, through any of its members' indexed terms.
    post.run(extra,items[0].stored.observed,-family,terms)
    for (const {stored} of items) {
      attach.run(family,stored.doc)
      add.run(stored.label)
    }
    for (const label of new Set(items.map(item=>item.stored.label))) refresh(label)
  }

  function group(groups,revoke=false) {
    if (!Array.isArray(groups) || groups.length>32) return invalid
    const now=Date.now(), seen=new Set(), pending=[]
    for (const refs of groups) {
      if (!Array.isArray(refs) || refs.length<2 || refs.length>64 || seen.size+refs.length>256) return invalid
      const items=[]
      for (const ref of refs) {
        if (!ref || Object.keys(ref).some(k=>!allowedFields.has(k)) ||
            !(Number.isSafeInteger(ref.id) || (typeof ref.id==='string' && ref.id.trim() && ref.id.length<=256)) ||
            !Number.isSafeInteger(ref.version) || ref.version<1) return invalid
        const stored=lookup.get(pool,String(ref.id))
        if (!stored || stored.version!==ref.version) return stale
        if (seen.has(stored.doc)) return invalid
        seen.add(stored.doc)
        const row=resolveRow(stored,now)
        if (!row || row.id!==ref.id || (live && row.beliefId!==ref.beliefId)) return stale
        const actual=reference(row)
        if (Object.keys(ref).some(k=>actual[k]!==ref[k])) return stale
        if (items.length && semanticBoundary(row)!==semanticBoundary(items[0].row)) return invalid
        items.push({stored,row})
      }
      items.sort((a,b)=>b.stored.observed-a.stored.observed || b.stored.doc-a.stored.doc)
      const family=items[0].stored.family
      if (items.some(i=>i.stored.family!==family)) return invalid
      if (!family) {
        if (!revoke) pending.push(items)
      } else {
        if (existing.get(family,pool)?.members!==JSON.stringify(items.map(i=>i.stored.doc))) return invalid
        if (revoke) pending.push(family)
      }
    }
    // Finish all validation before the first write, inside the caller's savepoint.
    if (revoke) {
      for (const family of pending) dissolve(family)
      return {status:'OK',ungrouped:pending.length,unchanged:groups.length-pending.length}
    }
    for (const items of pending) save(items)
    return {status:'OK',grouped:pending.length,unchanged:groups.length-pending.length}
  }
  return {refresh,release,retain,group}
}

export function aliasReader(db,pool,live,reference) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='knowledge_aliases'").get()) return
  const distinct='distinct:'+pool, extra='semantic:'+pool
  // Merge two already ordered indexes. A run of masked heads never consumes
  // the candidate quota or requires looking past every copy at query time.
  const hits=db.prepare(`WITH used AS (SELECT value FROM json_each(?))
    SELECT doc,weight,observed FROM knowledge_postings INDEXED BY knowledge_unmasked
      WHERE masked=0 AND pool GLOB 'distinct:*' AND pool=? AND term=? AND doc NOT IN used
    UNION ALL SELECT doc,weight,observed FROM knowledge_postings
      WHERE pool=? AND term=? AND doc NOT IN used
    ORDER BY weight DESC,observed DESC,doc DESC LIMIT ?`)
  const lookup=db.prepare('SELECT members,sources,refs FROM knowledge_aliases WHERE id=? AND pool=?')
  const matching=db.prepare(`SELECT term,weight FROM knowledge_postings
    WHERE doc=? AND pool=? AND term IN (SELECT value FROM json_each(?))`)
  const matchingMember=db.prepare(`SELECT p.doc FROM json_each(?) j CROSS JOIN knowledge_postings p
    INDEXED BY knowledge_by_doc WHERE p.doc=j.value AND p.pool=? AND p.term=? LIMIT 1`)
  const other=db.prepare(`SELECT doc FROM knowledge_members
    WHERE label=(SELECT label FROM knowledge_members WHERE doc=?) AND family IS NULL AND doc<>?
    ORDER BY observed DESC,doc DESC LIMIT ?`)
  const partial=db.prepare('SELECT 1 FROM knowledge_alias_labels WHERE label=?')
  const freeRefs=db.prepare(`SELECT ref FROM knowledge_members WHERE label=? AND family IS NULL
    ORDER BY observed DESC,doc DESC LIMIT 64`)

  function post(term,used,limit) {
    return hits.all(JSON.stringify(used),distinct,term,extra,term,limit)
  }

  function summary(refs,total,sources) {
    const known=new Set(), samples=[]
    for (const ref of refs) {
      if (known.has(ref.sourceId)) continue
      known.add(ref.sourceId)
      if (samples.length<3) samples.push(ref)
    }
    known.delete(null)
    return {total,sources:sources ?? known.size,extras:()=>samples.slice(1)}
  }

  function unbound(label) {
    if (partial.get(label)) return summary(freeRefs.all(label).map(item=>JSON.parse(item.ref)))
  }

  function plan(slots,maxCandidates,matched) {
    const docs=[], sets=[]
    for (const [i,slot] of slots.entries()) {
      if (slot>0) { docs.push(slot); continue }
      const entry=lookup.get(-slot,pool)
      const members=JSON.parse(entry.members)
      // Reserve one slot for every other result. Live evidence checks use
      // the same document budget. Only revalidated members can be counted.
      const capacity=maxCandidates-docs.length-(slots.length-i-1)
      const selected=members.slice(0,live ? capacity : 1)
      // A rare word may occur only in an older formulation. When tight on
      // slots, check that actual original instead of borrowing its vocabulary.
      if (live && selected.length<members.length) {
        const hit=matchingMember.get(entry.members,pool,matched.get(slot))
        if (hit && !selected.includes(hit.doc)) selected[selected.length-1]=hit.doc
      }
      docs.push(...selected)
      sets.push({slot,entry,members:live ? selected : members})
    }
    if (live) {
      const free=slots.filter(s=>s>0)
      for (let i=0;i<free.length && docs.length<maxCandidates;i++) {
        const quota=Math.ceil((maxCandidates-docs.length)/(free.length-i))
        for (const {doc} of other.all(free[i],free[i],quota)) docs.push(doc)
      }
    }
    return {docs,sets}
  }

  function collapse(visible,sets,terms) {
    for (const {slot,entry,members} of sets) {
      const kept=live ? members.filter(doc=>visible.has(doc)) : members
      const first=visible.get(kept[0])
      if (!first || kept.length<2) continue
      if (live) {
        first.alias=summary(kept.map(doc=>reference(visible.get(doc).row)),kept.length)
        // An invalid or unexamined member cannot lend even a search term.
        const fields=new Map()
        for (const doc of kept) for (const word of terms) {
          const value=visible.get(doc).fields[word]
          if (typeof value==='number') fields.set(word,Math.max(value,fields.get(word) ?? 0))
        }
        first.fields=Object.fromEntries(fields)
      } else {
        first.alias=summary(JSON.parse(entry.refs),kept.length,entry.sources)
        first.fields=Object.fromEntries(matching.all(slot,extra,JSON.stringify(terms)).map(r=>[r.term,r.weight]))
      }
      for (const doc of kept.slice(1)) visible.delete(doc)
    }
  }
  return {post,plan,collapse,unbound}
}
