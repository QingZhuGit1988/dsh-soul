import { id as makeId, oneLine, redact } from './util.js'
import { recordAntibody } from './antibody.js'
import { broadcastStressedWave } from './healer.js'
import { broadcastInvalidation, createHlcClock, tickHlc } from './mesi.js'

const agentClocks = new Map()

function getAgentClock(agentId) {
  const key = String(agentId || 'dsh')
  let clock = agentClocks.get(key)
  if (!clock) {
    clock = createHlcClock(key)
    agentClocks.set(key, clock)
  }
  return clock
}

function nowOf(store) {
  return typeof store?.now === 'function' ? store.now() : Date.now()
}

function getTx(store, txId) {
  if (!store || !txId) return null
  if (typeof store.getMemTx === 'function') return store.getMemTx(txId) ?? null
  return null
}

function txBranchId(tx) {
  return tx?.branch_id ?? tx?.branchId ?? null
}

function txParentBranch(tx) {
  return tx?.parent_branch_id ?? tx?.parentBranchId ?? tx?.parentBranch ?? '*'
}

function txAgentId(tx) {
  return tx?.agent_id ?? tx?.agentId ?? 'dsh'
}

function txSessionId(tx) {
  return tx?.session_id ?? tx?.sessionId ?? null
}

function extractCount(result, key) {
  if (typeof result === 'number' && Number.isFinite(result)) return result
  if (result && typeof result === 'object') {
    const v = result[key] ?? result.deletedNodes ?? result.promoted ?? result.count ?? 0
    return Number.isFinite(Number(v)) ? Number(v) : 0
  }
  return 0
}

function safeDiscardBranch(store, scope, branchId) {
  if (!branchId || branchId === '*' || typeof store?.discardBranch !== 'function') return
  try {
    store.discardBranch(scope, branchId)
  } catch {
    // Branch may already have been discarded or store may use a minimal mock.
  }
}

function quarantineRoot(store, scope, rootNodeId, reason, now) {
  if (!store || !rootNodeId) return
  if (typeof store.setNodeStatus === 'function') {
    store.setNodeStatus(rootNodeId, 'quarantined', reason)
    return
  }
  if (store.db && typeof store.db.prepare === 'function') {
    try {
      const cols = new Set(store.db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
      if (cols.has('status') && cols.has('stress_reason')) {
        store.db.prepare('UPDATE node SET status=?, stress_reason=?, seen=? WHERE id=?')
          .run('quarantined', reason, now, rootNodeId)
      } else if (cols.has('status')) {
        store.db.prepare('UPDATE node SET status=?, seen=? WHERE id=?')
          .run('quarantined', now, rootNodeId)
      } else if (cols.has('stale_check')) {
        store.db.prepare('UPDATE node SET stale_check=1, seen=? WHERE id=?')
          .run(now, rootNodeId)
      }
      if (typeof store.bumpGraphEpoch === 'function') store.bumpGraphEpoch()
      else if (typeof store.graphEpoch === 'number') store.graphEpoch++
    } catch {
      // Ignore fallback error on non-SQLite mocks.
    }
  }
}

function sanitizeEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return {}
  return {
    testPass: Boolean(evidence.testPass),
    gitCommit: evidence.gitCommit ? redact(String(evidence.gitCommit)) : null,
    humanConfirmed: Boolean(evidence.humanConfirmed),
    force: Boolean(evidence.force),
    supersededIds: Array.isArray(evidence.supersededIds) ? [...evidence.supersededIds] : [],
  }
}

/**
 * Open a speculative cognitive transaction backed by an O(1) COW shadow branch `tx:<txId>`.
 * Nodes staged into this transaction remain invisible to peer agents until committed with
 * objective evidence.
 *
 * @returns {{ txId: string, branchId: string, parentBranch: string, agentId: string, sessionId: string | null, state: 'open' }}
 */
