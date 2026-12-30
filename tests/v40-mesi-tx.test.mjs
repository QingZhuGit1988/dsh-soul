import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  broadcastInvalidation,
  compareHlc,
  createHlcClock,
  drainInvalidations,
  receiveHlc,
  recordSessionReads,
  tickHlc,
} from '../src/mesi.js'
import {
  beginCognitiveTx,
  cascadeLineageRollback,
  commitCognitiveTx,
  rollbackCognitiveTx,
  stageShadowNode,
} from '../src/mem-tx.js'
import { matchAntibody } from '../src/antibody.js'
import { Store, SCHEMA_VERSION } from '../src/store.js'

/**
 * Faithful standalone mock matching the v12 Store MESI / MemTX / Antibody / Healer surface.
 */
function createMockV12Store() {
  let clock = 1_800_000_000_000
  let eventSeq = 0
  let revSeq = 0

  const nodes = new Map()
  const edges = []
  const branches = new Map() // `${scope}\0${branchId}` -> row
  const readSet = new Map()  // `${scope}\0${sessionId}\0${nodeId}` -> row
  const events = []
  const txs = new Map()
  const revs = []
  const antibodies = new Map()

  const bKey = (scope, branchId) => `${scope}\0${branchId}`
  const rKey = (scope, sessionId, nodeId) => `${scope}\0${sessionId}\0${nodeId}`

  const store = {
    graphEpoch: 1,
    now: () => ++clock,
    bumpGraphEpoch() {
      this.graphEpoch++
    },
    ensureBranch(scope, branchId, parentBranchId = null, label = null) {
      const k = bKey(scope, branchId)
      if (!branches.has(k)) {
        branches.set(k, { scope, branch_id: branchId, parent_branch_id: parentBranchId, label, created_at: clock })
      }
      return branches.get(k)
    },
    forkBranch(scope, newBranchId, parentBranchId = '*', label = null) {
      if (parentBranchId === '*') store.ensureBranch(scope, '*', null, 'Root')
      const row = { scope, branch_id: newBranchId, parent_branch_id: parentBranchId, label: label ?? newBranchId, created_at: ++clock }
      branches.set(bKey(scope, newBranchId), row)
      return row
    },
    discardBranch(scope, branchId) {
      if (branchId === '*') throw new Error("Cannot discard '*'")
      const deletedBranch = branches.delete(bKey(scope, branchId)) ? 1 : 0
      let deletedNodes = 0
      for (const [id, n] of nodes) {
        if (n.scope === scope && n.branch === branchId) {
          nodes.delete(id)
          deletedNodes++
        }
      }
      return { deletedNodes, deletedBranches: deletedBranch }
    },
    listBranches(scope) {
      return [...branches.values()].filter(b => b.scope === scope)
    },
    resolveBranchChain(scope, branchId) {
      if (!branchId || branchId === '*') return ['*']
      const out = []
      let cur = branchId
      const seen = new Set()
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        out.push(cur)
        cur = branches.get(bKey(scope, cur))?.parent_branch_id ?? null
      }
      if (!seen.has('*')) out.push('*')
      return out
    },
    recordNodes(scope, { nodes: list = [], edges: edgeList = [] } = {}) {
      for (const n of list) {
        const existing = nodes.get(n.id)
        nodes.set(n.id, {
          version: 1,
          state: 'active',
          status: 'healthy',
          branch: '*',
          valid_to: null,
          tx_id: null,
          q_value: 0.7,
          ...existing,
          ...n,
          scope,
        })
      }
      for (const e of edgeList) {
        edges.push({ scope, ...e })
      }
      store.graphEpoch++
      return list.length
    },
    nodeRow(id) {
      return nodes.get(id) ?? null
    },
    edgesForScope(scope) {
      return edges.filter(e => e.scope === scope)
    },
    activeNodes(scope, _limit = 1000, opts = {}) {
      const includeTx = opts.includeTx === true
      const txFilter = opts.txId ?? null
      const chain = opts.branch ? new Set(store.resolveBranchChain(scope, opts.branch)) : null
      return [...nodes.values()].filter(n => {
        if (n.scope !== scope) return false
        if (n.state !== 'active') return false
        if (!opts.includeSuperseded && n.valid_to != null) return false
        if (!includeTx && n.tx_id != null && n.tx_id !== txFilter) return false
        if (chain && !chain.has(n.branch)) return false
        return true
      })
    },
    searchNodeTerms(scope, term, _limit = 20, opts = {}) {
      const q = String(term ?? '').toLowerCase()
      return store.activeNodes(scope, 1000, opts)
        .filter(n => String(n.claim ?? '').toLowerCase().includes(q))
    },
    setNodeStatus(id, status, stressReason = null) {
      const n = nodes.get(id)
      if (!n) return
      n.status = status
      n.stress_reason = stressReason
      store.graphEpoch++
    },
    updateNodeUtility(id, { q_value }) {
      const n = nodes.get(id)
      if (n && q_value != null) n.q_value = q_value
    },
    bumpNodeVersion(id) {
      const n = nodes.get(id)
      if (!n) return 1
      n.version = Number(n.version ?? 1) + 1
      store.graphEpoch++
      return n.version
    },
    recordMesiRead(scope, sessionId, agentId, nodeId, version = 1, readAt = ++clock) {
      readSet.set(rKey(scope, sessionId, nodeId), {
        scope, session_id: sessionId, agent_id: agentId, node_id: nodeId, version, read_at: readAt,
      })
    },
    listMesiReaders(scope, nodeId, { excludeSession = null } = {}) {
      return [...readSet.values()].filter(r =>
        r.scope === scope
        && r.node_id === nodeId
        && (excludeSession == null || r.session_id !== excludeSession))
    },
    enqueueMesiEvent(scope, { targetSession, sourceAgent, nodeId, newVersion, reason, hlc, createdAt = ++clock }) {
      const row = {
        id: ++eventSeq,
        scope,
        target_session: targetSession,
        source_agent: sourceAgent,
        node_id: nodeId,
        new_version: newVersion,
        reason,
        hlc,
        delivered: 0,
        created_at: createdAt,
      }
      events.push(row)
      return row
    },
    drainMesiEvents(scope, targetSession, { limit = 4 } = {}) {
      const out = []
      for (const ev of events) {
        if (ev.scope === scope && ev.target_session === targetSession && ev.delivered === 0) {
          ev.delivered = 1
          out.push({ ...ev })
          if (out.length >= limit) break
        }
      }
      return out
    },
    createMemTx(scope, { txId, branchId, parentBranchId = '*', agentId = 'dsh', sessionId = null, summary = null, createdAt = ++clock }) {
      const row = {
        tx_id: txId,
        scope,
        branch_id: branchId,
        parent_branch_id: parentBranchId,
        agent_id: agentId,
        session_id: sessionId,
        state: 'open',
        created_at: createdAt,
        closed_at: null,
        summary,
      }
      txs.set(txId, row)
      return row
    },
    getMemTx(txId) {
      return txs.get(txId) ?? null
    },
    closeMemTx(txId, state, { summary = null, closedAt = ++clock } = {}) {
      const row = txs.get(txId)
      if (!row) return null
      row.state = state
      row.closed_at = closedAt
      if (summary !== null) row.summary = summary
      return row
    },
    listTxNodes(scope, txId) {
      return [...nodes.values()].filter(n => n.scope === scope && n.tx_id === txId)
    },
    promoteTxNodes(scope, txId, targetBranch = '*') {
      let count = 0
      for (const n of nodes.values()) {
        if (n.scope === scope && n.tx_id === txId) {
          n.branch = targetBranch
          n.tx_id = null
          count++
        }
      }
      store.graphEpoch++
      return count
    },
    deleteTxShadow(scope, txId) {
      let count = 0
      for (const [id, n] of nodes) {
        if (n.scope === scope && n.tx_id === txId) {
          nodes.delete(id)
          count++
        }
      }
      store.graphEpoch++
      return count
    },
    recordMemRev(scope, { parent = null, delta, reason = 'auto' }) {
      const row = { id: `rev-${++revSeq}`, scope, parent, delta, reason, created_at: ++clock }
      revs.push(row)
      return row
    },
    listMemRevs(scope) {
      return revs.filter(r => r.scope === scope)
    },
    listAntibodies(scope) {
      return [...antibodies.values()].filter(a => a.scope === scope)
    },
    upsertAntibody(scope, entry) {
      antibodies.set(entry.id, { ...entry, scope })
      return entry
    },
  }

  return store
}

