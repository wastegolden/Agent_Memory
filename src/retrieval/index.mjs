import { randomUUID } from 'node:crypto'
import { allowed, LOCAL, visible } from '../storage/policy.mjs'
import { activeRevision, generalOutcomes, lastRemoval, listProcedureOutcomes, readLong, recordProcedureOutcome } from '../storage/database.mjs'
import { installInitiative, prioritize } from '../storage/initiative.mjs'
import { beliefHint, beliefHistory, beliefUse, boundedHint, recordBeliefUse } from '../storage/beliefs.mjs'
import { influenceFor } from '../storage/influence.mjs'
import { crossChecks } from '../storage/cross-task.mjs'
import { memoryPending } from '../organizer/queue.mjs'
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
const maximumHintRuns = 32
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

  search({ text, scope, context = '', destination = LOCAL, limit = maximumHits + 1, at = new Date().toISOString(),
    includeCue = false }) {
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
      const hit = {scope:row.scope,id:row.id,version:row.version}
      if (includeCue) hit.cue = {exact:Boolean(row.exact),
        matched:JSON.parse(row.matched).filter(word => word.length <= 32).slice(0,4)}
      selected.push(hit)
    }
    return selected
  }
}

export { visible }

export function publicTitle(record) {
  // Titles are explicitly published metadata. Never synthesize one from a value or the first line of a body.
  if (isPublicTitle(record.title)) return record.title.trim()
  return record.kind === 'fact' ? '情境事实' : '通用程序'
}

function currentAdvice(db,identity,record,now,history) {
  const hint = beliefHint(db,identity,record.id,record.version,now,history)
  const influence = influenceFor(db,identity,hint,now,history!==undefined)
  if (!influence) return {hint}
  const {state,revision,condition,expected,reason} = influence
  if (state==='dormant') return {influence}
  return {influence,hint:boundedHint({...hint,influence:state,influenceRevision:revision,condition,expected,
    ...(state==='check' && {reason})})}
}

function useGuide(hint) {
  const check = hint.influence==='check'
  return 'Check current constraints and exceptions first, use predictions only among allowed options (they grant no permission), and if a restriction changes the choice, follow it in the final recommendation and record "exception". ' +
    (hint.influence ? 'Weigh the cost and reversibility of this choice. ' : '') +
    (check ? 'Verify the current case independently. This prediction is for comparison only. ' : '') +
    `If this judgment affected your recommendation or choice, call report_use({handle,runId,beliefId:${hint.id},beliefDecision}) now, even if the result is unknown. ` +
    (check ? 'Use "checked" for a comparison. ' : 'Use "applied" for a consistent claim followed or "checked" for a comparison including a pending candidate. ') +
    'Skip if unused. Report actual results separately with report_outcome.'
}

/** Own one instance per MCP server. Pass the authenticated session binding separately from tool arguments. */
export class MemorySearch {
  constructor(db, { retriever = new SQLiteMemoryRetriever(db),
    readRecord = (scope, id) => readLong(db, scope, id), clock = Date.now, usageWriter = () => db,
    initiative = false } = {}) {
    this.db = db
    this.retriever = retriever
    this.readRecord = readRecord
    this.clock = clock
    this.handles = new Map()
    this.usageWriter = usageWriter
    this.initiative = initiative
  }

