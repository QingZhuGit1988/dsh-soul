/**
 * Benchmark: Semantic MESI Cache Coherence Bus & MemTX (`bench/mesi-tx.mjs`)
 *
 * Measures:
 *   1. MESI invalidation broadcast & drain latency (p50 / p95 ms, target: < 1 ms)
 *   2. Cross-agent invalidation rate (target: 100%, 0% self-notify)
 *   3. MemTX rollback hallucination leak rate (target: 0%)
 *   4. Dead-end antibody retention & match rate across peer agents (target: 100%)
 *
 * Run:
 *   node bench/mesi-tx.mjs
 */

import { performance } from 'node:perf_hooks'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  broadcastInvalidation,
  drainInvalidations,
  recordSessionReads,
} from '../src/mesi.js'
import {
  beginCognitiveTx,
  rollbackCognitiveTx,
  stageShadowNode,
} from '../src/mem-tx.js'
import { matchAntibody } from '../src/antibody.js'
import { SCHEMA_VERSION, Store } from '../src/store.js'

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b)
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

function createBenchMockStore() {
  let clock = 1_800_000_000_000
  let eventSeq = 0
  let revSeq = 0
  const nodes = new Map()
  const edges = []
  const branches = new Map()
  const readSet = new Map()
  const readersByNode = new Map()
  const eventsBySession = new Map()
  const txs = new Map()
  const antibodies = new Map()

  return {
    graphEpoch: 1,
    now: () => ++clock,
    bumpGraphEpoch() { this.graphEpoch++ },
    forkBranch(scope, branchId, parentBranchId = '*', label = null) {
      branches.set(`${scope}\0${branchId}`, { scope, branch_id: branchId, parent_branch_id: parentBranchId, label })
    },
    discardBranch(scope, branchId) {
      branches.delete(`${scope}\0${branchId}`)
    },
    recordNodes(scope, { nodes: list = [], edges: edgeList = [] } = {}) {
      for (const n of list) nodes.set(n.id, { version: 1, state: 'active', branch: '*', tx_id: null, valid_to: null, ...n, scope })
      for (const e of edgeList) edges.push({ scope, ...e })
    },
    edgesForScope(scope) { return edges.filter(e => e.scope === scope) },
    activeNodes(scope) { return [...nodes.values()].filter(n => n.scope === scope && n.tx_id == null && n.state === 'active') },
    bumpNodeVersion(id) {
      const n = nodes.get(id)
      if (!n) return 1
      n.version = Number(n.version ?? 1) + 1
      return n.version
    },
    recordMesiRead(scope, sessionId, agentId, nodeId, version = 1) {
      const key = `${scope}\0${sessionId}\0${nodeId}`
      const row = { scope, session_id: sessionId, agent_id: agentId, node_id: nodeId, version }
      readSet.set(key, row)
      const nKey = `${scope}\0${nodeId}`
      let list = readersByNode.get(nKey)
      if (!list) {
        list = new Map()
        readersByNode.set(nKey, list)
      }
      list.set(sessionId, row)
    },
    listMesiReaders(scope, nodeId, { excludeSession = null } = {}) {
      const map = readersByNode.get(`${scope}\0${nodeId}`)
      if (!map) return []
      const out = []
      for (const [sess, row] of map) {
        if (excludeSession != null && sess === excludeSession) continue
        out.push(row)
      }
      return out
    },
    enqueueMesiEvent(scope, { targetSession, sourceAgent, nodeId, newVersion, reason, hlc }) {
      const row = {
        id: ++eventSeq, scope, target_session: targetSession,
        source_agent: sourceAgent, node_id: nodeId, new_version: newVersion,
        reason, hlc, delivered: 0,
      }
      const key = `${scope}\0${targetSession}`
      let q = eventsBySession.get(key)
      if (!q) {
        q = []
        eventsBySession.set(key, q)
      }
      q.push(row)
      return row
    },
    drainMesiEvents(scope, targetSession, { limit = 4 } = {}) {
      const q = eventsBySession.get(`${scope}\0${targetSession}`)
      if (!q || !q.length) return []
      const out = q.splice(0, limit)
      for (const ev of out) ev.delivered = 1
      return out
    },
    createMemTx(scope, { txId, branchId, parentBranchId = '*', agentId = 'dsh', sessionId = null, summary = null }) {
      txs.set(txId, { tx_id: txId, scope, branch_id: branchId, parent_branch_id: parentBranchId, agent_id: agentId, session_id: sessionId, state: 'open', summary })
    },
    getMemTx(txId) { return txs.get(txId) ?? null },
    closeMemTx(txId, state) {
      const row = txs.get(txId)
      if (row) row.state = state
    },
    deleteTxShadow(scope, txId) {
      let count = 0
      for (const [id, n] of nodes) {
        if (n.scope === scope && n.tx_id === txId) {
          nodes.delete(id)
          count++
        }
      }
      return count
    },
    recordMemRev(scope, { delta, reason }) { return { id: `rev-${++revSeq}`, scope, delta, reason } },
    listAntibodies(scope) { return [...antibodies.values()].filter(a => a.scope === scope) },
    upsertAntibody(scope, entry) { antibodies.set(entry.id, { ...entry, scope }); return entry },
  }
}

const useRealStore = SCHEMA_VERSION >= 12
let tmpDir = null
let store = null
if (useRealStore) {
  tmpDir = mkdtempSync(join(tmpdir(), 'dsh-soul-bench-mesi-'))
  store = new Store(join(tmpDir, 'soul.db'))
} else {
  store = createBenchMockStore()
}

