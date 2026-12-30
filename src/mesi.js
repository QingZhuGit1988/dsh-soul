import { oneLine, redact } from './util.js'

const HLC_RE = /^(\d+)-(\d+)-([\s\S]*)$/
const DEFAULT_NODE_ID = 'local'
const defaultClocks = new Map()

function getDefaultClock(nodeId) {
  const key = String(nodeId || DEFAULT_NODE_ID)
  let clock = defaultClocks.get(key)
  if (!clock) {
    clock = createHlcClock(key)
    defaultClocks.set(key, clock)
  }
  return clock
}

function formatHlc(physical, logical, nodeId) {
  const p = String(Math.max(0, Math.trunc(Number(physical) || 0))).padStart(15, '0')
  const l = String(Math.max(0, Math.trunc(Number(logical) || 0))).padStart(6, '0')
  return `${p}-${l}-${nodeId}`
}

function parseHlc(value) {
  if (typeof value !== 'string' || !value) return null
  const m = HLC_RE.exec(value)
  if (!m) return null
  const physical = Number(m[1])
  const logical = Number(m[2])
  if (!Number.isFinite(physical) || !Number.isFinite(logical)) return null
  return { physical, logical, nodeId: m[3] }
}

function fetchEdges(store, scope) {
  if (!store || !scope) return []
  if (typeof store.edgesForScope === 'function') return store.edgesForScope(scope) ?? []
  if (typeof store.getEdges === 'function') return store.getEdges(scope) ?? []
  if (store.db && typeof store.db.prepare === 'function') {
    try {
      return store.db.prepare('SELECT id, src, dst, rel, w, created FROM edge WHERE scope=?').all(scope)
    } catch {
      return []
    }
  }
  return []
}

function isDerivedRel(rel) {
  return rel === 'derived' || rel === 'derived_from'
}

function collectReverseDerivedTargets(store, scope, rootIds, maxHops) {
  const visited = new Set()
  const ordered = []
  for (const rawId of rootIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : String(rawId ?? '').trim()
    if (!id || visited.has(id)) continue
    visited.add(id)
    ordered.push({ id, hop: 0 })
  }
  if (!ordered.length || maxHops <= 0) return ordered

  const edges = fetchEdges(store, scope)
  if (!edges.length) return ordered

  // Reverse adjacency: parent (dst) -> [children (src) derived from parent]
  const dependents = new Map()
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]
    const rel = e?.rel ?? e?.relation ?? ''
    if (!isDerivedRel(rel)) continue
    const src = e?.src ?? e?.sourceId
    const dst = e?.dst ?? e?.targetId
    if (!src || !dst) continue
    let list = dependents.get(dst)
    if (!list) {
      list = []
      dependents.set(dst, list)
    }
    list.push(src)
  }

  if (dependents.size === 0) return ordered

  let head = 0
  while (head < ordered.length) {
    const { id, hop } = ordered[head++]
    if (hop >= maxHops) continue
    const children = dependents.get(id)
    if (!children) continue
    for (let i = 0; i < children.length; i++) {
      const childId = children[i]
      if (visited.has(childId)) continue
      visited.add(childId)
      ordered.push({ id: childId, hop: hop + 1 })
    }
  }

  return ordered
}

function runInTx(store, fn) {
  if (typeof store?.tx !== 'function') return fn()
  if (store.db?.isTransaction) return fn()
  return store.tx(fn)
}

function bumpVersion(store, nodeId) {
  if (typeof store.bumpNodeVersion === 'function') {
    const v = Number(store.bumpNodeVersion(nodeId))
    return Number.isFinite(v) && v > 0 ? v : 1
  }
  if (store.db && typeof store.db.prepare === 'function') {
    try {
      const row = store.db.prepare('SELECT version FROM node WHERE id=?').get(nodeId)
      const next = Number(row?.version ?? 1) + 1
      store.db.prepare('UPDATE node SET version=? WHERE id=?').run(next, nodeId)
      if (typeof store.bumpGraphEpoch === 'function') store.bumpGraphEpoch()
      else if (typeof store.graphEpoch === 'number') store.graphEpoch++
      return next
    } catch {
      return 2
    }
  }
  return 2
}

