import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_VERSION, Store } from '../src/store.js'

function makeTmpDir(t, prefix = 'soul-v40-storage-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------------------
// 1. Fresh v12 Schema
// ---------------------------------------------------------------------------

test('fresh v12 schema creates all new tables, indexes, and node columns', () => {
  const store = new Store(':memory:')
  try {
    assert.equal(SCHEMA_VERSION, 12)
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 12)

    const tables = new Set(
      store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
    )
    for (const table of ['mesi_read_set', 'mesi_event', 'mem_tx', 'hyperedge', 'hyperedge_cond', 'agent_profile']) {
      assert.ok(tables.has(table), `missing v12 table: ${table}`)
    }

    const indexes = new Set(
      store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name)
    )
    for (const idx of [
      'mesi_read_set_node',
      'mesi_event_target',
      'mem_tx_scope',
      'hyperedge_scope',
      'hyperedge_cond_lookup',
      'node_tx',
      'node_hlc',
    ]) {
      assert.ok(indexes.has(idx), `missing v12 index: ${idx}`)
    }

    const nodeCols = new Set(store.db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
    for (const col of [
      'version',
      'agent_id',
      'belief_alpha',
      'belief_beta',
      'witness_agents',
      'env_verified',
      'privacy_tier',
      'hlc',
      'tx_id',
    ]) {
      assert.ok(nodeCols.has(col), `missing v12 node column: ${col}`)
    }

    // Default v12 column values and parsed witness_agents array
    store.recordNodes('p', { nodes: [{ id: 'def1', kind: 'decision', claim: 'Default v12 node' }] })
    const n = store.nodeRow('def1')
    assert.equal(n.version, 1)
    assert.equal(n.agent_id, 'dsh')
    assert.equal(n.belief_alpha, 2.0)
    assert.equal(n.belief_beta, 1.0)
    assert.deepEqual(n.witness_agents, [])
    assert.equal(n.env_verified, 0)
    assert.equal(n.privacy_tier, 'repo')
    assert.equal(n.hlc, null)
    assert.equal(n.tx_id, null)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 2. Atomic lossless v11 -> v12, v10 -> v12, and v9 -> v12 migrations
// ---------------------------------------------------------------------------

test('lossless v11 -> v12 migration preserves existing rows and supports readOnly', t => {
  const dir = makeTmpDir(t)
  const dbPath = join(dir, 'v11.sqlite')

  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('epoch','11');
      CREATE TABLE blob(hash TEXT PRIMARY KEY, body TEXT NOT NULL, bytes INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE rev(id TEXT PRIMARY KEY, scope TEXT NOT NULL, parent TEXT, tree TEXT NOT NULL, state TEXT NOT NULL, taxes INTEGER NOT NULL, created INTEGER NOT NULL, reason TEXT);
      CREATE TABLE episode(id TEXT PRIMARY KEY, scope TEXT NOT NULL, task_key TEXT NOT NULL, trigger TEXT NOT NULL, from_rev TEXT NOT NULL, to_rev TEXT, divergence TEXT, target TEXT, lesson TEXT, cost TEXT, state TEXT NOT NULL, reason TEXT, created INTEGER NOT NULL, finished INTEGER);
      CREATE TABLE evidence(id TEXT PRIMARY KEY, episode TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE lesson(id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, terms TEXT NOT NULL, task_key TEXT NOT NULL, task TEXT, summary TEXT NOT NULL, detail TEXT, success TEXT, divergence TEXT, trajectory TEXT, support INTEGER NOT NULL DEFAULT 1, contradictions INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'observed', episode TEXT, rev TEXT, last_reason TEXT, last_attempt INTEGER, created INTEGER NOT NULL, seen INTEGER NOT NULL);
      CREATE TABLE lesson_task_evidence(lesson TEXT NOT NULL, session_key TEXT NOT NULL, task_key TEXT NOT NULL, rework INTEGER NOT NULL, PRIMARY KEY(lesson,session_key,task_key));
      CREATE TABLE watch(rev TEXT PRIMARY KEY, scope TEXT NOT NULL, task_key TEXT NOT NULL, remaining INTEGER NOT NULL, baseline TEXT NOT NULL, verdict TEXT, decided INTEGER, created INTEGER NOT NULL);
      CREATE TABLE ledger(id TEXT PRIMARY KEY, rev TEXT, scope TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, gate TEXT, detail TEXT, created INTEGER NOT NULL);
      CREATE TABLE budget(key TEXT PRIMARY KEY, day TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE call(id TEXT PRIMARY KEY, episode TEXT, phase TEXT NOT NULL, day TEXT NOT NULL, input_bytes INTEGER NOT NULL, outcome TEXT NOT NULL, usage TEXT, created INTEGER NOT NULL);
      CREATE TABLE node(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, claim TEXT NOT NULL, terms TEXT NOT NULL,
        anchor TEXT, hash TEXT, source TEXT, seq INTEGER NOT NULL DEFAULT 0, pin INTEGER NOT NULL DEFAULT 0,
        valid_from INTEGER NOT NULL, valid_to INTEGER, recorded_at INTEGER NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0, support INTEGER NOT NULL DEFAULT 1, hits INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'active', created INTEGER NOT NULL, seen INTEGER NOT NULL,
        session TEXT, salience REAL NOT NULL DEFAULT 0, turn INTEGER,
        superseded_by TEXT, branch TEXT NOT NULL DEFAULT '*', paths_glob TEXT, git_sha TEXT,
        event_time INTEGER, stale_check INTEGER NOT NULL DEFAULT 0,
        q_value REAL NOT NULL DEFAULT 0.5, helpful INTEGER NOT NULL DEFAULT 0, harmful INTEGER NOT NULL DEFAULT 0,
        last_helpful_at INTEGER, context_text TEXT NOT NULL DEFAULT '',
        status TEXT DEFAULT 'healthy', stress_reason TEXT, symbol_hash TEXT, lobe_id TEXT, compiled_guardrail INTEGER DEFAULT 0
      );
      CREATE TABLE edge(id TEXT PRIMARY KEY, scope TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL, w REAL NOT NULL DEFAULT 1.0, created INTEGER NOT NULL);
      CREATE TABLE span(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL, text TEXT NOT NULL, bytes INTEGER NOT NULL);
      CREATE UNIQUE INDEX span_hash ON span(scope, hash);
      CREATE TABLE span_meta(scope TEXT NOT NULL, session TEXT NOT NULL, watermark INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(scope, session));
      CREATE TABLE span_ref(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', span_id INTEGER NOT NULL REFERENCES span(id) ON DELETE CASCADE, UNIQUE(scope, session, seq));
      CREATE VIRTUAL TABLE span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED);
      CREATE TABLE activation(id TEXT PRIMARY KEY, scope TEXT NOT NULL, node TEXT NOT NULL, query TEXT, at INTEGER NOT NULL, source TEXT, turn INTEGER);
      CREATE TABLE mention(scope TEXT NOT NULL, node TEXT NOT NULL, entity TEXT NOT NULL, PRIMARY KEY(scope, node, entity));
      CREATE TABLE tombstone(id TEXT PRIMARY KEY, scope TEXT NOT NULL, claim_hash TEXT NOT NULL, terms TEXT NOT NULL, entities TEXT NOT NULL, reason TEXT, created INTEGER NOT NULL);
      CREATE TABLE node_vec(node_id TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL);
      CREATE TABLE working_frame(scope TEXT NOT NULL, session TEXT NOT NULL, goal TEXT, dead_ends TEXT NOT NULL DEFAULT '[]', hypotheses TEXT NOT NULL DEFAULT '[]', active_surface TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL, PRIMARY KEY(scope, session));
      CREATE TABLE antibody(id TEXT PRIMARY KEY, scope TEXT NOT NULL, err_sig_hi INTEGER NOT NULL, err_sig_lo INTEGER NOT NULL, paths_glob TEXT, root_cause TEXT NOT NULL, fix_recipe TEXT NOT NULL, git_sha TEXT, q_value REAL NOT NULL DEFAULT 0.85, hits INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      CREATE TABLE gng_unit(scope TEXT NOT NULL, branch_id TEXT NOT NULL DEFAULT '*', id TEXT NOT NULL, label TEXT NOT NULL, vector BLOB NOT NULL, error REAL NOT NULL DEFAULT 0, member_count INTEGER NOT NULL DEFAULT 0, tombstone INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, branch_id, id));
      CREATE TABLE gng_edge(scope TEXT NOT NULL, branch_id TEXT NOT NULL DEFAULT '*', source_id TEXT NOT NULL, target_id TEXT NOT NULL, age INTEGER NOT NULL DEFAULT 0, tombstone INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY(scope, branch_id, source_id, target_id));
      CREATE TABLE mem_branch(scope TEXT NOT NULL, branch_id TEXT NOT NULL, parent_branch_id TEXT, created_at INTEGER NOT NULL, label TEXT, PRIMARY KEY(scope, branch_id));
      CREATE TABLE mem_rev(id TEXT PRIMARY KEY, scope TEXT NOT NULL, parent TEXT, delta_blob TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL);
      CREATE VIRTUAL TABLE node_fts USING fts5(claim, context_text, terms, content='node', content_rowid='rowid');
      CREATE TRIGGER node_fts_ai AFTER INSERT ON node BEGIN
        INSERT INTO node_fts(rowid, claim, context_text, terms) VALUES (new.rowid, new.claim, new.context_text, new.terms);
      END;
      INSERT INTO node(id,scope,kind,claim,terms,anchor,valid_from,recorded_at,created,seen,event_time,q_value,context_text,status,lobe_id)
        VALUES ('v11-n1','proj','constraint','Keep runtime deps at zero','["runtime","deps","zero"]','file:package.json',2000,2000,2000,2000,2000,0.92,'[kind:constraint]','healthy','lobe-core');
      INSERT INTO antibody(id,scope,err_sig_hi,err_sig_lo,root_cause,fix_recipe,q_value,hits,updated_at)
        VALUES ('ab-old','proj',10,20,'ENOENT','Create dir first',0.88,3,2000);
      PRAGMA user_version=11;
    `)
  } finally {
    raw.close()
  }

  // readOnly opens v11 without migrating
  const roV11 = new Store(dbPath, { readOnly: true })
  try {
    assert.equal(roV11.db.prepare('PRAGMA user_version').get().user_version, 11)
    assert.equal(roV11.nodeRow('v11-n1')?.claim, 'Keep runtime deps at zero')
  } finally {
    roV11.close()
  }

  // read-write upgrades v11 -> v12 losslessly
  const rw = new Store(dbPath)
  try {
    assert.equal(rw.db.prepare('PRAGMA user_version').get().user_version, 12)
    assert.equal(rw.epoch(), 11)
    const migrated = rw.nodeRow('v11-n1')
    assert.equal(migrated.claim, 'Keep runtime deps at zero')
    assert.equal(migrated.q_value, 0.92)
    assert.equal(migrated.lobe_id, 'lobe-core')
    assert.equal(migrated.version, 1)
    assert.equal(migrated.agent_id, 'dsh')
    assert.equal(migrated.belief_alpha, 2.0)
    assert.equal(migrated.belief_beta, 1.0)
    assert.deepEqual(migrated.witness_agents, [])
    assert.equal(migrated.env_verified, 0)
    assert.equal(migrated.privacy_tier, 'repo')
    assert.equal(migrated.hlc, null)
    assert.equal(migrated.tx_id, null)
    assert.equal(rw.listAntibodies('proj').length, 1)
    assert.equal(rw.searchNodeTerms('proj', 'runtime')[0].id, 'v11-n1')
    assert.deepEqual(rw.listSyncableNodes('proj').map(n => n.id), ['v11-n1'])
  } finally {
    rw.close()
  }

  // readOnly opens v12 safely
  const roV12 = new Store(dbPath, { readOnly: true })
  try {
    assert.equal(roV12.db.prepare('PRAGMA user_version').get().user_version, 12)
    assert.equal(roV12.nodeRow('v11-n1')?.privacy_tier, 'repo')
  } finally {
    roV12.close()
  }

  // Rejects higher future schema version (v13)
  const bump = new DatabaseSync(dbPath)
  try { bump.exec('PRAGMA user_version=13') } finally { bump.close() }
  assert.throws(() => new Store(dbPath, { readOnly: true }), /13/)
})

test('lossless v10 -> v12 migration upgrades across both v11 and v12 atomically', t => {
  const dir = makeTmpDir(t)
  const dbPath = join(dir, 'v10-to-v12.sqlite')

  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('epoch','5');
      CREATE TABLE blob(hash TEXT PRIMARY KEY, body TEXT NOT NULL, bytes INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE rev(id TEXT PRIMARY KEY, scope TEXT NOT NULL, parent TEXT, tree TEXT NOT NULL, state TEXT NOT NULL, taxes INTEGER NOT NULL, created INTEGER NOT NULL, reason TEXT);
      CREATE TABLE episode(id TEXT PRIMARY KEY, scope TEXT NOT NULL, task_key TEXT NOT NULL, trigger TEXT NOT NULL, from_rev TEXT NOT NULL, to_rev TEXT, divergence TEXT, target TEXT, lesson TEXT, cost TEXT, state TEXT NOT NULL, reason TEXT, created INTEGER NOT NULL, finished INTEGER);
      CREATE TABLE evidence(id TEXT PRIMARY KEY, episode TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE lesson(id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, terms TEXT NOT NULL, task_key TEXT NOT NULL, task TEXT, summary TEXT NOT NULL, detail TEXT, success TEXT, divergence TEXT, trajectory TEXT, support INTEGER NOT NULL DEFAULT 1, contradictions INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'observed', episode TEXT, rev TEXT, last_reason TEXT, last_attempt INTEGER, created INTEGER NOT NULL, seen INTEGER NOT NULL);
      CREATE TABLE lesson_task_evidence(lesson TEXT NOT NULL, session_key TEXT NOT NULL, task_key TEXT NOT NULL, rework INTEGER NOT NULL, PRIMARY KEY(lesson,session_key,task_key));
      CREATE TABLE watch(rev TEXT PRIMARY KEY, scope TEXT NOT NULL, task_key TEXT NOT NULL, remaining INTEGER NOT NULL, baseline TEXT NOT NULL, verdict TEXT, decided INTEGER, created INTEGER NOT NULL);
      CREATE TABLE ledger(id TEXT PRIMARY KEY, rev TEXT, scope TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, gate TEXT, detail TEXT, created INTEGER NOT NULL);
      CREATE TABLE budget(key TEXT PRIMARY KEY, day TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE call(id TEXT PRIMARY KEY, episode TEXT, phase TEXT NOT NULL, day TEXT NOT NULL, input_bytes INTEGER NOT NULL, outcome TEXT NOT NULL, usage TEXT, created INTEGER NOT NULL);
      CREATE TABLE node(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, claim TEXT NOT NULL, terms TEXT NOT NULL,
        anchor TEXT, hash TEXT, source TEXT, seq INTEGER NOT NULL DEFAULT 0, pin INTEGER NOT NULL DEFAULT 0,
        valid_from INTEGER NOT NULL, valid_to INTEGER, recorded_at INTEGER NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0, support INTEGER NOT NULL DEFAULT 1, hits INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'active', created INTEGER NOT NULL, seen INTEGER NOT NULL,
        session TEXT, salience REAL NOT NULL DEFAULT 0, turn INTEGER,
        superseded_by TEXT, branch TEXT NOT NULL DEFAULT '*', paths_glob TEXT, git_sha TEXT,
        event_time INTEGER, stale_check INTEGER NOT NULL DEFAULT 0,
        q_value REAL NOT NULL DEFAULT 0.5, helpful INTEGER NOT NULL DEFAULT 0, harmful INTEGER NOT NULL DEFAULT 0,
        last_helpful_at INTEGER, context_text TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE edge(id TEXT PRIMARY KEY, scope TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL, w REAL NOT NULL DEFAULT 1.0, created INTEGER NOT NULL);
      CREATE TABLE span(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL, text TEXT NOT NULL, bytes INTEGER NOT NULL);
      CREATE UNIQUE INDEX span_hash ON span(scope, hash);
      CREATE TABLE span_meta(scope TEXT NOT NULL, session TEXT NOT NULL, watermark INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(scope, session));
      CREATE TABLE span_ref(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', span_id INTEGER NOT NULL REFERENCES span(id) ON DELETE CASCADE, UNIQUE(scope, session, seq));
      CREATE VIRTUAL TABLE span_fts USING fts5(text, scope UNINDEXED, session UNINDEXED, seq UNINDEXED);
      CREATE TABLE activation(id TEXT PRIMARY KEY, scope TEXT NOT NULL, node TEXT NOT NULL, query TEXT, at INTEGER NOT NULL, source TEXT, turn INTEGER);
      CREATE TABLE mention(scope TEXT NOT NULL, node TEXT NOT NULL, entity TEXT NOT NULL, PRIMARY KEY(scope, node, entity));
      CREATE TABLE tombstone(id TEXT PRIMARY KEY, scope TEXT NOT NULL, claim_hash TEXT NOT NULL, terms TEXT NOT NULL, entities TEXT NOT NULL, reason TEXT, created INTEGER NOT NULL);
      CREATE TABLE node_vec(node_id TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL);
      CREATE VIRTUAL TABLE node_fts USING fts5(claim, context_text, terms, content='node', content_rowid='rowid');
      CREATE TRIGGER node_fts_ai AFTER INSERT ON node BEGIN
        INSERT INTO node_fts(rowid, claim, context_text, terms) VALUES (new.rowid, new.claim, new.context_text, new.terms);
      END;
      INSERT INTO node(id,scope,kind,claim,terms,anchor,valid_from,recorded_at,created,seen,event_time,q_value,context_text)
        VALUES ('v10-n1','proj','decision','Migrate cleanly from v10','["migrate","cleanly","v10"]','file:src/store.js',1000,1000,1000,1000,1000,0.8,'[kind:decision]');
      PRAGMA user_version=10;
    `)
  } finally {
    raw.close()
  }

  const store = new Store(dbPath)
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 12)
    assert.equal(store.epoch(), 5)
    const n = store.nodeRow('v10-n1')
    assert.equal(n.status, 'healthy')
    assert.equal(n.compiled_guardrail, 0)
    assert.equal(n.version, 1)
    assert.equal(n.agent_id, 'dsh')
    assert.equal(n.belief_alpha, 2.0)
    assert.equal(n.belief_beta, 1.0)
    assert.deepEqual(n.witness_agents, [])
    assert.equal(n.env_verified, 0)
    assert.equal(n.privacy_tier, 'repo')
    assert.equal(store.searchNodeTerms('proj', 'Migrate')[0].id, 'v10-n1')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 3. recordNodes optional v12 fields & non-clobbering upsert
// ---------------------------------------------------------------------------

test('recordNodes persists v12 fields without clobbering existing values with defaults/nulls', () => {
  const store = new Store(':memory:')
  try {
    store.recordNodes('p', {
      nodes: [{
        id: 'n-rich',
        kind: 'constraint',
        claim: 'Use strict HLC ordering for sync',
        version: 3,
        agent_id: 'claude-code',
        belief_alpha: 6.5,
        belief_beta: 1.5,
        witness_agents: ['claude-code', 'dsh', 'claude-code'],
        env_verified: 1,
        privacy_tier: 'stack',
        hlc: '000000000001000-000001-cc',
        tx_id: 'tx-keep',
      }],
    })
    const first = store.nodeRow('n-rich')
    assert.equal(first.version, 3)
    assert.equal(first.agent_id, 'claude-code')
    assert.equal(first.belief_alpha, 6.5)
    assert.equal(first.belief_beta, 1.5)
    assert.deepEqual(first.witness_agents, ['claude-code', 'dsh'])
    assert.equal(first.env_verified, 1)
    assert.equal(first.privacy_tier, 'stack')
    assert.equal(first.hlc, '000000000001000-000001-cc')
    assert.equal(first.tx_id, 'tx-keep')

    // Re-record without optional v12 fields -> must not clobber existing values!
    store.recordNodes('p', {
      nodes: [{ id: 'n-rich', kind: 'constraint', claim: 'Use strict HLC ordering for sync' }],
    })
    const second = store.nodeRow('n-rich')
    assert.equal(second.support, 2)
    assert.equal(second.version, 3)
    assert.equal(second.agent_id, 'claude-code')
    assert.equal(second.belief_alpha, 6.5)
    assert.equal(second.belief_beta, 1.5)
    assert.deepEqual(second.witness_agents, ['claude-code', 'dsh'])
    assert.equal(second.env_verified, 1)
    assert.equal(second.privacy_tier, 'stack')
    assert.equal(second.hlc, '000000000001000-000001-cc')
    assert.equal(second.tx_id, 'tx-keep')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 4. Shadow tx_id isolation in activeNodes / searchNodeTerms / searchNodes
// ---------------------------------------------------------------------------

test('activeNodes and searchNodeTerms isolate uncommitted tx_id shadow nodes', () => {
  const store = new Store(':memory:')
  try {
    store.recordNodes('p', {
      nodes: [
        { id: 'c1', kind: 'decision', claim: 'Committed token rotation policy' },
        { id: 's1', kind: 'decision', claim: 'Speculative token rotation alpha', tx_id: 'tx-1', branch: 'tx:tx-1' },
        { id: 's2', kind: 'decision', claim: 'Speculative token rotation beta', tx_id: 'tx-2', branch: 'tx:tx-2' },
      ],
    })

    // Default queries exclude all shadow nodes
    assert.deepEqual(store.activeNodes('p').map(n => n.id), ['c1'])
    assert.deepEqual(store.searchNodeTerms('p', 'token rotation').map(n => n.id), ['c1'])
    assert.deepEqual(store.searchNodes('p', ['token', 'rotation']).map(n => n.id), ['c1'])

    // txId filter reveals committed + matching tx only
    assert.deepEqual(store.activeNodes('p', 50, { txId: 'tx-1' }).map(n => n.id).sort(), ['c1', 's1'])
    assert.deepEqual(store.searchNodeTerms('p', 'token rotation', 12, { txId: 'tx-1' }).map(n => n.id).sort(), ['c1', 's1'])
    assert.deepEqual(store.searchNodeTerms('p', 'token rotation', 12, { txId: 'tx-2' }).map(n => n.id).sort(), ['c1', 's2'])

    // includeTx: true reveals everything
    assert.deepEqual(store.activeNodes('p', 50, { includeTx: true }).map(n => n.id).sort(), ['c1', 's1', 's2'])
    assert.deepEqual(store.searchNodeTerms('p', 'token rotation', 12, { includeTx: true }).map(n => n.id).sort(), ['c1', 's1', 's2'])
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 5. MESI Coherence Bus CRUD
// ---------------------------------------------------------------------------

test('MESI read_set, enqueue, atomic drain, and bumpNodeVersion work cleanly', () => {
  let clock = 1000
  const store = new Store(':memory:', { now: () => ++clock })
  try {
    store.recordNodes('p', { nodes: [{ id: 'rule-1', kind: 'constraint', claim: 'Use ESM only' }] })

    // recordMesiRead upsert & listMesiReaders
    const r1 = store.recordMesiRead('p', 'sess-a', 'claude-code', 'rule-1', 1, 100)
    assert.equal(r1.version, 1)
    store.recordMesiRead('p', 'sess-a', 'claude-code', 'rule-1', 2, 200)
    store.recordMesiRead('p', 'sess-b', 'dsh', 'rule-1', 1, 150)

    const allReaders = store.listMesiReaders('p', 'rule-1')
    assert.equal(allReaders.length, 2)
    assert.equal(allReaders[0].session_id, 'sess-a')
    assert.equal(allReaders[0].version, 2)

    const otherReaders = store.listMesiReaders('p', 'rule-1', { excludeSession: 'sess-a' })
    assert.deepEqual(otherReaders.map(r => r.session_id), ['sess-b'])

    // bumpNodeVersion increments version & bumps graphEpoch
    const ep0 = store.graphEpoch
    assert.equal(store.bumpNodeVersion('rule-1'), 2)
    assert.equal(store.bumpNodeVersion('rule-1'), 3)
    assert.equal(store.nodeRow('rule-1').version, 3)
    assert.ok(store.graphEpoch >= ep0 + 2)
    assert.equal(store.bumpNodeVersion('missing-node'), null)

    // enqueueMesiEvent + atomic drainMesiEvents honoring limit
    for (let i = 1; i <= 5; i++) {
      const ev = store.enqueueMesiEvent('p', {
        targetSession: 'sess-b',
        sourceAgent: 'claude-code',
        nodeId: `rule-${i}`,
        newVersion: i + 1,
        reason: `reason-${i}`,
        hlc: `00000000000100${i}-000000-cc`,
      })
      assert.equal(ev.delivered, 0)
    }

    const batch1 = store.drainMesiEvents('p', 'sess-b', { limit: 3 })
    assert.deepEqual(batch1.map(e => e.node_id), ['rule-1', 'rule-2', 'rule-3'])
    assert.ok(batch1.every(e => e.delivered === 1))

    const batch2 = store.drainMesiEvents('p', 'sess-b', { limit: 4 })
    assert.deepEqual(batch2.map(e => e.node_id), ['rule-4', 'rule-5'])

    // Idempotent empty third drain
    assert.deepEqual(store.drainMesiEvents('p', 'sess-b'), [])
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 6. MemTX Lifecycle (create / stage / promote / delete / close)
// ---------------------------------------------------------------------------

test('MemTX lifecycle promotes committed shadow nodes and cleans up aborted shadows cleanly', () => {
  let clock = 5000
  const store = new Store(':memory:', { now: () => ++clock })
  try {
    // Open tx-promote
    const tx1 = store.createMemTx('p', {
      txId: 'tx-1',
      branchId: 'tx:tx-1',
      parentBranchId: '*',
      agentId: 'codex',
      sessionId: 's1',
      summary: 'Test speculative refactor',
    })
    assert.equal(tx1.state, 'open')
    assert.equal(tx1.closed_at, null)
    assert.equal(store.getMemTx('tx-1').agent_id, 'codex')

    store.recordNodes('p', {
      nodes: [{ id: 'p-node', kind: 'decision', claim: 'Verified promoted decision', branch: 'tx:tx-1', tx_id: 'tx-1' }],
    })
    assert.deepEqual(store.listTxNodes('p', 'tx-1').map(n => n.id), ['p-node'])
    assert.equal(store.activeNodes('p').length, 0)

    const epBeforePromote = store.graphEpoch
    assert.equal(store.promoteTxNodes('p', 'tx-1', '*'), 1)
    assert.ok(store.graphEpoch > epBeforePromote)
    assert.equal(store.listTxNodes('p', 'tx-1').length, 0)
    const promoted = store.nodeRow('p-node')
    assert.equal(promoted.tx_id, null)
    assert.equal(promoted.branch, '*')
    assert.deepEqual(store.activeNodes('p').map(n => n.id), ['p-node'])

    const closed1 = store.closeMemTx('tx-1', 'committed', { summary: 'tests green' })
    assert.equal(closed1.state, 'committed')
    assert.equal(closed1.summary, 'tests green')
    assert.ok(closed1.closed_at > 0)

    // Open tx-abort with node + edge + mention + node_vec
    store.createMemTx('p', { txId: 'tx-2', branchId: 'tx:tx-2', agentId: 'dsh' })
    store.recordNodes('p', {
      nodes: [{ id: 'bad-node', kind: 'fact', claim: 'Hallucinated API retryConfig', branch: 'tx:tx-2', tx_id: 'tx-2' }],
      edges: [{ src: 'bad-node', dst: 'p-node', rel: 'derived', w: 1 }],
    })
    store.putNodeVec('bad-node', new Float32Array([1, 2, 3]))
    assert.equal(store.listMemTx('p', { state: 'open' }).length, 1)
    assert.equal(store.listMemTx('p').length, 2)

    const epBeforeDel = store.graphEpoch
    assert.equal(store.deleteTxShadow('p', 'tx-2'), 1)
    assert.ok(store.graphEpoch > epBeforeDel)
    assert.equal(store.nodeRow('bad-node'), null)
    assert.equal(store.edgesForScope('p').length, 0)
    assert.equal(store.mentionsForScope('p').some(m => m.node === 'bad-node'), false)
    assert.equal(store.listNodeVecs('p').length, 0)
    // Committed node untouched
    assert.equal(store.nodeRow('p-node')?.claim, 'Verified promoted decision')

    const closed2 = store.closeMemTx('tx-2', 'rolled_back')
    assert.equal(closed2.state, 'rolled_back')
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 7. Consensus belief & agent_profile CRUD
// ---------------------------------------------------------------------------

test('updateNodeBelief and agent_profile CRUD roundtrip cleanly', () => {
  const store = new Store(':memory:')
  try {
    store.recordNodes('p', { nodes: [{ id: 'b1', kind: 'fact', claim: 'Node sqlite supports WAL' }] })
    const ep0 = store.graphEpoch
    const updated = store.updateNodeBelief('b1', {
      belief_alpha: 7.5,
      belief_beta: 1.25,
      witness_agents: ['dsh', 'claude-code', 'dsh'],
      env_verified: true,
      q_value: 2.0, // clamped to 1.0
      hlc: '000000000009999-000002-dsh',
    })
    assert.ok(store.graphEpoch > ep0)
    assert.equal(updated.belief_alpha, 7.5)
    assert.equal(updated.belief_beta, 1.25)
    assert.deepEqual(updated.witness_agents, ['dsh', 'claude-code'])
    assert.equal(updated.env_verified, 1)
    assert.equal(updated.q_value, 1.0)
    assert.equal(updated.hlc, '000000000009999-000002-dsh')

    assert.equal(store.getAgentProfile('p', 'claude-code', 'sqlite'), null)
    const p1 = store.upsertAgentProfile('p', { agentId: 'claude-code', domain: 'sqlite', alpha: 5, beta: 1, updatedAt: 100 })
    assert.equal(p1.alpha, 5)
    assert.equal(p1.beta, 1)
    const p2 = store.upsertAgentProfile('p', { agentId: 'claude-code', domain: 'sqlite', alpha: 8, beta: 2, updatedAt: 200 })
    assert.equal(p2.alpha, 8)
    assert.equal(p2.updated_at, 200)
    store.upsertAgentProfile('p', { agentId: 'dsh', domain: 'general', alpha: 3, beta: 1, updatedAt: 150 })
    const profiles = store.listAgentProfiles('p')
    assert.equal(profiles.length, 2)
    assert.deepEqual(profiles.map(x => `${x.agent_id}:${x.domain}`), ['claude-code:sqlite', 'dsh:general'])
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 8. Hypergraph upsert / list / touch / delete (ON DELETE CASCADE)
// ---------------------------------------------------------------------------

test('hyperedge upsert, list with conditions, touch, and cascade delete work properly', () => {
  const store = new Store(':memory:')
  try {
    const h1 = store.upsertHyperedge('p', {
      id: 'he-1',
      targetNodeId: 'n-target',
      action: 'inject_warning',
      conditions: [
        { kind: 'path', key: 'src/store.js', weight: 0.9 },
        { kind: 'error', key: 'SQLITE_BUSY', weight: 1.0 },
      ],
      threshold: 0.7,
      qValue: 1.4, // clamped to 1.0
      hits: 2,
      agentId: 'claude-code',
      privacyTier: 'repo',
      hlc: '000000000001000-000001-cc',
      updatedAt: 1000,
    })
    assert.equal(h1.q_value, 1.0)
    assert.equal(h1.conditions.length, 2)
    assert.equal(h1.target_node_id, 'n-target')

    // Update replaces conditions atomically
    const h1u = store.upsertHyperedge('p', {
      id: 'he-1',
      action: 'inject_warning_v2',
      conditions: [{ kind: 'tool', key: 'run_command', weight: 0.8 }],
      updatedAt: 1100,
    })
    assert.equal(h1u.action, 'inject_warning_v2')
    assert.deepEqual(h1u.conditions, [{ kind: 'tool', key: 'run_command', weight: 0.8 }])

    const touched = store.touchHyperedge('he-1', { now: 2000, deltaHits: 3 })
    assert.equal(touched.hits, 3)
    assert.equal(touched.updated_at, 2000)
    assert.equal(store.touchHyperedge('missing-he'), null)

    const listed = store.listHyperedges('p')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].conditions.length, 1)

    // Delete cascades into hyperedge_cond
    assert.equal(store.deleteHyperedge('he-1'), 1)
    assert.equal(store.deleteHyperedge('he-1'), 0)
    assert.equal(store.listHyperedges('p').length, 0)
    const remainingConds = store.db.prepare('SELECT COUNT(*) n FROM hyperedge_cond WHERE edge_id=?').get('he-1').n
    assert.equal(remainingConds, 0)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 9. CRDT syncable queries (exclude personal & shadow tx_id)
// ---------------------------------------------------------------------------

test('CRDT sync queries strictly exclude personal nodes and uncommitted tx_id shadows', () => {
  const store = new Store(':memory:')
  try {
    store.recordNodes('p', {
      nodes: [
        { id: 'repo-1', kind: 'decision', claim: 'Repo rule v1', privacy_tier: 'repo', hlc: '000000000000100-000001-a' },
        { id: 'repo-2', kind: 'decision', claim: 'Repo rule v2', privacy_tier: 'repo', hlc: '000000000000200-000001-a' },
        { id: 'stack-1', kind: 'fact', claim: 'Stack convention', privacy_tier: 'stack', hlc: '000000000000250-000001-a' },
        { id: 'priv-1', kind: 'preference', claim: 'Personal secret pref', privacy_tier: 'personal', hlc: '000000000000300-000001-a' },
        { id: 'shadow-1', kind: 'decision', claim: 'Uncommitted shadow', privacy_tier: 'repo', tx_id: 'tx-open', hlc: '000000000000400-000001-a' },
      ],
    })
    store.upsertAntibody('p', {
      id: 'ab-sync',
      err_sig_hi: 1,
      err_sig_lo: 2,
      root_cause: 'Missing env',
      fix_recipe: 'Set NODE_ENV',
    })
    store.putTombstone('p', { claim: 'Deprecated webpack rule', reason: 'user_forget' })

    const allSyncable = store.listSyncableNodes('p')
    assert.deepEqual(allSyncable.map(n => n.id), ['repo-1', 'repo-2', 'stack-1'])

    const repoOnly = store.listSyncableNodes('p', { includeStack: false })
    assert.deepEqual(repoOnly.map(n => n.id), ['repo-1', 'repo-2'])

    const since = store.listSyncableNodes('p', { sinceHlc: '000000000000150-000000-0' })
    assert.deepEqual(since.map(n => n.id), ['repo-2', 'stack-1'])

    assert.equal(store.listSyncableAntibodies('p').length, 1)
    assert.equal(store.listSyncableTombstones('p').length, 1)
  } finally {
    store.close()
  }
})
