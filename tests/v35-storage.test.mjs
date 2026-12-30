import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_VERSION, Store } from '../src/store.js'

function makeTmpDir(t, prefix = 'soul-v35-storage-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// ---------------------------------------------------------------------------
// 1. Fresh v11 Schema
// ---------------------------------------------------------------------------

test('fresh v11 schema creates all new tables, indexes, and node columns', () => {
  const store = new Store(':memory:')
  try {
    assert.equal(SCHEMA_VERSION, 12)
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)

    const tables = new Set(
      store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
    )
    for (const table of ['working_frame', 'antibody', 'gng_unit', 'gng_edge', 'mem_branch', 'mem_rev']) {
      assert.ok(tables.has(table), `missing v11 table: ${table}`)
    }

    const indexes = new Set(
      store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name)
    )
    for (const idx of ['antibody_scope', 'mem_rev_scope', 'node_lobe', 'node_status']) {
      assert.ok(indexes.has(idx), `missing v11 index: ${idx}`)
    }

    const nodeCols = new Set(store.db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
    for (const col of ['status', 'stress_reason', 'symbol_hash', 'lobe_id', 'compiled_guardrail']) {
      assert.ok(nodeCols.has(col), `missing v11 node column: ${col}`)
    }
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 2. Atomic lossless v10 -> v11 migration & readOnly handling
// ---------------------------------------------------------------------------

test('lossless v10 -> v11 migration preserves existing rows, adds columns with defaults, and supports readOnly', t => {
  const dir = makeTmpDir(t)
  const dbPath = join(dir, 'v10.sqlite')

  // Build a genuine v10 database first
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('epoch','7');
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
        VALUES ('v10-n1','proj','constraint','Use WAL mode for SQLite','["wal","sqlite"]','file:src/store.js',1000,1000,1000,1000,1000,0.9,'[kind:constraint]');
      PRAGMA user_version=10;
    `)
  } finally {
    raw.close()
  }

  // Opening a v10 DB in readOnly mode succeeds without running migrations
  const roV10 = new Store(dbPath, { readOnly: true })
  try {
    assert.equal(roV10.db.prepare('PRAGMA user_version').get().user_version, 10)
    assert.equal(roV10.nodeRow('v10-n1')?.claim, 'Use WAL mode for SQLite')
  } finally {
    roV10.close()
  }

  // Opening read-write upgrades v10 -> v12 atomically and losslessly
  const rw = new Store(dbPath)
  try {
    assert.equal(rw.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
    assert.equal(rw.epoch(), 7)

    const migrated = rw.nodeRow('v10-n1')
    assert.equal(migrated.claim, 'Use WAL mode for SQLite')
    assert.equal(migrated.q_value, 0.9)
    assert.equal(migrated.status, 'healthy')
    assert.equal(migrated.stress_reason, null)
    assert.equal(migrated.symbol_hash, null)
    assert.equal(migrated.lobe_id, null)
    assert.equal(migrated.compiled_guardrail, 0)

    // Existing FTS index still returns migrated node
    const hits = rw.searchNodeTerms('proj', 'WAL')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, 'v10-n1')
  } finally {
    rw.close()
  }

  // Opening the upgraded DB in readOnly mode succeeds without touching schema
  const roV11 = new Store(dbPath, { readOnly: true })
  try {
    assert.equal(roV11.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
    assert.equal(roV11.nodeRow('v10-n1')?.status, 'healthy')
    assert.throws(() => roV11.setNodeStatus('v10-n1', 'stressed', 'blocked'))
  } finally {
    roV11.close()
  }
})

// ---------------------------------------------------------------------------
// 3. O(1) COW Branch Overlay & Node Setters
// ---------------------------------------------------------------------------

test('O(1) COW branch ensure/fork/chain/discard isolates overlay rows and refuses root discard', () => {
  let clock = 1000
  const store = new Store(':memory:', { now: () => ++clock })
  try {
    const scope = 'repo-a'

    // ensureBranch is idempotent
    const root = store.ensureBranch(scope, '*', null, 'Universal Root')
    assert.equal(root.branch_id, '*')
    assert.equal(root.parent_branch_id, null)
    assert.equal(store.ensureBranch(scope, '*', 'ignored', 'Other').label, 'Universal Root')

    // Multi-level COW fork
    const feat = store.forkBranch(scope, 'feat/auth', '*', 'Auth work')
    const sub = store.forkBranch(scope, 'feat/auth-jwt', 'feat/auth', 'JWT sub-branch')
    assert.equal(feat.parent_branch_id, '*')
    assert.equal(sub.parent_branch_id, 'feat/auth')
    assert.throws(() => store.forkBranch(scope, 'feat/auth', '*'), /already exists/)
    assert.throws(() => store.forkBranch(scope, 'feat/orphan', 'does-not-exist'), /does not exist/)
    assert.throws(() => store.forkBranch(scope, '*', '*'), /Cannot fork root/)

    assert.deepEqual(store.listBranches(scope).map(b => b.branch_id), ['*', 'feat/auth', 'feat/auth-jwt'])
    assert.deepEqual(store.resolveBranchChain(scope, '*'), ['*'])
    assert.deepEqual(store.resolveBranchChain(scope, 'feat/auth'), ['feat/auth', '*'])
    assert.deepEqual(store.resolveBranchChain(scope, 'feat/auth-jwt'), ['feat/auth-jwt', 'feat/auth', '*'])
    assert.deepEqual(store.resolveBranchChain(scope, 'unregistered'), ['unregistered', '*'])

    // Refuse discarding '*' or any root branch (parent_branch_id === null)
    store.ensureBranch(scope, 'custom-root', null, 'Custom Root')
    assert.throws(() => store.discardBranch(scope, '*'), /root branch/)
    assert.throws(() => store.discardBranch(scope, 'custom-root'), /root branch/)
    assert.throws(() => store.discardBranch(scope, 'missing-branch'), /does not exist/)

    // Populate root + feat + sub nodes, vecs, edges, and GNG overlay
    store.recordNodes(scope, {
      nodes: [
        { id: 'n-root', kind: 'decision', claim: 'Root decision', branch: '*' },
        { id: 'n-feat', kind: 'decision', claim: 'Feat auth decision', branch: 'feat/auth' },
        { id: 'n-sub', kind: 'decision', claim: 'JWT overlay decision', branch: 'feat/auth-jwt' },
      ],
      edges: [
        { src: 'n-sub', dst: 'n-feat', rel: 'derived', w: 1 },
      ],
    })
    store.upsertNodeVec('n-sub', new Float32Array([1, 0, 0]))
    store.upsertGngUnit(scope, '*', { id: 'u1', label: 'core', vector: new Float32Array([1, 0]), error: 0.1, member_count: 5 })
    store.upsertGngUnit(scope, 'feat/auth-jwt', { id: 'u2', label: 'jwt', vector: new Float32Array([0, 1]), error: 0.2, member_count: 2 })
    store.upsertGngEdge(scope, 'feat/auth-jwt', { source_id: 'u2', target_id: 'u1', age: 1 })

    // Child resolves full ancestor chain
    assert.deepEqual(
      store.activeNodes(scope, 50, { branch: 'feat/auth-jwt' }).map(n => n.id).sort(),
      ['n-feat', 'n-root', 'n-sub']
    )
    assert.deepEqual(
      store.activeNodes(scope, 50, { branch: 'feat/auth' }).map(n => n.id).sort(),
      ['n-feat', 'n-root']
    )

    // Discard sub-branch overlay only
    const del = store.discardBranch(scope, 'feat/auth-jwt')
    assert.equal(del.deletedNodes, 1)
    assert.equal(del.deletedEdges, 1)
    assert.equal(del.deletedGngUnits, 1)
    assert.equal(del.deletedGngEdges, 1)
    assert.equal(del.deletedBranches, 1)

    // Parent and root remain untouched
    assert.equal(store.nodeRow('n-sub'), null)
    assert.equal(store.nodeRow('n-feat')?.claim, 'Feat auth decision')
    assert.equal(store.nodeRow('n-root')?.claim, 'Root decision')
    assert.deepEqual(store.getGngUnits(scope, 'feat/auth').map(u => u.id), ['u1'])
    assert.deepEqual(store.listNodeVecs(scope), [])
  } finally {
    store.close()
  }
})

test('node health/topology/symbol/guardrail setters bump graphEpoch cleanly', () => {
  const store = new Store(':memory:')
  try {
    store.recordNodes('p', {
      nodes: [{
        id: 'n1',
        kind: 'constraint',
        claim: 'Never bypass token checks',
        pin: 1,
        status: 'healthy',
        lobe_id: 'lobe-0',
      }],
    })
    assert.equal(store.nodeRow('n1').lobe_id, 'lobe-0')

    let ep = store.graphEpoch
    assert.equal(store.setNodeStatus('n1', 'stressed', 'derived from changed file'), 1)
    assert.ok(store.graphEpoch > ep)
    assert.equal(store.nodeRow('n1').status, 'stressed')
    assert.equal(store.nodeRow('n1').stress_reason, 'derived from changed file')

    ep = store.graphEpoch
    assert.equal(store.setNodeLobe('n1', 'lobe-auth'), 1)
    assert.ok(store.graphEpoch > ep)
    assert.equal(store.nodeRow('n1').lobe_id, 'lobe-auth')

    ep = store.graphEpoch
    assert.equal(store.setNodeSymbolHash('n1', 'deadbeefcafebabe'), 1)
    assert.ok(store.graphEpoch > ep)
    assert.equal(store.nodeRow('n1').symbol_hash, 'deadbeefcafebabe')

    ep = store.graphEpoch
    assert.equal(store.setNodeCompiledGuardrail('n1', true), 1)
    assert.ok(store.graphEpoch > ep)
    assert.equal(store.nodeRow('n1').compiled_guardrail, 1)

    ep = store.graphEpoch
    assert.equal(store.bumpGraphEpoch(), ep + 1)
  } finally {
    store.close()
  }
})

// ---------------------------------------------------------------------------
// 4. mem_rev delta snapshot / list / diff / rollback & VACUUM INTO snapshot
// ---------------------------------------------------------------------------

test('mem_rev record/list/diff/rollback restores both multi-rev and single-rev deltas', () => {
  let clock = 5000
  const store = new Store(':memory:', { now: () => ++clock })
  try {
    const scope = 'rev-proj'
    store.recordNodes(scope, {
      nodes: [{ id: 'a', kind: 'decision', claim: 'Initial claim A', q_value: 0.5 }],
    })

    const rev1 = store.recordMemRev(scope, {
      reason: 'baseline',
      delta: {
        nodes: [{ id: 'a', before: { claim: 'Initial claim A', q_value: 0.5 }, after: { claim: 'Initial claim A', q_value: 0.5 } }],
      },
    })

    // Apply rev2: update node 'a' claim & q_value + status
    store.db.prepare("UPDATE node SET claim='Updated claim A2', q_value=0.8, status='stressed' WHERE id='a'").run()
    const rev2 = store.recordMemRev(scope, {
      parent: rev1.id,
      reason: 'auto-dream-1',
      delta: {
        nodes: [{
          id: 'a',
          before: { claim: 'Initial claim A', q_value: 0.5, status: 'healthy' },
          after: { claim: 'Updated claim A2', q_value: 0.8, status: 'stressed' },
        }],
      },
    })

    // Apply rev3: retire 'a' and create 'b'
    store.recordNodes(scope, {
      nodes: [{ id: 'b', kind: 'fact', claim: 'New node B' }],
    })
    store.updateNodeUtility('a', { state: 'retired' })
    const rev3 = store.recordMemRev(scope, {
      parent: rev2.id,
      reason: 'auto-dream-2',
      delta: {
        nodes: [
          { id: 'a', before: { state: 'active' }, after: { state: 'retired' } },
          { id: 'b', before: null, after: { id: 'b', kind: 'fact', claim: 'New node B' } },
        ],
      },
    })

    const revs = store.listMemRevs(scope, 10)
    assert.deepEqual(revs.map(r => r.id), [rev3.id, rev2.id, rev1.id])
    assert.equal(revs[0].reason, 'auto-dream-2')

    const diff = store.diffMemRevs(rev2.id, rev3.id)
    assert.deepEqual(diff.added, ['b'])
    assert.deepEqual(diff.removed, [])
    assert.equal(diff.changed.length, 1)
    assert.equal(diff.changed[0].id, 'a')

    // Roll back to rev1 -> reverts rev3 then rev2 ('after' mode)
    const rb1 = store.rollbackMemRev(scope, rev1.id)
    assert.equal(rb1.mode, 'after')
    assert.deepEqual(rb1.revertedRevs, [rev3.id, rev2.id])
    assert.equal(store.nodeRow('a').claim, 'Initial claim A')
    assert.equal(store.nodeRow('a').q_value, 0.5)
    assert.equal(store.nodeRow('a').state, 'active')
    assert.equal(store.nodeRow('a').status, 'healthy')
    assert.equal(store.nodeRow('b'), null)

    // Roll back single newest revision ('inverse' mode)
    store.updateNodeUtility('a', { state: 'retired' })
    const rev4 = store.recordMemRev(scope, {
      parent: rev3.id,
      reason: 'retire-a',
      delta: { retired: ['a'] },
    })
    const rb2 = store.rollbackMemRev(scope, rev4.id)
    assert.equal(rb2.mode, 'inverse')
    assert.deepEqual(rb2.revertedRevs, [rev4.id])
    assert.equal(store.nodeRow('a').state, 'active')
  } finally {
    store.close()
  }
})

test('snapshotTo creates a WAL-safe VACUUM INTO copy and handles quoted paths', t => {
  const dir = makeTmpDir(t)
  const dbPath = join(dir, 'live.sqlite')
  const snapPath = join(dir, "nested O'Brien dir", 'backup snapshot.sqlite')

  const store = new Store(dbPath)
  try {
    assert.throws(() => store.snapshotTo(':memory:'), /:memory:/)
    assert.throws(() => store.snapshotTo(dbPath), /active database path/)

    store.recordNodes('snap', {
      nodes: [{ id: 's1', kind: 'constraint', claim: 'WAL snapshot persists uncommitted checkpoint' }],
    })
    store.upsertWorkingFrame('snap', 'sess-1', {
      goal: 'Verify snapshot',
      dead_ends: ['raw file copy while WAL active'],
    })

    const out = store.snapshotTo(snapPath)
    assert.equal(existsSync(out), true)
  } finally {
    store.close()
  }

  const reader = new Store(snapPath, { readOnly: true })
  try {
    assert.equal(reader.nodeRow('s1')?.claim, 'WAL snapshot persists uncommitted checkpoint')
    assert.deepEqual(reader.getWorkingFrame('snap', 'sess-1')?.dead_ends, ['raw file copy while WAL active'])
  } finally {
    reader.close()
  }
})

// ---------------------------------------------------------------------------
// 5. CRUD: working_frame, antibody, gng_unit, gng_edge, node_vec
// ---------------------------------------------------------------------------

test('working_frame, antibody, gng_unit, gng_edge, and node_vec CRUD roundtrips', () => {
  let clock = 10000
  const store = new Store(':memory:', { now: () => ++clock })
  try {
    const scope = 'crud-proj'

    // working_frame
    assert.equal(store.getWorkingFrame(scope, 's1'), null)
    const wf1 = store.upsertWorkingFrame(scope, 's1', {
      goal: 'Fix retry loop',
      dead_ends: ['disable timeout'],
      hypotheses: ['backoff jitter missing'],
      active_surface: ['src/client.js'],
    })
    assert.equal(wf1.goal, 'Fix retry loop')
    assert.deepEqual(wf1.dead_ends, ['disable timeout'])

    const wf2 = store.upsertWorkingFrame(scope, 's1', {
      goal: 'Fix retry loop v2',
      dead_ends: ['disable timeout', 'global mutex'],
      hypotheses: ['stale keep-alive socket'],
      active_surface: ['src/client.js', 'src/pool.js'],
    })
    assert.equal(wf2.goal, 'Fix retry loop v2')
    assert.equal(wf2.dead_ends.length, 2)
    assert.deepEqual(store.getWorkingFrame(scope, 's1'), wf2)

    // antibody (snake_case & camelCase + touchAntibody + ordering)
    const ab1 = store.upsertAntibody(scope, {
      id: 'ab-1',
      err_sig_hi: -123456,
      err_sig_lo: 789012,
      paths_glob: 'src/**/*.js',
      root_cause: 'Missing await on db transaction',
      fix_recipe: 'Add await before tx.commit()',
      git_sha: 'abc123',
      q_value: 1.5, // clamped to 1.0
      hits: 1,
    })
    assert.equal(ab1.q_value, 1.0)
    assert.equal(ab1.err_sig_hi, -123456)

    const ab2 = store.upsertAntibody(scope, {
      id: 'ab-2',
      errSigHi: 42,
      errSigLo: -99,
      pathsGlob: 'tests/**',
      rootCause: 'Port already in use',
      fixRecipe: 'Bind ephemeral port 0',
      qValue: 0.9,
      hits: 3,
    })
    assert.equal(ab2.root_cause, 'Port already in use')
    assert.equal(store.listAntibodies(scope)[0].id, 'ab-2')

    const touched = store.touchAntibody('ab-1', 99999)
    assert.equal(touched.hits, 2)
    assert.equal(touched.updated_at, 99999)
    assert.equal(store.touchAntibody('does-not-exist'), null)

    // gng_unit & gng_edge COW inheritance + tombstone shadowing
    store.forkBranch(scope, 'exp', '*')
    store.upsertGngUnit(scope, '*', {
      id: 'u1',
      label: 'base-lobe',
      vector: new Float32Array([0.1, 0.2, 0.3]),
      error: 0.05,
      member_count: 10,
    })
    store.upsertGngUnit(scope, '*', {
      id: 'u2',
      label: 'old-lobe',
      vector: new Float32Array([0.9, 0.8, 0.7]),
      error: 0.2,
      member_count: 3,
    })
    store.upsertGngEdge(scope, '*', { source_id: 'u2', target_id: 'u1', age: 2 })
    // Verify canonical undirected ordering
    assert.equal(store.getGngEdges(scope, '*')[0].source_id, 'u1')
    assert.equal(store.getGngEdges(scope, '*')[0].target_id, 'u2')

    // Shadow u2 with tombstone in 'exp' branch and add u3
    store.upsertGngUnit(scope, 'exp', {
      id: 'u2',
      label: 'old-lobe',
      vector: new Float32Array([0.9, 0.8, 0.7]),
      tombstone: true,
    })
    store.upsertGngUnit(scope, 'exp', {
      id: 'u3',
      label: 'exp-lobe',
      vector: new Float32Array([0.4, 0.5, 0.6]),
      member_count: 1,
    })
    store.upsertGngEdge(scope, 'exp', { source_id: 'u1', target_id: 'u2', age: 99, tombstone: true })

    assert.deepEqual(store.getGngUnits(scope, '*').map(u => u.id).sort(), ['u1', 'u2'])
    assert.deepEqual(store.getGngUnits(scope, 'exp').map(u => u.id).sort(), ['u1', 'u3'])
    assert.equal(store.getGngEdges(scope, '*').length, 1)
    assert.equal(store.getGngEdges(scope, 'exp').length, 0)
    assert.equal(store.getGngEdges(scope, 'exp', { includeTombstoned: true }).length, 1)

    // Verify Float32Array values roundtrip accurately
    const u1 = store.getGngUnits(scope, 'exp').find(u => u.id === 'u1')
    assert.ok(u1.vector instanceof Float32Array)
    assert.equal(u1.vector.length, 3)
    assert.ok(Math.abs(u1.vector[1] - 0.2) < 1e-6)

    // node_vec via upsertNodeVec & listNodeVecs
    store.recordNodes(scope, {
      nodes: [
        { id: 'v1', kind: 'fact', claim: 'Active vec node' },
        { id: 'v2', kind: 'fact', claim: 'Retired vec node' },
      ],
    })
    store.updateNodeUtility('v2', { state: 'retired' })
    store.upsertNodeVec('v1', new Float32Array([0.5, -0.25, 0.75]))
    store.upsertNodeVec('v2', [1.0, 2.0, 3.0])

    const activeVecs = store.listNodeVecs(scope)
    assert.equal(activeVecs.length, 1)
    assert.equal(activeVecs[0].node_id, 'v1')
    assert.deepEqual([...activeVecs[0].vec], [0.5, -0.25, 0.75])

    const allVecs = store.listNodeVecs(scope, { includeInactive: true })
    assert.equal(allVecs.length, 2)
  } finally {
    store.close()
  }
})