// ---------------------------------------------------------------------------
// Hybrid Logical Clock (HLC)
// ---------------------------------------------------------------------------

/**
 * Create a new Hybrid Logical Clock state for a logical agent/node.
 * @param {string} [nodeId='local']
 * @returns {{ nodeId: string, physical: number, logical: number }}
 */
export function createHlcClock(nodeId = DEFAULT_NODE_ID) {
  return {
    nodeId: String(nodeId || DEFAULT_NODE_ID),
    physical: 0,
    logical: 0,
  }
}

/**
 * Advance a local HLC clock monotonically and return a fixed-width sortable string.
 * Format: `<15-digit physical>-<6-digit logical>-<nodeId>`
 */
export function tickHlc(clock, now = Date.now()) {
  const physNow = Math.max(0, Math.trunc(Number(now) || 0))
  if (physNow > clock.physical) {
    clock.physical = physNow
    clock.logical = 0
  } else {
    clock.logical += 1
  }
  return formatHlc(clock.physical, clock.logical, clock.nodeId)
}

/**
 * Merge a remote HLC timestamp into the local clock so causality is preserved,
 * returning the new strictly greater fixed-width HLC string.
 */
export function receiveHlc(clock, remoteHlc, now = Date.now()) {
  const remote = parseHlc(remoteHlc)
  if (!remote) return tickHlc(clock, now)

  const physNow = Math.max(0, Math.trunc(Number(now) || 0))
  const prevPhys = clock.physical
  const maxPhys = Math.max(prevPhys, remote.physical, physNow)

  if (maxPhys === prevPhys && maxPhys === remote.physical) {
    clock.logical = Math.max(clock.logical, remote.logical) + 1
  } else if (maxPhys === prevPhys) {
    clock.logical += 1
  } else if (maxPhys === remote.physical) {
    clock.logical = remote.logical + 1
  } else {
    clock.logical = 0
  }
  clock.physical = maxPhys

  return formatHlc(clock.physical, clock.logical, clock.nodeId)
}

/**
 * Total order comparator for HLC strings. Returns -1, 0, or 1.
 * Safely handles null/undefined/empty values (empty orders before non-empty).
 */
export function compareHlc(a, b) {
  const sa = typeof a === 'string' ? a : ''
  const sb = typeof b === 'string' ? b : ''
  if (!sa && !sb) return 0
  if (!sa) return -1
  if (!sb) return 1
  if (sa === sb) return 0

  const pa = parseHlc(sa)
  const pb = parseHlc(sb)
  if (pa && pb) {
    if (pa.physical !== pb.physical) return pa.physical < pb.physical ? -1 : 1
    if (pa.logical !== pb.logical) return pa.logical < pb.logical ? -1 : 1
    if (pa.nodeId !== pb.nodeId) return pa.nodeId < pb.nodeId ? -1 : 1
    return 0
  }
  return sa < sb ? -1 : 1
}

// ---------------------------------------------------------------------------
// Semantic MESI Cache Coherence Bus
// ---------------------------------------------------------------------------

/**
 * Record the node versions observed by an active agent session in the MESI read set.
 * Safe no-op when `nodes` is empty or the store predates v12.
 */
export function recordSessionReads(store, scope, sessionId, agentId = 'dsh', nodes = []) {
  if (!store || !scope || !sessionId || !Array.isArray(nodes) || nodes.length === 0) return 0
  if (typeof store.recordMesiRead !== 'function') return 0

  const cleanAgent = String(agentId || 'dsh')
  const readAt = typeof store.now === 'function' ? store.now() : Date.now()
  const recorded = runInTx(store, () => {
    let count = 0
    for (let i = 0; i < nodes.length; i++) {
      const item = nodes[i]
      if (!item) continue
      const nodeId = typeof item === 'string' ? item : (item.id ?? item.nodeId ?? item.node_id)
      if (!nodeId) continue
      const version = typeof item === 'object' && item.version != null && Number.isFinite(Number(item.version))
        ? Number(item.version)
        : 1
      store.recordMesiRead(scope, sessionId, cleanAgent, nodeId, version, readAt)
      count++
    }
    return count
  })

  return recorded
}

