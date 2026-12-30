import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { hash, id, day, clean, bounded, oneLine, redact, redactData, redactText, terms as termSet, sameTask, entities, similarity, NODE_TERMS } from './util.js'
import { segment } from './span-index.js'
import { prepareGraphSearch } from './graph-search.js'
import { prepareCues } from './recall-cues.js'

export const SCHEMA_VERSION = 12

/** Retention caps for the two append-only tables. Oldest rows go first. */
export const MAX_SPANS_PER_SCOPE = 20000
export const MAX_ACTIVATIONS_PER_SCOPE = 20000

const jsonText = value => value === null || value === undefined ? null : bounded(JSON.stringify(redactData(value)), 4000)
const parseJson = (value, fallback) => {
  if (!value) return fallback
  try { return JSON.parse(value) } catch { return fallback }
}

const RESTORABLE_NODE_COLS = [
  'claim', 'kind', 'state', 'valid_to', 'valid_from', 'superseded_by', 'pin',
  'q_value', 'helpful', 'harmful', 'last_helpful_at', 'stale_check',
  'status', 'stress_reason', 'symbol_hash', 'lobe_id', 'compiled_guardrail',
  'branch', 'paths_glob', 'git_sha', 'context_text', 'terms', 'anchor',
  'hash', 'weight', 'support', 'hits', 'salience', 'seen',
  'version', 'agent_id', 'belief_alpha', 'belief_beta', 'witness_agents',
  'env_verified', 'privacy_tier', 'hlc', 'tx_id',
]

function normalizeWitnessAgents(value) {
  let list = []
  if (Array.isArray(value)) list = value
  else if (typeof value === 'string' && value.trim()) {
    const parsed = parseJson(value, null)
    list = Array.isArray(parsed) ? parsed : [value]
  }
  const out = []
  const seen = new Set()
  for (const item of list) {
    const s = String(item ?? '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

function witnessAgentsJson(value) {
  return JSON.stringify(normalizeWitnessAgents(value))
}

function formatHyperedgeRow(row, conditions = []) {
  if (!row) return null
  return {
    id: row.id,
    scope: row.scope,
    target_node_id: row.target_node_id ?? null,
    action: row.action,
    threshold: Number(row.threshold),
    q_value: Number(row.q_value),
    hits: Number(row.hits),
    agent_id: row.agent_id ?? 'dsh',
    privacy_tier: row.privacy_tier ?? 'repo',
    hlc: row.hlc ?? null,
    updated_at: Number(row.updated_at),
    conditions,
  }
}

function formatMemTxRow(row) {
  if (!row) return null
  return {
    tx_id: row.tx_id,
    scope: row.scope,
    branch_id: row.branch_id,
    parent_branch_id: row.parent_branch_id,
    agent_id: row.agent_id,
    session_id: row.session_id ?? null,
    state: row.state,
    created_at: Number(row.created_at),
    closed_at: row.closed_at === null || row.closed_at === undefined ? null : Number(row.closed_at),
    summary: row.summary ?? null,
  }
}

function formatAgentProfileRow(row) {
  if (!row) return null
  return {
    scope: row.scope,
    agent_id: row.agent_id,
    domain: row.domain,
    alpha: Number(row.alpha),
    beta: Number(row.beta),
    updated_at: Number(row.updated_at),
  }
}

function toFloat32Array(vec) {
  if (!vec) return null
  if (vec instanceof Float32Array) return vec
  if (Array.isArray(vec)) return Float32Array.from(vec)
  if (ArrayBuffer.isView(vec)) {
    return new Float32Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength))
  }
  return null
}

function fromFloat32Blob(blob) {
  if (!blob) return new Float32Array(0)
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Float32Array(copy.buffer)
}

function parseJsonStrict(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return null }
}

