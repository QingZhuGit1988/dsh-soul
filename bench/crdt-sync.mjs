/**
 * Benchmark: Merkle-CRDT Export / Merge (`bench/crdt-sync.mjs`)
 *
 * Measures on 1,000 nodes + 50 antibodies + 25 tombstones:
 *   1. exportCrdtDelta latency (ms) & serialized JSON byte size
 *   2. mergeCrdtDelta cold-merge latency (ms) into a fresh replica
 *   3. Idempotence check: merge(A, A) -> 0 applied, identical Merkle root
 *   4. Commutativity check: merge(A, B) === merge(B, A) Merkle root equality
 *
 * Run:
 *   node bench/crdt-sync.mjs
 */

import { performance } from 'node:perf_hooks'
import { Store } from '../src/store.js'
import { exportCrdtDelta, mergeCrdtDelta } from '../src/crdt-sync.js'

const SCOPE = 'project:bench-crdt'
const NODE_COUNT = 1000
const ANTIBODY_COUNT = 50
const TOMBSTONE_COUNT = 25

function ensureV12Columns(store) {
  const cols = new Set(store.db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
  const adds = [
    ['version', 'INTEGER NOT NULL DEFAULT 1'],
    ['agent_id', "TEXT DEFAULT 'dsh'"],
    ['belief_alpha', 'REAL NOT NULL DEFAULT 2.0'],
    ['belief_beta', 'REAL NOT NULL DEFAULT 1.0'],
    ['witness_agents', "TEXT NOT NULL DEFAULT '[]'"],
    ['env_verified', 'INTEGER NOT NULL DEFAULT 0'],
    ['privacy_tier', "TEXT NOT NULL DEFAULT 'repo'"],
    ['hlc', 'TEXT'],
    ['tx_id', 'TEXT'],
  ]
  for (const [col, decl] of adds) {
    if (!cols.has(col)) store.db.exec(`ALTER TABLE node ADD COLUMN ${col} ${decl}`)
  }
}

function makeStore() {
  const s = new Store(':memory:', { maxNodes: 5000 })
  ensureV12Columns(s)
  return s
}

function seedReplica(store, prefix, { startIdx = 0, count = NODE_COUNT, hlcBase = 1735544000000 } = {}) {
  const ins = store.db.prepare(`INSERT INTO node(
    id, scope, kind, claim, terms, source, seq, pin, valid_from, valid_to, recorded_at,
    weight, support, hits, state, created, seen, branch, event_time, q_value,
    status, version, agent_id, belief_alpha, belief_beta, witness_agents, env_verified, privacy_tier, hlc, tx_id
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)

  store.tx(() => {
    for (let i = startIdx; i < startIdx + count; i++) {
      const hlc = `${String(hlcBase + i).padStart(15, '0')}-${String(i % 1000).padStart(6, '0')}-${prefix}`
      const claim = `Rule ${i} from ${prefix}: keep module src/mod_${i % 40}.js deterministic and cache-friendly`
      ins.run(
        `n-${i}`,
        SCOPE,
        i % 3 === 0 ? 'constraint' : 'decision',
        claim,
        JSON.stringify([`rule`, `mod_${i % 40}`, prefix]),
        prefix,
        i,
        i % 20 === 0 ? 1 : 0,
        1000 + i,
        null,
        1000 + i,
        1.0,
        1,
        0,
        'active',
        1000 + i,
        2000 + i,
        '*',
        1000 + i,
        0.5 + ((i % 50) / 100),
        'healthy',
        1,
        prefix,
        2.0 + (i % 5),
        1.0,
        JSON.stringify([prefix]),
        i % 10 === 0 ? 1 : 0,
        'repo',
        hlc,
        null,
      )
    }
    for (let i = 0; i < ANTIBODY_COUNT; i++) {
      store.upsertAntibody(SCOPE, {
        id: `ab-${prefix}-${i}`,
        err_sig_hi: (i * 2654435761) | 0,
        err_sig_lo: (i * 1597334677) | 0,
        paths_glob: `src/mod_${i % 10}.js`,
        root_cause: `Error cause ${i} on ${prefix}`,
        fix_recipe: `Apply deterministic fix ${i}`,
        q_value: 0.85,
        hits: 1 + (i % 5),
        updated_at: 5000 + i,
      })
    }
  })
  for (let i = 0; i < TOMBSTONE_COUNT; i++) {
    store.putTombstone(SCOPE, {
      id: `tomb-${prefix}-${i}`,
      claim: `Obsolete rule ${prefix}-${i}`,
      reason: 'bench_cleanup',
    })
  }
}

const storeA = makeStore()
const storeB = makeStore()
seedReplica(storeA, 'claude', { startIdx: 0, count: NODE_COUNT, hlcBase: 1735544000000 })
seedReplica(storeB, 'codex', { startIdx: 500, count: NODE_COUNT, hlcBase: 1735544000500 })

// 1. Export benchmark (1,000 nodes + 50 antibodies + 25 tombstones)
const tExp0 = performance.now()
const deltaA = exportCrdtDelta(storeA, SCOPE, { sourceAgent: 'claude' })
const exportMs = performance.now() - tExp0
const deltaJson = JSON.stringify(deltaA)
const deltaBytes = Buffer.byteLength(deltaJson, 'utf8')

// 2. Cold merge into empty replica
const storeCold = makeStore()
const tCold0 = performance.now()
const coldRes = mergeCrdtDelta(storeCold, SCOPE, deltaA)
const coldMergeMs = performance.now() - tCold0

// 3. Idempotence check: merge(A, A)
const tIdem0 = performance.now()
const idemRes = mergeCrdtDelta(storeA, SCOPE, deltaA)
const idemMergeMs = performance.now() - tIdem0

// 4. Commutativity check: merge(A, B) vs merge(B, A)
const deltaB = exportCrdtDelta(storeB, SCOPE, { sourceAgent: 'codex' })
const tComm0 = performance.now()
const resAB = mergeCrdtDelta(storeA, SCOPE, deltaB)
const mergeABMs = performance.now() - tComm0
const resBA = mergeCrdtDelta(storeB, SCOPE, deltaA)

const commutative = resAB.merkleRoot === resBA.merkleRoot
const idempotent = idemRes.applied === 0 && idemRes.antibodiesMerged === 0 && idemRes.merkleRoot === deltaA.merkleRoot

console.log(JSON.stringify({
  benchmark: 'crdt-sync',
  nodeCount: deltaA.nodes.length,
  antibodyCount: deltaA.antibodies.length,
  tombstoneCount: deltaA.tombstones.length,
  deltaBytes,
  deltaKB: Number((deltaBytes / 1024).toFixed(2)),
  exportMs: Number(exportMs.toFixed(2)),
  coldMergeMs: Number(coldMergeMs.toFixed(2)),
  idemMergeMs: Number(idemMergeMs.toFixed(2)),
  overlapMergeMs: Number(mergeABMs.toFixed(2)),
  coldApplied: coldRes.applied,
  idempotent,
  commutative,
  merkleRoot: resAB.merkleRoot.slice(0, 16),
}, null, 2))

storeA.close()
storeB.close()
storeCold.close()

if (!idempotent || !commutative) {
  process.exitCode = 1
}
