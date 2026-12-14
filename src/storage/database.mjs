import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { initQueue } from '../organizer/queue.mjs'
import { installIndex, rebuildIndex } from '../retrieval/index.mjs'

export const factKey = value => value.normalize('NFKC').trim().toLowerCase()
const factIndex = `CREATE UNIQUE INDEX fact_identity ON long_records(scope,context,fact_subject,fact_key)
  WHERE kind='fact' AND deleted=0`

const outcomeSchema = `
  CREATE TABLE procedure_outcomes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, procedure_id TEXT NOT NULL,
    procedure_version INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('ok','failed','fallback')),
    failed_step INTEGER, outward_done INTEGER CHECK(outward_done IN (0, 1)), detail TEXT NOT NULL DEFAULT '',
    author_role TEXT NOT NULL CHECK(author_role IN ('owner','worker','external')),
    session_id TEXT NOT NULL, recorded_at TEXT NOT NULL
  );
  CREATE INDEX procedure_outcomes_recent ON procedure_outcomes(scope, procedure_id, id DESC);
  CREATE INDEX procedure_outcomes_version ON procedure_outcomes(scope, procedure_id, procedure_version, id DESC);
`

const longRevisionSchema = `
  CREATE TABLE long_revisions (scope TEXT PRIMARY KEY, rev INTEGER NOT NULL);
  CREATE TABLE long_events (
    scope TEXT NOT NULL, rev INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
    id TEXT NOT NULL, action TEXT NOT NULL, from_version INTEGER NOT NULL, to_version INTEGER NOT NULL,
    PRIMARY KEY(scope, rev, seq)
  );
  CREATE INDEX procedures_by_scope ON long_records(scope,id) WHERE kind='procedure';
  CREATE INDEX procedure_history_by_scope ON long_history(scope,id,version)
    WHERE json_extract(record,'$.kind')='procedure';
`

const schema = `
  CREATE TABLE IF NOT EXISTS session_roles (
    conversationId TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK(role IN ('reader','owner','organizer')),
    scope TEXT NOT NULL,
    seen_rev INTEGER NOT NULL DEFAULT -1,
    snapshot TEXT NOT NULL DEFAULT '[]',
    seen_long_rev INTEGER NOT NULL DEFAULT -1,
    no_capture INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS list_revisions (
    scope TEXT PRIMARY KEY, rev INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS short_items (
    scope TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
    updated_at TEXT NOT NULL, version INTEGER NOT NULL, author_role TEXT NOT NULL,
    expires_at TEXT, promoted_to TEXT, dedupe_key TEXT NOT NULL,
    PRIMARY KEY (scope, id)
  );
  CREATE INDEX IF NOT EXISTS short_duplicate ON short_items(scope, dedupe_key, status);
  CREATE TABLE IF NOT EXISTS short_bodies (
    scope TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, sources TEXT NOT NULL,
    PRIMARY KEY (scope, id),
    FOREIGN KEY (scope, id) REFERENCES short_items(scope, id)
  );
  CREATE TABLE IF NOT EXISTS long_records (
    scope TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    data TEXT NOT NULL, context TEXT NOT NULL, valid_from TEXT, valid_until TEXT,
    tags TEXT NOT NULL, sources TEXT NOT NULL, version INTEGER NOT NULL,
    deleted INTEGER NOT NULL, author_role TEXT NOT NULL, updated_at TEXT NOT NULL,
    fact_subject TEXT, fact_key TEXT,
    PRIMARY KEY (scope, id)
  );
  CREATE TABLE IF NOT EXISTS long_history (
    scope TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, record TEXT NOT NULL,
    PRIMARY KEY (scope, id, version)
  );
  CREATE TABLE IF NOT EXISTS receipts (
    scope TEXT NOT NULL, proposal_id TEXT NOT NULL, consumer_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (scope, proposal_id)
  );
`

function migrateV1(db) {
  db.exec(`DROP INDEX fact_identity;
    ALTER TABLE long_records ADD COLUMN fact_subject TEXT;
    ALTER TABLE long_records ADD COLUMN fact_key TEXT;
    ALTER TABLE memory_queue ADD COLUMN retry_after INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE memory_queue ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;`)
  const update = db.prepare('UPDATE long_records SET fact_subject=?,fact_key=? WHERE scope=? AND id=?')
  const retire = db.prepare('UPDATE long_records SET deleted=1,version=version+1,updated_at=? WHERE scope=? AND id=?')
  const revision = db.prepare('INSERT INTO long_history VALUES (?,?,?,?)')
  const winners = new Map()
  const facts = db.prepare(`SELECT scope,id,deleted,context,data FROM long_records WHERE kind='fact'
    ORDER BY (author_role='owner') DESC,(author_role='worker') DESC,updated_at DESC,version DESC,id`).all()
  for (const {scope,id,deleted,context,data} of facts) {
    const parsed = JSON.parse(data)
    const subject = factKey(parsed.subject)
    const key = factKey(parsed.key)
    update.run(subject,key,scope,id)
    if (deleted) continue
    const identity = JSON.stringify([scope,context,subject,key])
    const winner = winners.get(identity)
    if (winner === undefined) {
      winners.set(identity,id)
    } else {
      const record = readLong(db,scope,id)
      const updatedAt = new Date(Math.max(Date.now(),Date.parse(record.updatedAt)+1)).toISOString()
      retire.run(updatedAt,scope,id)
      revision.run(scope,id,record.version+1,JSON.stringify({...record, version:record.version+1,
        updatedAt, deleted:true, supersededBy:winner}))
    }
  }
  rebuildIndex(db)
}