function canonicalJson(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

function buildContextText(node) {
  if (typeof node?.context_text === 'string' && node.context_text.trim()) {
    return bounded(oneLine(redactText(node.context_text)), 240)
  }
  const parts = []
  if (node?.kind) parts.push(`kind:${node.kind}`)
  if (node?.branch && node.branch !== '*') parts.push(`branch:${node.branch}`)
  if (node?.anchor && String(node.anchor).startsWith('file:')) parts.push(`files:${String(node.anchor).slice(5)}`)
  if (node?.paths_glob) parts.push(`glob:${node.paths_glob}`)
  if (node?.source) parts.push(`source:${node.source}`)
  return parts.length ? `[${parts.join(' ')}]` : ''
}

function ftsMatchQuery(queryOrTerms) {
  const raw = Array.isArray(queryOrTerms) ? queryOrTerms : termSet(String(queryOrTerms ?? ''), NODE_TERMS)
  const tokens = []
  const seen = new Set()
  for (const t of raw) {
    const cleanToken = String(t ?? '').replaceAll('"', '').trim()
    if (!cleanToken || !/[\p{L}\p{N}]/u.test(cleanToken)) continue
    if (seen.has(cleanToken)) continue
    seen.add(cleanToken)
    tokens.push(`"${cleanToken}"`)
    if (tokens.length >= 48) break
  }
  return tokens.join(' OR ')
}

/**
 * Storage for harness revision trees, episodes, evidence and the append-only ledger.
 *
 * Design notes:
 * - Content-addressed: `blob` holds component bodies by sha256, so identical edits across
 *   revisions cost nothing and diffs are exact.
 * - `rev.parent` forms the version chain, which is what makes rollback-to-any-point and
 *   two-version diff cheap.
 * - Budgets live in `budget` and are reserved inside a transaction *before* a request is
 *   dispatched, so a crash cannot refund spent capacity.
 * - `ledger` is append-only: every adoption must be explainable after the fact.
 */
export class Store {
  constructor(path, { now = Date.now, maxNodes = 500, tieredRetention = false, rankedRecall = false, adaptiveRecall = false, readOnly = false } = {}) {
    this.now = now
    this.dbPath = path
    // The configured cap, so the automatic prune after every write honours `memory.maxNodes`
    // instead of a hard-coded 500 that only `/mem prune` could override.
    this.maxNodes = maxNodes
    this.tieredRetention = tieredRetention
    this.rankedRecall = rankedRecall
    this.adaptiveRecall = adaptiveRecall
    this.readOnly = Boolean(readOnly)
    this.graphEpoch = 0
    if (this.readOnly) {
      this.db = new DatabaseSync(path, { readOnly: true })
      this.db.exec('PRAGMA busy_timeout=5000;')
      const version = this.db.prepare('PRAGMA user_version').get().user_version
      if (version > SCHEMA_VERSION) {
        this.db.close()
        throw new Error(`数据库版本 ${version} 高于插件支持的 ${SCHEMA_VERSION}`)
      }
      return
    }
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;`)
    const version = this.db.prepare('PRAGMA user_version').get().user_version
    if (version > SCHEMA_VERSION) {
      this.db.close()
      throw new Error(`数据库版本 ${version} 高于插件支持的 ${SCHEMA_VERSION}`)
    }
    try {
      // The span index is derived data, so a shape change drops and rebuilds it. That rebuild
      // must happen exactly once, on migration — putting it in the CREATE block below wiped the
      // index on every process start, which silently destroyed cross-session memory.
      if (version > 0 && version < 6) {
        this.db.exec('DROP TABLE IF EXISTS span_fts; DROP TABLE IF EXISTS span; DROP TABLE IF EXISTS span_meta;')
      }
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT OR IGNORE INTO meta VALUES ('epoch','0');

        CREATE TABLE IF NOT EXISTS blob(
          hash TEXT PRIMARY KEY,
          body TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          created INTEGER NOT NULL);

        CREATE TABLE IF NOT EXISTS rev(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          parent TEXT REFERENCES rev(id) ON DELETE SET NULL,
          tree TEXT NOT NULL,
          state TEXT NOT NULL,
          taxes INTEGER NOT NULL,
          created INTEGER NOT NULL,
          reason TEXT);
        CREATE INDEX IF NOT EXISTS rev_scope ON rev(scope, created);
        CREATE INDEX IF NOT EXISTS rev_state ON rev(scope, state);

        CREATE TABLE IF NOT EXISTS episode(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          task_key TEXT NOT NULL,
          trigger TEXT NOT NULL,
          from_rev TEXT NOT NULL REFERENCES rev(id) ON DELETE CASCADE,
          to_rev TEXT REFERENCES rev(id) ON DELETE SET NULL,
          divergence TEXT,
          target TEXT,
          lesson TEXT,
          cost TEXT,
          state TEXT NOT NULL,
          reason TEXT,
          created INTEGER NOT NULL,
          finished INTEGER);
        CREATE INDEX IF NOT EXISTS episode_scope ON episode(scope, created);
        CREATE INDEX IF NOT EXISTS episode_task ON episode(scope, task_key, created);
        CREATE INDEX IF NOT EXISTS episode_target ON episode(scope, target, state);

        CREATE TABLE IF NOT EXISTS evidence(
          id TEXT PRIMARY KEY,
          episode TEXT NOT NULL REFERENCES episode(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          path TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS evidence_episode ON evidence(episode, kind);

        CREATE TABLE IF NOT EXISTS lesson(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          kind TEXT NOT NULL,
          terms TEXT NOT NULL,
          task_key TEXT NOT NULL,
          task TEXT,
          summary TEXT NOT NULL,
          detail TEXT,
          success TEXT,
          divergence TEXT,
          trajectory TEXT,
          support INTEGER NOT NULL DEFAULT 1,
          contradictions INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'observed',
          episode TEXT,
          rev TEXT,
          last_reason TEXT,
          last_attempt INTEGER,
          created INTEGER NOT NULL,
          seen INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS lesson_scope ON lesson(scope, state, seen);
        CREATE INDEX IF NOT EXISTS lesson_rev ON lesson(rev);
        CREATE TABLE IF NOT EXISTS lesson_task_evidence(
          lesson TEXT NOT NULL REFERENCES lesson(id) ON DELETE CASCADE,
          session_key TEXT NOT NULL, task_key TEXT NOT NULL, rework INTEGER NOT NULL,
          PRIMARY KEY(lesson,session_key,task_key));

        CREATE TABLE IF NOT EXISTS watch(
          rev TEXT PRIMARY KEY REFERENCES rev(id) ON DELETE CASCADE,
          scope TEXT NOT NULL,
          task_key TEXT NOT NULL,
          remaining INTEGER NOT NULL,
          baseline TEXT NOT NULL,
          verdict TEXT,
          decided INTEGER,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS watch_open ON watch(scope, verdict);

        CREATE TABLE IF NOT EXISTS ledger(
          id TEXT PRIMARY KEY,
          rev TEXT,
          scope TEXT NOT NULL,
          action TEXT NOT NULL,
          actor TEXT NOT NULL,
          gate TEXT,
          detail TEXT,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS ledger_scope ON ledger(scope, created);

        CREATE TABLE IF NOT EXISTS budget(
          key TEXT PRIMARY KEY,
          day TEXT NOT NULL,
          used INTEGER NOT NULL DEFAULT 0,
          reserved INTEGER NOT NULL DEFAULT 0);

        CREATE TABLE IF NOT EXISTS call(
          id TEXT PRIMARY KEY,
          episode TEXT REFERENCES episode(id) ON DELETE CASCADE,
          phase TEXT NOT NULL,
          day TEXT NOT NULL,
          input_bytes INTEGER NOT NULL,
          outcome TEXT NOT NULL,
          usage TEXT,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS call_day ON call(day);
        CREATE INDEX IF NOT EXISTS call_episode ON call(episode);

        -- Memory skeleton (1.5). State, not policy: no revision tree, no gate, no model call.
        CREATE TABLE IF NOT EXISTS node(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          kind TEXT NOT NULL,
          claim TEXT NOT NULL,
          terms TEXT NOT NULL,
          anchor TEXT,
          hash TEXT,
          source TEXT,
          seq INTEGER NOT NULL DEFAULT 0,
          pin INTEGER NOT NULL DEFAULT 0,
          valid_from INTEGER NOT NULL,
          valid_to INTEGER,
          recorded_at INTEGER NOT NULL,
          weight REAL NOT NULL DEFAULT 1.0,
          support INTEGER NOT NULL DEFAULT 1,
          hits INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'active',
          created INTEGER NOT NULL,
          seen INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS node_scope ON node(scope, state, kind, seen);
        CREATE INDEX IF NOT EXISTS node_anchor ON node(scope, anchor);

        CREATE TABLE IF NOT EXISTS edge(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          src TEXT NOT NULL,
          dst TEXT NOT NULL,
          rel TEXT NOT NULL,
          w REAL NOT NULL DEFAULT 1.0,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS edge_scope ON edge(scope, src);
        CREATE INDEX IF NOT EXISTS edge_dst ON edge(scope, dst);

        -- Addressable span index (1.10). Derived data: it is rebuilt from the logs, so schema
        -- changes drop and recreate rather than migrate.
        --
        -- session is part of the identity. Sequence numbers restart at zero in every session,
        -- so a project-wide index keyed only by (scope, seq) cannot tell two sessions apart —
        -- and a project-wide watermark silently skips every session after the first.
        CREATE TABLE IF NOT EXISTS span(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL,
          session TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL DEFAULT '',
          hash TEXT NOT NULL,
          text TEXT NOT NULL,
          bytes INTEGER NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS span_hash ON span(scope, hash);
        CREATE INDEX IF NOT EXISTS span_seq ON span(scope, session, seq);
        CREATE TABLE IF NOT EXISTS span_meta(
          scope TEXT NOT NULL,
          session TEXT NOT NULL,
          watermark INTEGER NOT NULL DEFAULT -1,
          PRIMARY KEY(scope, session));

        CREATE TABLE IF NOT EXISTS span_ref(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL,
          session TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL DEFAULT '',
          span_id INTEGER NOT NULL REFERENCES span(id) ON DELETE CASCADE,
          UNIQUE(scope, session, seq));
        CREATE INDEX IF NOT EXISTS span_ref_span ON span_ref(span_id, id DESC);
        CREATE INDEX IF NOT EXISTS span_ref_scope ON span_ref(scope, id DESC);

        CREATE VIRTUAL TABLE IF NOT EXISTS span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED);

        CREATE TABLE IF NOT EXISTS activation(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          node TEXT NOT NULL,
          query TEXT,
          at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS activation_scope ON activation(scope, at);

        -- Entity index (2.1). A node mentions the identifiers, packages and symbols it talks
        -- about; two nodes that never share a rare bigram still meet at the entity they share.
        -- Derived from claims, so it is rebuilt rather than migrated.
        CREATE TABLE IF NOT EXISTS mention(
          scope TEXT NOT NULL,
          node TEXT NOT NULL,
          entity TEXT NOT NULL,
          PRIMARY KEY(scope, node, entity));
        CREATE INDEX IF NOT EXISTS mention_entity ON mention(scope, entity);

        -- Anti-relearning tombstones (3.0): created strictly on explicit human forget.
        CREATE TABLE IF NOT EXISTS tombstone(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          claim_hash TEXT NOT NULL,
          terms TEXT NOT NULL,
          entities TEXT NOT NULL,
          reason TEXT,
          created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS tombstone_scope ON tombstone(scope);

        -- Optional float32 embeddings for tool-only hybrid recall (3.0).
        CREATE TABLE IF NOT EXISTS node_vec(
          node_id TEXT PRIMARY KEY,
          dim INTEGER NOT NULL,
          vec BLOB NOT NULL);

        -- v11: Plane 1 working state frame, antibody immune system, GNG mycelium overlay,
        -- O(1) COW branch registry, and delta revision snapshots.
        CREATE TABLE IF NOT EXISTS working_frame(
          scope TEXT NOT NULL,
          session TEXT NOT NULL,
          goal TEXT,
          dead_ends TEXT NOT NULL DEFAULT '[]',
          hypotheses TEXT NOT NULL DEFAULT '[]',
          active_surface TEXT NOT NULL DEFAULT '[]',
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(scope, session));

        CREATE TABLE IF NOT EXISTS antibody(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          err_sig_hi INTEGER NOT NULL,
          err_sig_lo INTEGER NOT NULL,
          paths_glob TEXT,
          root_cause TEXT NOT NULL,
          fix_recipe TEXT NOT NULL,
          git_sha TEXT,
          q_value REAL NOT NULL DEFAULT 0.85,
          hits INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS antibody_scope ON antibody(scope);

        CREATE TABLE IF NOT EXISTS gng_unit(
          scope TEXT NOT NULL,
          branch_id TEXT NOT NULL DEFAULT '*',
          id TEXT NOT NULL,
          label TEXT NOT NULL,
          vector BLOB NOT NULL,
          error REAL NOT NULL DEFAULT 0,
          member_count INTEGER NOT NULL DEFAULT 0,
          tombstone INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(scope, branch_id, id));

        CREATE TABLE IF NOT EXISTS gng_edge(
          scope TEXT NOT NULL,
          branch_id TEXT NOT NULL DEFAULT '*',
          source_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          age INTEGER NOT NULL DEFAULT 0,
          tombstone INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(scope, branch_id, source_id, target_id));

        CREATE TABLE IF NOT EXISTS mem_branch(
          scope TEXT NOT NULL,
          branch_id TEXT NOT NULL,
          parent_branch_id TEXT,
          created_at INTEGER NOT NULL,
          label TEXT,
          PRIMARY KEY(scope, branch_id));

        CREATE TABLE IF NOT EXISTS mem_rev(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          parent TEXT,
          delta_blob TEXT NOT NULL,
          reason TEXT,
          created_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS mem_rev_scope ON mem_rev(scope, created_at);

        -- v12: Multi-agent MESI coherence bus, MemTX speculative transactions,
        -- associative hyperedges, and agent reliability profiles.
        CREATE TABLE IF NOT EXISTS mesi_read_set(
          scope TEXT NOT NULL,
          session_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          read_at INTEGER NOT NULL,
          PRIMARY KEY(scope, session_id, node_id));
        CREATE INDEX IF NOT EXISTS mesi_read_set_node ON mesi_read_set(scope, node_id);

        CREATE TABLE IF NOT EXISTS mesi_event(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL,
          target_session TEXT NOT NULL,
          source_agent TEXT NOT NULL,
          node_id TEXT NOT NULL,
          new_version INTEGER NOT NULL,
          reason TEXT NOT NULL,
          hlc TEXT NOT NULL,
          delivered INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS mesi_event_target ON mesi_event(scope, target_session, delivered);

        CREATE TABLE IF NOT EXISTS mem_tx(
          tx_id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          branch_id TEXT NOT NULL,
          parent_branch_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          session_id TEXT,
          state TEXT NOT NULL DEFAULT 'open',
          created_at INTEGER NOT NULL,
          closed_at INTEGER,
          summary TEXT);
        CREATE INDEX IF NOT EXISTS mem_tx_scope ON mem_tx(scope, state);

        CREATE TABLE IF NOT EXISTS hyperedge(
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          target_node_id TEXT,
          action TEXT NOT NULL,
          threshold REAL NOT NULL DEFAULT 0.75,
          q_value REAL NOT NULL DEFAULT 0.8,
          hits INTEGER NOT NULL DEFAULT 0,
          agent_id TEXT DEFAULT 'dsh',
          privacy_tier TEXT NOT NULL DEFAULT 'repo',
          hlc TEXT,
          updated_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS hyperedge_scope ON hyperedge(scope);

        CREATE TABLE IF NOT EXISTS hyperedge_cond(
          edge_id TEXT NOT NULL REFERENCES hyperedge(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          key TEXT NOT NULL,
          weight REAL NOT NULL DEFAULT 1.0,
          PRIMARY KEY(edge_id, kind, key));
        CREATE INDEX IF NOT EXISTS hyperedge_cond_lookup ON hyperedge_cond(kind, key);

        CREATE TABLE IF NOT EXISTS agent_profile(
          scope TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          domain TEXT NOT NULL,
          alpha REAL NOT NULL DEFAULT 2.0,
          beta REAL NOT NULL DEFAULT 2.0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(scope, agent_id, domain));

        COMMIT;
      `)
      // v9 + v10 columns added idempotently for both fresh and upgraded databases.
      const addColumn = (table, column, decl) => {
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name)
        if (!columns.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
      }
      addColumn('node', 'session', 'TEXT')
      addColumn('node', 'salience', 'REAL NOT NULL DEFAULT 0')
      addColumn('node', 'turn', 'INTEGER')
      addColumn('activation', 'source', 'TEXT')
      addColumn('activation', 'turn', 'INTEGER')
      // v10: bi-temporal revision, branch/glob scoping, MemRL utility & FadeMem decay, contextual FTS.
      addColumn('node', 'superseded_by', 'TEXT')
      addColumn('node', 'branch', "TEXT NOT NULL DEFAULT '*'")
      addColumn('node', 'paths_glob', 'TEXT')
      addColumn('node', 'git_sha', 'TEXT')
      addColumn('node', 'event_time', 'INTEGER')
      addColumn('node', 'stale_check', 'INTEGER NOT NULL DEFAULT 0')
      addColumn('node', 'q_value', 'REAL NOT NULL DEFAULT 0.5')
      addColumn('node', 'helpful', 'INTEGER NOT NULL DEFAULT 0')
      addColumn('node', 'harmful', 'INTEGER NOT NULL DEFAULT 0')
      addColumn('node', 'last_helpful_at', 'INTEGER')
      addColumn('node', 'context_text', "TEXT NOT NULL DEFAULT ''")
      this.db.exec('CREATE INDEX IF NOT EXISTS node_branch ON node(scope, branch, state)')
      // Version 1 databases predate the lesson column; CREATE TABLE IF NOT EXISTS cannot add
      // it, so migrate explicitly before declaring the schema current.
      const episodeColumns = this.db.prepare('PRAGMA table_info(episode)').all().map(c => c.name)
      if (!episodeColumns.includes('lesson')) this.db.exec('ALTER TABLE episode ADD COLUMN lesson TEXT')
      this.db.exec('CREATE INDEX IF NOT EXISTS episode_lesson ON episode(lesson)')

      const hadNodeFts = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='node_fts'").get())
      this.tx(() => {
        if (version < 3) this.scrubObservationData()
        // v7: spans used to be stored verbatim. Redact them in place rather than dropping the
        // table, because spans from earlier sessions cannot be re-ingested.
        if (version < 8) {
          this.scrubSpans()
          const update = this.db.prepare('UPDATE node SET claim=?, terms=? WHERE id=?')
          for (const row of this.db.prepare('SELECT id, claim FROM node').all()) {
            const claim = oneLine(redactText(row.claim))
            if (claim !== row.claim) update.run(claim, JSON.stringify(termSet(claim, NODE_TERMS)), row.id)
          }
        }
        // v9 -> v10 lossless migration: drop legacy node_terms_fts triggers/table and backfill
        // span_ref, event_time, and upgraded terms/mentions/context_text BEFORE creating node_fts
        // triggers (external-content FTS5 update triggers fail if triggered before rebuild).
        if (version > 0 && version < 10) {
          this.db.exec(`
            DROP TRIGGER IF EXISTS node_terms_ai;
            DROP TRIGGER IF EXISTS node_terms_ad;
            DROP TRIGGER IF EXISTS node_terms_au;
            DROP TABLE IF EXISTS node_terms_fts;
            DROP TRIGGER IF EXISTS node_fts_ai;
            DROP TRIGGER IF EXISTS node_fts_ad;
            DROP TRIGGER IF EXISTS node_fts_au;
          `)
          this.db.exec(`
            INSERT OR IGNORE INTO span_ref(scope, session, seq, kind, span_id)
            SELECT scope, session, seq, kind, id FROM span ORDER BY id;
          `)
          this.db.exec('UPDATE node SET event_time = valid_from WHERE event_time IS NULL')
          const updateNode = this.db.prepare('UPDATE node SET terms=?, context_text=? WHERE id=?')
          const rows = this.db.prepare('SELECT id, scope, kind, claim, anchor, source, branch, paths_glob, context_text FROM node').all()
          for (const row of rows) {
            const ctxText = row.context_text ? row.context_text : buildContextText(row)
            updateNode.run(JSON.stringify(termSet(row.claim, NODE_TERMS)), ctxText, row.id)
          }
          this.indexMentions(rows)
        }
        // Contextualized external-content FTS5 index over node(claim, context_text, terms)
        // plus (scope, session, seq) covering index for O(log N) `nodesAt()` lookups.
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS node_session_seq ON node(scope, session, seq);
          CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(
            claim,
            context_text,
            terms,
            content='node',
            content_rowid='rowid'
          );
          CREATE TRIGGER IF NOT EXISTS node_fts_ai AFTER INSERT ON node BEGIN
            INSERT INTO node_fts(rowid, claim, context_text, terms)
            VALUES (new.rowid, new.claim, new.context_text, new.terms);
          END;
          CREATE TRIGGER IF NOT EXISTS node_fts_ad AFTER DELETE ON node BEGIN
            INSERT INTO node_fts(node_fts, rowid, claim, context_text, terms)
            VALUES ('delete', old.rowid, old.claim, old.context_text, old.terms);
          END;
          CREATE TRIGGER IF NOT EXISTS node_fts_au AFTER UPDATE OF claim, context_text, terms ON node
          WHEN old.claim IS NOT new.claim OR old.context_text IS NOT new.context_text OR old.terms IS NOT new.terms BEGIN
            INSERT INTO node_fts(node_fts, rowid, claim, context_text, terms)
            VALUES ('delete', old.rowid, old.claim, old.context_text, old.terms);
            INSERT INTO node_fts(rowid, claim, context_text, terms)
            VALUES (new.rowid, new.claim, new.context_text, new.terms);
          END;
        `)
        if (!hadNodeFts || (version > 0 && version < 10)) {
          this.db.exec("INSERT INTO node_fts(node_fts) VALUES('rebuild')")
        }
        // v10 -> v11 atomic lossless migration: add health/topology/symbol/guardrail columns
        // idempotently for both upgraded v10 DBs and fresh v11 DBs, and backfill NULL defaults.
        addColumn('node', 'status', "TEXT DEFAULT 'healthy'")
        addColumn('node', 'stress_reason', 'TEXT')
        addColumn('node', 'symbol_hash', 'TEXT')
        addColumn('node', 'lobe_id', 'TEXT')
        addColumn('node', 'compiled_guardrail', 'INTEGER DEFAULT 0')
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS node_lobe ON node(scope, lobe_id);
          CREATE INDEX IF NOT EXISTS node_status ON node(scope, status);
        `)
        if (version > 0 && version < 11) {
          this.db.exec(`
            UPDATE node SET status = 'healthy' WHERE status IS NULL;
            UPDATE node SET compiled_guardrail = 0 WHERE compiled_guardrail IS NULL;
          `)
        }
        // v11 -> v12 (and v9/v10 -> v12) atomic lossless migration: add MESI/consensus/
        // privacy/HLC/MemTX columns idempotently and backfill NULL defaults.
        addColumn('node', 'version', 'INTEGER NOT NULL DEFAULT 1')
        addColumn('node', 'agent_id', "TEXT DEFAULT 'dsh'")
        addColumn('node', 'belief_alpha', 'REAL NOT NULL DEFAULT 2.0')
        addColumn('node', 'belief_beta', 'REAL NOT NULL DEFAULT 1.0')
        addColumn('node', 'witness_agents', "TEXT NOT NULL DEFAULT '[]'")
        addColumn('node', 'env_verified', 'INTEGER NOT NULL DEFAULT 0')
        addColumn('node', 'privacy_tier', "TEXT NOT NULL DEFAULT 'repo'")
        addColumn('node', 'hlc', 'TEXT')
        addColumn('node', 'tx_id', 'TEXT')
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS node_tx ON node(scope, tx_id);
          CREATE INDEX IF NOT EXISTS node_hlc ON node(scope, hlc);
        `)
        if (version > 0 && version < 12) {
          this.db.exec(`
            UPDATE node SET version = 1 WHERE version IS NULL;
            UPDATE node SET agent_id = 'dsh' WHERE agent_id IS NULL;
            UPDATE node SET belief_alpha = 2.0 WHERE belief_alpha IS NULL;
            UPDATE node SET belief_beta = 1.0 WHERE belief_beta IS NULL;
            UPDATE node SET witness_agents = '[]' WHERE witness_agents IS NULL;
            UPDATE node SET env_verified = 0 WHERE env_verified IS NULL;
            UPDATE node SET privacy_tier = 'repo' WHERE privacy_tier IS NULL;
          `)
        }
        this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
      })
      if (this.rankedRecall || adaptiveRecall) this.tx(() => prepareGraphSearch(this.db))
      if (adaptiveRecall) this.tx(() => prepareCues(this.db))
      if (version < 8) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close() { try { this.db.close() } catch { /* already closed */ } }

  /** One-time cleanup of pre-v3 observation metadata; never rewrite harness blobs. */
  scrubObservationData() {
    for (const row of this.db.prepare('SELECT * FROM lesson').all()) {
      const task = row.task === null ? null : redact(row.task)
      // Old tokens have lost credential context. Rebuild from safe text, or drop them.
      const fields = ['summary', 'detail', 'success', 'divergence', 'trajectory', 'last_reason']
      this.db.prepare(`UPDATE lesson SET task=?, terms=?, ${fields.map(k => `${k}=?`).join(',')} WHERE id=?`)
        .run(task, JSON.stringify(termSet(task ?? '')), ...fields.map(k => row[k] === null ? null : redactText(row[k])), row.id)
    }
    for (const row of this.db.prepare("SELECT * FROM meta WHERE key LIKE 'last:%' OR key LIKE 'observations:%'").all()) {
      let value = parseJson(row.value, null)
      if (value === null) value = row.key.startsWith('observations:') ? [] : {}
      value = redactData(value)
      if (row.key.startsWith('observations:') && Array.isArray(value)) value = value.map(item => ({ ...item, terms: [] }))
      this.db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(value), row.key)
    }
    for (const row of this.db.prepare('SELECT rev,baseline FROM watch').all()) {
      const value = redactData(parseJson(row.baseline, {}))
      value.taskTerms = []
      this.db.prepare('UPDATE watch SET baseline=? WHERE rev=?').run(JSON.stringify(value), row.rev)
    }
    for (const row of this.db.prepare('SELECT id,divergence FROM episode WHERE divergence IS NOT NULL').all()) {
      this.db.prepare('UPDATE episode SET divergence=? WHERE id=?').run(redactText(row.divergence), row.id)
    }
    for (const row of this.db.prepare('SELECT id,detail,gate FROM ledger').all()) {
      this.db.prepare('UPDATE ledger SET detail=?,gate=? WHERE id=?')
        .run(row.detail === null ? null : redactText(row.detail), row.gate === null ? null : redactText(row.gate), row.id)
    }
  }

  /** One-time redaction of spans written before v7. Only rows that actually change are rewritten. */
  scrubSpans() {
    const update = this.db.prepare('UPDATE span SET text=?, bytes=? WHERE id=?')
    const reindex = this.db.prepare('UPDATE span_fts SET text=? WHERE rowid=?')
    for (const row of this.db.prepare('SELECT id, text FROM span').all()) {
      const text = redact(row.text)
      if (text === row.text) continue
      // The hash column stays as written: it only de-duplicates, and rehashing could collide
      // two spans that differed only in a secret.
      update.run(text, Buffer.byteLength(text), row.id)
      reindex.run(segment(text), row.id)
    }
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const value = fn(); this.db.exec('COMMIT'); return value }
    catch (error) { try { this.db.exec('ROLLBACK') } catch { /* nested */ } throw error }
  }

  epoch() {
    const row = this.db.prepare("SELECT value FROM meta WHERE key='epoch'").get()
    return row ? Number(row.value) : 0
  }

  bump() { this.db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='epoch'").run() }

  bumpGraphEpoch() { return ++this.graphEpoch }

  readMeta(key) {
    return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null
  }

  writeMeta(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run(key, String(value))
  }

  /** Newest node of one kind, used to carry a session's last known position forward. */
  latestNode(scope, kind) {
    return this.parseNode(this.db.prepare(
      'SELECT * FROM node WHERE scope=? AND kind=? ORDER BY seen DESC, rowid DESC LIMIT 1').get(scope, kind))
  }

  // -- blobs ---------------------------------------------------------------

  put(text) {
    const key = hash(text)
    this.db.prepare('INSERT OR IGNORE INTO blob VALUES (?,?,?,?)').run(key, text, Buffer.byteLength(text), this.now())
    return key
  }

  get(key) {
    return this.db.prepare('SELECT body FROM blob WHERE hash=?').get(key)?.body ?? null
  }

  /** Materialise a tree ref into {path: text}. */
  materialize(revId) {
    const row = this.db.prepare('SELECT tree FROM rev WHERE id=?').get(revId)
    if (!row) throw new Error(`版本不存在: ${revId}`)
    const files = {}
    for (const [path, key] of Object.entries(JSON.parse(row.tree))) {
      const body = this.get(key)
      if (body === null) throw new Error(`组件正文缺失: ${path} (${key})`)
      files[path] = body
    }
    return files
  }

  // -- revisions -----------------------------------------------------------

  /** Persist a tree and return its revision id. Idempotent on identical content. */
  putRev(scope, files, { parent = null, state = 'draft', reason = null, taxes = 0 } = {}) {
    const refs = {}
    for (const [path, text] of Object.entries(files)) refs[path] = this.put(text)
    const canonical = JSON.stringify(Object.keys(refs).sort().map(p => [p, refs[p]]))
    // Blobs deduplicate globally; revisions must retain project and lineage identity.
    // Identical default trees in two projects must never share a rev row/watch state.
    const key = hash(JSON.stringify({ scope, parent, canonical }))
    const existing = this.db.prepare('SELECT id,state FROM rev WHERE id=?').get(key)
    if (existing) {
      if (existing.state === 'retired' && state !== 'retired') throw Object.assign(new Error('此版本已被回滚，不能自动重新激活'), {code:'retired_revision'})
      return key
    }
    this.db.prepare('INSERT INTO rev(id,scope,parent,tree,state,taxes,created,reason) VALUES (?,?,?,?,?,?,?,?)')
      .run(key, scope, parent, JSON.stringify(refs), state, taxes, this.now(), reason)
    return key
  }

  rev(key, scope) {
    const row = this.db.prepare('SELECT * FROM rev WHERE id=? AND scope=?').get(key, scope)
    return row ? { ...row, tree: JSON.parse(row.tree) } : null
  }

  latest(scope, states = ['stable', 'shadow']) {
    const slots = states.map(() => '?').join(',')
    return this.db.prepare(`SELECT * FROM rev WHERE scope=? AND state IN (${slots}) ORDER BY created DESC, rowid DESC LIMIT 1`)
      .get(scope, ...states) ?? null
  }

  setRevState(key, state) {
    this.db.prepare('UPDATE rev SET state=? WHERE id=?').run(state, key)
  }

  chain(scope, limit = 50) {
    return this.db.prepare('SELECT * FROM rev WHERE scope=? ORDER BY created DESC, rowid DESC LIMIT ?').all(scope, limit)
  }

  // -- episodes ------------------------------------------------------------

  createEpisode({ scope, taskKey, trigger, fromRev, divergence = null, target = null, lesson = null }) {
    const key = id()
    this.db.prepare('INSERT INTO episode(id,scope,task_key,trigger,from_rev,state,created) VALUES (?,?,?,?,?,?,?)')
      .run(key, scope, taskKey, trigger, fromRev, 'running', this.now())
    if (divergence) this.db.prepare('UPDATE episode SET divergence=? WHERE id=?').run(JSON.stringify(redactData(divergence)), key)
    if (target) this.db.prepare('UPDATE episode SET target=? WHERE id=?').run(target, key)
    if (lesson) this.db.prepare('UPDATE episode SET lesson=? WHERE id=?').run(lesson, key)
    return key
  }

  finishEpisode(key, { toRev = null, cost = null, state, reason = null }) {
    this.db.prepare('UPDATE episode SET to_rev=?, cost=?, state=?, reason=?, finished=? WHERE id=?')
      .run(toRev, cost ? JSON.stringify(cost) : null, state, reason, this.now(), key)
  }

  episode(key, scope) {
    const row = this.db.prepare('SELECT * FROM episode WHERE id=? AND scope=?').get(key, scope)
    if (!row) return null
    return {
      ...row,
      divergence: row.divergence ? JSON.parse(row.divergence) : null,
      cost: row.cost ? JSON.parse(row.cost) : null,
      evidence: this.db.prepare('SELECT id,kind,path,bytes FROM evidence WHERE episode=? ORDER BY created').all(key),
    }
  }

  recentEpisodes(scope, limit = 20) {
    return this.db.prepare('SELECT id,scope,task_key,trigger,target,lesson,state,reason,created,finished FROM episode WHERE scope=? ORDER BY created DESC, rowid DESC LIMIT ?')
      .all(scope, limit)
  }

  /** Newest finished episode for a target component, used for the 20-turn cooldown. */
  lastAdoption(scope) {
    return this.db.prepare("SELECT created FROM rev WHERE scope=? AND state IN ('stable','shadow') ORDER BY created DESC LIMIT 1").get(scope)?.created ?? 0
  }

  /** True when an unfinished episode exists for the same scope; only one runs at a time. */
  running(scope) {
    return this.db.prepare("SELECT id FROM episode WHERE scope=? AND state='running' LIMIT 1").get(scope)?.id ?? null
  }

  // -- evidence ------------------------------------------------------------

  addEvidence(episode, kind, text) {
    const key = id()
    const body = bounded(redactText(text), 24000)
    const path = `${kind}-${key}.txt`
    this.db.prepare('INSERT INTO evidence(id,episode,kind,path,bytes,created) VALUES (?,?,?,?,?,?)')
      .run(key, episode, kind, path, Buffer.byteLength(body), this.now())
    this.evidenceBody = this.evidenceBody ?? new Map()
    this.evidenceBody.set(key, body)
    this.db.prepare('INSERT OR REPLACE INTO blob VALUES (?,?,?,?)').run(`ev:${key}`, body, Buffer.byteLength(body), this.now())
    return { id: key, kind, path, bytes: Buffer.byteLength(body) }
  }

  readEvidence(key) { return this.get(`ev:${key}`) }

  // -- lessons -------------------------------------------------------------

  parseLesson(row) {
    return row ? {
      ...row,
      terms: parseJson(row.terms, []),
      detail: parseJson(row.detail, null),
      success: parseJson(row.success, null),
      divergence: parseJson(row.divergence, null),
    } : null
  }

  lesson(key) {
    return this.parseLesson(this.db.prepare('SELECT * FROM lesson WHERE id=?').get(key))
  }

  /**
   * Record one observed pattern. Matching is by kind plus task-term overlap, so a rephrased
   * request increments the same cluster instead of creating a new one. This is free: no model
   * call, no prompt injection, and the trajectory body is bounded before it is stored.
   */
  recordLesson({ scope, kind, taskKey, terms, task = null, summary, detail = null, success = null,
    divergence = null, trajectory = null }) {
    if (!scope || !kind || !taskKey) throw new Error('lesson 需要 scope/kind/taskKey')
    const now = this.now()
    const taskTerms = task != null ? termSet(task) : []
    const rows = this.db.prepare("SELECT * FROM lesson WHERE scope=? AND kind=? ORDER BY CASE state WHEN 'retired' THEN 0 WHEN 'compiled' THEN 1 ELSE 2 END, seen DESC")
      .all(scope, kind)
    const match = rows.find(row => sameTask(
      { taskKey: row.task_key, terms: parseJson(row.terms, []) },
      { taskKey, terms: taskTerms },
    ))
    const label = bounded(redact(String(task ?? '')), 600)
    const text = bounded(redact(String(summary ?? kind)), 600)
    if (match) {
      // Recurrence alone cannot re-open paid retries. A separately verified task can.
      this.db.prepare(`UPDATE lesson SET
        support=support+1, seen=?, task=COALESCE(?,task), summary=?, detail=COALESCE(?,detail),
        success=COALESCE(?,success), divergence=COALESCE(?,divergence), trajectory=COALESCE(?,trajectory)
        WHERE id=?`)
        .run(now, label, text, jsonText(detail), jsonText(success), jsonText(divergence),
          trajectory === null ? null : bounded(redactText(String(trajectory)), 8000), match.id)
      return this.lesson(match.id)
    }
    const key = id()
    this.db.prepare(`INSERT INTO lesson(
      id,scope,kind,terms,task_key,task,summary,detail,success,divergence,trajectory,
      support,contradictions,attempts,state,episode,rev,last_reason,last_attempt,created,seen)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(key, scope, kind, JSON.stringify(taskTerms), taskKey, label, text,
        jsonText(detail), jsonText(success), jsonText(divergence),
        trajectory === null ? null : bounded(redactText(String(trajectory)), 8000),
        1, 0, 0, 'observed', null, null, null, null, now, now)
    this.pruneLessons(scope)
    return this.lesson(key)
  }

  /** Support threshold reached: visible as a candidate, still not a version or a prompt. */
  markLessonCandidate(key) {
    this.db.prepare("UPDATE lesson SET state='candidate' WHERE id=? AND state='observed'").run(key)
    return this.lesson(key)
  }

  pruneLessons(scope, limit = 200) {
    this.db.prepare(`DELETE FROM lesson WHERE scope=? AND state IN ('observed','candidate')
      AND id NOT IN (SELECT id FROM lesson WHERE scope=? AND state IN ('observed','candidate')
      ORDER BY seen DESC LIMIT ?)`).run(scope, scope, limit)
  }

  lessons(scope, { state = null, limit = 20 } = {}) {
    const rows = state
      ? this.db.prepare('SELECT * FROM lesson WHERE scope=? AND state=? ORDER BY seen DESC LIMIT ?').all(scope, state, limit)
      : this.db.prepare('SELECT * FROM lesson WHERE scope=? ORDER BY seen DESC LIMIT ?').all(scope, limit)
    return rows.map(row => this.parseLesson(row))
  }

  /** All matching trigger clusters, including durable retirement/compilation records. */
  matchingLessons(scope, reference, kinds) {
    const slots = kinds.map(() => '?').join(',')
    // No state/recency limit: retirement also applies to direct session runs.
    return this.db.prepare(`SELECT * FROM lesson WHERE scope=? AND kind IN (${slots}) ORDER BY seen DESC`)
      .all(scope, ...kinds).map(row => this.parseLesson(row))
      .filter(row => sameTask({ taskKey: row.task_key, terms: row.terms }, reference))
  }

  /** Supported clusters that may justify a paid compilation episode. */
  lessonCandidates(scope, threshold, { kinds = ['user_correction', 'tool_error', 'incomplete', 'recovery'], limit = 10, windowMs = null } = {}) {
    const slots = kinds.map(() => '?').join(',')
    // A stale cluster is not a recurring pattern. The window is optional so callers/tests can
    // inspect the whole pool, but the paid path only sees what was observed recently.
    const cutoff = windowMs === null ? 0 : this.now() - windowMs
    return this.db.prepare(`WITH eligible AS (SELECT * FROM lesson
      WHERE scope=? AND state IN ('observed','candidate') AND kind IN (${slots})
        AND support>=? AND contradictions<2 AND seen>=?), per_session AS (
        SELECT e.lesson,e.session_key,MAX(e.rework) AS rework FROM lesson_task_evidence e JOIN eligible l ON l.id=e.lesson
        GROUP BY e.lesson,e.session_key), estimates AS (
        SELECT lesson,COUNT(*) independent_sessions,SUM(rework) rework_units FROM per_session GROUP BY lesson)
      SELECT l.*,COALESCE(e.independent_sessions,0) independent_sessions, COALESCE(e.rework_units,0) rework_units,
        COALESCE(e.rework_units,0)*1.0/(1+l.attempts) estimated_priority FROM eligible l
        LEFT JOIN estimates e ON e.lesson=l.id
      ORDER BY estimated_priority DESC,independent_sessions DESC,l.support DESC,l.seen DESC,l.id LIMIT ?`)
      .all(scope, ...kinds, threshold, cutoff, limit)
      .map(row => this.parseLesson(row))
  }

  /** Latest successful sample for the same task family, used as contrast evidence. */
  relatedLesson(scope, { taskKey, terms = [], kinds = ['resolved', 'recovery', 'verified_success'], limit = 100 } = {}) {
    const slots = kinds.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT * FROM (SELECT * FROM lesson
      WHERE scope=? AND state!='retired' AND kind IN (${slots})
      ORDER BY seen DESC, rowid DESC LIMIT ?) ORDER BY CASE kind WHEN 'verified_success' THEN 0 ELSE 1 END, seen DESC`).all(scope, ...kinds, limit)
    for (const row of rows) {
      const lesson = this.parseLesson(row)
      if (sameTask({ taskKey: lesson.task_key, terms: lesson.terms }, { taskKey, terms })) return lesson
    }
    return null
  }

  /** Link an episode outcome back to its lesson. Rejections retire a cluster after two tries. */
  settleLesson(key, { state, rev = null, episode = null, reason = null }) {
    const row = this.db.prepare('SELECT * FROM lesson WHERE id=?').get(key)
    if (!row) return null
    const now = this.now()
    const attempts = row.attempts + 1
    const note = bounded(redact(String(reason ?? '')), 300)
    if (state === 'shadow') {
      this.db.prepare(`UPDATE lesson SET state='compiled', rev=?, episode=?, attempts=?, last_reason=?,
        last_attempt=?, seen=? WHERE id=?`).run(rev, episode, attempts, note, now, now, key)
    } else if (state === 'rejected') {
      const contradictions = row.contradictions + 1
      this.db.prepare(`UPDATE lesson SET state=?, rev=NULL, episode=?, contradictions=?, attempts=?,
        last_reason=?, last_attempt=?, seen=? WHERE id=?`)
        .run(contradictions >= 2 ? 'retired' : 'observed', episode, contradictions, attempts, note, now, now, key)
    } else {
      // Provider failure/interruption is not evidence against the experience; keep its status
      // (compiled/candidate/observed) but record the attempt so the next run can explain it.
      const keep = row.state === 'compiled' ? 'compiled' : row.state === 'candidate' ? 'candidate' : 'observed'
      this.db.prepare(`UPDATE lesson SET state=?, attempts=?, last_reason=?, last_attempt=?, seen=? WHERE id=?`)
        .run(keep, attempts, note, now, now, key)
    }
    return this.lesson(key)
  }

  /** A rolled-back revision invalidates the lessons it compiled. */
  reopenLessonsForRev(rev, scope) {
    const rows = this.db.prepare('SELECT id,contradictions FROM lesson WHERE rev=? AND scope=?').all(rev, scope)
    const now = this.now()
    for (const row of rows) {
      const contradictions = row.contradictions + 1
      this.db.prepare(`UPDATE lesson SET state=?, rev=NULL, contradictions=?, last_reason='revision_rolled_back',
        seen=? WHERE id=?`).run(contradictions >= 2 ? 'retired' : 'observed', contradictions, now, row.id)
    }
    return rows.length
  }

  /** Explicitly reopen a retired or compiled lesson so it can be re-evaluated. */
  reopenLesson(key, reason = 'reopened') {
    const row = this.db.prepare('SELECT id FROM lesson WHERE id=?').get(key)
    if (!row) return null
    const now = this.now()
    this.db.prepare(`UPDATE lesson SET state='observed', rev=NULL, contradictions=0, last_reason=?, seen=? WHERE id=?`)
      .run(bounded(redact(String(reason ?? 'reopened')), 300), now, key)
    return this.lesson(key)
  }

  lessonStats(scope) {
    const counts = { observed: 0, candidate: 0, compiled: 0, retired: 0 }
    for (const row of this.db.prepare('SELECT state, COUNT(*) n FROM lesson WHERE scope=? GROUP BY state').all(scope)) {
      counts[row.state] = row.n
    }
    const top = this.db.prepare(`SELECT id,kind,summary,support,contradictions,state,last_reason,seen
      FROM lesson WHERE scope=? AND state IN ('observed','candidate')
      ORDER BY support DESC, seen DESC LIMIT 5`).all(scope)
    return { counts, top }
  }

  callStatsForScope(scope) {
    return this.db.prepare(`SELECT c.phase, c.outcome, COUNT(*) n, COALESCE(SUM(c.input_bytes),0) bytes
      FROM call c JOIN episode e ON e.id=c.episode WHERE e.scope=?
      GROUP BY c.phase, c.outcome`).all(scope)
  }

  // -- memory skeleton -----------------------------------------------------

  /**
   * Persist extracted nodes and edges. Repeating the same node only raises its support:
   * recurrence is evidence, but it must never create a second copy of the same claim.
   * Guarded with `WHERE node.state = 'active'` so deterministic IDs never resurrect
   * tombstoned or retired rows.
   */
  recordNodes(scope, { nodes = [], edges = [] } = {}) {
    if (!scope || (!nodes.length && !edges.length)) return 0
    const now = this.now()
    this.tx(() => {
      // A rewritten artifact keeps its newest fingerprint: the stored hash is what later proves
      // the evidence stale, so keeping the first one would flag every rewrite as stale.
      const insert = this.db.prepare(`INSERT INTO node(
        id,scope,kind,claim,terms,anchor,hash,source,seq,pin,valid_from,valid_to,recorded_at,
        weight,support,hits,state,created,seen,session,salience,turn,
        superseded_by,branch,paths_glob,git_sha,event_time,stale_check,q_value,helpful,harmful,last_helpful_at,context_text,
        status,stress_reason,symbol_hash,lobe_id,compiled_guardrail,
        version,agent_id,belief_alpha,belief_beta,witness_agents,env_verified,privacy_tier,hlc,tx_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          support=support+1, seen=excluded.seen, claim=excluded.claim, terms=excluded.terms,
          hash=COALESCE(excluded.hash, hash), salience=MAX(salience, excluded.salience),
          context_text=CASE WHEN excluded.context_text != '' THEN excluded.context_text ELSE node.context_text END,
          branch=CASE WHEN excluded.branch != '*' THEN excluded.branch ELSE node.branch END,
          paths_glob=COALESCE(excluded.paths_glob, node.paths_glob),
          git_sha=COALESCE(excluded.git_sha, node.git_sha),
          status=CASE WHEN excluded.status != 'healthy' THEN excluded.status ELSE node.status END,
          stress_reason=COALESCE(excluded.stress_reason, node.stress_reason),
          symbol_hash=COALESCE(excluded.symbol_hash, node.symbol_hash),
          lobe_id=COALESCE(excluded.lobe_id, node.lobe_id),
          compiled_guardrail=MAX(COALESCE(node.compiled_guardrail, 0), excluded.compiled_guardrail),
          version=MAX(COALESCE(node.version, 1), excluded.version),
          agent_id=CASE WHEN excluded.agent_id IS NOT NULL AND excluded.agent_id != 'dsh' THEN excluded.agent_id ELSE COALESCE(node.agent_id, excluded.agent_id) END,
          belief_alpha=COALESCE(node.belief_alpha, excluded.belief_alpha),
          belief_beta=COALESCE(node.belief_beta, excluded.belief_beta),
          witness_agents=CASE WHEN excluded.witness_agents != '[]' THEN excluded.witness_agents ELSE COALESCE(node.witness_agents, '[]') END,
          env_verified=MAX(COALESCE(node.env_verified, 0), excluded.env_verified),
          privacy_tier=CASE WHEN excluded.privacy_tier IS NOT NULL AND excluded.privacy_tier != 'repo' THEN excluded.privacy_tier ELSE COALESCE(node.privacy_tier, excluded.privacy_tier) END,
          hlc=COALESCE(excluded.hlc, node.hlc),
          tx_id=COALESCE(excluded.tx_id, node.tx_id)
        WHERE node.state = 'active'`)
      const written = []
      for (const node of nodes) {
        // One line per claim: the card renders "- label: claim" and the card is a system
        // prompt, so an embedded newline would forge a second, indistinguishable entry.
        const claim = bounded(oneLine(redactText(String(node.claim ?? ''))), 400)
        const branch = typeof node.branch === 'string' && node.branch.trim() ? node.branch.trim() : '*'
        const ctxText = buildContextText({ ...node, branch })
        const validFrom = Number.isFinite(Number(node.valid_from)) ? Number(node.valid_from) : now
        const validTo = node.valid_to != null && Number.isFinite(Number(node.valid_to)) ? Number(node.valid_to) : null
        const eventTime = node.event_time != null && Number.isFinite(Number(node.event_time)) ? Number(node.event_time) : validFrom
        const qValue = node.q_value != null && Number.isFinite(Number(node.q_value)) ? Math.max(0.05, Math.min(1.0, Number(node.q_value))) : 0.5
        const status = typeof node.status === 'string' && node.status.trim() ? node.status.trim() : 'healthy'
        const version = node.version != null && Number.isFinite(Number(node.version)) && Number(node.version) >= 1 ? Math.floor(Number(node.version)) : 1
        const agentId = typeof node.agent_id === 'string' && node.agent_id.trim() ? node.agent_id.trim() : 'dsh'
        const beliefAlpha = node.belief_alpha != null && Number.isFinite(Number(node.belief_alpha)) ? Number(node.belief_alpha) : 2.0
        const beliefBeta = node.belief_beta != null && Number.isFinite(Number(node.belief_beta)) ? Number(node.belief_beta) : 1.0
        const witnessAgents = witnessAgentsJson(node.witness_agents)
        const envVerified = node.env_verified ? 1 : 0
        const privacyTier = typeof node.privacy_tier === 'string' && node.privacy_tier.trim() ? node.privacy_tier.trim() : 'repo'
        const hlc = typeof node.hlc === 'string' && node.hlc.trim() ? node.hlc.trim() : null
        const txId = typeof node.tx_id === 'string' && node.tx_id.trim() ? node.tx_id.trim() : null
        const res = insert.run(
          node.id, scope, String(node.kind), claim, JSON.stringify(termSet(claim, NODE_TERMS)),
          node.anchor ?? null, node.hash ?? null, node.source ?? null, Number.isFinite(Number(node.seq)) ? Number(node.seq) : 0,
          node.pin ? 1 : 0, validFrom, validTo, now, 1, 1, 0, 'active', now, now,
          node.session ?? null, Number(node.salience) || 0, Number.isInteger(node.turn) ? node.turn : null,
          node.superseded_by ?? null, branch, node.paths_glob ?? null, node.git_sha ?? null,
          eventTime, node.stale_check ? 1 : 0, qValue, Number(node.helpful) || 0, Number(node.harmful) || 0,
          node.last_helpful_at ?? null, ctxText,
          status, node.stress_reason ?? null, node.symbol_hash ?? null, node.lobe_id ?? null, node.compiled_guardrail ? 1 : 0,
          version, agentId, beliefAlpha, beliefBeta, witnessAgents, envVerified, privacyTier, hlc, txId,
        )
        if (res.changes > 0) written.push({ id: node.id, scope, claim })
      }
      if (written.length) this.indexMentions(written)
      const link = this.db.prepare('INSERT OR IGNORE INTO edge(id,scope,src,dst,rel,w,created) VALUES (?,?,?,?,?,?,?)')
      const closeSuperseded = this.db.prepare('UPDATE node SET valid_to=COALESCE(valid_to, ?), superseded_by=COALESCE(superseded_by, ?) WHERE id=? AND scope=?')
      for (const edge of edges) {
        if (!edge?.src || !edge?.dst) continue
        link.run(hash(`${scope}\u0000${edge.src}\u0000${edge.dst}\u0000${edge.rel}`),
          scope, edge.src, edge.dst, String(edge.rel), Number(edge.w) || 1, now)
        if (edge.rel === 'supersedes') closeSuperseded.run(now, edge.src, edge.dst, scope)
      }
      this.pruneNodes(scope, this.maxNodes)
      this.graphEpoch++
    })
    return nodes.length
  }

  /** Rebuild the entity rows of the given nodes from their claims. */
  indexMentions(rows) {
    if (!rows?.length) return
    const clear = this.db.prepare('DELETE FROM mention WHERE scope=? AND node=?')
    const add = this.db.prepare('INSERT OR IGNORE INTO mention(scope,node,entity) VALUES (?,?,?)')
    for (const row of rows) {
      clear.run(row.scope, row.id)
      for (const entity of entities(row.claim)) add.run(row.scope, row.id, entity)
    }
    this.graphEpoch++
  }

  /** node id -> entities, for the nodes of one scope. */
  mentions(scope) {
    const out = new Map()
    for (const row of this.db.prepare('SELECT node, entity FROM mention WHERE scope=?').all(scope)) {
      const list = out.get(row.node)
      if (list) list.push(row.entity)
      else out.set(row.node, [row.entity])
    }
    return out
  }

  /** Live nodes that mention any of the given entities. */
  nodesMentioning(scope, list) {
    const wanted = [...new Set(list ?? [])]
    if (!wanted.length) return []
    const slots = wanted.map(() => '?').join(',')
    return this.db.prepare(`SELECT DISTINCT m.node id, m.entity FROM mention m JOIN node n ON n.id=m.node
      WHERE m.scope=? AND m.entity IN (${slots}) AND n.state='active' AND n.valid_to IS NULL`).all(scope, ...wanted)
  }

  /** Demote on working-set pressure; delete only on archive pressure. Pins are exempt. */
  pruneTiered(scope, limit) {
    const { active, total } = this.db.prepare(`SELECT COUNT(*) total,
      COUNT(CASE WHEN state='active' AND valid_to IS NULL THEN 1 END) active FROM node WHERE scope=? AND pin=0`).get(scope)
    if (active > limit) {
      // Reserve a minority of working slots for durable claims; everything else competes
      // on recent use. A burst of repeated recalls cannot protect a row indefinitely.
      this.db.prepare(`WITH live AS (SELECT * FROM node WHERE scope=? AND pin=0 AND state='active' AND valid_to IS NULL),
        durable AS (SELECT id FROM live WHERE kind IN ('decision','constraint') ORDER BY seen DESC, hits DESC, id LIMIT ?),
        victims AS (SELECT id FROM live WHERE id NOT IN (SELECT id FROM durable)
          ORDER BY seen + MIN(hits,3)*86400000, seen, id LIMIT ?)
        UPDATE node SET state='retired' WHERE id IN (SELECT id FROM victims)`)
        .run(scope, Math.ceil(limit / 4), active - limit)
    }
    if (total > limit * 4) {
      // Always keep the current working set. Drop obsolete evidence first, then ordinary
      // traces before equally old decisions. Never refresh seen just because a row moved.
      this.db.prepare(`DELETE FROM node WHERE id IN (SELECT id FROM node WHERE scope=? AND pin=0
        AND (state!='active' OR valid_to IS NOT NULL) ORDER BY (valid_to IS NULL AND state='retired') ASC,
        CASE WHEN kind IN ('decision','constraint') THEN 1 ELSE 0 END, seen, id LIMIT ?)`)
        .run(scope, total - limit * 4)
    }
  }

  pruneNodes(scope, limit = this.maxNodes) {
    if (this.tieredRetention) this.pruneTiered(scope, limit)
    else {
      const total = this.db.prepare('SELECT COUNT(*) n FROM node WHERE scope=?').get(scope).n
      if (total > limit * 4) this.db.prepare(`DELETE FROM node WHERE id IN (
        SELECT id FROM node WHERE scope=? AND pin=0 AND state!='active' ORDER BY seen ASC LIMIT ?)`)
        .run(scope, total - limit * 4)
      const active = this.db.prepare("SELECT COUNT(*) n FROM node WHERE scope=? AND pin=0 AND state='active'").get(scope).n
      if (active > limit) this.db.prepare(`DELETE FROM node WHERE scope=? AND pin=0 AND state='active' AND id NOT IN (
        SELECT id FROM node WHERE scope=? AND pin=0 AND state='active' ORDER BY hits DESC, seen DESC LIMIT ?)`)
        .run(scope, scope, limit)
    }
    this.db.prepare(`DELETE FROM edge WHERE scope=? AND (
      src NOT IN (SELECT id FROM node WHERE scope=?) OR dst NOT IN (SELECT id FROM node WHERE scope=?))`)
      .run(scope, scope, scope)
    this.db.prepare('DELETE FROM mention WHERE scope=? AND node NOT IN (SELECT id FROM node WHERE scope=?)')
      .run(scope, scope)
    this.db.prepare('DELETE FROM node_vec WHERE node_id NOT IN (SELECT id FROM node)').run()
    this.graphEpoch++
  }

  parseNode(row) {
    return row ? {
      ...row,
      terms: parseJson(row.terms, []),
      witness_agents: normalizeWitnessAgents(row.witness_agents),
    } : null
  }

  /**
   * Live nodes, pinned first then most recently seen. The default window is the configured cap:
   * a narrower window made the oldest fifth of the graph invisible to every lexical lookup.
   * Excludes uncommitted MemTX shadow nodes (`tx_id IS NOT NULL`) unless `includeTx` or `txId` is set.
   */
  activeNodes(scope, limit = this.maxNodes, { includeSuperseded = false, includeRetired = false, branch = null, includeTx = false, txId = null } = {}) {
    let branchSql = ''
    const args = [scope]
    if (branch) {
      const chain = this.resolveBranchChain(scope, branch)
      const slots = chain.map(() => '?').join(',')
      branchSql = `AND branch IN (${slots})`
      args.push(...chain)
    }
    const txSql = includeTx ? '' : (txId ? 'AND (tx_id IS NULL OR tx_id = ?)' : 'AND tx_id IS NULL')
    if (!includeTx && txId) args.push(String(txId))
    args.push(limit)
    return this.db.prepare(`SELECT * FROM node WHERE scope=? AND ${includeRetired ? "state IN ('active','retired','stale')" : "state='active'"}
      ${includeSuperseded ? '' : 'AND valid_to IS NULL'} ${branchSql} ${txSql}
      ORDER BY pin DESC, seen DESC LIMIT ?`).all(...args).map(row => this.parseNode(row))
  }

  /** Close a node's validity interval. The row stays; only its claim on the present ends. */
  supersede(nodeId, at = this.now(), supersededBy = null) {
    const changes = this.db.prepare('UPDATE node SET valid_to=?, seen=?, superseded_by=COALESCE(?, superseded_by) WHERE id=? AND valid_to IS NULL')
      .run(at, at, supersededBy, nodeId).changes ?? 0
    if (changes) this.graphEpoch++
    return changes
  }

  nodeRow(id) {
    return this.parseNode(this.db.prepare('SELECT * FROM node WHERE id=?').get(id))
  }

  /** Batch fetch parsed nodes by IDs in input order (deduplicated, chunked to avoid SQL param limits). */
  nodesByIds(ids = []) {
    const unique = [...new Set((ids ?? []).filter(Boolean))]
    if (!unique.length) return []
    const byId = new Map()
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500)
      const slots = chunk.map(() => '?').join(',')
      for (const row of this.db.prepare(`SELECT * FROM node WHERE id IN (${slots})`).all(...chunk)) {
        byId.set(row.id, this.parseNode(row))
      }
    }
    return unique.map(k => byId.get(k)).filter(Boolean)
  }

  /** Batch fetch contradicting source IDs for a set of node IDs. Returns Map<dstId, srcId[]>. */
  contradictionsFor(scope, ids = []) {
    const out = new Map()
    const unique = [...new Set((ids ?? []).filter(Boolean))]
    if (!scope || !unique.length) return out
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500)
      const slots = chunk.map(() => '?').join(',')
      for (const row of this.db.prepare(`SELECT src, dst FROM edge WHERE scope=? AND rel='contradicts' AND dst IN (${slots})`).all(scope, ...chunk)) {
        const list = out.get(row.dst)
        if (list) list.push(row.src)
        else out.set(row.dst, [row.src])
      }
    }
    return out
  }

  /** All edges in a scope (for cached in-RAM sparse graph construction). */
  edgesForScope(scope) {
    return this.db.prepare('SELECT id, src, dst, rel, w, created FROM edge WHERE scope=?').all(scope)
  }

  /** All mention rows in a scope (for cached in-RAM entity hub construction). */
  mentionsForScope(scope) {
    return this.db.prepare('SELECT node, entity FROM mention WHERE scope=?').all(scope)
  }

  /** Update MemRL utility / decay / lifecycle fields on a node and bump graphEpoch. */
  updateNodeUtility(nodeId, fields = {}) {
    if (!nodeId || !fields || typeof fields !== 'object') return null
    const sets = []
    const args = []
    if (fields.q_value !== undefined && Number.isFinite(Number(fields.q_value))) {
      sets.push('q_value=?')
      args.push(Math.max(0.05, Math.min(1.0, Number(fields.q_value))))
    }
    if (fields.helpful !== undefined && Number.isFinite(Number(fields.helpful))) {
      sets.push('helpful=?')
      args.push(Math.max(0, Math.floor(Number(fields.helpful))))
    } else if (fields.helpfulDelta !== undefined && Number.isFinite(Number(fields.helpfulDelta))) {
      sets.push('helpful=MAX(0, helpful+?)')
      args.push(Math.floor(Number(fields.helpfulDelta)))
    }
    if (fields.harmful !== undefined && Number.isFinite(Number(fields.harmful))) {
      sets.push('harmful=?')
      args.push(Math.max(0, Math.floor(Number(fields.harmful))))
    } else if (fields.harmfulDelta !== undefined && Number.isFinite(Number(fields.harmfulDelta))) {
      sets.push('harmful=MAX(0, harmful+?)')
      args.push(Math.floor(Number(fields.harmfulDelta)))
    }
    if (fields.last_helpful_at !== undefined) {
      sets.push('last_helpful_at=?')
      args.push(fields.last_helpful_at === null ? null : Number(fields.last_helpful_at))
    }
    if (fields.state !== undefined) {
      sets.push('state=?')
      args.push(String(fields.state))
    }
    if (fields.valid_to !== undefined) {
      sets.push('valid_to=?')
      args.push(fields.valid_to === null ? null : Number(fields.valid_to))
    }
    if (fields.pin !== undefined) {
      sets.push('pin=?')
      args.push(fields.pin ? 1 : 0)
    }
    if (!sets.length) return this.nodeRow(nodeId)
    args.push(nodeId)
    const changes = this.db.prepare(`UPDATE node SET ${sets.join(', ')} WHERE id=?`).run(...args).changes ?? 0
    if (changes) this.graphEpoch++
    return this.nodeRow(nodeId)
  }

  /** Toggle soft-staleness flag on a node (for decisions/constraints whose referenced files changed). */
  setNodeStaleCheck(nodeId, val) {
    const changes = this.db.prepare('UPDATE node SET stale_check=? WHERE id=?').run(val ? 1 : 0, nodeId).changes ?? 0
    if (changes) this.graphEpoch++
    return changes
  }

  /** Set health status (e.g. 'healthy', 'stressed', 'quarantined') and optional stress reason on a node. */
  setNodeStatus(nodeId, status, stressReason = null) {
    const changes = this.db.prepare('UPDATE node SET status=?, stress_reason=? WHERE id=?')
      .run(String(status ?? 'healthy'), stressReason === null || stressReason === undefined ? null : String(stressReason), nodeId).changes ?? 0
    if (changes) this.bumpGraphEpoch()
    return changes
  }

  /** Assign a node to a GNG topology lobe capsule (or null to clear). */
  setNodeLobe(nodeId, lobeId) {
    const changes = this.db.prepare('UPDATE node SET lobe_id=? WHERE id=?')
      .run(lobeId === null || lobeId === undefined ? null : String(lobeId), nodeId).changes ?? 0
    if (changes) this.bumpGraphEpoch()
    return changes
  }

  /** Store or clear the normalized symbol-block SHA-256 prefix hash for a node. */
  setNodeSymbolHash(nodeId, symbolHash) {
    const changes = this.db.prepare('UPDATE node SET symbol_hash=? WHERE id=?')
      .run(symbolHash === null || symbolHash === undefined ? null : String(symbolHash), nodeId).changes ?? 0
    if (changes) this.bumpGraphEpoch()
    return changes
  }

  /** Mark or unmark a node as a compiled guardrail (excluded from redundant runtime reflex hints). */
  setNodeCompiledGuardrail(nodeId, flag) {
    const changes = this.db.prepare('UPDATE node SET compiled_guardrail=? WHERE id=?')
      .run(flag ? 1 : 0, nodeId).changes ?? 0
    if (changes) this.bumpGraphEpoch()
    return changes
  }

  /**
   * Contextualized FTS5 search over `node_fts(claim, context_text, terms)` with BM25 weights
   * (3.0, 1.5, 1.0). Returns parsed nodes with `.bm` score (lower is better).
   * Excludes uncommitted MemTX shadow nodes (`tx_id IS NOT NULL`) unless `includeTx` or `txId` is set.
   */
  searchNodeTerms(scope, queryOrTerms, limit = 12, { includeSuperseded = false, includeRetired = false, branch = null, includeTx = false, txId = null } = {}) {
    if (limit <= 0) return []
    const rawTokens = Array.isArray(queryOrTerms) ? queryOrTerms : termSet(String(queryOrTerms ?? ''), NODE_TERMS)
    const match = ftsMatchQuery(rawTokens)
    if (!match) return []
    const chain = branch ? this.resolveBranchChain(scope, branch) : null
    const branchSql = chain ? `AND n.branch IN (${chain.map(() => '?').join(',')})` : ''
    const txSql = includeTx ? '' : (txId ? 'AND (n.tx_id IS NULL OR n.tx_id = ?)' : 'AND n.tx_id IS NULL')
    const sql = `SELECT n.*, bm25(node_fts, 3.0, 1.5, 1.0) AS bm
      FROM node_fts JOIN node n ON n.rowid = node_fts.rowid
      WHERE node_fts MATCH ? AND n.scope = ?
        AND ${includeRetired ? "n.state IN ('active','retired','stale')" : "n.state='active'"}
        ${includeSuperseded ? '' : 'AND n.valid_to IS NULL'}
        ${branchSql}
        ${txSql}
      ORDER BY bm ASC, n.seen DESC, n.id ASC LIMIT ?`
    const runMatch = m => {
      const args = [m, scope]
      if (chain) args.push(...chain)
      if (!includeTx && txId) args.push(String(txId))
      args.push(limit)
      return this.db.prepare(sql).all(...args).map(row => this.parseNode(row))
    }
    try {
      // Fast-path for long multi-token queries: try high-specificity identifiers / 3+ char CJK phrases
      // first so ubiquitous split subtokens (like "batch" or "src") don't force FTS5 to score 5k rows.
      if (rawTokens.length >= 6) {
        const selective = rawTokens.filter(t => {
          const s = String(t ?? '')
          return /[a-z0-9_.-]{7,}/i.test(s) || /^[\u4e00-\u9fff]{3,8}$/.test(s)
        })
        if (selective.length >= 1 && selective.length < rawTokens.length) {
          const selMatch = ftsMatchQuery(selective)
          if (selMatch && selMatch !== match) {
            const fastRows = runMatch(selMatch)
            if (fastRows.length >= Math.min(limit, 4)) return fastRows
          }
        }
      }
      return runMatch(match)
    } catch {
      return []
    }
  }

  /**
   * Contextualized lexical lookup backed by `node_fts` (BM25 weights 3.0, 1.5, 1.0), with
   * automatic term-set fallback when a caller passes tokens FTS cannot express.
   */
  searchNodes(scope, queryTerms, limit = 12, { includeSuperseded = false, includeRetired = false, branch = null, includeTx = false, txId = null } = {}) {
    const wanted = new Set(Array.isArray(queryTerms) ? queryTerms : termSet(String(queryTerms ?? ''), NODE_TERMS))
    if (!wanted.size || limit <= 0) return []
    const ftsHits = this.searchNodeTerms(scope, [...wanted], limit, { includeSuperseded, includeRetired, branch, includeTx, txId })
    if (ftsHits.length) return ftsHits
    return this.activeNodes(scope, this.maxNodes * 4, { includeSuperseded, includeRetired, branch, includeTx, txId })
      .map(node => {
        const own = new Set(node.terms)
        let shared = 0
        for (const term of wanted) if (own.has(term)) shared++
        return { node, score: shared / Math.max(1, own.size + wanted.size - shared) }
      })
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.node.seen - a.node.seen)
      .slice(0, limit)
      .map(entry => entry.node)
  }

  /**
   * One hop out from the given nodes, in either direction. `associative` skips `supersedes`:
   * a replaced claim is history, not a neighbour, and following it let recall wire obsolete
   * claims back into the live graph.
   */
  neighbours(scope, ids, { associative = false } = {}) {
    if (!ids.length) return []
    const slots = ids.map(() => '?').join(',')
    const filter = associative ? "AND rel!='supersedes'" : ''
    const rows = this.db.prepare(`SELECT src, dst FROM edge WHERE scope=? AND src IN (${slots}) ${filter}
      UNION ALL
      SELECT src, dst FROM edge WHERE scope=? AND dst IN (${slots}) ${filter}`)
      .all(scope, ...ids, scope, ...ids)
    const idSet = new Set(ids)
    const other = new Set()
    for (const row of rows) other.add(idSet.has(row.src) ? row.dst : row.src)
    const wanted = [...other].filter(k => !idSet.has(k))
    return this.nodesByIds(wanted)
  }

  /**
   * Record that a node was used. `source` says how: `recall` (the tool), `cue` (the user named
   * it), `tool` (a tool touched its path), `answer` (the model's reply referred to it). The log
   * is the base-level activation, the Hebbian signal and the GC evidence at once.
   */
  activate(scope, { node, query = null, source = 'recall', turn = null, prune = true }) {
    this.db.prepare('INSERT INTO activation(id,scope,node,query,at,source,turn) VALUES (?,?,?,?,?,?,?)')
      .run(id(), scope, node, query, this.now(), source, Number.isInteger(turn) ? turn : null)
    this.db.prepare('UPDATE node SET hits=hits+1, weight=MIN(3.0, weight+0.1), seen=? WHERE id=?').run(this.now(), node)
    if (prune) this.pruneActivations(scope)
  }

  /**
   * Bound the activation log. Rows for deleted nodes go first — they can no longer move any
   * score — then the oldest rows past the cap, which contribute least to a power-law sum.
   */
  pruneActivations(scope, limit = MAX_ACTIVATIONS_PER_SCOPE) {
    const n = this.db.prepare('SELECT COUNT(*) n FROM activation WHERE scope=?').get(scope)?.n ?? 0
    if (n <= limit) return 0
    let removed = this.db.prepare('DELETE FROM activation WHERE scope=? AND node NOT IN (SELECT id FROM node WHERE scope=?)')
      .run(scope, scope).changes ?? 0
    if (n - removed > limit) {
      removed += this.db.prepare(`DELETE FROM activation WHERE scope=? AND rowid NOT IN (
        SELECT rowid FROM activation WHERE scope=? ORDER BY at DESC, rowid DESC LIMIT ?)`).run(scope, scope, limit).changes ?? 0
    }
    return removed
  }

  /** Evidence invalidated by a later state change: withheld from every projection. */
  markStale(nodeId, reason = null) {
    const changes = this.db.prepare("UPDATE node SET state='stale', valid_to=?, seen=? WHERE id=?").run(this.now(), this.now(), nodeId).changes ?? 0
    if (changes) this.graphEpoch++
    return reason
  }

  // -- tombstones (anti-relearning) ----------------------------------------

  parseTombstone(row) {
    return row ? { ...row, terms: parseJson(row.terms, []), entities: parseJson(row.entities, []) } : null
  }

  /** Record an explicit human forget tombstone (optionally marking the target node tombstoned). */
  putTombstone(scope, { id: tid = null, claim, reason = null, nodeId = null } = {}) {
    const text = oneLine(redactText(String(claim ?? ''))).trim()
    if (!scope || !text) throw new Error('tombstone 需要 scope 和 claim')
    const claimHash = hash(text.toLowerCase())
    const key = tid ?? hash(`${scope}\u0000tombstone\u0000${claimHash}`).slice(0, 16)
    const now = this.now()
    const termsJson = JSON.stringify(termSet(text, NODE_TERMS))
    const entitiesJson = JSON.stringify(entities(text))
    const cleanReason = reason === null || reason === undefined ? null : bounded(oneLine(redactText(String(reason))), 300)
    this.tx(() => {
      this.db.prepare('INSERT OR REPLACE INTO tombstone(id,scope,claim_hash,terms,entities,reason,created) VALUES (?,?,?,?,?,?,?)')
        .run(key, scope, claimHash, termsJson, entitiesJson, cleanReason, now)
      if (nodeId) {
        this.db.prepare("UPDATE node SET state='tombstoned', valid_to=COALESCE(valid_to, ?), pin=0, seen=? WHERE id=? AND scope=?")
          .run(now, now, nodeId, scope)
        this.graphEpoch++
      }
    })
    return this.parseTombstone(this.db.prepare('SELECT * FROM tombstone WHERE id=?').get(key))
  }

  listTombstones(scope, limit = 200) {
    return this.db.prepare('SELECT * FROM tombstone WHERE scope=? ORDER BY created DESC LIMIT ?')
      .all(scope, limit).map(row => this.parseTombstone(row))
  }

  removeTombstone(scope, idOrHash) {
    return this.db.prepare('DELETE FROM tombstone WHERE scope=? AND (id=? OR claim_hash=?)')
      .run(scope, String(idOrHash ?? ''), String(idOrHash ?? '')).changes ?? 0
  }

  /**
   * Check whether a candidate claim is blocked by an existing tombstone (exact claim_hash OR
   * entity+term Jaccard >= threshold). Returns the matching tombstone row or null.
   */
  matchesTombstone(scope, claim, { threshold = 0.65 } = {}) {
    const text = oneLine(redactText(String(claim ?? ''))).trim()
    if (!scope || !text) return null
    const claimHash = hash(text.toLowerCase())
    const exact = this.db.prepare('SELECT * FROM tombstone WHERE scope=? AND claim_hash=? LIMIT 1').get(scope, claimHash)
    if (exact) return this.parseTombstone(exact)
    const candidateTokens = [...new Set([...termSet(text, NODE_TERMS), ...entities(text)])]
    if (!candidateTokens.length) return null
    for (const row of this.listTombstones(scope, 500)) {
      const tombTokens = [...new Set([...row.terms, ...row.entities])]
      if (similarity(candidateTokens, tombTokens) >= threshold) return row
    }
    return null
  }

  // -- optional float32 node embeddings ------------------------------------

  putNodeVec(nodeId, vec) {
    if (!nodeId || !vec) throw new Error('node_vec 需要 nodeId 和 vec')
    const f32 = toFloat32Array(vec)
    if (!f32 || !f32.length) throw new Error('无效向量')
    const blob = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
    this.db.prepare('INSERT OR REPLACE INTO node_vec(node_id, dim, vec) VALUES (?,?,?)').run(String(nodeId), f32.length, blob)
    return { node_id: String(nodeId), dim: f32.length }
  }

  /** Alias for putNodeVec preserving v3.5 storage API consistency. */
  upsertNodeVec(nodeId, vec) {
    return this.putNodeVec(nodeId, vec)
  }

  listNodeVecs(scope, { includeInactive = false } = {}) {
    const rows = this.db.prepare(`SELECT v.node_id, v.dim, v.vec
      FROM node_vec v JOIN node n ON n.id = v.node_id
      WHERE n.scope = ? ${includeInactive ? '' : "AND n.state='active' AND n.valid_to IS NULL"}`).all(scope)
    return rows.map(row => ({
      node_id: row.node_id,
      dim: row.dim,
      vec: fromFloat32Blob(row.vec),
    }))
  }

  // -- O(1) COW branch overlays (v11) --------------------------------------

  /** Ensure a branch metadata row exists in `mem_branch` without overwriting existing entries. */
  ensureBranch(scope, branchId, parentBranchId = null, label = null) {
    if (!scope || typeof scope !== 'string') throw new Error('scope must be a non-empty string')
    if (!branchId || typeof branchId !== 'string') throw new Error('branchId must be a non-empty string')
    const cleanBranch = branchId.trim()
    if (!cleanBranch) throw new Error('branchId must be a non-empty string')
    const existing = this.db.prepare('SELECT * FROM mem_branch WHERE scope=? AND branch_id=?').get(scope, cleanBranch)
    if (existing) {
      return {
        scope: existing.scope,
        branch_id: existing.branch_id,
        parent_branch_id: existing.parent_branch_id ?? null,
        created_at: Number(existing.created_at),
        label: existing.label ?? null,
      }
    }
    const now = this.now()
    const parent = cleanBranch === '*' ? null : (parentBranchId ? String(parentBranchId).trim() || null : null)
    const displayLabel = label === null || label === undefined ? (cleanBranch === '*' ? 'Root' : cleanBranch) : String(label)
    this.db.prepare('INSERT INTO mem_branch(scope, branch_id, parent_branch_id, created_at, label) VALUES (?,?,?,?,?)')
      .run(scope, cleanBranch, parent, now, displayLabel)
    this.bumpGraphEpoch()
    return {
      scope,
      branch_id: cleanBranch,
      parent_branch_id: parent,
      created_at: now,
      label: displayLabel,
    }
  }

  /** O(1) Copy-on-Write branch fork — inserts a single row in `mem_branch`. */
  forkBranch(scope, newBranchId, parentBranchId = '*', label = null) {
    if (!scope || typeof scope !== 'string') throw new Error('scope must be a non-empty string')
    if (!newBranchId || typeof newBranchId !== 'string') throw new Error('newBranchId must be a non-empty string')
    const cleanNew = newBranchId.trim()
    if (!cleanNew) throw new Error('newBranchId must be a non-empty string')
    if (cleanNew === '*') throw new Error("Cannot fork root branch '*'")
    const cleanParent = (parentBranchId ?? '*').toString().trim() || '*'
    if (cleanParent === '*') {
      this.ensureBranch(scope, '*', null, 'Root')
    } else if (!this.db.prepare('SELECT 1 FROM mem_branch WHERE scope=? AND branch_id=?').get(scope, cleanParent)) {
      throw new Error(`Parent branch does not exist: ${cleanParent}`)
    }
    if (this.db.prepare('SELECT 1 FROM mem_branch WHERE scope=? AND branch_id=?').get(scope, cleanNew)) {
      throw new Error(`Branch already exists: ${cleanNew}`)
    }
    const now = this.now()
    const displayLabel = label === null || label === undefined ? cleanNew : String(label)
    this.db.prepare('INSERT INTO mem_branch(scope, branch_id, parent_branch_id, created_at, label) VALUES (?,?,?,?,?)')
      .run(scope, cleanNew, cleanParent, now, displayLabel)
    this.bumpGraphEpoch()
    return {
      scope,
      branch_id: cleanNew,
      parent_branch_id: cleanParent,
      created_at: now,
      label: displayLabel,
    }
  }

  /** O(1) COW branch discard — refuses '*' or root branches, removes only overlay rows. */
  discardBranch(scope, branchId) {
    if (!scope || typeof scope !== 'string') throw new Error('scope must be a non-empty string')
    if (!branchId || typeof branchId !== 'string') throw new Error('branchId must be a non-empty string')
    const cleanBranch = branchId.trim()
    if (cleanBranch === '*') throw new Error("Cannot discard the root branch '*'")
    const row = this.db.prepare('SELECT * FROM mem_branch WHERE scope=? AND branch_id=?').get(scope, cleanBranch)
    if (!row) throw new Error(`Branch does not exist: ${cleanBranch}`)
    if (!row.parent_branch_id) throw new Error(`Cannot discard root branch: ${cleanBranch}`)

    return this.tx(() => {
      this.db.prepare('DELETE FROM mention WHERE scope=? AND node IN (SELECT id FROM node WHERE scope=? AND branch=?)')
        .run(scope, scope, cleanBranch)
      const delEdges = this.db.prepare(`DELETE FROM edge WHERE scope=? AND (
        src IN (SELECT id FROM node WHERE scope=? AND branch=?)
        OR dst IN (SELECT id FROM node WHERE scope=? AND branch=?))`)
        .run(scope, scope, cleanBranch, scope, cleanBranch)
      this.db.prepare('DELETE FROM node_vec WHERE node_id IN (SELECT id FROM node WHERE scope=? AND branch=?)')
        .run(scope, cleanBranch)
      const delNodes = this.db.prepare('DELETE FROM node WHERE scope=? AND branch=?').run(scope, cleanBranch)
      const delGngUnits = this.db.prepare('DELETE FROM gng_unit WHERE scope=? AND branch_id=?').run(scope, cleanBranch)
      const delGngEdges = this.db.prepare('DELETE FROM gng_edge WHERE scope=? AND branch_id=?').run(scope, cleanBranch)
      const delBranch = this.db.prepare('DELETE FROM mem_branch WHERE scope=? AND branch_id=?').run(scope, cleanBranch)
      this.bumpGraphEpoch()
      return {
        deletedNodes: Number(delNodes.changes || 0),
        deletedEdges: Number(delEdges.changes || 0),
        deletedGngUnits: Number(delGngUnits.changes || 0),
        deletedGngEdges: Number(delGngEdges.changes || 0),
        deletedBranches: Number(delBranch.changes || 0),
      }
    })
  }

  /** List all registered COW branches for a scope ordered oldest first. */
  listBranches(scope) {
    return this.db.prepare('SELECT scope, branch_id, parent_branch_id, created_at, label FROM mem_branch WHERE scope=? ORDER BY created_at ASC, branch_id ASC')
      .all(scope)
      .map(row => ({
        scope: row.scope,
        branch_id: row.branch_id,
        parent_branch_id: row.parent_branch_id ?? null,
        created_at: Number(row.created_at),
        label: row.label ?? null,
      }))
  }

  /** Resolve ordered ancestor chain from child branch up to universal root '*'. */
  resolveBranchChain(scope, branchId) {
    if (!branchId || branchId === '*') return ['*']
    const chain = []
    const seen = new Set()
    let current = String(branchId).trim()
    const lookup = this.db.prepare('SELECT parent_branch_id FROM mem_branch WHERE scope=? AND branch_id=?')
    while (current) {
      if (seen.has(current)) break
      seen.add(current)
      chain.push(current)
      if (current === '*') break
      const row = lookup.get(scope, current)
      current = row?.parent_branch_id ?? null
    }
    if (!seen.has('*')) chain.push('*')
    return chain
  }

  // -- mem_rev delta snapshots & rollback (v11) ----------------------------

  /** Record a delta revision snapshot in `mem_rev`. */
  recordMemRev(scope, { parent = null, delta, reason = 'auto-dream' } = {}) {
    if (!scope || typeof scope !== 'string') throw new Error('scope must be a non-empty string')
    if (delta === undefined) throw new Error('mem_rev 需要 delta')
    const revId = id()
    const now = this.now()
    const deltaBlob = JSON.stringify(delta)
    const cleanReason = reason === null || reason === undefined ? null : String(reason)
    this.db.prepare('INSERT INTO mem_rev(id, scope, parent, delta_blob, reason, created_at) VALUES (?,?,?,?,?,?)')
      .run(revId, scope, parent ?? null, deltaBlob, cleanReason, now)
    return {
      id: revId,
      scope,
      parent: parent ?? null,
      delta,
      delta_blob: deltaBlob,
      reason: cleanReason,
      created_at: now,
    }
  }

  /** List newest memory delta revisions for a scope. */
  listMemRevs(scope, limit = 20) {
    const cap = Math.max(1, Number(limit) || 20)
    return this.db.prepare('SELECT * FROM mem_rev WHERE scope=? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(scope, cap)
      .map(row => ({
        id: row.id,
        scope: row.scope,
        parent: row.parent ?? null,
        delta: parseJsonStrict(row.delta_blob),
        delta_blob: row.delta_blob,
        reason: row.reason ?? null,
        created_at: Number(row.created_at),
      }))
  }

  /** Structurally diff two `mem_rev` delta snapshots. */
  diffMemRevs(revIdA, revIdB) {
    const rowA = this.db.prepare('SELECT * FROM mem_rev WHERE id=?').get(revIdA)
    const rowB = this.db.prepare('SELECT * FROM mem_rev WHERE id=?').get(revIdB)
    if (!rowA) throw new Error(`Revision not found: ${revIdA}`)
    if (!rowB) throw new Error(`Revision not found: ${revIdB}`)
    const deltaA = parseJsonStrict(rowA.delta_blob)
    const deltaB = parseJsonStrict(rowB.delta_blob)

    const added = []
    const removed = []
    const changed = []
    if (Array.isArray(deltaA?.nodes) || Array.isArray(deltaB?.nodes)) {
      const mapA = new Map((Array.isArray(deltaA?.nodes) ? deltaA.nodes : []).filter(n => n?.id).map(n => [n.id, n]))
      const mapB = new Map((Array.isArray(deltaB?.nodes) ? deltaB.nodes : []).filter(n => n?.id).map(n => [n.id, n]))
      for (const [nodeId, entryB] of mapB) {
        if (!mapA.has(nodeId)) added.push(nodeId)
        else {
          const entryA = mapA.get(nodeId)
          const valA = entryA.after !== undefined ? entryA.after : entryA
          const valB = entryB.after !== undefined ? entryB.after : entryB
          if (canonicalJson(valA) !== canonicalJson(valB)) {
            changed.push({ id: nodeId, from: valA, to: valB })
          }
        }
      }
      for (const nodeId of mapA.keys()) {
        if (!mapB.has(nodeId)) removed.push(nodeId)
      }
    }

    const objA = deltaA && typeof deltaA === 'object' && !Array.isArray(deltaA) ? deltaA : {}
    const objB = deltaB && typeof deltaB === 'object' && !Array.isArray(deltaB) ? deltaB : {}
    const keyAdded = []
    const keyRemoved = []
    const keyChanged = []
    for (const k of Object.keys(objB)) {
      if (!(k in objA)) keyAdded.push(k)
      else if (canonicalJson(objA[k]) !== canonicalJson(objB[k])) {
        keyChanged.push({ key: k, from: objA[k], to: objB[k] })
      }
    }
    for (const k of Object.keys(objA)) {
      if (!(k in objB)) keyRemoved.push(k)
    }

    return {
      revA: rowA.id,
      revB: rowB.id,
      scope: rowA.scope,
      added,
      removed,
      changed,
      keys: { added: keyAdded, removed: keyRemoved, changed: keyChanged },
    }
  }

  /**
   * Roll back node state using recorded deltas in `mem_rev`.
   * If newer revisions exist after `revId`, reverts those strictly after `revId` in reverse
   * order so state matches `revId`. If `revId` is the newest revision, applies the inverse of
   * `revId`'s own delta.
   */
  rollbackMemRev(scope, revId) {
    const target = this.db.prepare('SELECT rowid, * FROM mem_rev WHERE id=? AND scope=?').get(revId, scope)
    if (!target) throw new Error(`Revision not found in scope ${scope}: ${revId}`)
    const afterRows = this.db.prepare(
      'SELECT rowid, * FROM mem_rev WHERE scope=? AND (created_at > ? OR (created_at = ? AND rowid > ?)) ORDER BY created_at DESC, rowid DESC'
    ).all(scope, target.created_at, target.created_at, target.rowid)

    const mode = afterRows.length > 0 ? 'after' : 'inverse'
    const toRevert = afterRows.length > 0 ? afterRows : [target]

    const applyNodeBefore = (nodeId, before) => {
      if (before === null) {
        this.db.prepare('DELETE FROM mention WHERE scope=? AND node=?').run(scope, nodeId)
        this.db.prepare('DELETE FROM edge WHERE scope=? AND (src=? OR dst=?)').run(scope, nodeId, nodeId)
        this.db.prepare('DELETE FROM node_vec WHERE node_id=?').run(nodeId)
        const del = this.db.prepare('DELETE FROM node WHERE id=? AND scope=?').run(nodeId, scope)
        return { deleted: Number(del.changes || 0), restored: 0 }
      }
      if (!before || typeof before !== 'object') return { deleted: 0, restored: 0 }
      const existing = this.db.prepare('SELECT id FROM node WHERE id=? AND scope=?').get(nodeId, scope)
      if (existing) {
        const sets = []
        const args = []
        for (const col of RESTORABLE_NODE_COLS) {
          if (!(col in before)) continue
          sets.push(`${col}=?`)
          const val = before[col]
          if (col === 'terms' && Array.isArray(val)) args.push(JSON.stringify(val))
          else if (col === 'witness_agents' && Array.isArray(val)) args.push(witnessAgentsJson(val))
          else args.push(val === undefined ? null : val)
        }
        if ('claim' in before && !('terms' in before) && typeof before.claim === 'string') {
          sets.push('terms=?')
          args.push(JSON.stringify(termSet(before.claim, NODE_TERMS)))
        }
        if (!sets.length) return { deleted: 0, restored: 0 }
        args.push(nodeId, scope)
        const upd = this.db.prepare(`UPDATE node SET ${sets.join(', ')} WHERE id=? AND scope=?`).run(...args)
        if ('claim' in before && typeof before.claim === 'string') {
          this.indexMentions([{ id: nodeId, scope, claim: before.claim }])
        }
        return { deleted: 0, restored: Number(upd.changes || 0) }
      }
      if (before.kind && before.claim) {
        const now = this.now()
        const claim = String(before.claim)
        const termsVal = Array.isArray(before.terms)
          ? JSON.stringify(before.terms)
          : (typeof before.terms === 'string' ? before.terms : JSON.stringify(termSet(claim, NODE_TERMS)))
        const validFrom = before.valid_from ?? now
        this.db.prepare(`INSERT INTO node(
          id,scope,kind,claim,terms,anchor,hash,source,seq,pin,valid_from,valid_to,recorded_at,
          weight,support,hits,state,created,seen,session,salience,turn,
          superseded_by,branch,paths_glob,git_sha,event_time,stale_check,q_value,helpful,harmful,last_helpful_at,context_text,
          status,stress_reason,symbol_hash,lobe_id,compiled_guardrail)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(
            nodeId, scope, String(before.kind), claim, termsVal,
            before.anchor ?? null, before.hash ?? null, before.source ?? null, Number(before.seq ?? 0),
            before.pin ? 1 : 0, validFrom, before.valid_to ?? null, before.recorded_at ?? now,
            Number(before.weight ?? 1), Number(before.support ?? 1), Number(before.hits ?? 0),
            before.state ?? 'active', before.created ?? now, before.seen ?? now,
            before.session ?? null, Number(before.salience ?? 0), before.turn ?? null,
            before.superseded_by ?? null, before.branch ?? '*', before.paths_glob ?? null, before.git_sha ?? null,
            before.event_time ?? validFrom, before.stale_check ? 1 : 0, Number(before.q_value ?? 0.5),
            Number(before.helpful ?? 0), Number(before.harmful ?? 0), before.last_helpful_at ?? null,
            before.context_text ?? buildContextText(before),
            before.status ?? 'healthy', before.stress_reason ?? null, before.symbol_hash ?? null,
            before.lobe_id ?? null, before.compiled_guardrail ? 1 : 0,
          )
        this.indexMentions([{ id: nodeId, scope, claim }])
        return { deleted: 0, restored: 1 }
      }
      return { deleted: 0, restored: 0 }
    }

    return this.tx(() => {
      let restored = 0
      let deleted = 0
      for (const rev of toRevert) {
        const delta = parseJsonStrict(rev.delta_blob)
        if (!delta || typeof delta !== 'object') continue
        if (Array.isArray(delta.nodes)) {
          for (let i = delta.nodes.length - 1; i >= 0; i--) {
            const entry = delta.nodes[i]
            if (!entry?.id || !('before' in entry)) continue
            const res = applyNodeBefore(entry.id, entry.before)
            restored += res.restored
            deleted += res.deleted
          }
        } else if (delta.id && 'before' in delta) {
          const res = applyNodeBefore(delta.id, delta.before)
          restored += res.restored
          deleted += res.deleted
        }
        if (Array.isArray(delta.created)) {
          for (const nodeId of delta.created) {
            if (!nodeId) continue
            deleted += applyNodeBefore(nodeId, null).deleted
          }
        }
        if (Array.isArray(delta.retired)) {
          for (const nodeId of delta.retired) {
            if (!nodeId) continue
            restored += applyNodeBefore(nodeId, { state: 'active', valid_to: null }).restored
          }
        }
      }
      const changes = restored + deleted
      if (changes > 0) this.bumpGraphEpoch()
      return {
        ok: true,
        revId,
        mode,
        revertedRevs: toRevert.map(r => r.id),
        restored,
        deleted,
        changes,
      }
    })
  }

  /** WAL-safe single-file snapshot using SQLite `VACUUM INTO`. */
  snapshotTo(destPath) {
    if (!destPath || typeof destPath !== 'string') {
      throw new Error('destPath must be a non-empty string')
    }
    const trimmed = destPath.trim()
    if (!trimmed) throw new Error('destPath must be a non-empty string')
    if (trimmed.toLowerCase() === ':memory:') {
      throw new Error("Cannot snapshot to ':memory:'")
    }
    const resolved = resolve(trimmed)
    if (this.dbPath && this.dbPath !== ':memory:' && resolve(this.dbPath) === resolved) {
      throw new Error('Snapshot destination cannot match the active database path')
    }
    mkdirSync(dirname(resolved), { recursive: true })
    if (existsSync(resolved)) unlinkSync(resolved)
    const sqlitePath = resolved.replaceAll('\\', '/').replace(/'/g, "''")
    this.db.exec(`VACUUM INTO '${sqlitePath}'`)
    return resolved
  }

  // -- Plane 1 working_frame CRUD (v11) ------------------------------------

  getWorkingFrame(scope, session) {
    const row = this.db.prepare('SELECT * FROM working_frame WHERE scope=? AND session=?').get(scope, String(session))
    if (!row) return null
    return {
      scope: row.scope,
      session: row.session,
      goal: row.goal ?? '',
      dead_ends: parseJson(row.dead_ends, []),
      hypotheses: parseJson(row.hypotheses, []),
      active_surface: parseJson(row.active_surface, []),
      updated_at: Number(row.updated_at),
    }
  }

  upsertWorkingFrame(scope, session, frame = {}) {
    if (!scope || !session) throw new Error('working_frame 需要 scope 和 session')
    const sid = String(session)
    const now = Number.isFinite(Number(frame.updated_at)) ? Number(frame.updated_at) : this.now()
    const goal = frame.goal === null || frame.goal === undefined ? null : String(frame.goal)
    const deadEnds = JSON.stringify(Array.isArray(frame.dead_ends) ? frame.dead_ends : [])
    const hypotheses = JSON.stringify(Array.isArray(frame.hypotheses) ? frame.hypotheses : [])
    const activeSurface = JSON.stringify(Array.isArray(frame.active_surface) ? frame.active_surface : [])
    this.db.prepare(`INSERT INTO working_frame(scope, session, goal, dead_ends, hypotheses, active_surface, updated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(scope, session) DO UPDATE SET
        goal=excluded.goal,
        dead_ends=excluded.dead_ends,
        hypotheses=excluded.hypotheses,
        active_surface=excluded.active_surface,
        updated_at=excluded.updated_at`)
      .run(scope, sid, goal, deadEnds, hypotheses, activeSurface, now)
    return this.getWorkingFrame(scope, sid)
  }

  // -- antibody CRUD (v11) -------------------------------------------------

  listAntibodies(scope) {
    return this.db.prepare('SELECT * FROM antibody WHERE scope=? ORDER BY hits DESC, q_value DESC, updated_at DESC')
      .all(scope)
      .map(row => ({
        id: row.id,
        scope: row.scope,
        err_sig_hi: Number(row.err_sig_hi),
        err_sig_lo: Number(row.err_sig_lo),
        paths_glob: row.paths_glob ?? null,
        root_cause: row.root_cause,
        fix_recipe: row.fix_recipe,
        git_sha: row.git_sha ?? null,
        q_value: Number(row.q_value),
        hits: Number(row.hits),
        updated_at: Number(row.updated_at),
      }))
  }

  upsertAntibody(scope, entry = {}) {
    if (!scope || typeof scope !== 'string') throw new Error('antibody 需要 scope')
    const key = entry.id ? String(entry.id) : id()
    const hi = Number(entry.err_sig_hi ?? entry.errSigHi ?? 0) | 0
    const lo = Number(entry.err_sig_lo ?? entry.errSigLo ?? 0) | 0
    const pathsGlob = entry.paths_glob ?? entry.pathsGlob ?? null
    const rootCause = String(entry.root_cause ?? entry.rootCause ?? '')
    const fixRecipe = String(entry.fix_recipe ?? entry.fixRecipe ?? '')
    if (!rootCause || !fixRecipe) throw new Error('antibody 需要 root_cause 和 fix_recipe')
    const gitSha = entry.git_sha ?? entry.gitSha ?? null
    const rawQ = entry.q_value ?? entry.qValue ?? 0.85
    const qValue = Math.max(0.05, Math.min(1.0, Number.isFinite(Number(rawQ)) ? Number(rawQ) : 0.85))
    const hits = Math.max(0, Math.floor(Number(entry.hits ?? 0) || 0))
    const updatedAt = Number.isFinite(Number(entry.updated_at ?? entry.updatedAt))
      ? Number(entry.updated_at ?? entry.updatedAt)
      : this.now()

    this.db.prepare(`INSERT INTO antibody(
      id, scope, err_sig_hi, err_sig_lo, paths_glob, root_cause, fix_recipe, git_sha, q_value, hits, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        scope=excluded.scope,
        err_sig_hi=excluded.err_sig_hi,
        err_sig_lo=excluded.err_sig_lo,
        paths_glob=excluded.paths_glob,
        root_cause=excluded.root_cause,
        fix_recipe=excluded.fix_recipe,
        git_sha=excluded.git_sha,
        q_value=excluded.q_value,
        hits=excluded.hits,
        updated_at=excluded.updated_at`)
      .run(key, scope, hi, lo, pathsGlob, rootCause, fixRecipe, gitSha, qValue, hits, updatedAt)
    const row = this.db.prepare('SELECT * FROM antibody WHERE id=?').get(key)
    return {
      id: row.id,
      scope: row.scope,
      err_sig_hi: Number(row.err_sig_hi),
      err_sig_lo: Number(row.err_sig_lo),
      paths_glob: row.paths_glob ?? null,
      root_cause: row.root_cause,
      fix_recipe: row.fix_recipe,
      git_sha: row.git_sha ?? null,
      q_value: Number(row.q_value),
      hits: Number(row.hits),
      updated_at: Number(row.updated_at),
    }
  }

  touchAntibody(antibodyId, now = this.now()) {
    const changes = this.db.prepare('UPDATE antibody SET hits=hits+1, updated_at=? WHERE id=?')
      .run(Number(now), String(antibodyId)).changes ?? 0
    if (!changes) return null
    const row = this.db.prepare('SELECT * FROM antibody WHERE id=?').get(String(antibodyId))
    return row ? {
      id: row.id,
      scope: row.scope,
      err_sig_hi: Number(row.err_sig_hi),
      err_sig_lo: Number(row.err_sig_lo),
      paths_glob: row.paths_glob ?? null,
      root_cause: row.root_cause,
      fix_recipe: row.fix_recipe,
      git_sha: row.git_sha ?? null,
      q_value: Number(row.q_value),
      hits: Number(row.hits),
      updated_at: Number(row.updated_at),
    } : null
  }

  // -- GNG topology overlay CRUD (v11) -------------------------------------

  getGngUnits(scope, branchId = '*', { includeTombstoned = false } = {}) {
    const chain = this.resolveBranchChain(scope, branchId)
    const seen = new Set()
    const result = []
    const stmt = this.db.prepare('SELECT * FROM gng_unit WHERE scope=? AND branch_id=?')
    for (const bId of chain) {
      for (const row of stmt.all(scope, bId)) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        if (row.tombstone && !includeTombstoned) continue
        result.push({
          scope: row.scope,
          branch_id: row.branch_id,
          id: row.id,
          label: row.label,
          vector: fromFloat32Blob(row.vector),
          error: Number(row.error || 0),
          member_count: Number(row.member_count || 0),
          tombstone: Boolean(row.tombstone),
          created_at: Number(row.created_at),
          updated_at: Number(row.updated_at),
        })
      }
    }
    return result
  }

  upsertGngUnit(scope, branchId = '*', unit = {}) {
    if (!scope || !unit?.id) throw new Error('gng_unit 需要 scope 和 unit.id')
    const bId = String(branchId ?? '*').trim() || '*'
    const now = this.now()
    const f32 = toFloat32Array(unit.vector) ?? new Float32Array(0)
    const blob = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
    const label = String(unit.label ?? unit.id)
    const error = Number(unit.error ?? 0)
    const memberCount = Number(unit.member_count ?? unit.memberCount ?? 0)
    const tombstone = unit.tombstone ? 1 : 0
    const createdAt = Number(unit.created_at ?? unit.createdAt ?? now)
    const updatedAt = Number(unit.updated_at ?? unit.updatedAt ?? now)
    this.db.prepare(`INSERT INTO gng_unit(
      scope, branch_id, id, label, vector, error, member_count, tombstone, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(scope, branch_id, id) DO UPDATE SET
        label=excluded.label,
        vector=excluded.vector,
        error=excluded.error,
        member_count=excluded.member_count,
        tombstone=excluded.tombstone,
        created_at=excluded.created_at,
        updated_at=excluded.updated_at`)
      .run(scope, bId, String(unit.id), label, blob, error, memberCount, tombstone, createdAt, updatedAt)
    return {
      scope,
      branch_id: bId,
      id: String(unit.id),
      label,
      vector: f32,
      error,
      member_count: memberCount,
      tombstone: Boolean(tombstone),
      created_at: createdAt,
      updated_at: updatedAt,
    }
  }

  getGngEdges(scope, branchId = '*', { includeTombstoned = false } = {}) {
    const chain = this.resolveBranchChain(scope, branchId)
    const seen = new Set()
    const result = []
    const stmt = this.db.prepare('SELECT * FROM gng_edge WHERE scope=? AND branch_id=?')
    for (const bId of chain) {
      for (const row of stmt.all(scope, bId)) {
        const key = `${row.source_id}\u0000${row.target_id}`
        if (seen.has(key)) continue
        seen.add(key)
        if (row.tombstone && !includeTombstoned) continue
        result.push({
          scope: row.scope,
          branch_id: row.branch_id,
          source_id: row.source_id,
          target_id: row.target_id,
          age: Number(row.age || 0),
          tombstone: Boolean(row.tombstone),
          updated_at: Number(row.updated_at),
        })
      }
    }
    return result
  }

  upsertGngEdge(scope, branchId = '*', edge = {}) {
    const srcRaw = edge.source_id ?? edge.sourceId
    const dstRaw = edge.target_id ?? edge.targetId
    if (!scope || !srcRaw || !dstRaw) throw new Error('gng_edge 需要 scope, source_id, target_id')
    const bId = String(branchId ?? '*').trim() || '*'
    const [a, b] = String(srcRaw) <= String(dstRaw)
      ? [String(srcRaw), String(dstRaw)]
      : [String(dstRaw), String(srcRaw)]
    const age = Number(edge.age ?? 0)
    const tombstone = edge.tombstone ? 1 : 0
    const updatedAt = Number(edge.updated_at ?? edge.updatedAt ?? this.now())
    this.db.prepare(`INSERT INTO gng_edge(
      scope, branch_id, source_id, target_id, age, tombstone, updated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(scope, branch_id, source_id, target_id) DO UPDATE SET
        age=excluded.age,
        tombstone=excluded.tombstone,
        updated_at=excluded.updated_at`)
      .run(scope, bId, a, b, age, tombstone, updatedAt)
    return {
      scope,
      branch_id: bId,
      source_id: a,
      target_id: b,
      age,
      tombstone: Boolean(tombstone),
      updated_at: updatedAt,
    }
  }

  // -- MESI coherence bus (v12) --------------------------------------------

  recordMesiRead(scope, sessionId, agentId, nodeId, version = 1, readAt = this.now()) {
    if (!scope || !sessionId || !nodeId) throw new Error('mesi_read_set 需要 scope, sessionId, nodeId')
    const sid = String(sessionId)
    const aid = String(agentId ?? 'dsh')
    const nid = String(nodeId)
    const ver = Math.max(1, Math.floor(Number(version) || 1))
    const ts = Number.isFinite(Number(readAt)) ? Number(readAt) : this.now()
    this.db.prepare(`INSERT INTO mesi_read_set(scope, session_id, agent_id, node_id, version, read_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(scope, session_id, node_id) DO UPDATE SET
        agent_id=excluded.agent_id,
        version=excluded.version,
        read_at=excluded.read_at`)
      .run(scope, sid, aid, nid, ver, ts)
    return { scope, session_id: sid, agent_id: aid, node_id: nid, version: ver, read_at: ts }
  }

  listMesiReaders(scope, nodeId, { excludeSession = null } = {}) {
    const sql = excludeSession !== null && excludeSession !== undefined
      ? 'SELECT * FROM mesi_read_set WHERE scope=? AND node_id=? AND session_id != ? ORDER BY read_at DESC'
      : 'SELECT * FROM mesi_read_set WHERE scope=? AND node_id=? ORDER BY read_at DESC'
    const args = excludeSession !== null && excludeSession !== undefined
      ? [scope, String(nodeId), String(excludeSession)]
      : [scope, String(nodeId)]
    return this.db.prepare(sql).all(...args).map(row => ({
      scope: row.scope,
      session_id: row.session_id,
      agent_id: row.agent_id,
      node_id: row.node_id,
      version: Number(row.version),
      read_at: Number(row.read_at),
    }))
  }

  enqueueMesiEvent(scope, { targetSession, sourceAgent, nodeId, newVersion, reason, hlc, createdAt = this.now() } = {}) {
    if (!scope || !targetSession || !nodeId) throw new Error('mesi_event 需要 scope, targetSession, nodeId')
    const tSess = String(targetSession)
    const sAgent = String(sourceAgent ?? 'dsh')
    const nid = String(nodeId)
    const ver = Math.max(1, Math.floor(Number(newVersion) || 1))
    const rsn = String(reason ?? 'updated')
    const hlcStr = String(hlc ?? '')
    const ts = Number.isFinite(Number(createdAt)) ? Number(createdAt) : this.now()
    const res = this.db.prepare(`INSERT INTO mesi_event(
      scope, target_session, source_agent, node_id, new_version, reason, hlc, delivered, created_at)
      VALUES (?,?,?,?,?,?,?,0,?)`)
      .run(scope, tSess, sAgent, nid, ver, rsn, hlcStr, ts)
    return {
      id: Number(res.lastInsertRowid),
      scope,
      target_session: tSess,
      source_agent: sAgent,
      node_id: nid,
      new_version: ver,
      reason: rsn,
      hlc: hlcStr,
      delivered: 0,
      created_at: ts,
    }
  }

  drainMesiEvents(scope, targetSession, { limit = 4 } = {}) {
    const cap = Math.max(0, Math.floor(Number(limit) || 0))
    if (!scope || !targetSession || cap <= 0) return []
    const tSess = String(targetSession)
    return this.tx(() => {
      const rows = this.db.prepare(`SELECT * FROM mesi_event
        WHERE scope=? AND target_session=? AND delivered=0
        ORDER BY id ASC LIMIT ?`).all(scope, tSess, cap)
      if (!rows.length) return []
      const slots = rows.map(() => '?').join(',')
      this.db.prepare(`UPDATE mesi_event SET delivered=1 WHERE id IN (${slots})`).run(...rows.map(r => r.id))
      return rows.map(row => ({
        id: Number(row.id),
        scope: row.scope,
        target_session: row.target_session,
        source_agent: row.source_agent,
        node_id: row.node_id,
        new_version: Number(row.new_version),
        reason: row.reason,
        hlc: row.hlc,
        delivered: 1,
        created_at: Number(row.created_at),
      }))
    })
  }

  bumpNodeVersion(nodeId) {
    if (!nodeId) return null
    const changes = this.db.prepare('UPDATE node SET version=COALESCE(version, 1)+1 WHERE id=?').run(String(nodeId)).changes ?? 0
    if (!changes) return null
    this.bumpGraphEpoch()
    const row = this.db.prepare('SELECT version FROM node WHERE id=?').get(String(nodeId))
    return row ? Number(row.version) : null
  }

  // -- MemTX speculative transactions (v12) --------------------------------

  createMemTx(scope, { txId, branchId, parentBranchId = '*', agentId = 'dsh', sessionId = null, summary = null, createdAt = this.now() } = {}) {
    if (!scope || !txId || !branchId) throw new Error('mem_tx 需要 scope, txId, branchId')
    const tid = String(txId)
    const bid = String(branchId)
    const pbid = String(parentBranchId ?? '*')
    const aid = String(agentId ?? 'dsh')
    const sid = sessionId === null || sessionId === undefined ? null : String(sessionId)
    const sum = summary === null || summary === undefined ? null : String(summary)
    const ts = Number.isFinite(Number(createdAt)) ? Number(createdAt) : this.now()
    this.db.prepare(`INSERT INTO mem_tx(
      tx_id, scope, branch_id, parent_branch_id, agent_id, session_id, state, created_at, closed_at, summary)
      VALUES (?,?,?,?,?,?,'open',?,NULL,?)`)
      .run(tid, scope, bid, pbid, aid, sid, ts, sum)
    return this.getMemTx(tid)
  }

  getMemTx(txId) {
    if (!txId) return null
    return formatMemTxRow(this.db.prepare('SELECT * FROM mem_tx WHERE tx_id=?').get(String(txId)))
  }

  listMemTx(scope, { state = null, limit = 50 } = {}) {
    const cap = Math.max(1, Math.floor(Number(limit) || 50))
    const rows = state
      ? this.db.prepare('SELECT * FROM mem_tx WHERE scope=? AND state=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(scope, String(state), cap)
      : this.db.prepare('SELECT * FROM mem_tx WHERE scope=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(scope, cap)
    return rows.map(formatMemTxRow)
  }

  closeMemTx(txId, state, { summary = null, closedAt = this.now() } = {}) {
    if (!txId || !state) return null
    const tid = String(txId)
    const sum = summary === null || summary === undefined ? null : String(summary)
    const ts = Number.isFinite(Number(closedAt)) ? Number(closedAt) : this.now()
    const changes = this.db.prepare('UPDATE mem_tx SET state=?, closed_at=?, summary=COALESCE(?, summary) WHERE tx_id=?')
      .run(String(state), ts, sum, tid).changes ?? 0
    if (!changes) return null
    return this.getMemTx(tid)
  }

  listTxNodes(scope, txId) {
    if (!scope || !txId) return []
    return this.db.prepare('SELECT * FROM node WHERE scope=? AND tx_id=? ORDER BY seen DESC, rowid DESC')
      .all(scope, String(txId))
      .map(row => this.parseNode(row))
  }

  promoteTxNodes(scope, txId, targetBranch = '*') {
    if (!scope || !txId) return 0
    const branch = typeof targetBranch === 'string' && targetBranch.trim() ? targetBranch.trim() : '*'
    const changes = this.db.prepare('UPDATE node SET branch=?, tx_id=NULL WHERE scope=? AND tx_id=?')
      .run(branch, scope, String(txId)).changes ?? 0
    if (changes) this.bumpGraphEpoch()
    return Number(changes)
  }

  deleteTxShadow(scope, txId) {
    if (!scope || !txId) return 0
    const tid = String(txId)
    return this.tx(() => {
      const mDel = this.db.prepare('DELETE FROM mention WHERE scope=? AND node IN (SELECT id FROM node WHERE scope=? AND tx_id=?)')
        .run(scope, scope, tid).changes ?? 0
      const eDel = this.db.prepare(`DELETE FROM edge WHERE scope=? AND (
        src IN (SELECT id FROM node WHERE scope=? AND tx_id=?)
        OR dst IN (SELECT id FROM node WHERE scope=? AND tx_id=?))`)
        .run(scope, scope, tid, scope, tid).changes ?? 0
      const vDel = this.db.prepare('DELETE FROM node_vec WHERE node_id IN (SELECT id FROM node WHERE scope=? AND tx_id=?)')
        .run(scope, tid).changes ?? 0
      const nDel = this.db.prepare('DELETE FROM node WHERE scope=? AND tx_id=?')
        .run(scope, tid).changes ?? 0
      if (mDel || eDel || vDel || nDel) this.bumpGraphEpoch()
      return Number(nDel)
    })
  }

  // -- Consensus & agent profiles (v12) ------------------------------------

  updateNodeBelief(nodeId, { belief_alpha, belief_beta, witness_agents, env_verified, q_value, hlc } = {}) {
    if (!nodeId) return null
    const sets = []
    const args = []
    if (belief_alpha !== undefined && Number.isFinite(Number(belief_alpha))) {
      sets.push('belief_alpha=?')
      args.push(Number(belief_alpha))
    }
    if (belief_beta !== undefined && Number.isFinite(Number(belief_beta))) {
      sets.push('belief_beta=?')
      args.push(Number(belief_beta))
    }
    if (witness_agents !== undefined) {
      sets.push('witness_agents=?')
      args.push(witnessAgentsJson(witness_agents))
    }
    if (env_verified !== undefined) {
      sets.push('env_verified=?')
      args.push(env_verified ? 1 : 0)
    }
    if (q_value !== undefined && Number.isFinite(Number(q_value))) {
      sets.push('q_value=?')
      args.push(Math.max(0.05, Math.min(1.0, Number(q_value))))
    }
    if (hlc !== undefined) {
      sets.push('hlc=?')
      args.push(hlc === null ? null : String(hlc))
    }
    if (!sets.length) return this.nodeRow(nodeId)
    args.push(String(nodeId))
    const changes = this.db.prepare(`UPDATE node SET ${sets.join(', ')} WHERE id=?`).run(...args).changes ?? 0
    if (changes) this.bumpGraphEpoch()
    return this.nodeRow(nodeId)
  }

  getAgentProfile(scope, agentId, domain = 'general') {
    if (!scope || !agentId) return null
    return formatAgentProfileRow(
      this.db.prepare('SELECT * FROM agent_profile WHERE scope=? AND agent_id=? AND domain=?')
        .get(scope, String(agentId), String(domain ?? 'general'))
    )
  }

  upsertAgentProfile(scope, { agentId, domain = 'general', alpha = 2.0, beta = 2.0, updatedAt = this.now() } = {}) {
    if (!scope || !agentId) throw new Error('agent_profile 需要 scope 和 agentId')
    const aid = String(agentId)
    const dom = String(domain ?? 'general')
    const a = Number.isFinite(Number(alpha)) ? Number(alpha) : 2.0
    const b = Number.isFinite(Number(beta)) ? Number(beta) : 2.0
    const ts = Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : this.now()
    this.db.prepare(`INSERT INTO agent_profile(scope, agent_id, domain, alpha, beta, updated_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(scope, agent_id, domain) DO UPDATE SET
        alpha=excluded.alpha,
        beta=excluded.beta,
        updated_at=excluded.updated_at`)
      .run(scope, aid, dom, a, b, ts)
    return this.getAgentProfile(scope, aid, dom)
  }

  listAgentProfiles(scope) {
    return this.db.prepare('SELECT * FROM agent_profile WHERE scope=? ORDER BY agent_id ASC, domain ASC')
      .all(scope)
      .map(formatAgentProfileRow)
  }

  // -- Associative hypergraph (v12) ----------------------------------------

  upsertHyperedge(scope, {
    id: edgeId = null,
    targetNodeId = null,
    action,
    conditions = [],
    threshold = 0.75,
    qValue = 0.8,
    hits = 0,
    agentId = 'dsh',
    privacyTier = 'repo',
    hlc = null,
    updatedAt = this.now(),
  } = {}) {
    if (!scope || typeof scope !== 'string') throw new Error('hyperedge 需要 scope')
    if (!action || typeof action !== 'string') throw new Error('hyperedge 需要 action')
    const key = edgeId ? String(edgeId) : id()
    const target = targetNodeId === null || targetNodeId === undefined ? null : String(targetNodeId)
    const thr = Number.isFinite(Number(threshold)) ? Number(threshold) : 0.75
    const q = Math.max(0.05, Math.min(1.0, Number.isFinite(Number(qValue)) ? Number(qValue) : 0.8))
    const h = Math.max(0, Math.floor(Number(hits) || 0))
    const aid = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : 'dsh'
    const tier = typeof privacyTier === 'string' && privacyTier.trim() ? privacyTier.trim() : 'repo'
    const hlcStr = hlc === null || hlc === undefined ? null : String(hlc)
    const ts = Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : this.now()
    const normConds = (Array.isArray(conditions) ? conditions : [])
      .filter(c => c && c.kind && c.key !== undefined && c.key !== null)
      .map(c => ({
        kind: String(c.kind),
        key: String(c.key),
        weight: Number.isFinite(Number(c.weight)) ? Number(c.weight) : 1.0,
      }))

    return this.tx(() => {
      this.db.prepare(`INSERT INTO hyperedge(
        id, scope, target_node_id, action, threshold, q_value, hits, agent_id, privacy_tier, hlc, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          scope=excluded.scope,
          target_node_id=excluded.target_node_id,
          action=excluded.action,
          threshold=excluded.threshold,
          q_value=excluded.q_value,
          hits=excluded.hits,
          agent_id=excluded.agent_id,
          privacy_tier=excluded.privacy_tier,
          hlc=excluded.hlc,
          updated_at=excluded.updated_at`)
        .run(key, scope, target, action, thr, q, h, aid, tier, hlcStr, ts)
      this.db.prepare('DELETE FROM hyperedge_cond WHERE edge_id=?').run(key)
      const insCond = this.db.prepare(`INSERT OR REPLACE INTO hyperedge_cond(edge_id, kind, key, weight)
        VALUES (?,?,?,?)`)
      for (const c of normConds) insCond.run(key, c.kind, c.key, c.weight)
      const saved = this.db.prepare('SELECT * FROM hyperedge WHERE id=?').get(key)
      const savedConds = this.db.prepare('SELECT kind, key, weight FROM hyperedge_cond WHERE edge_id=? ORDER BY kind ASC, key ASC')
        .all(key)
        .map(c => ({ kind: c.kind, key: c.key, weight: Number(c.weight) }))
      return formatHyperedgeRow(saved, savedConds)
    })
  }

  listHyperedges(scope) {
    const edges = this.db.prepare('SELECT * FROM hyperedge WHERE scope=? ORDER BY q_value DESC, hits DESC, updated_at DESC').all(scope)
    if (!edges.length) return []
    const condsByEdge = new Map()
    const condRows = this.db.prepare(`SELECT c.edge_id, c.kind, c.key, c.weight
      FROM hyperedge_cond c JOIN hyperedge h ON h.id = c.edge_id
      WHERE h.scope=? ORDER BY c.kind ASC, c.key ASC`).all(scope)
    for (const c of condRows) {
      const list = condsByEdge.get(c.edge_id)
      const item = { kind: c.kind, key: c.key, weight: Number(c.weight) }
      if (list) list.push(item)
      else condsByEdge.set(c.edge_id, [item])
    }
    return edges.map(row => formatHyperedgeRow(row, condsByEdge.get(row.id) ?? []))
  }

  touchHyperedge(edgeId, { now = this.now(), deltaHits = 1 } = {}) {
    if (!edgeId) return null
    const idStr = String(edgeId)
    const dh = Math.trunc(Number(deltaHits) || 0)
    const ts = Number.isFinite(Number(now)) ? Number(now) : this.now()
    const changes = this.db.prepare('UPDATE hyperedge SET hits=MAX(0, hits+?), updated_at=? WHERE id=?')
      .run(dh, ts, idStr).changes ?? 0
    if (!changes) return null
    const row = this.db.prepare('SELECT * FROM hyperedge WHERE id=?').get(idStr)
    const conds = this.db.prepare('SELECT kind, key, weight FROM hyperedge_cond WHERE edge_id=? ORDER BY kind ASC, key ASC')
      .all(idStr)
      .map(c => ({ kind: c.kind, key: c.key, weight: Number(c.weight) }))
    return formatHyperedgeRow(row, conds)
  }

  deleteHyperedge(edgeId) {
    if (!edgeId) return 0
    return Number(this.db.prepare('DELETE FROM hyperedge WHERE id=?').run(String(edgeId)).changes ?? 0)
  }

  // -- CRDT sync queries (v12) ---------------------------------------------

  listSyncableNodes(scope, { sinceHlc = null, includeStack = true } = {}) {
    const clauses = [
      'scope = ?',
      'tx_id IS NULL',
      "COALESCE(privacy_tier, 'repo') != 'personal'",
    ]
    const args = [scope]
    if (!includeStack) {
      clauses.push("COALESCE(privacy_tier, 'repo') != 'stack'")
    }
    if (sinceHlc !== null && sinceHlc !== undefined && String(sinceHlc) !== '') {
      clauses.push('hlc IS NOT NULL AND hlc > ?')
      args.push(String(sinceHlc))
    }
    return this.db.prepare(`SELECT * FROM node WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(hlc, '') ASC, id ASC`)
      .all(...args)
      .map(row => this.parseNode(row))
  }

  listSyncableAntibodies(scope) {
    return this.listAntibodies(scope)
  }

  listSyncableTombstones(scope) {
    return this.db.prepare('SELECT * FROM tombstone WHERE scope=? ORDER BY created DESC')
      .all(scope)
      .map(row => this.parseTombstone(row))
  }

  memoryStats(scope) {
    const byKind = Object.fromEntries(this.db.prepare(
      "SELECT kind, COUNT(*) n FROM node WHERE scope=? AND state='active' GROUP BY kind").all(scope)
      .map(row => [row.kind, row.n]))
    const byState = Object.fromEntries(this.db.prepare(
      'SELECT state, COUNT(*) n FROM node WHERE scope=? GROUP BY state').all(scope)
      .map(row => [row.state, row.n]))
    const edges = this.db.prepare('SELECT COUNT(*) n FROM edge WHERE scope=?').get(scope)?.n ?? 0
    const bytes = this.db.prepare("SELECT COALESCE(SUM(LENGTH(claim)),0) b FROM node WHERE scope=? AND state='active'")
      .get(scope)?.b ?? 0
    const pinned = this.db.prepare("SELECT COUNT(*) n FROM node WHERE scope=? AND pin=1 AND state='active'")
      .get(scope)?.n ?? 0
    const hits = this.db.prepare('SELECT COUNT(*) n FROM activation WHERE scope=?').get(scope)?.n ?? 0
    return { byKind, byState, edges, bytes, pinned, activations: hits }
  }

  // -- knowledge graph -----------------------------------------------------

  /**
   * Upsert one typed edge, accumulating weight.
   *
   * Weight is the point: an edge that keeps firing gets stronger, one that never does decays
   * away. That is the only mechanism here that makes the graph learn instead of merely record.
   */
  link(scope, { src, dst, rel, delta = 0.1, cap = 5, mode = 'add', bumpEpoch = true }) {
    if (!scope || !src || !dst || src === dst) return null
    const id = hash(`${scope}\u0000${src}\u0000${dst}\u0000${rel}`)
    const existing = this.db.prepare('SELECT w FROM edge WHERE id=?').get(id)
    if (existing) {
      // Usage accumulates; similarity is a property and only ever takes its best value.
      if (mode === 'max') this.db.prepare('UPDATE edge SET w=MAX(w, MIN(?, ?)) WHERE id=?').run(cap, delta, id)
      else this.db.prepare('UPDATE edge SET w=MIN(?, w+?) WHERE id=?').run(cap, delta, id)
    }
    else {
      this.db.prepare('INSERT INTO edge(id,scope,src,dst,rel,w,created) VALUES (?,?,?,?,?,?,?)')
        .run(id, scope, src, dst, String(rel), Math.min(cap, delta), this.now())
    }
    if (bumpEpoch) this.graphEpoch++
    return id
  }

  /** Every edge touching a node, strongest first. */
  edgesOf(scope, id) {
    return this.db.prepare('SELECT * FROM edge WHERE scope=? AND (src=? OR dst=?) ORDER BY w DESC')
      .all(scope, id, id)
  }

  /** Decay every edge and drop what has faded below noise. Returns how many were removed. */
  decayEdges(scope, { factor = 0.97, floor = 0.05, rels = null } = {}) {
    const only = rels?.length ? ` AND rel IN (${rels.map(() => '?').join(',')})` : ''
    const args = rels?.length ? rels : []
    this.db.prepare(`UPDATE edge SET w=w*? WHERE scope=?${only}`).run(factor, scope, ...args)
    const removed = this.db.prepare(`DELETE FROM edge WHERE scope=? AND w < ?${only}`).run(scope, floor, ...args).changes ?? 0
    this.graphEpoch++
    return removed
  }

  /**
   * Homeostatic scaling: no node may hold more than `budget` of learned weight in total.
   *
   * A global decay keeps every ratio, so a hub that is reinforced on every recall stays a hub
   * forever. Scaling per node (Turrigiano's synaptic scaling, in its simplest form) caps what
   * any one memory can pull towards itself while leaving the ranking among its own edges alone.
   * Each edge takes the stricter factor of its two endpoints, so the result is symmetric.
   */
  scaleEdges(scope, { rels = ['coactivated', 'precedes'], budget = 3 } = {}) {
    const slots = rels.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT id, src, dst, w FROM edge WHERE scope=? AND rel IN (${slots})`).all(scope, ...rels)
    const load = new Map()
    for (const row of rows) {
      load.set(row.src, (load.get(row.src) ?? 0) + row.w)
      load.set(row.dst, (load.get(row.dst) ?? 0) + row.w)
    }
    const factor = node => Math.min(1, budget / Math.max(load.get(node) ?? 0, 1e-9))
    const update = this.db.prepare('UPDATE edge SET w=? WHERE id=?')
    let scaled = 0
    for (const row of rows) {
      const f = Math.min(factor(row.src), factor(row.dst))
      if (f < 1) { update.run(row.w * f, row.id); scaled++ }
    }
    if (scaled) this.graphEpoch++
    return scaled
  }

  /** Every edge weight in a scope, with its relation, for callers that score by connectivity. */
  edgeWeights(scope) {
    return this.db.prepare('SELECT src, dst, rel, w FROM edge WHERE scope=?').all(scope)
  }

  graphStats(scope) {
    const byRel = Object.fromEntries(this.db.prepare(
      'SELECT rel, COUNT(*) n, ROUND(AVG(w),2) avg FROM edge WHERE scope=? GROUP BY rel').all(scope)
      .map(row => [row.rel, { n: row.n, avg: row.avg }]))
    const hubs = this.db.prepare(`SELECT n.id, n.kind, n.claim, COUNT(e.id) degree, ROUND(MAX(e.w),2) peak
      FROM node n JOIN edge e ON (e.src = n.id OR e.dst = n.id)
      WHERE n.scope=? GROUP BY n.id ORDER BY degree DESC, peak DESC LIMIT 5`).all(scope)
    return { edges: this.db.prepare('SELECT COUNT(*) n FROM edge WHERE scope=?').get(scope)?.n ?? 0, byRel, hubs }
  }

  // -- span index ----------------------------------------------------------

  /**
   * Store addressable spans: deduplicate body in `span` + `span_fts` by `(scope, hash)` while
   * always upserting `(scope, session, seq) -> span_id` in `span_ref` so provenance lookups
   * never lose repeated events across sessions or sequence positions.
   */
  putSpans(scope, session, rows) {
    if (!rows?.length) return 0
    let added = 0
    const sid = String(session)
    this.tx(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO span(scope,session,seq,kind,hash,text,bytes) VALUES (?,?,?,?,?,?,?)')
      const findByHash = this.db.prepare('SELECT id FROM span WHERE scope=? AND hash=?')
      const index = this.db.prepare('INSERT INTO span_fts(rowid, text, scope, session, seq) VALUES (?,?,?,?,?)')
      const upsertRef = this.db.prepare(`INSERT INTO span_ref(scope,session,seq,kind,span_id) VALUES (?,?,?,?,?)
        ON CONFLICT(scope,session,seq) DO UPDATE SET kind=excluded.kind, span_id=excluded.span_id`)
      let refs = 0
      for (const row of rows) {
        const kind = String(row.kind ?? '')
        const result = insert.run(scope, sid, row.seq, kind, row.hash, row.text, Buffer.byteLength(row.text))
        let spanId
        if (result.changes) {
          spanId = Number(result.lastInsertRowid)
          index.run(spanId, row.indexText ?? row.text, scope, sid, row.seq)
          added++
        } else {
          spanId = findByHash.get(scope, row.hash)?.id
        }
        if (spanId !== undefined) {
          upsertRef.run(scope, sid, row.seq, kind, spanId)
          refs++
        }
      }
      if (added || refs) this.pruneSpans(scope)
    })
    return added
  }

  /**
   * Keep the span index bounded per project. Prunes oldest `span_ref.id` rows first, then GCs
   * unreferenced `span` and `span_fts` rows. Watermarks are left alone.
   */
  pruneSpans(scope, limit = MAX_SPANS_PER_SCOPE) {
    const n = this.db.prepare('SELECT COUNT(*) n FROM span_ref WHERE scope=?').get(scope)?.n ?? 0
    if (n <= limit) return 0
    const cutoff = this.db.prepare('SELECT id FROM span_ref WHERE scope=? ORDER BY id DESC LIMIT 1 OFFSET ?').get(scope, limit)?.id
    if (cutoff === undefined) return 0
    const removed = this.db.prepare('DELETE FROM span_ref WHERE scope=? AND id<=?').run(scope, cutoff).changes ?? 0
    this.db.prepare('DELETE FROM span_fts WHERE rowid IN (SELECT id FROM span WHERE scope=? AND id NOT IN (SELECT span_id FROM span_ref WHERE scope=?))').run(scope, scope)
    this.db.prepare('DELETE FROM span WHERE scope=? AND id NOT IN (SELECT span_id FROM span_ref WHERE scope=?)').run(scope, scope)
    return removed
  }

  spanWatermark(scope, session) {
    return this.db.prepare('SELECT watermark FROM span_meta WHERE scope=? AND session=?').get(scope, session)?.watermark ?? -1
  }

  setSpanWatermark(scope, session, seq) {
    this.db.prepare(`INSERT INTO span_meta(scope,session,watermark) VALUES (?,?,?)
      ON CONFLICT(scope,session) DO UPDATE SET watermark=MAX(watermark, excluded.watermark)`).run(scope, session, seq)
  }

  spanCoverage(scope) {
    const unique = this.db.prepare('SELECT COUNT(*) n FROM span WHERE scope=?').get(scope)?.n ?? 0
    const ref = this.db.prepare('SELECT MIN(seq) a, MAX(seq) b, COUNT(DISTINCT session) s FROM span_ref WHERE scope=?').get(scope)
    if (ref && ref.s > 0) return { spans: unique, from: ref.a ?? null, to: ref.b ?? null, sessions: ref.s ?? 0 }
    const row = this.db.prepare('SELECT MIN(seq) a, MAX(seq) b, COUNT(DISTINCT session) s FROM span WHERE scope=?').get(scope)
    return { spans: unique, from: row?.a ?? null, to: row?.b ?? null, sessions: row?.s ?? 0 }
  }

  /**
   * Full-text search over deduplicated spans, joining `span_ref` to prefer the current session
   * (or newest `span_ref.id`) per matched `span_id`. bm25 is lower-is-better.
   */
  searchSpans(scope, match, limit, sessionId = null, maxSeq = null) {
    const sid = sessionId === null || sessionId === undefined ? null : String(sessionId)
    const cutoff = Number.isInteger(maxSeq) ? maxSeq : null
    return this.db.prepare(`
      WITH matched AS (
        SELECT s.id AS span_id, s.seq AS s_seq, s.session AS s_session, s.kind AS s_kind, s.text, bm25(span_fts) AS score
        FROM span_fts JOIN span s ON s.id = span_fts.rowid
        WHERE span_fts MATCH ? AND span_fts.scope = ?
          AND EXISTS (
            SELECT 1 FROM span_ref r
            WHERE r.span_id = s.id AND r.scope = ?
              AND (? IS NULL OR r.session != ? OR r.seq <= ?)
          )
        ORDER BY score LIMIT ?
      ),
      ranked_refs AS (
        SELECT r.span_id, r.seq, r.session, r.kind, r.id AS ref_id,
          ROW_NUMBER() OVER (
            PARTITION BY r.span_id
            ORDER BY CASE WHEN ? IS NOT NULL AND r.session = ? THEN 0 ELSE 1 END, r.id DESC
          ) AS rn
        FROM span_ref r
        WHERE r.span_id IN (SELECT span_id FROM matched)
          AND r.scope = ? AND (? IS NULL OR r.session != ? OR r.seq <= ?)
      )
      SELECT rr.seq, rr.session, rr.kind, m.text, m.score
      FROM matched m
      JOIN ranked_refs rr ON rr.span_id = m.span_id AND rr.rn = 1
      ORDER BY m.score, rr.ref_id DESC
    `).all(match, scope, scope, sid === null ? null : cutoff, sid, cutoff, limit, sid, sid, scope, sid === null ? null : cutoff, sid, cutoff)
  }

  /** The verbatim span a node was extracted from — resolved through span_ref -> span. */
  spanAt(scope, session, seq) {
    if (!session || !Number.isInteger(seq) || seq < 0) return null
    let row = null
    try {
      row = this.db.prepare(`SELECT r.seq, r.session, s.text
        FROM span_ref r JOIN span s ON s.id = r.span_id
        WHERE r.scope=? AND r.session=? AND r.seq=?`).get(scope, String(session), seq) ?? null
    } catch {
      // Read-only v9 database without span_ref table yet.
      row = this.db.prepare('SELECT seq, session, text FROM span WHERE scope=? AND session=? AND seq=?').get(scope, String(session), seq) ?? null
    }
    return row ? { seq: row.seq, session: row.session, text: row.text } : null
  }

  /** The other direction: live nodes extracted from one span. */
  nodesAt(scope, session, seq) {
    if (!session || !Number.isInteger(seq) || seq < 0) return []
    return this.db.prepare("SELECT * FROM node WHERE scope=? AND session=? AND seq=? AND state='active' AND valid_to IS NULL")
      .all(scope, String(session), seq).map(row => this.parseNode(row))
  }

  /** Substring fallback for queries the tokenizer cannot express (paths, mixed scripts), newest-first. */
  findSpans(scope, needle, limit, { sourceFirst = false, sessionId = null, maxSeq = null } = {}) {
    const sourceOrder = sourceFirst ? "CASE kind WHEN 'tool/result' THEN 0 WHEN 'user/message' THEN 1 ELSE 2 END, " : ''
    const sid = sessionId === null || sessionId === undefined ? null : String(sessionId)
    const cutoff = Number.isInteger(maxSeq) ? maxSeq : null
    const literal = String(needle).replace(/[!%_]/g, '!$&')
    return this.db.prepare(`
      WITH ranked AS (
        SELECT r.seq, r.session, r.kind, s.text, r.id AS ref_id,
          CASE WHEN ? IS NOT NULL AND r.session = ? THEN 0 ELSE 1 END AS sess_pri,
          ROW_NUMBER() OVER (
            PARTITION BY s.id
            ORDER BY CASE WHEN ? IS NOT NULL AND r.session = ? THEN 0 ELSE 1 END, r.id DESC
          ) AS rn
        FROM span_ref r JOIN span s ON s.id = r.span_id
        WHERE r.scope = ? AND s.text LIKE ? ESCAPE '!'
          AND (? IS NULL OR r.session != ? OR r.seq <= ?)
      )
      SELECT seq, session, kind, text FROM ranked
      WHERE rn = 1
      ORDER BY ${sourceOrder}sess_pri ASC, ref_id DESC LIMIT ?
    `).all(sid, sid, sid, sid, scope, `%${literal}%`, sid === null ? null : cutoff, sid, cutoff, limit)
  }

  // -- watch ---------------------------------------------------------------

  openWatch(rev, scope, taskKey, baseline, window) {
    this.db.prepare("INSERT OR REPLACE INTO watch(rev,scope,task_key,remaining,baseline,verdict,decided,created) VALUES (?,?,?,?,?,NULL,NULL,?)")
      .run(rev, scope, taskKey, window, JSON.stringify(baseline), this.now())
  }

  openWatches(scope) {
    return this.db.prepare('SELECT * FROM watch WHERE scope=? AND verdict IS NULL ORDER BY created').all(scope)
      .map(r => ({ ...r, baseline: JSON.parse(r.baseline) }))
  }

  decideWatch(rev, verdict) {
    this.db.prepare('UPDATE watch SET verdict=?, decided=? WHERE rev=?').run(verdict, this.now(), rev)
  }

  /** Decrement remaining tasks; returns the updated row. */
  consumeWatch(rev) {
    this.db.prepare('UPDATE watch SET remaining=MAX(0,remaining-1) WHERE rev=?').run(rev)
    const row = this.db.prepare('SELECT * FROM watch WHERE rev=?').get(rev)
    return row ? { ...row, baseline: JSON.parse(row.baseline) } : null
  }

  // -- ledger --------------------------------------------------------------

  log({ rev = null, scope, action, actor, gate = null, detail = null }) {
    const key = id()
    this.db.prepare('INSERT INTO ledger VALUES (?,?,?,?,?,?,?,?)')
      .run(key, rev, scope, action, actor, gate ? JSON.stringify(redactData(gate)) : null,
        detail === null ? null : bounded(typeof detail === 'string' ? redactText(detail) : JSON.stringify(redactData(detail)), 4000), this.now())
    return key
  }

  ledger(scope, limit = 30) {
    return this.db.prepare('SELECT * FROM ledger WHERE scope=? ORDER BY rowid DESC LIMIT ?').all(scope, limit)
      .map(r => ({ ...r, gate: r.gate ? JSON.parse(r.gate) : null }))
  }

  // -- budget --------------------------------------------------------------

  /**
   * Reserve capacity across several independent dimensions at once.
   * All-or-nothing: if any dimension would exceed its limit, nothing is taken.
   * Reserved capacity is never refunded, matching the "no retry of paid work" rule.
   */
  reserve({ day: dayKey, dims, episode = null, phase = 'edit', inputBytes = 0 }) {
    return this.tx(() => {
      // All-or-nothing across dimensions: a partial reservation would let one dimension
      // starve while another over-spends.
      for (const [key, { limit, amount, lifetime = false }] of Object.entries(dims)) {
        const row = this.db.prepare('SELECT * FROM budget WHERE key=?').get(key)
        const used = row && (lifetime || row.day === dayKey) ? row.used : 0
        if (used + amount > limit) return { ok: false, key, used, limit, amount }
      }
      // Capacity is spent immediately, not held: this plugin never retries paid work, so
      // there is no window in which a reservation should be released.
      for (const [key, { amount, lifetime = false }] of Object.entries(dims)) {
        this.db.prepare(`INSERT INTO budget(key,day,used,reserved) VALUES (?,?,?,0)
          ON CONFLICT(key) DO UPDATE SET
            used=CASE WHEN ? OR budget.day=excluded.day THEN budget.used+excluded.used ELSE excluded.used END,
            reserved=0, day=excluded.day`)
          .run(key, lifetime ? '*' : dayKey, amount, lifetime ? 1 : 0)
      }
      const callId = id()
      this.db.prepare('INSERT INTO call(id,episode,phase,day,input_bytes,outcome,created) VALUES (?,?,?,?,?,?,?)')
        .run(callId, episode, phase, dayKey, inputBytes, 'reserved', this.now())
      return { ok: true, callId }
    })
  }

  /** Record the outcome of an already-reserved call. Usage may stay unknown, never zero. */
  settle(callId, outcome, usage = null) {
    this.db.prepare('UPDATE call SET outcome=?, usage=? WHERE id=?')
      .run(outcome, usage ? JSON.stringify(usage) : null, callId)
  }

  budgetState(dayKey, keys, lifetimeKeys = []) {
    const out = {}
    for (const key of keys) {
      const row = this.db.prepare('SELECT * FROM budget WHERE key=?').get(key)
      out[key] = row && (lifetimeKeys.includes(key) || row.day === dayKey) ? { used: row.used, reserved: row.reserved } : { used: 0, reserved: 0 }
    }
    return out
  }

  callStats(dayKey) {
    return this.db.prepare('SELECT phase, outcome, COUNT(*) AS n FROM call WHERE day=? GROUP BY phase, outcome').all(dayKey)
  }

  integrity() {
    return {
      integrity: this.db.prepare('PRAGMA integrity_check').get().integrity_check,
      foreignKeys: this.db.prepare('PRAGMA foreign_key_check').all().length,
      epoch: this.epoch(),
    }
  }
}

export { day, clean }