try {
  const scope = 'bench:mesi-tx'
  const ruleCount = 40
  const seedNodes = []
  const seedEdges = []
  for (let i = 0; i < ruleCount; i++) {
    seedNodes.push({ id: `root-${i}`, kind: 'constraint', claim: `Invariant #${i}: preserve API contract v${i}` })
    seedNodes.push({ id: `derived-${i}`, kind: 'decision', claim: `Derived adapter #${i}` })
    seedEdges.push({ src: `derived-${i}`, dst: `root-${i}`, rel: 'derived' })
  }
  store.recordNodes(scope, { nodes: seedNodes, edges: seedEdges })

  const peers = ['sess-dsh', 'sess-cursor', 'sess-codex']
  for (let i = 0; i < ruleCount; i++) {
    recordSessionReads(store, scope, 'sess-claude', 'claude-code', [{ id: `root-${i}`, version: 1 }])
    for (const peer of peers) {
      recordSessionReads(store, scope, peer, peer.slice(5), [
        { id: `root-${i}`, version: 1 },
        { id: `derived-${i}`, version: 1 },
      ])
    }
  }

  // Warmup
  for (let i = 0; i < 20; i++) {
    broadcastInvalidation(store, scope, {
      sourceAgent: 'claude-code',
      sourceSession: 'sess-claude',
      nodeIds: [`root-${i % ruleCount}`],
      reason: 'warmup',
    })
    for (const peer of peers) drainInvalidations(store, scope, peer, { limit: 10 })
  }

  // 1. Broadcast & drain latency + cross-agent invalidation rate
  const iterations = 200
  const bcastTimes = []
  const drainTimes = []
  let expectedDeliveries = 0
  let actualDeliveries = 0
  let selfNotifies = 0

  for (let i = 0; i < iterations; i++) {
    const idx = i % ruleCount
    const t0 = performance.now()
    const res = broadcastInvalidation(store, scope, {
      sourceAgent: 'claude-code',
      sourceSession: 'sess-claude',
      nodeIds: [`root-${idx}`],
      reason: `rev-${i}`,
      maxHops: 2,
    })
    bcastTimes.push(performance.now() - t0)

    expectedDeliveries += res.eventCount
    const selfDrain = drainInvalidations(store, scope, 'sess-claude', { limit: 10 })
    selfNotifies += selfDrain.events.length

    for (const peer of peers) {
      const d0 = performance.now()
      const d = drainInvalidations(store, scope, peer, { limit: 10 })
      drainTimes.push(performance.now() - d0)
      actualDeliveries += d.events.length
    }
  }

  // 2. MemTX rollback hallucination leak & dead-end antibody retention
  const txTrials = 50
  const baselineCount = store.activeNodes(scope, 1000).length
  let leakedNodes = 0
  let antibodiesRetained = 0

  for (let i = 0; i < txTrials; i++) {
    const tx = beginCognitiveTx(store, scope, { agentId: 'claude-code', sessionId: 'sess-claude' })
    stageShadowNode(store, scope, tx.txId, {
      id: `hallucination-${i}-a`,
      kind: 'fact',
      claim: `Speculative unverified claim A-${i}`,
    })
    stageShadowNode(store, scope, tx.txId, {
      id: `hallucination-${i}-b`,
      kind: 'fact',
      claim: `Speculative unverified claim B-${i}`,
    })
    const errText = `TypeError: deadEndOp_${i} failed on missing symbol alpha_${i} at src/mod_${i}.js:42:5`
    rollbackCognitiveTx(store, scope, tx.txId, {
      reason: `test failure ${i}`,
      errorText: errText,
      deadEndRecipe: `Avoid deadEndOp_${i}; use verified beta_${i}`,
      pathsGlob: `src/mod_${i}.js`,
    })
    const hits = matchAntibody(store, scope, errText, { paths: [`src/mod_${i}.js`] })
    if (hits.length > 0 && hits[0].fix_recipe.includes(`beta_${i}`)) {
      antibodiesRetained++
    }
  }
  leakedNodes = Math.max(0, store.activeNodes(scope, 1000).length - baselineCount)

  const bcastP50 = percentile(bcastTimes, 50)
  const bcastP95 = percentile(bcastTimes, 95)
  const drainP50 = percentile(drainTimes, 50)
  const drainP95 = percentile(drainTimes, 95)
  const invalidationRate = expectedDeliveries > 0 ? (actualDeliveries / expectedDeliveries) * 100 : 100
  const leakRate = (leakedNodes / (txTrials * 2)) * 100
  const antibodyRate = (antibodiesRetained / txTrials) * 100

  console.log(`dsh-soul v4.0 MESI + MemTX Benchmark (backend: ${useRealStore ? 'SQLite v12 Store' : 'in-memory mock'})`)
  console.log(`  MESI broadcast latency : p50=${bcastP50.toFixed(3)}ms  p95=${bcastP95.toFixed(3)}ms  (target <1.000ms)`)
  console.log(`  MESI drain latency     : p50=${drainP50.toFixed(3)}ms  p95=${drainP95.toFixed(3)}ms  (target <1.000ms)`)
  console.log(`  Cross-agent invalidation: ${invalidationRate.toFixed(1)}% (${actualDeliveries}/${expectedDeliveries}), self-notify=${selfNotifies}`)
  console.log(`  MemTX hallucination leak: ${leakRate.toFixed(1)}% (${leakedNodes}/${txTrials * 2})`)
  console.log(`  Dead-end antibody retain: ${antibodyRate.toFixed(1)}% (${antibodiesRetained}/${txTrials})`)
} finally {
  if (store && typeof store.close === 'function') store.close()
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
}