// ---------------------------------------------------------------------------
// 1. Hybrid Logical Clock (HLC)
// ---------------------------------------------------------------------------

test('HLC ticks monotonically even when wall clock freezes or regresses', () => {
  const clock = createHlcClock('agent-a')
  const t1 = tickHlc(clock, 1_700_000_000_100)
  const t2 = tickHlc(clock, 1_700_000_000_100) // frozen clock
  const t3 = tickHlc(clock, 1_700_000_000_050) // regressed clock
  const t4 = tickHlc(clock, 1_700_000_000_200) // advanced clock

  assert.match(t1, /^\d{15}-\d{6}-agent-a$/)
  assert.equal(compareHlc(t1, t2), -1)
  assert.equal(compareHlc(t2, t3), -1)
  assert.equal(compareHlc(t3, t4), -1)
  assert.ok(t1 < t2 && t2 < t3 && t3 < t4, 'HLC strings must sort lexicographically')
  assert.equal(clock.logical, 0)
})

test('HLC receiveHlc preserves causal ordering across remote nodes', () => {
  const a = createHlcClock('claude-code')
  const b = createHlcClock('dsh')

  const a1 = tickHlc(a, 1_700_000_001_000)
  const b1 = receiveHlc(b, a1, 1_700_000_000_500) // b's wall clock is behind a
  assert.equal(compareHlc(a1, b1), -1)

  const a2 = tickHlc(a, 1_700_000_001_000)
  const b2 = receiveHlc(b, a2, 1_700_000_001_000) // same physical time
  assert.equal(compareHlc(b1, b2), -1)
  assert.equal(compareHlc(a2, b2), -1)

  // Null / empty safety in compareHlc
  assert.equal(compareHlc(null, null), 0)
  assert.equal(compareHlc('', undefined), 0)
  assert.equal(compareHlc(null, a1), -1)
  assert.equal(compareHlc(a1, ''), 1)
  assert.equal(compareHlc(a1, a1), 0)
})

