import { randomUUID } from 'node:crypto'
import { allowed, LOCAL } from '../storage/policy.mjs'
import { listProcedureOutcomes, readLong, recordProcedureOutcome } from '../storage/database.mjs'
import { isPublicTitle, normalizeTerm, tokenize } from './terms.mjs'

/**
 * @typedef {NonNullable<ReturnType<typeof readLong>>} MemoryRecord
 * @typedef {{upsert(record: MemoryRecord): void, remove(id: string, scope: string): void}} MemoryIndexer
 * @typedef {{text: string, scope: string, context?: string, limit?: number, at?: string}} SearchQuery
 * @typedef {{scope: string, id: string, version: number}} SearchHit
 * @typedef {{search(query: SearchQuery): SearchHit[] | Promise<SearchHit[]>}} MemoryRetriever
 */

const maximumHits = 4
const maximumHandles = 2000
const genericTerms = new Set(['全部', '所有', '所有记录', '经验', '流程', 'all', 'everything'])

/** Only initialization and the writer call this. A search never initializes a database. */
export function installIndex(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS memory_search_terms (
    scope TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL,
    kind TEXT NOT NULL, context TEXT, valid_from TEXT, valid_until TEXT,
    terms TEXT NOT NULL, PRIMARY KEY(scope, id)
  ) WITHOUT ROWID`)
}

export function indexTerms(record) {
  const fields = [publicTitle(record),...(record.tags ?? [])]
  if (record.kind === 'fact') fields.push(record.data.subject,record.data.key)
  else fields.push(...record.data.parameters)
  return fields.map(normalizeTerm).join('\n')
}

/** @implements {MemoryIndexer} The caller owns the SQLite transaction. */
export class SQLiteMemoryIndexer {
  constructor(db) {
    this.db = db
  }

  upsert(record) {
    const { scope, id, version, kind } = record
    this.db.prepare(`INSERT INTO memory_search_terms
      (scope,id,version,kind,context,valid_from,valid_until,terms)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(scope,id) DO UPDATE SET version=excluded.version,kind=excluded.kind,
        context=excluded.context,valid_from=excluded.valid_from,
        valid_until=excluded.valid_until,terms=excluded.terms`)
      .run(scope, id, version, kind, record.context || null, record.validFrom || null,
        record.validUntil || null, indexTerms(record))
  }

  remove(id, scope) {
    this.db.prepare('DELETE FROM memory_search_terms WHERE scope=? AND id=?').run(scope, id)
  }
}

/** Rebuild derived terms when upgrading indexed fields or the public-title policy. */
export function rebuildIndex(db) {
  const indexer = new SQLiteMemoryIndexer(db)
  db.exec('DELETE FROM memory_search_terms')
  for (const { scope, id } of db.prepare('SELECT scope,id FROM long_records WHERE deleted=0').iterate()) {
    indexer.upsert(readLong(db, scope, id))
  }
}

/** @implements {MemoryRetriever} Titles and bodies come from the authoritative record. */
export class SQLiteMemoryRetriever {
  constructor(db) {
    this.db = db
  }

  search({ text, scope, context = '', destination = LOCAL, limit = maximumHits + 1, at = new Date().toISOString() }) {
    const query = normalizeTerm(text)
    const tokens = tokenize(query)
    if (!scope || !tokens.length) return []
    // Score once, after visibility checks. Partial hits can supply a complementary fact
    // or procedure even if a different title matches the full query.
    const rows = this.db.prepare(`SELECT r.scope,r.id,r.version,r.kind,r.context,
        instr(i.terms,?)>0 AS exact,json_group_array(t.value) AS matched,count(*) AS score
      FROM memory_search_terms i JOIN long_records r USING(scope,id,version)
      JOIN json_each(?) t ON instr(i.terms,t.value)>0
      WHERE r.scope=? AND r.deleted=0 AND (r.purposes & ?)<>0 AND (r.kind='procedure' OR (r.kind='fact'
        AND (r.context='' OR r.context=?) AND (r.valid_from IS NULL OR julianday(r.valid_from)<=julianday(?))
        AND (r.valid_until IS NULL OR julianday(r.valid_until)>julianday(?))))
      GROUP BY r.scope,r.id
      ORDER BY exact DESC,score DESC,(r.context<>'' AND r.context=?) DESC,r.observed_at DESC,r.id LIMIT 32`)
      .all(query,JSON.stringify(tokens),scope,destination,context,at,at,context)
    const hits = rows.filter(row => row.exact || row.score === tokens.length ||
      JSON.parse(row.matched).some(term => term.length > 1) || !rows[0].exact)
    const selected = []
    const seen = new Set()
    const diverse = hits.length > maximumHits && hits[0].score === tokens.length && hits[maximumHits].score < tokens.length
    // Preserve REFINE_QUERY for genuinely ambiguous searches, even with a wide candidate directory.
    while (hits.length && selected.length < (diverse ? Math.min(maximumHits,limit) : limit)) {
      const next = diverse ? hits.findIndex(row => !seen.has(row.kind + ':' + row.context)) : 0
      const [row] = hits.splice(Math.max(next,0),1)
      seen.add(row.kind + ':' + row.context)
      selected.push({scope:row.scope,id:row.id,version:row.version})
    }
    return selected
  }
}

export function visible(record, scope, context, now, destination = LOCAL) {
  if (!record || record.deleted || record.scope !== scope || !allowed(record.purposes,destination)) return false
  if (record.kind !== 'fact') return record.kind === 'procedure'
  return (!record.context || record.context === context)
    && (!record.validFrom || Date.parse(record.validFrom) <= now)
    && (!record.validUntil || now < Date.parse(record.validUntil))
}

export function publicTitle(record) {
  // Titles are explicitly published metadata. Never synthesize one from a value or the first line of a body.
  if (isPublicTitle(record.title)) return record.title.trim()
  return record.kind === 'fact' ? '情境事实' : '通用程序'
}

/** Own one instance per MCP server. Pass the authenticated session binding separately from tool arguments. */
export class MemorySearch {
  constructor(db, { retriever = new SQLiteMemoryRetriever(db),
    readRecord = (scope, id) => readLong(db, scope, id), clock = Date.now, usageWriter = () => db } = {}) {
    this.db = db
    this.retriever = retriever
    this.readRecord = readRecord
    this.clock = clock
    this.handles = new Map()
    this.usageWriter = usageWriter
  }

  search({ text, scope, context, runId }, identity) {
    if (!identity?.sessionId || !identity.scope || (scope !== undefined && scope !== identity.scope))
      return { status: 'FORBIDDEN' }
    if (typeof text !== 'string' || text.length > 256 || (context !== undefined && typeof context !== 'string'))
      return { status: 'INVALID_ARGUMENT' }
    const query = normalizeTerm(text)
    if (!/[\p{L}\p{N}]/u.test(query) || genericTerms.has(query)) return { status: 'REFINE_QUERY' }
    const effectiveContext = context?.trim() ?? (identity.context || '')
    const hits = this.retriever.search({ text: query, scope: identity.scope, context: effectiveContext,
      destination:identity.destination, at: new Date(this.clock()).toISOString(), limit: maximumHits + 1 })
    return Array.isArray(hits) ? this.#issue(hits, identity, effectiveContext, runId)
      : hits.then(rows => this.#issue(rows, identity, effectiveContext, runId))
  }

  #issue(hits, identity, context, runId) {
    const now = this.clock()
    const records = new Map()
    for (const hit of hits) {
      if (hit.scope !== identity.scope) continue
      const record = this.readRecord(identity.scope, hit.id)
      if (visible(record, identity.scope, context, now, identity.destination) && record.id === hit.id && record.version === hit.version)
        records.set(hit.id, record)
    }
    if (records.size > maximumHits) return { status: 'REFINE_QUERY' }
    if (!records.size) return { status: 'NO_EVIDENCE', stop: true,
      overview: '当前可见范围内没有匹配的有效证据。', next: '停止重复检索，等待新的来源证据。' }
    const results = []
    for (const record of records.values()) {
      if (runId) recordUsage(this.usageWriter(),identity,record,runId,'recalled')
      results.push({ title: publicTitle(record), handle: this.#handle(record, identity, context) })
    }
    return { status: 'OK', results }
  }

  #handle(record, identity, context, headVersion = record.version) {
    const handle = randomUUID()
    if (this.handles.size >= maximumHandles) this.handles.delete(this.handles.keys().next().value)
    this.handles.set(handle, { sessionId: identity.sessionId, scope: identity.scope,
      defaultContext: identity.context || '', context, id: record.id, version: record.version, headVersion })
    return handle
  }

  promotion(longId, identity) {
    const context = identity.context || ''
    const record = this.readRecord(identity.scope, longId)
    if (!visible(record, identity.scope, context, this.clock(),identity.destination)) return null
    return { longId, kind: record.kind, title: publicTitle(record), version: record.version,
      handle: this.#handle(record, identity, context) }
  }

  #resolve(handle, identity, writer, runId) {
    const bound = this.handles.get(handle)
    if (!bound || !identity || bound.sessionId !== identity.sessionId || bound.scope !== identity.scope
      || bound.defaultContext !== (identity.context || '')) return null
    const db = writer ?? this.db
    let record = writer ? readLong(writer,bound.scope,bound.id) : this.readRecord(bound.scope,bound.id)
    if (!visible(record,bound.scope,bound.context,this.clock(),identity.destination) || record.id !== bound.id) return null
    if (record.version !== bound.headVersion) {
      // A task can finish after the procedure was revised. Only a previously pinned run can report it.
      if (!writer || !runId || !writer.prepare(`SELECT 1 FROM memory_usage WHERE scope=? AND session_id=? AND run_id=?
        AND memory_id=? AND version=? AND stage='used'`)
        .get(bound.scope,identity.sessionId,runId,bound.id,bound.version)) return null
    }
    if (record.version !== bound.version) {
      const row = db.prepare('SELECT record FROM long_history WHERE scope=? AND id=? AND version=?')
        .get(bound.scope,bound.id,bound.version)
      if (!row) return null
      record = JSON.parse(row.record)
      if (!visible(record,bound.scope,bound.context,this.clock(),identity.destination)) return null
    }
    this.handles.delete(handle)
    this.handles.set(handle, bound)
    return record
  }

  read({ handle, version: requestedVersion, runId }, identity) {
    let record = this.#resolve(handle, identity)
    if (!record) return { status: 'INVALID_HANDLE' }
    if (requestedVersion !== undefined) {
      if (!Number.isInteger(requestedVersion) || requestedVersion < 1) return { status: 'INVALID_INPUT' }
      if (record.kind !== 'procedure') return { status: 'INVALID_HANDLE' }
      const row = this.db?.prepare('SELECT record FROM long_history WHERE scope=? AND id=? AND version=?')
        .get(record.scope, record.id, requestedVersion)
      if (!row) return { status: 'NOT_FOUND' }
      record = JSON.parse(row.record)
      if (record.deleted || !allowed(record.purposes,identity.destination)) return { status: 'NOT_FOUND' }
    }
    if (runId) recordUsage(this.usageWriter(),identity,record,runId,'opened')
    const { kind, data, context, validFrom, validUntil, version } = record
    const result = { status: 'OK', record: { kind, title: publicTitle(record), data, context, validFrom, validUntil, version },
      sources: record.sources.map(source => ({ kind: 'event', id: source.id })) }
    if (requestedVersion !== undefined) {
      const parent = this.handles.get(handle)
      result.executionHandle = this.#handle(record,identity,parent.context,parent.headVersion)
    }
    if (kind === 'procedure' && requestedVersion === undefined) {
      const {scope, id} = record
      const last = this.db && listProcedureOutcomes(this.db, scope, id, 1,{version})[0]
      if (last && (identity.destination !== undefined && identity.destination !== LOCAL || last.authorRole !== identity.authorRole))
        delete last.detail
      result.lastOutcome = last ?? null
      result.recentFailures = last ? this.db.prepare(`SELECT count(*) AS n FROM procedure_outcomes
        WHERE scope=? AND procedure_id=? AND procedure_version=? AND status='failed'`).get(scope, id, version).n : null
      result.fallbackVersion = null
      if (last?.procedureVersion === version && last.status === 'failed' && last.outwardDone === false) {
        result.fallbackVersion = this.db.prepare(`SELECT h.version FROM long_history h
          JOIN procedure_outcomes o ON o.scope=h.scope AND o.procedure_id=h.id AND o.procedure_version=h.version
          WHERE h.scope=? AND h.id=? AND h.version<? AND json_extract(h.record,'$.deleted')=0
            AND (coalesce(json_extract(h.record,'$.purposes'),1) & ?)<>0
          GROUP BY h.version HAVING sum(o.status='ok') > sum(o.status='failed')
            AND (SELECT latest.status FROM procedure_outcomes latest WHERE latest.scope=h.scope
              AND latest.procedure_id=h.id AND latest.procedure_version=h.version
              ORDER BY latest.id DESC LIMIT 1) <> 'failed'
          ORDER BY h.version DESC LIMIT 1`).get(scope, id, version,identity.destination ?? LOCAL)?.version ?? null
      }
    }
    return result
  }

  reportUse(writer,{handle,runId},identity) {
    const record = this.#resolve(handle,identity,writer)
    if (!record) return {status:'INVALID_HANDLE'}
    const opened = writer.prepare(`SELECT 1 FROM memory_usage WHERE scope=? AND session_id=? AND run_id=?
      AND memory_id=? AND version=? AND stage='opened'`).get(record.scope,identity.sessionId,runId,record.id,record.version)
    if (!opened) return {status:'READ_REQUIRED'}
    return {status:recordUsage(writer,identity,record,runId,'used') ? 'OK' : 'RUN_CONFLICT'}
  }

  reportOutcome(writer, {handle, status, failedStep, outwardDone = null, detail = '', runId}, identity) {
    const record = this.#resolve(handle,identity,writer,runId)
    if (record?.kind !== 'procedure') return { status: 'INVALID_HANDLE' }
    if (failedStep !== undefined) {
      if (status === 'ok' || failedStep > record.data.steps.length) return { status: 'INVALID_INPUT' }
      if (record.data.outwardSteps?.length) {
        if (record.data.outwardSteps.some(step => step <= failedStep)) outwardDone = true
        else if (record.authorRole === 'owner') outwardDone ??= false
      }
    }
    if (runId) {
      const prior = writer.prepare(`SELECT o.* FROM memory_usage u JOIN procedure_outcomes o ON o.id=u.outcome_id
        WHERE u.scope=? AND u.session_id=? AND u.run_id=? AND u.memory_id=? AND u.stage='outcome'`)
        .get(record.scope,identity.sessionId,runId,record.id)
      if (prior) {
        const same = prior.procedure_version === record.version && prior.status === status && prior.detail === detail &&
          prior.failed_step === (failedStep ?? null) && prior.outward_done === (outwardDone == null ? null : Number(outwardDone))
        return {status:same ? 'OK' : 'RUN_CONFLICT'}
      }
      if (!recordUsage(writer,identity,record,runId,'used')) return {status:'RUN_CONFLICT'}
    }
    const id = recordProcedureOutcome(writer, {scope:record.scope,procedureId:record.id,procedureVersion:record.version,
      status,failedStep,outwardDone,detail,authorRole:identity.authorRole,sessionId:identity.sessionId})
    if (runId) recordUsage(writer,identity,record,runId,'outcome',id)
    return {status:'OK'}
  }
}

function recordUsage(db,identity,record,runId,stage,outcomeId = null) {
  const keys = [record.scope,identity.sessionId,runId,record.id]
  const inserted = db.prepare(`INSERT INTO memory_usage(scope,session_id,run_id,memory_id,version,stage,recorded_at,outcome_id)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .run(...keys,record.version,stage,new Date().toISOString(),outcomeId)
  return inserted.changes || db.prepare(`SELECT 1 FROM memory_usage
    WHERE scope=? AND session_id=? AND run_id=? AND memory_id=? AND version=? AND stage=?`).get(...keys,record.version,stage)
}