export function beginCognitiveTx(store, scope, {
  agentId = 'dsh',
  sessionId = null,
  parentBranch = '*',
  label = null,
} = {}) {
  if (!store || !scope) throw new Error('beginCognitiveTx requires store and scope')

  const txId = makeId()
  const branchId = `tx:${txId}`
  const cleanParent = String(parentBranch || '*').trim() || '*'
  const cleanAgent = String(agentId || 'dsh')
  const cleanSession = sessionId ?? null
  const cleanLabel = label ?? null

  if (typeof store.forkBranch === 'function') {
    store.forkBranch(scope, branchId, cleanParent, cleanLabel ?? branchId)
  }

  if (typeof store.createMemTx === 'function') {
    store.createMemTx(scope, {
      txId,
      branchId,
      parentBranchId: cleanParent,
      agentId: cleanAgent,
      sessionId: cleanSession,
      summary: cleanLabel,
      createdAt: nowOf(store),
    })
  }

  return {
    txId,
    branchId,
    parentBranch: cleanParent,
    agentId: cleanAgent,
    sessionId: cleanSession,
    state: 'open',
  }
}

/**
 * Stage an uncommitted shadow node inside an open cognitive transaction.
 * The node carries `branch: tx.branch_id`, `tx_id: txId`, `agent_id`, and a monotonic `hlc`
 * so peer agents cannot observe it before commit.
 */
export function stageShadowNode(store, scope, txId, node = {}) {
  if (!store || !scope) throw new Error('stageShadowNode requires store and scope')
  const tx = getTx(store, txId)
  if (!tx) throw new Error(`Transaction not found: ${txId}`)
  if (tx.state !== 'open') throw new Error(`Transaction is not open (${tx.state}): ${txId}`)

  const branchId = txBranchId(tx)
  const agentId = String(node.agent_id ?? txAgentId(tx))
  const hlc = typeof node.hlc === 'string' && node.hlc
    ? node.hlc
    : tickHlc(getAgentClock(agentId), nowOf(store))

  const shadowNode = {
    ...node,
    id: node.id ?? makeId(),
    scope,
    kind: node.kind ?? 'fact',
    claim: String(node.claim ?? ''),
    branch: branchId,
    tx_id: txId,
    agent_id: agentId,
    hlc,
  }

  const edges = Array.isArray(node.edges) ? node.edges : []
  if (typeof store.recordNodes === 'function') {
    store.recordNodes(scope, { nodes: [shadowNode], edges })
  }

  return shadowNode
}

/**
 * Commit a speculative cognitive transaction ONLY if objective evidence is provided:
 * `evidence.testPass || evidence.gitCommit || evidence.humanConfirmed || evidence.force`.
 * Promotes shadow nodes into `parent_branch_id`, records a `mem_rev` delta snapshot,
 * and broadcasts MESI invalidations for any `evidence.supersededIds`.
 */
export function commitCognitiveTx(store, scope, txId, {
  evidence = {},
  sourceAgent = null,
  reason = 'tx-commit',
} = {}) {
  if (!store || !scope) throw new Error('commitCognitiveTx requires store and scope')
  const tx = getTx(store, txId)
  if (!tx) return { ok: false, txId, reason: 'tx_not_found' }
  if (tx.state !== 'open') return { ok: false, txId, reason: 'tx_not_open' }

  const hasEvidence = Boolean(
    evidence && (
      evidence.testPass
      || evidence.gitCommit
      || evidence.humanConfirmed
      || evidence.force
    ),
  )
  if (!hasEvidence) {
    return { ok: false, txId, reason: 'evidence_required' }
  }

  const parentBranch = txParentBranch(tx)
  const branchId = txBranchId(tx)
  const cleanReason = oneLine(redact(String(reason || 'tx-commit')))
  const txNodes = typeof store.listTxNodes === 'function'
    ? (store.listTxNodes(scope, txId) ?? [])
    : []
  const nodeIds = txNodes.map(n => n?.id).filter(Boolean)

  let promoted = 0
  if (typeof store.promoteTxNodes === 'function') {
    promoted = extractCount(store.promoteTxNodes(scope, txId, parentBranch), 'promoted')
  }

  if (typeof store.closeMemTx === 'function') {
    store.closeMemTx(txId, 'committed', { summary: cleanReason, closedAt: nowOf(store) })
  }

  let revId = null
  if (typeof store.recordMemRev === 'function') {
    const rev = store.recordMemRev(scope, {
      parent: evidence.parentRevId ?? null,
      delta: {
        type: 'mem_tx_commit',
        txId,
        parentBranch,
        promoted,
        nodeIds,
        evidence: sanitizeEvidence(evidence),
      },
      reason: cleanReason,
    })
    revId = rev?.id ?? null
  }

  // Clean up the empty shadow branch metadata after nodes have been promoted out.
  safeDiscardBranch(store, scope, branchId)

  const supersededIds = Array.isArray(evidence.supersededIds)
    ? evidence.supersededIds.filter(Boolean)
    : []
  let invalidatedCount = 0
  if (supersededIds.length > 0) {
    const res = broadcastInvalidation(store, scope, {
      sourceAgent: sourceAgent ?? txAgentId(tx),
      sourceSession: txSessionId(tx),
      nodeIds: supersededIds,
      reason: cleanReason,
    })
    invalidatedCount = res.invalidatedNodes.length
  }

  return { ok: true, txId, promoted, revId, invalidatedCount }
}