// ---------------------------------------------------------------------------
// 2. Semantic MESI Cache Coherence Bus
// ---------------------------------------------------------------------------

test('MESI: Agent A invalidates rule -> Agent B drains once, A does not self-notify, 2-hop derived propagates', () => {
  const store = createMockV12Store()
  const scope = 'repo:dsh-soul'

  store.recordNodes(scope, {
    nodes: [
      { id: 'root-rule', kind: 'constraint', claim: 'Use JWT RS256 for API auth', version: 1 },
      { id: 'hop1-rule', kind: 'decision', claim: 'Rotate RS256 keys weekly', version: 1 },
      { id: 'hop2-rule', kind: 'decision', claim: 'Cache JWKS endpoint for 10m', version: 1 },
      { id: 'hop3-rule', kind: 'decision', claim: 'Alert on JWKS refresh failures', version: 1 },
    ],
    edges: [
      { src: 'hop1-rule', dst: 'root-rule', rel: 'derived' },
      { src: 'hop2-rule', dst: 'hop1-rule', rel: 'derived_from' },
      { src: 'hop3-rule', dst: 'hop2-rule', rel: 'derived' },
    ],
  })

  // Empty read set is a safe no-op
  assert.equal(recordSessionReads(store, scope, 'sess-a', 'claude-code', []), 0)

  // Both sessions observe the rules
  recordSessionReads(store, scope, 'sess-a', 'claude-code', [{ id: 'root-rule', version: 1 }])
  recordSessionReads(store, scope, 'sess-b', 'dsh', [
    { id: 'root-rule', version: 1 },
    { id: 'hop1-rule', version: 1 },
    { id: 'hop2-rule', version: 1 },
    { id: 'hop3-rule', version: 1 },
  ])

  const res = broadcastInvalidation(store, scope, {
    sourceAgent: 'claude-code',
    sourceSession: 'sess-a',
    nodeIds: ['root-rule'],
    reason: 'switched to PASETO v4',
    maxHops: 2,
  })

  // Root + 2 hops invalidated; hop3 untouched
  assert.deepEqual(res.invalidatedNodes.map(n => n.id), ['root-rule', 'hop1-rule', 'hop2-rule'])
  assert.equal(res.eventCount, 3)
  assert.equal(store.nodeRow('root-rule').version, 2)
  assert.equal(store.nodeRow('hop1-rule').version, 2)
  assert.equal(store.nodeRow('hop2-rule').version, 2)
  assert.equal(store.nodeRow('hop3-rule').version, 1)

  // Agent A must NOT self-notify (0% KV-cache mutation)
  const drainA = drainInvalidations(store, scope, 'sess-a')
  assert.equal(drainA.events.length, 0)
  assert.equal(drainA.formatted, '')

  // Agent B drains all 3 invalidation lines once
  const drainB = drainInvalidations(store, scope, 'sess-b', { limit: 4 })
  assert.equal(drainB.events.length, 3)
  assert.match(drainB.formatted, /\[soul-mesi:INVALIDATE\] claude-code invalidated root-rule v2: switched to PASETO v4/)
  assert.match(drainB.formatted, /\[soul-mesi:INVALIDATE\] claude-code invalidated hop1-rule v2: switched to PASETO v4/)
  assert.match(drainB.formatted, /\[soul-mesi:INVALIDATE\] claude-code invalidated hop2-rule v2: switched to PASETO v4/)

  // Idempotent second drain = empty (0% KV-Cache prefix mutation)
  const drainB2 = drainInvalidations(store, scope, 'sess-b')
  assert.equal(drainB2.events.length, 0)
  assert.equal(drainB2.formatted, '')
})