// Keep this migration metadata-only. Transcript IO belongs to the offline repair command.
function migrateV6(db) {
  db.exec(schema)
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='transcript_ranges'").get() &&
      !db.prepare("SELECT 1 FROM pragma_table_info('transcript_ranges') WHERE name='purposes'").get())
    db.exec('ALTER TABLE transcript_ranges ADD COLUMN purposes INTEGER NOT NULL DEFAULT 1')
  for (const [table, columns] of Object.entries({
    memory_queue: ["origin_kind TEXT NOT NULL DEFAULT 'unknown'", "quotes TEXT NOT NULL DEFAULT '[]'", 'queued_at TEXT'],
    short_items: [],
    long_records: ['direct_sources TEXT'],
  })) {
    const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name))
    for (const column of [...columns, 'observed_at TEXT', 'purposes INTEGER NOT NULL DEFAULT 1']) {
      if (!existing.has(column.split(' ')[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`)
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS organizer_sessions (
      consumer_id TEXT PRIMARY KEY, scope TEXT NOT NULL, author_role TEXT NOT NULL,
      batch_id TEXT NOT NULL, page TEXT, opened TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS memory_usage (
      scope TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL,
      memory_id TEXT NOT NULL, version INTEGER NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('recalled','opened','used','outcome')),
      recorded_at TEXT NOT NULL, outcome_id INTEGER REFERENCES procedure_outcomes(id),
      PRIMARY KEY(scope, session_id, run_id, memory_id, version, stage)
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS single_execution ON memory_usage(scope,session_id,run_id,memory_id,stage)
      WHERE stage IN ('used','outcome');
  `)
}

export function openDatabase(file, { readOnly = false, busyTimeout = 3000 } = {}) {
  if (!Number.isSafeInteger(busyTimeout) || busyTimeout < 0 || busyTimeout > 60000) {
    throw new RangeError('busyTimeout must be an integer between 0 and 60000')
  }
  if (!readOnly && file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file, { readOnly, timeout: busyTimeout })
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeout}`)
    const schemaVersion = db.prepare('PRAGMA user_version')
    const version = schemaVersion.get().user_version
    if (version === 7) return db
    if ([1,2,3,4,5,6].includes(version) && readOnly) throw new Error('Open the memory database for writing once to upgrade it')
    if (![0,1,2,3,4,5,6].includes(version) || readOnly) throw new Error('Unsupported or uninitialized memory database')
    db.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE')
    const lockedVersion = schemaVersion.get().user_version
    switch (lockedVersion) {
      case 0:
        db.exec(schema)
        initQueue(db)
        installIndex(db)
        db.exec(factIndex)
        db.exec(outcomeSchema)
        db.exec(longRevisionSchema)
        break
      case 1:
        migrateV1(db)
        db.exec(factIndex)
        // Continue through the later schema upgrades under the same lock.
      case 2:
      case 3:
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='procedure_outcomes'").get()) {
          db.exec(`ALTER TABLE procedure_outcomes RENAME TO old_outcomes;
            DROP INDEX IF EXISTS procedure_outcomes_recent;`)
          db.exec(outcomeSchema)
          db.exec(`INSERT INTO procedure_outcomes SELECT * FROM old_outcomes;
            UPDATE sqlite_sequence SET seq=max(seq,coalesce((SELECT seq FROM sqlite_sequence WHERE name='old_outcomes'),0))
              WHERE name='procedure_outcomes';
            DROP TABLE old_outcomes;`)
        } else {
          db.exec(outcomeSchema)
        }
        db.exec(`ALTER TABLE session_roles ADD COLUMN seen_long_rev INTEGER NOT NULL DEFAULT -1;
          UPDATE session_roles SET seen_long_rev=0 WHERE seen_rev>=0;`)
        db.exec(longRevisionSchema)
      case 4:
        db.exec('ALTER TABLE session_roles ADD COLUMN no_capture INTEGER NOT NULL DEFAULT 0')
        break
      case 5:
      case 6:
        break
      case 7:
        db.exec('COMMIT')
        return db
      default:
        throw new Error('Unsupported memory database version')
    }
    if (lockedVersion < 6) migrateV6(db)
    if (!db.prepare("SELECT 1 FROM pragma_table_info('memory_queue') WHERE name='urgent'").get())
      db.exec('ALTER TABLE memory_queue ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0')
    db.exec(`CREATE TABLE IF NOT EXISTS foreground_activity (
      conversation_id TEXT PRIMARY KEY, scope TEXT NOT NULL, active_until INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS organizer_daemons (
      scope TEXT PRIMARY KEY, consumer_id TEXT NOT NULL, active_until INTEGER NOT NULL
    );
    PRAGMA user_version = 7; COMMIT`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function listShort(db, scope, destination = 1) {
  // One statement gives both revision and list rows from the same SQLite snapshot.
  const rows = db.prepare(`SELECT rev, s.id, s.title, s.status, s.updated_at AS updatedAt
    FROM list_revisions AS r LEFT JOIN short_items AS s
      ON s.scope=r.scope AND s.status IN ('open','done','expired') AND (s.purposes & ?)<>0
    WHERE r.scope=? ORDER BY s.updated_at DESC,s.id`).all(destination,scope)
  return {
    list_rev: rows[0]?.rev ?? 0,
    items: rows.filter(row => row.id !== null).map(({id, title, status, updatedAt}) =>
      ({id, title, status, updatedAt})),
  }
}

export function readShort(db, scope, id) {
  const row = db.prepare(`SELECT s.scope,s.id,s.title,s.status,s.version,
    s.author_role AS authorRole,s.updated_at AS updatedAt,s.expires_at AS expiresAt,
    s.promoted_to AS promotedTo,b.body,b.sources,s.observed_at AS observedAt,s.purposes
    FROM short_items s JOIN short_bodies b USING(scope,id) WHERE scope=? AND id=?`).get(scope,id)
  return row ? {...row, sources: JSON.parse(row.sources)} : null
}

export function readLong(db, scope, id) {
  const row = db.prepare('SELECT * FROM long_records WHERE scope=? AND id=?').get(scope,id)
  if (!row) return null
  return {scope,id,kind:row.kind,title:row.title,data:JSON.parse(row.data),context:row.context,
    validFrom:row.valid_from,validUntil:row.valid_until,tags:JSON.parse(row.tags),sources:JSON.parse(row.sources),
    version:row.version,deleted:Boolean(row.deleted),authorRole:row.author_role,updatedAt:row.updated_at,
    observedAt:row.observed_at ?? null,purposes:row.purposes ?? 1,directSources:JSON.parse(row.direct_sources ?? 'null')}
}

export function historyLong(db, scope, id) {
  return db.prepare('SELECT record FROM long_history WHERE scope=? AND id=? ORDER BY version')
    .all(scope,id).map(row => JSON.parse(row.record))
}

// A reused ID keeps its version counter. Only local audit can cross a removal.
export function lastRemoval(db, scope, id) {
  return db.prepare(`SELECT version FROM long_history WHERE scope=? AND id=?
    AND json_extract(record,'$.deleted')=1 ORDER BY version DESC LIMIT 1`).get(scope,id)?.version ?? 0
}

export function activeRevision(db, scope, id, version) {
  if (!db || version <= lastRemoval(db,scope,id)) return null
  const row = db.prepare('SELECT record FROM long_history WHERE scope=? AND id=? AND version=?')
    .get(scope,id,version)
  return row && JSON.parse(row.record)
}

// The caller holds BEGIN IMMEDIATE from handle resolution through this insert.
export function recordProcedureOutcome(db, {scope, procedureId, procedureVersion, status, failedStep = null,
  outwardDone, detail = '', authorRole, sessionId}) {
  return db.prepare(`INSERT INTO procedure_outcomes
    (scope,procedure_id,procedure_version,status,failed_step,outward_done,detail,author_role,session_id,recorded_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(scope, procedureId, procedureVersion, status, failedStep,
      outwardDone == null ? null : Number(outwardDone), detail, authorRole, sessionId, new Date().toISOString()).lastInsertRowid
}

export const hasBeliefUses = db => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_belief_uses' AND type='table'").get()

// Use one population for advice, fallback, organizer details and review. Audit and
// idempotency still consult procedure_outcomes directly, including exceptions.
export function generalOutcomes(db) {
  if (!hasBeliefUses(db)) return 'procedure_outcomes'
  return `(SELECT raw.* FROM procedure_outcomes raw WHERE NOT EXISTS (
    SELECT 1 FROM memory_usage u JOIN memory_belief_uses b USING(scope,session_id,run_id,memory_id,version)
    WHERE u.outcome_id=raw.id AND u.stage='outcome' AND b.decision='exception'))`
}

export function listProcedureOutcomes(db, scope, id, limit = 3, {role = null,version = null,after = 0,afterReportId = 0} = {}) {
  return db.prepare(`SELECT procedure_version AS procedureVersion, status, failed_step AS failedStep,
    outward_done AS outwardDone, detail, author_role AS authorRole, recorded_at AS recordedAt
    FROM ${generalOutcomes(db)} WHERE scope=? AND procedure_id=? AND procedure_version>? AND (? IS NULL OR author_role=?)
      AND (? IS NULL OR procedure_version=?) AND id>? ORDER BY id DESC LIMIT ?`)
    .all(scope,id,after,role,role,version,version,afterReportId,limit)
    .map(row => ({...row,outwardDone:row.outwardDone === null ? null : Boolean(row.outwardDone)}))
}