/**
 * Roll back a speculative cognitive transaction: purge all uncommitted shadow nodes,
 * discard the shadow branch (0% main brain pollution), and optionally commit a compact
 * Dead-End Antibody into the shared brain so peer agents never repeat the failed path.
 */
export function rollbackCognitiveTx(store, scope, txId, {
  reason = 'aborted',
  deadEndRecipe = null,
  errorText = null,
  pathsGlob = null,
  qValue = 0.85,
} = {}) {
  if (!store || !scope) throw new Error('rollbackCognitiveTx requires store and scope')
  const tx = getTx(store, txId)
  if (!tx) return { ok: false, txId, reason: 'tx_not_found' }
  if (tx.state !== 'open') return { ok: false, txId, reason: 'tx_not_open' }

  const branchId = txBranchId(tx)
  const cleanReason = oneLine(redact(String(reason || 'aborted')))

  let deletedShadow = 0
  if (typeof store.deleteTxShadow === 'function') {
    deletedShadow = extractCount(store.deleteTxShadow(scope, txId), 'deletedNodes')
  }

  safeDiscardBranch(store, scope, branchId)

  if (typeof store.closeMemTx === 'function') {
    store.closeMemTx(txId, 'rolled_back', { summary: cleanReason, closedAt: nowOf(store) })
  }

  let antibodyId = null
  if ((deadEndRecipe || errorText) && typeof store.upsertAntibody === 'function') {
    const entry = recordAntibody(store, scope, {
      errorText: errorText || deadEndRecipe,
      rootCause: cleanReason,
      fixRecipe: deadEndRecipe || `Avoid repeating dead end: ${errorText}`,
      pathsGlob,
      qValue,
    })
    antibodyId = entry?.id ?? null
  }

  return { ok: true, txId, deletedShadow, antibodyId }
}

/**
 * Quarantine a falsified root node, propagate a `stressed` warning wave across up to
 * `maxHops` downstream `derived`/`derived_from` dependents, record a `mem_rev` snapshot,
 * and broadcast MESI invalidations across all peer agent sessions.
 */
export function cascadeLineageRollback(store, scope, rootNodeId, {
  sourceAgent = 'system',
  sourceSession = null,
  reason = 'falsified',
  maxHops = 2,
} = {}) {
  if (!store || !scope || !rootNodeId) {
    return { ok: false, rootNodeId: rootNodeId ?? null, stressedIds: [], eventCount: 0, revId: null }
  }

  const now = nowOf(store)
  const cleanReason = oneLine(redact(String(reason || 'falsified')))

  quarantineRoot(store, scope, rootNodeId, cleanReason, now)

  const { stressedIds } = broadcastStressedWave(
    store,
    scope,
    [rootNodeId],
    cleanReason,
    { maxHops, now },
  )

  let revId = null
  if (typeof store.recordMemRev === 'function') {
    const rev = store.recordMemRev(scope, {
      parent: null,
      delta: {
        type: 'cascade_lineage_rollback',
        rootNodeId,
        stressedIds,
        reason: cleanReason,
        sourceAgent: String(sourceAgent || 'system'),
      },
      reason: cleanReason,
    })
    revId = rev?.id ?? null
  }

  // Pass maxHops: 0 because stressedIds already contains the exact downstream derived set.
  const { eventCount } = broadcastInvalidation(store, scope, {
    sourceAgent,
    sourceSession,
    nodeIds: [rootNodeId, ...stressedIds],
    reason: cleanReason,
    maxHops: 0,
  })

  return { ok: true, rootNodeId, stressedIds, eventCount, revId }
}