// ---------------------------------------------------------------------------
// 3. MemTX Speculative Cognitive Transactions
// ---------------------------------------------------------------------------

test('MemTX: shadow isolation, evidence gate rejection, commit with testPass & invalidation', () => {
  const store = createMockV12Store()
  const scope = 'repo:dsh-soul'

  store.recordNodes(scope, {
    nodes: [{ id: 'old-db-rule', kind: 'constraint', claim: 'Use SQLite DELETE journal mode', version: 1 }],
  })
  recordSessionReads(store, scope, 'sess-peer', 'cursor', [{ id: 'old-db-rule', version: 1 }])

  const tx = beginCognitiveTx(store, scope, {
    agentId: 'claude-code',
    sessionId: 'sess-author',
    parentBranch: '*',
    label: 'wal-experiment',
  })
  assert.equal(tx.state, 'open')
  assert.equal(tx.branchId, `tx:${tx.txId}`)

  const staged = stageShadowNode(store, scope, tx.txId, {
    id: 'new-db-rule',
    kind: 'constraint',
    claim: 'Enable SQLite WAL journal mode for concurrent readers',
  })
  assert.equal(staged.branch, tx.branchId)
  assert.equal(staged.tx_id, tx.txId)
  assert.equal(staged.agent_id, 'claude-code')
  assert.ok(staged.hlc)

  // Invisible to peer agents in default activeNodes / searchNodeTerms
  assert.equal(store.activeNodes(scope).some(n => n.id === 'new-db-rule'), false)
  assert.equal(store.searchNodeTerms(scope, 'WAL').length, 0)

  // Refused without objective evidence
  const rejected = commitCognitiveTx(store, scope, tx.txId, { evidence: {} })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.reason, 'evidence_required')
  assert.equal(store.getMemTx(tx.txId).state, 'open')

  // Succeeds with testPass: true and invalidates old-db-rule for peer
  const committed = commitCognitiveTx(store, scope, tx.txId, {
    evidence: { testPass: true, supersededIds: ['old-db-rule'] },
    reason: 'wal-tests-passed',
  })
  assert.equal(committed.ok, true)
  assert.equal(committed.promoted, 1)
  assert.ok(committed.revId)
  assert.equal(committed.invalidatedCount, 1)

  // Now visible on root branch with tx_id = null
  const mainNode = store.activeNodes(scope).find(n => n.id === 'new-db-rule')
  assert.ok(mainNode)
  assert.equal(mainNode.branch, '*')
  assert.equal(mainNode.tx_id, null)

  // Peer receives invalidation for superseded rule
  const peerDrain = drainInvalidations(store, scope, 'sess-peer')
  assert.equal(peerDrain.events.length, 1)
  assert.match(peerDrain.formatted, /\[soul-mesi:INVALIDATE\] claude-code invalidated old-db-rule v2: wal-tests-passed/)
})