  search({ text, scope, context, runId }, identity) {
    if (!identity?.sessionId || !identity.scope || (scope !== undefined && scope !== identity.scope))
      return { status: 'FORBIDDEN' }
    if (memoryPending(this.db,identity.scope)) return {status:'MEMORY_PENDING'}
    if (typeof text !== 'string' || text.length > 256 || (context !== undefined && typeof context !== 'string'))
      return { status: 'INVALID_ARGUMENT' }
    const query = normalizeTerm(text)
    if (!/[\p{L}\p{N}]/u.test(query) || genericTerms.has(query)) return { status: 'REFINE_QUERY' }
    const effectiveContext = context?.trim() ?? (identity.context || '')
    const hits = this.retriever.search({ text: query, scope: identity.scope, context: effectiveContext,
      ...(this.initiative && runId && {includeCue:true}),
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
        records.set(hit.id, {record,cue:hit.cue})
    }
    if (records.size > maximumHits) return { status: 'REFINE_QUERY' }
    if (!records.size) return { status: 'NO_EVIDENCE', stop: true,
      overview: '当前可见范围内没有匹配的有效证据。', next: '停止重复检索，等待新的来源证据。' }
    const results = []
    for (const {record,cue} of records.values()) {
      if (runId) {
        const writer = this.usageWriter()
        recordUsage(writer,identity,record,runId,'recalled')
        if (this.initiative && cue) {
          installInitiative(writer)
          writer.prepare('INSERT OR IGNORE INTO memory_recall VALUES(?,?,?,?,?,?)')
            .run(record.scope,identity.sessionId,runId,record.id,record.version,JSON.stringify(cue))
        }
      }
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
    if (memoryPending(this.db,identity.scope)) return null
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
      record = activeRevision(db,bound.scope,bound.id,bound.version)
      if (!visible(record,bound.scope,bound.context,this.clock(),identity.destination)) return null
    }
    this.handles.delete(handle)
    this.handles.set(handle, bound)
    return record
  }

  read({ handle, version: requestedVersion, runId, includeBeliefs }, identity) {
    if (identity && memoryPending(this.db,identity.scope)) return {status:'MEMORY_PENDING'}
    let record = this.#resolve(handle, identity)
    if (!record) return { status: 'INVALID_HANDLE' }
    if (requestedVersion !== undefined) {
      if (!Number.isInteger(requestedVersion) || requestedVersion < 1) return { status: 'INVALID_INPUT' }
      if (record.kind !== 'procedure') return { status: 'INVALID_HANDLE' }
      record = activeRevision(this.db,record.scope,record.id,requestedVersion)
      if (!record || !allowed(record.purposes,identity.destination)) return { status: 'NOT_FOUND' }
    }
    if (runId) recordUsage(this.usageWriter(),identity,record,runId,'opened')
    const { kind, data, context, validFrom, validUntil, version } = record
    const result = { status: 'OK', record: { kind, title: publicTitle(record), data, context, validFrom, validUntil, version },
      sources: record.sources.map(source => ({ kind: 'event', id: source.id })) }
    if (requestedVersion !== undefined) {
      const parent = this.handles.get(handle)
      result.executionHandle = this.#handle(record,identity,parent.context,parent.headVersion)
    }
    let afterReportId = 0
    if (this.initiative && identity.beliefs && identity.authorRole==='owner') {
      const bound = this.handles.get(handle)
      const currentVersion = version===bound.headVersion && bound.context===(identity.context ?? '')
      if (currentVersion && identity.crossTask) {
        const checks = crossChecks(this.db,identity,this.clock(),record)
        if (checks.length) result.pendingChecks = checks
      }
      if (currentVersion && kind==='procedure') {
        const now = this.clock()
        if (identity.influence && !includeBeliefs)
          result.historyGuide = '普通读取只供本次工作。询问历史变更、原因或证据时，请先用同一 handle 调用 read({handle,includeBeliefs:true})，再判断资料是否缺失。'
        if (includeBeliefs) result.beliefHistory = beliefHistory(this.db,identity,record.id,version,now)
        const {hint,influence} = currentAdvice(this.db,identity,record,now,result.beliefHistory)
        if (influence && includeBeliefs) result.beliefInfluence = influence
        // Set aside the judgment's original sample, not later execution feedback.
        if (influence && influence.state!=='active') afterReportId = result.beliefHistory?.at(-1)?.throughReportId ??
          this.db.prepare('SELECT through_id FROM memory_beliefs WHERE id=?').get(influence.beliefId).through_id
        if (hint) {
          result.beliefHint = hint
          if (runId) {
            result.beliefUseGuide = useGuide(hint)
            const seen = bound.hints ??= new Map()
            seen.delete(runId)
            if (seen.size >= maximumHintRuns) seen.delete(seen.keys().next().value)
            const receipt = {id:hint.id,destination:identity.destination,influenceRevision:hint.influenceRevision}
            seen.set(runId,receipt)
            if (result.executionHandle) this.handles.get(result.executionHandle).hints = new Map([[runId,receipt]])
          }
        }
      }
    }
    if (kind === 'procedure' && requestedVersion === undefined) {
      const {scope, id} = record
      const last = this.db && listProcedureOutcomes(this.db,scope,id,1,{version,afterReportId})[0]
      if (last && (identity.destination !== undefined && identity.destination !== LOCAL || last.authorRole !== identity.authorRole))
        delete last.detail
      result.lastOutcome = last ?? null
      const general = last && `(SELECT * FROM ${generalOutcomes(this.db)} WHERE id>$afterReportId)`
      result.recentFailures = last ? this.db.prepare(`SELECT count(*) AS n FROM ${general}
        WHERE scope=? AND procedure_id=? AND procedure_version=? AND status='failed'`).get({afterReportId},scope,id,version).n : null
      result.fallbackVersion = null
      if (last?.procedureVersion === version && last.status === 'failed' && last.outwardDone === false) {
        result.fallbackVersion = this.db.prepare(`SELECT h.version FROM long_history h
          JOIN ${general} o ON o.scope=h.scope AND o.procedure_id=h.id AND o.procedure_version=h.version
          WHERE h.scope=? AND h.id=? AND h.version<? AND h.version>?
            AND (coalesce(json_extract(h.record,'$.purposes'),1) & ?)<>0
          GROUP BY h.version HAVING sum(o.status='ok') > sum(o.status='failed')
            AND (SELECT latest.status FROM ${general} latest WHERE latest.scope=h.scope
              AND latest.procedure_id=h.id AND latest.procedure_version=h.version
              ORDER BY latest.id DESC LIMIT 1) <> 'failed'
          ORDER BY h.version DESC LIMIT 1`).get({afterReportId},scope,id,version,lastRemoval(this.db,scope,id),identity.destination ?? LOCAL)?.version ?? null
      }
    }
    return result
  }

  reportUse(writer,{handle,runId,beliefId,beliefDecision},identity) {
    if (memoryPending(writer,identity.scope)) return {status:'MEMORY_PENDING'}
    const record = this.#resolve(handle,identity,writer)
    if (!record) return {status:'INVALID_HANDLE'}
    const opened = writer.prepare(`SELECT 1 FROM memory_usage WHERE scope=? AND session_id=? AND run_id=?
      AND memory_id=? AND version=? AND stage='opened'`).get(record.scope,identity.sessionId,runId,record.id,record.version)
    if (!opened) return {status:'READ_REQUIRED'}
    const explicit = beliefId!==undefined || beliefDecision!==undefined
    let influenceRevision
    if (explicit) {
      if (!this.initiative || !identity.beliefs || identity.authorRole!=='owner') return {status:'FORBIDDEN'}
      if (!Number.isSafeInteger(beliefId) || beliefId<1 || !['applied','checked','exception'].includes(beliefDecision))
        return {status:'INVALID_INPUT'}
      const bound = this.handles.get(handle)
      const seen = bound.hints?.get(runId)
      if (record.kind!=='procedure' || record.version!==bound.headVersion ||
          seen?.id!==beliefId || seen.destination!==identity.destination) return {status:'READ_REQUIRED'}
      const {hint:current} = currentAdvice(writer,identity,record,this.clock())
      if (current?.id!==beliefId || current.influenceRevision!==seen.influenceRevision) return {status:'STALE_EVIDENCE'}
      if (beliefDecision==='applied' && (current.verdict!=='consistent' || current.influence==='check'))
        return {status:'INVALID_INPUT'}
      influenceRevision = current.influenceRevision
    }
    const used = recordUsage(writer,identity,record,runId,'used')
    if (explicit && used) {
      if (used===1) recordBeliefUse(writer,identity,record,runId,beliefId,beliefDecision,influenceRevision)
      else {
        const prior = beliefUse(writer,identity,record,runId)
        if (prior?.beliefId!==beliefId || prior.beliefDecision!==beliefDecision ||
            prior.influenceRevision!==influenceRevision) return {status:'RUN_CONFLICT'}
      }
    }
    if (this.initiative && used === 1 && identity.authorRole === 'owner') {
      installInitiative(writer)
      prioritize(writer,record,2)
    }
    return {status:used ? 'OK' : 'RUN_CONFLICT'}
  }

  reportOutcome(writer, {handle, status, failedStep, outwardDone = null, detail = '', runId}, identity) {
    if (memoryPending(writer,identity.scope)) return {status:'MEMORY_PENDING'}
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
    if (runId) {
      recordUsage(writer,identity,record,runId,'outcome',id)
      if (this.initiative && identity.authorRole === 'owner' &&
          beliefUse(writer,identity,record,runId)?.beliefDecision!=='exception') {
        installInitiative(writer)
        prioritize(writer,record,status === 'ok' ? 2 : 3,status === 'fallback' ? undefined : id)
      }
    }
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