/**
 * Invalidate modified/superseded nodes and up to `maxHops` reverse `derived`/`derived_from`
 * dependents, bumping their version and enqueuing `mesi_event` rows for every OTHER
 * active session that read them (never self-notifying `sourceSession`).
 *
 * @returns {{ invalidatedNodes: Array<{ id: string, version: number, hop: number }>, eventCount: number, hlc: string }}
 */
export function broadcastInvalidation(store, scope, {
  sourceAgent = 'dsh',
  sourceSession = null,
  nodeIds = [],
  reason = 'superseded',
  maxHops = 2,
  hlc = null,
} = {}) {
  const cleanAgent = String(sourceAgent || 'dsh')
  const tsHlc = typeof hlc === 'string' && hlc
    ? hlc
    : tickHlc(getDefaultClock(cleanAgent), typeof store?.now === 'function' ? store.now() : Date.now())

  if (!store || !scope || !Array.isArray(nodeIds) || nodeIds.length === 0) {
    return { invalidatedNodes: [], eventCount: 0, hlc: tsHlc }
  }

  const targets = collectReverseDerivedTargets(store, scope, nodeIds, Math.max(0, Number(maxHops) || 0))
  if (!targets.length) {
    return { invalidatedNodes: [], eventCount: 0, hlc: tsHlc }
  }

  const canListReaders = typeof store.listMesiReaders === 'function'
  const canEnqueue = typeof store.enqueueMesiEvent === 'function'
  const cleanReason = oneLine(redact(String(reason || 'superseded')))
  const createdAt = typeof store.now === 'function' ? store.now() : Date.now()

  const { invalidatedNodes, eventCount } = runInTx(store, () => {
    const invalidated = []
    let events = 0

    for (let i = 0; i < targets.length; i++) {
      const { id: nodeId, hop } = targets[i]
      const newVersion = bumpVersion(store, nodeId)
      invalidated.push({ id: nodeId, version: newVersion, hop })

      if (!canListReaders || !canEnqueue) continue

      const readers = store.listMesiReaders(scope, nodeId, { excludeSession: sourceSession }) ?? []
      const seenSessions = new Set()
      for (let j = 0; j < readers.length; j++) {
        const reader = readers[j]
        const targetSession = reader?.session_id ?? reader?.sessionId ?? null
        if (!targetSession) continue
        if (sourceSession != null && targetSession === sourceSession) continue
        if (seenSessions.has(targetSession)) continue
        seenSessions.add(targetSession)

        store.enqueueMesiEvent(scope, {
          targetSession,
          sourceAgent: cleanAgent,
          nodeId,
          newVersion,
          reason: cleanReason,
          hlc: tsHlc,
          createdAt,
        })
        events++
      }
    }

    return { invalidatedNodes: invalidated, eventCount: events }
  })

  return { invalidatedNodes, eventCount, hlc: tsHlc }
}

/**
 * Atomically drain pending MESI invalidation events for a session and format them
 * as compact append-only lines. Returns `formatted: ''` when no events are queued
 * (0% KV-Cache prefix mutation).
 *
 * @returns {{ events: object[], formatted: string }}
 */
export function drainInvalidations(store, scope, sessionId, { limit = 4 } = {}) {
  if (!store || !scope || !sessionId || typeof store.drainMesiEvents !== 'function') {
    return { events: [], formatted: '' }
  }

  const events = store.drainMesiEvents(scope, sessionId, { limit }) ?? []
  if (!events.length) {
    return { events: [], formatted: '' }
  }

  const lines = new Array(events.length)
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    const src = oneLine(String(ev.source_agent ?? ev.sourceAgent ?? 'unknown'))
    const nodeId = oneLine(String(ev.node_id ?? ev.nodeId ?? ''))
    const version = Number(ev.new_version ?? ev.newVersion ?? 1)
    const reason = oneLine(redact(String(ev.reason ?? 'superseded')))
    lines[i] = `[soul-mesi:INVALIDATE] ${src} invalidated ${nodeId} v${version}: ${reason}`
  }

  return { events, formatted: lines.join('\n') }
}