test('MemTX: rollback leaves 0% hallucination leak and retains dead-end antibody for peers', () => {
  const store = createMockV12Store()
  const scope = 'repo:dsh-soul'

  const tx = beginCognitiveTx(store, scope, {
    agentId: 'codex',
    sessionId: 'sess-codex',
    label: 'bad-migration',
  })

  stageShadowNode(store, scope, tx.txId, {
    id: 'hallucination-1',
    kind: 'fact',
    claim: 'Drop user_version pragma to reset migrations',
  })
  stageShadowNode(store, scope, tx.txId, {
    id: 'hallucination-2',
    kind: 'fact',
    claim: 'Run VACUUM inside an active transaction',
  })

  const rolled = rollbackCognitiveTx(store, scope, tx.txId, {
    reason: 'SQLITE_ERROR cannot VACUUM from within a transaction',
    errorText: 'SqliteError: cannot VACUUM from within a transaction at src/store.js:120:9',
    deadEndRecipe: 'Move VACUUM INTO outside this.tx(...) block',
    pathsGlob: 'src/store.js',
  })
  assert.equal(rolled.ok, true)
  assert.equal(rolled.deletedShadow, 2)
  assert.ok(rolled.antibodyId)
  assert.equal(store.getMemTx(tx.txId).state, 'rolled_back')

  // 0% hallucination leak in main brain
  assert.equal(store.activeNodes(scope, 1000, { includeTx: true }).length, 0)
  assert.equal(store.listBranches(scope).some(b => b.branch_id === tx.branchId), false)

  // Peer agent immediately matches the dead-end antibody
  const hits = matchAntibody(
    store,
    scope,
    'SqliteError: cannot VACUUM from within a transaction at src/store.js:244:12',
    { paths: ['src/store.js'] },
  )
  assert.equal(hits.length, 1)
  assert.equal(hits[0].id, rolled.antibodyId)
  assert.match(hits[0].fix_recipe, /VACUUM INTO/)

  // Staging into closed tx must throw
  assert.throws(() => stageShadowNode(store, scope, tx.txId, { claim: 'late write' }), /not open/)
})

// ---------------------------------------------------------------------------
// 4. cascadeLineageRollback
// ---------------------------------------------------------------------------

test('cascadeLineageRollback quarantines root, stresses 2-hop dependents, records rev & notifies peers', () => {
  const store = createMockV12Store()
  const scope = 'repo:dsh-soul'

  store.recordNodes(scope, {
    nodes: [
      { id: 'c-root', kind: 'fact', claim: 'API returns XML payloads', version: 1, q_value: 0.9 },
      { id: 'c-hop1', kind: 'decision', claim: 'Use fast-xml-parser on responses', version: 1, q_value: 0.8 },
      { id: 'c-hop2', kind: 'decision', claim: 'Strip XML namespaces before indexing', version: 1, q_value: 0.8 },
    ],
    edges: [
      { src: 'c-hop1', dst: 'c-root', rel: 'derived' },
      { src: 'c-hop2', dst: 'c-hop1', rel: 'derived_from' },
    ],
  })

  recordSessionReads(store, scope, 'sess-peer-b', 'dsh', [
    { id: 'c-root', version: 1 },
    { id: 'c-hop1', version: 1 },
    { id: 'c-hop2', version: 1 },
  ])

  const res = cascadeLineageRollback(store, scope, 'c-root', {
    sourceAgent: 'claude-code',
    sourceSession: 'sess-author-a',
    reason: 'API actually returns JSON',
    maxHops: 2,
  })

  assert.equal(res.ok, true)
  assert.equal(res.rootNodeId, 'c-root')
  assert.deepEqual(res.stressedIds, ['c-hop1', 'c-hop2'])
  assert.equal(res.eventCount, 3)
  assert.ok(res.revId)

  assert.equal(store.nodeRow('c-root').status, 'quarantined')
  assert.equal(store.nodeRow('c-hop1').status, 'stressed')
  assert.equal(store.nodeRow('c-hop2').status, 'stressed')

  const drain = drainInvalidations(store, scope, 'sess-peer-b', { limit: 10 })
  assert.equal(drain.events.length, 3)
  assert.match(drain.formatted, /c-root v2: API actually returns JSON/)
  assert.match(drain.formatted, /c-hop1 v2: API actually returns JSON/)
  assert.match(drain.formatted, /c-hop2 v2: API actually returns JSON/)
})

// ---------------------------------------------------------------------------
// 5. Real SQLite Store v12 integration (runs automatically once v12 lands)
// ---------------------------------------------------------------------------

test('real SQLite v12 Store end-to-end MESI + MemTX integration', { skip: SCHEMA_VERSION < 12 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-soul-v40-mesi-'))
  const dbPath = join(dir, 'soul.db')
  const store = new Store(dbPath)
  try {
    const scope = 'repo:integration'
    store.recordNodes(scope, {
      nodes: [
        { id: 'n-base', kind: 'constraint', claim: 'Use Node 24 ESM only' },
        { id: 'n-child', kind: 'decision', claim: 'Use node:sqlite built-in driver' },
      ],
      edges: [{ src: 'n-child', dst: 'n-base', rel: 'derived' }],
    })

    recordSessionReads(store, scope, 's-a', 'claude-code', [{ id: 'n-base', version: 1 }])
    recordSessionReads(store, scope, 's-b', 'dsh', [
      { id: 'n-base', version: 1 },
      { id: 'n-child', version: 1 },
    ])

    const bcast = broadcastInvalidation(store, scope, {
      sourceAgent: 'claude-code',
      sourceSession: 's-a',
      nodeIds: ['n-base'],
      reason: 'updated runtime target',
    })
    assert.equal(bcast.eventCount, 2)
    assert.equal(drainInvalidations(store, scope, 's-a').events.length, 0)
    const drained = drainInvalidations(store, scope, 's-b')
    assert.equal(drained.events.length, 2)
    assert.equal(drainInvalidations(store, scope, 's-b').events.length, 0)

    const tx = beginCognitiveTx(store, scope, { agentId: 'dsh', sessionId: 's-b' })
    stageShadowNode(store, scope, tx.txId, { id: 'n-shadow', kind: 'fact', claim: 'Shadow hypothesis XYZ' })
    assert.equal(store.activeNodes(scope).some(n => n.id === 'n-shadow'), false)
    assert.equal(store.searchNodeTerms(scope, 'hypothesis').length, 0)

    const rb = rollbackCognitiveTx(store, scope, tx.txId, {
      reason: 'failed test',
      deadEndRecipe: 'Avoid Hypothesis XYZ',
    })
    assert.equal(rb.ok, true)
    assert.equal(rb.deletedShadow, 1)
    assert.ok(rb.antibodyId)
    assert.equal(store.activeNodes(scope, 100, { includeTx: true }).some(n => n.id === 'n-shadow'), false)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
