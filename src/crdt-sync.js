import { entities, hash, NODE_TERMS, oneLine, redactText, terms as termSet } from './util.js'

function canonicalJson(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

function compareStr(a, b) {
  const sa = a == null ? '' : String(a)
  const sb = b == null ? '' : String(b)
  if (sa === sb) return 0
  return sa < sb ? -1 : 1
}

function compareHlc(a, b) {
  const sa = a == null ? '' : String(a)
  const sb = b == null ? '' : String(b)
  if (sa === sb) return 0
  if (!sa) return -1
  if (!sb) return 1
  return sa < sb ? -1 : 1
}

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function normalizeStringSet(raw, { lowercase = false } = {}) {
  const out = new Set()
  for (const item of parseJsonArray(raw)) {
    const s = String(item ?? '').trim()
    if (!s) continue
    out.add(lowercase ? s.toLowerCase() : s)
  }
  return [...out].sort(compareStr)
}

function redactSafe(value) {
  if (value === null || value === undefined) return null
  return redactText(String(value))
}

function numOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name))
  } catch {
    return new Set()
  }
}

function hasTable(db, table) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
  } catch {
    return false
  }
}

function nodeClaimHashes(scope, nodeId, claim) {
  const set = new Set()
  const raw = String(claim ?? '')
  const norm = oneLine(redactText(raw)).trim()
  if (raw) {
    set.add(hash(raw))
    set.add(hash(raw.toLowerCase()))
  }
  if (norm) {
    set.add(hash(norm))
    set.add(hash(norm.toLowerCase()))
  }
  const tombIds = new Set()
  if (nodeId) {
    tombIds.add(String(nodeId))
    tombIds.add(`tomb-${hash(`${scope}\u0000${nodeId}`).slice(0, 16)}`)
  }
  for (const ch of set) {
    tombIds.add(hash(`${scope}\u0000tombstone\u0000${ch}`).slice(0, 16))
  }
  return { claimHashes: set, tombIds }
}

function isTombstonedBy(scope, nodeId, claim, tombById, tombByClaimHash) {
  const { claimHashes, tombIds } = nodeClaimHashes(scope, nodeId, claim)
  for (const tid of tombIds) {
    if (tombById.has(tid)) return tombById.get(tid)
  }
  for (const ch of claimHashes) {
    if (tombByClaimHash.has(ch)) return tombByClaimHash.get(ch)
  }
  return null
}

function normalizeNodeForSync(row) {
  const claim = oneLine(redactText(String(row.claim ?? ''))).trim()
  const privacyTier = row.privacy_tier ? String(row.privacy_tier).trim().toLowerCase() : 'repo'
  const witnessAgents = normalizeStringSet(row.witness_agents, { lowercase: true })
  const status = row.status ? String(row.status).trim() : 'healthy'
  const state = row.state ? String(row.state).trim() : 'active'
  const branch = row.branch ? String(row.branch).trim() : '*'
  const validFrom = numOr(row.valid_from, numOr(row.created, 0))
  const validTo = row.valid_to === null || row.valid_to === undefined ? null : numOr(row.valid_to, null)
  const eventTime = row.event_time === null || row.event_time === undefined ? validFrom : numOr(row.event_time, validFrom)

  return {
    id: String(row.id),
    kind: String(row.kind ?? 'decision'),
    claim,
    anchor: row.anchor ?? null,
    hash: row.hash ?? null,
    source: row.source ?? null,
    seq: Math.max(0, Math.floor(numOr(row.seq, 0))),
    pin: row.pin ? 1 : 0,
    valid_from: validFrom,
    valid_to: validTo,
    state,
    status,
    stress_reason: row.stress_reason === null || row.stress_reason === undefined ? null : oneLine(redactSafe(row.stress_reason)),
    symbol_hash: row.symbol_hash ?? null,
    lobe_id: row.lobe_id ?? null,
    branch,
    paths_glob: row.paths_glob ?? null,
    git_sha: row.git_sha ?? null,
    event_time: eventTime,
    superseded_by: row.superseded_by ?? null,
    compiled_guardrail: row.compiled_guardrail ? 1 : 0,
    q_value: Math.max(0.05, Math.min(1.0, numOr(row.q_value, 0.5))),
    agent_id: row.agent_id ? String(row.agent_id) : 'dsh',
    belief_alpha: numOr(row.belief_alpha, 2.0),
    belief_beta: numOr(row.belief_beta, 1.0),
    witness_agents: witnessAgents,
    env_verified: row.env_verified ? 1 : 0,
    privacy_tier: privacyTier,
    hlc: row.hlc ? String(row.hlc) : null,
    version: Math.max(1, Math.floor(numOr(row.version, 1))),
    created: numOr(row.created, validFrom),
    seen: numOr(row.seen, numOr(row.created, validFrom)),
  }
}

function normalizeAntibodyForSync(row) {
  return {
    id: String(row.id),
    err_sig_hi: numOr(row.err_sig_hi, 0) | 0,
    err_sig_lo: numOr(row.err_sig_lo, 0) | 0,
    paths_glob: row.paths_glob ?? null,
    root_cause: oneLine(redactSafe(row.root_cause ?? '')).trim(),
    fix_recipe: oneLine(redactSafe(row.fix_recipe ?? '')).trim(),
    git_sha: row.git_sha ?? null,
    q_value: Math.max(0.05, Math.min(1.0, numOr(row.q_value, 0.85))),
    hits: Math.max(0, Math.floor(numOr(row.hits, 0))),
    updated_at: numOr(row.updated_at, 0),
  }
}

function normalizeTombstoneForSync(row) {
  return {
    id: String(row.id),
    claim_hash: String(row.claim_hash ?? ''),
    terms: normalizeStringSet(row.terms, { lowercase: true }),
    entities: normalizeStringSet(row.entities, { lowercase: true }),
    reason: row.reason === null || row.reason === undefined ? null : oneLine(redactSafe(row.reason)),
    created: numOr(row.created, 0),
  }
}

function buildDeltaMerkleItems({ nodes = [], antibodies = [], tombstones = [] }) {
  return [
    ...nodes.map(data => ({ type: 'node', data })),
    ...antibodies.map(data => ({ type: 'antibody', data })),
    ...tombstones.map(data => ({ type: 'tombstone', data })),
  ]
}

function lwwTuple(node) {
  return {
    claim: node.claim,
    kind: node.kind,
    status: node.status,
    stress_reason: node.stress_reason,
    paths_glob: node.paths_glob,
    symbol_hash: node.symbol_hash,
    lobe_id: node.lobe_id,
    anchor: node.anchor,
    hash: node.hash,
    source: node.source,
    seq: node.seq,
    pin: node.pin,
    valid_from: node.valid_from,
    valid_to: node.valid_to,
    state: node.state,
    branch: node.branch,
    git_sha: node.git_sha,
    event_time: node.event_time,
    superseded_by: node.superseded_by,
    compiled_guardrail: node.compiled_guardrail,
    agent_id: node.agent_id,
    privacy_tier: node.privacy_tier,
  }
}

function mergeTwoNodes(local, remote, tombstone) {
  const cmp = compareHlc(remote.hlc, local.hlc)
  let remoteWins
  if (cmp !== 0) {
    remoteWins = cmp > 0
  } else {
    const hCmp = compareStr(hash(remote.claim), hash(local.claim))
    if (hCmp !== 0) {
      // Deterministic ASC tie-break: smaller claim digest wins regardless of merge order.
      remoteWins = hCmp < 0
    } else {
      const idCmp = compareStr(remote.id, local.id)
      if (idCmp !== 0) {
        remoteWins = idCmp < 0
      } else {
        remoteWins = compareStr(canonicalJson(lwwTuple(remote)), canonicalJson(lwwTuple(local))) < 0
      }
    }
  }

  const winner = remoteWins ? remote : local
  const witnesses = [...new Set([...local.witness_agents, ...remote.witness_agents])].sort(compareStr)
  const envVerified = (local.env_verified || remote.env_verified) ? 1 : 0
  const beliefAlpha = Math.max(local.belief_alpha, remote.belief_alpha)
  const beliefBeta = Math.max(local.belief_beta, remote.belief_beta)
  const qValue = Math.max(local.q_value, remote.q_value)
  const maxHlc = compareHlc(remote.hlc, local.hlc) > 0 ? remote.hlc : local.hlc
  const maxVersion = Math.max(local.version, remote.version)
  const minCreated = Math.min(local.created, remote.created)
  const maxSeen = Math.max(local.seen, remote.seen)

  let state = winner.state
  let pin = winner.pin
  let validTo = winner.valid_to

  // OR-Set remove-wins: tombstones always dominate stale LWW writes.
  if (tombstone || local.state === 'tombstoned' || remote.state === 'tombstoned') {
    state = 'tombstoned'
    pin = 0
    const candidates = [local.valid_to, remote.valid_to, tombstone?.created].filter(v => v !== null && v !== undefined && Number.isFinite(v))
    validTo = candidates.length ? Math.min(...candidates) : (tombstone?.created ?? maxSeen)
  }

  return {
    merged: {
      ...winner,
      state,
      pin,
      valid_to: validTo,
      witness_agents: witnesses,
      env_verified: envVerified,
      belief_alpha: beliefAlpha,
      belief_beta: beliefBeta,
      q_value: qValue,
      hlc: maxHlc,
      version: maxVersion,
      created: minCreated,
      seen: maxSeen,
    },
    witnessesExpanded: witnesses.length > local.witness_agents.length,
    remoteWins,
  }
}

function mergeTwoAntibodies(local, remote) {
  const sameId = local.id === remote.id
  const canonicalId = sameId ? local.id : (compareStr(local.id, remote.id) <= 0 ? local.id : remote.id)
  let remoteWins
  if (remote.updated_at !== local.updated_at) {
    remoteWins = remote.updated_at > local.updated_at
  } else {
    const fCmp = compareStr(hash(remote.fix_recipe), hash(local.fix_recipe))
    if (fCmp !== 0) remoteWins = fCmp < 0
    else {
      const rCmp = compareStr(hash(remote.root_cause), hash(local.root_cause))
      remoteWins = rCmp !== 0 ? rCmp < 0 : compareStr(remote.id, local.id) < 0
    }
  }
  const winner = remoteWins ? remote : local
  return {
    id: canonicalId,
    err_sig_hi: local.err_sig_hi,
    err_sig_lo: local.err_sig_lo,
    paths_glob: local.paths_glob,
    root_cause: winner.root_cause || (remoteWins ? local.root_cause : remote.root_cause),
    fix_recipe: winner.fix_recipe || (remoteWins ? local.fix_recipe : remote.fix_recipe),
    git_sha: winner.git_sha ?? (remoteWins ? local.git_sha : remote.git_sha) ?? null,
    q_value: Math.max(local.q_value, remote.q_value),
    hits: Math.max(local.hits, remote.hits),
    updated_at: Math.max(local.updated_at, remote.updated_at),
  }
}

function mergeTwoTombstones(local, remote) {
  const terms = [...new Set([...local.terms, ...remote.terms])].sort(compareStr)
  const ents = [...new Set([...local.entities, ...remote.entities])].sort(compareStr)
  let reason = local.reason
  if (local.reason !== remote.reason) {
    if (!local.reason) reason = remote.reason
    else if (!remote.reason) reason = local.reason
    else reason = compareStr(remote.reason, local.reason) < 0 ? remote.reason : local.reason
  }
  return {
    id: local.id,
    claim_hash: local.claim_hash || remote.claim_hash,
    terms,
    entities: ents,
    reason,
    created: Math.min(local.created, remote.created),
  }
}

function listRawSyncableNodes(store, scope, { sinceHlc = null, includeStack = true } = {}) {
  const cols = tableColumns(store.db, 'node')
  let rows
  if (typeof store.listSyncableNodes === 'function') {
    rows = store.listSyncableNodes(scope, { sinceHlc, includeStack }) ?? []
  } else {
    const filters = ['scope=?']
    const args = [scope]
    if (cols.has('privacy_tier')) filters.push("COALESCE(privacy_tier,'repo') != 'personal'")
    if (cols.has('tx_id')) filters.push('tx_id IS NULL')
    if (!includeStack) filters.push("kind != 'reference'")
    rows = store.db.prepare(`SELECT * FROM node WHERE ${filters.join(' AND ')}`).all(...args)
  }

  return rows.filter(row => {
    if (!row || !row.id) return false
    if (String(row.privacy_tier ?? 'repo').toLowerCase() === 'personal') return false
    if (row.tx_id !== null && row.tx_id !== undefined) return false
    if (!includeStack && row.kind === 'reference') return false
    if (sinceHlc !== null && sinceHlc !== undefined && String(sinceHlc) !== '') {
      if (!row.hlc || compareHlc(row.hlc, sinceHlc) <= 0) return false
    }
    return true
  })
}

function listRawAntibodies(store, scope) {
  if (typeof store.listSyncableAntibodies === 'function') {
    return store.listSyncableAntibodies(scope) ?? []
  }
  if (typeof store.listAntibodies === 'function') {
    return store.listAntibodies(scope) ?? []
  }
  if (!hasTable(store.db, 'antibody')) return []
  return store.db.prepare('SELECT * FROM antibody WHERE scope=?').all(scope)
}

function listRawTombstones(store, scope) {
  if (typeof store.listSyncableTombstones === 'function') {
    return store.listSyncableTombstones(scope) ?? []
  }
  if (typeof store.listTombstones === 'function') {
    return store.listTombstones(scope, 10000) ?? []
  }
  if (!hasTable(store.db, 'tombstone')) return []
  return store.db.prepare('SELECT * FROM tombstone WHERE scope=?').all(scope)
}

function writeNormalizedNode(store, scope, node, cols) {
  const claim = oneLine(redactText(String(node.claim ?? ''))).trim()
  const termsJson = JSON.stringify(termSet(claim, NODE_TERMS))
  const witnessJson = JSON.stringify(node.witness_agents ?? [])
  const existing = store.db.prepare('SELECT id FROM node WHERE id=?').get(node.id)
  const nowTs = numOr(node.seen, typeof store.now === 'function' ? store.now() : Date.now())

  const colVals = {
    scope,
    kind: node.kind,
    claim,
    terms: termsJson,
    anchor: node.anchor ?? null,
    hash: node.hash ?? null,
    source: node.source ?? null,
    seq: node.seq,
    pin: node.pin ? 1 : 0,
    valid_from: node.valid_from,
    valid_to: node.valid_to ?? null,
    recorded_at: node.created,
    weight: 1.0,
    support: 1,
    hits: 0,
    state: node.state,
    created: node.created,
    seen: nowTs,
    superseded_by: node.superseded_by ?? null,
    branch: node.branch ?? '*',
    paths_glob: node.paths_glob ?? null,
    git_sha: node.git_sha ?? null,
    event_time: node.event_time,
    stale_check: 0,
    q_value: node.q_value,
    helpful: 0,
    harmful: 0,
    context_text: '',
    status: node.status,
    stress_reason: node.stress_reason ?? null,
    symbol_hash: node.symbol_hash ?? null,
    lobe_id: node.lobe_id ?? null,
    compiled_guardrail: node.compiled_guardrail ? 1 : 0,
    version: node.version,
    agent_id: node.agent_id,
    belief_alpha: node.belief_alpha,
    belief_beta: node.belief_beta,
    witness_agents: witnessJson,
    env_verified: node.env_verified ? 1 : 0,
    privacy_tier: node.privacy_tier ?? 'repo',
    hlc: node.hlc ?? null,
    tx_id: null,
  }

  const keys = Object.keys(colVals).filter(k => cols.has(k))
  if (existing) {
    const updateKeys = keys.filter(k => k !== 'recorded_at' && k !== 'weight' && k !== 'support' && k !== 'hits' && k !== 'helpful' && k !== 'harmful' && k !== 'stale_check' && k !== 'context_text')
    const sets = updateKeys.map(k => `${k}=?`).join(', ')
    const args = updateKeys.map(k => colVals[k])
    store.db.prepare(`UPDATE node SET ${sets} WHERE id=? AND scope=?`).run(...args, node.id, scope)
  } else {
    const allKeys = ['id', ...keys]
    const placeholders = allKeys.map(() => '?').join(', ')
    const args = [node.id, ...keys.map(k => colVals[k])]
    store.db.prepare(`INSERT INTO node(${allKeys.join(', ')}) VALUES (${placeholders})`).run(...args)
  }

  if (typeof store.indexMentions === 'function') {
    store.indexMentions([{ id: node.id, scope, claim }])
  }
}

function writeNormalizedAntibody(store, scope, ab) {
  if (!hasTable(store.db, 'antibody')) return
  store.db.prepare(`INSERT INTO antibody(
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
    .run(
      ab.id,
      scope,
      ab.err_sig_hi | 0,
      ab.err_sig_lo | 0,
      ab.paths_glob ?? null,
      ab.root_cause,
      ab.fix_recipe,
      ab.git_sha ?? null,
      ab.q_value,
      ab.hits,
      ab.updated_at,
    )
}

function writeNormalizedTombstone(store, scope, tomb) {
  if (!hasTable(store.db, 'tombstone')) return
  store.db.prepare(`INSERT OR REPLACE INTO tombstone(
    id, scope, claim_hash, terms, entities, reason, created)
    VALUES (?,?,?,?,?,?,?)`)
    .run(
      tomb.id,
      scope,
      tomb.claim_hash,
      JSON.stringify(tomb.terms ?? []),
      JSON.stringify(tomb.entities ?? []),
      tomb.reason ?? null,
      tomb.created,
    )
}

/**
 * Deterministic SHA-256 Merkle root over canonical sorted item digests.
 * Empty input produces SHA-256('empty').
 */
export function computeMerkleRoot(items = []) {
  if (!Array.isArray(items) || items.length === 0) return hash('empty')
  const leaves = items.map(item => hash(typeof item === 'string' ? item : canonicalJson(item)))
  leaves.sort(compareStr)
  let level = leaves
  while (level.length > 1) {
    const next = []
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i]
      const right = i + 1 < level.length ? level[i + 1] : left
      next.push(hash(`${left}:${right}`))
    }
    level = next
  }
  return level[0]
}

/**
 * Export a canonical, redacted, privacy-filtered Merkle-CRDT delta pack for a project scope.
 */
export function exportCrdtDelta(store, scope, { sinceHlc = null, includeStack = true, sourceAgent = 'dsh' } = {}) {
  if (!store || !scope) throw new Error('exportCrdtDelta requires store and scope')

  const nodes = listRawSyncableNodes(store, scope, { sinceHlc, includeStack })
    .map(normalizeNodeForSync)
    .filter(n => n.privacy_tier !== 'personal')
    .sort((a, b) => compareStr(a.id, b.id))

  const antibodies = listRawAntibodies(store, scope)
    .map(normalizeAntibodyForSync)
    .sort((a, b) => compareStr(a.id, b.id))

  const tombstones = listRawTombstones(store, scope)
    .map(normalizeTombstoneForSync)
    .sort((a, b) => compareStr(a.id, b.id))

  const merkleRoot = computeMerkleRoot(buildDeltaMerkleItems({ nodes, antibodies, tombstones }))
  const exportedAt = typeof store.now === 'function' ? store.now() : Date.now()

  return {
    version: '1.0',
    scope,
    sourceAgent: String(sourceAgent || 'dsh'),
    exportedAt,
    sinceHlc: sinceHlc ?? null,
    nodes,
    antibodies,
    tombstones,
    merkleRoot,
  }
}

/**
 * Merge a Merkle-CRDT delta pack into `store` with OR-Set remove-wins dominance,
 * HLC LWW resolution (with deterministic tie-breaking), idempotent witness/belief union,
 * and optional Merkle integrity verification.
 */
export function mergeCrdtDelta(store, scope, deltaPack, { verifyMerkle = true } = {}) {
  if (!store || !scope) throw new Error('mergeCrdtDelta requires store and scope')
  if (!deltaPack || typeof deltaPack !== 'object') {
    throw new Error('mergeCrdtDelta requires a valid deltaPack object')
  }

  const incomingNodesRaw = Array.isArray(deltaPack.nodes) ? deltaPack.nodes : []
  const incomingAntibodiesRaw = Array.isArray(deltaPack.antibodies) ? deltaPack.antibodies : []
  const incomingTombstonesRaw = Array.isArray(deltaPack.tombstones) ? deltaPack.tombstones : []

  if (verifyMerkle) {
    const expected = computeMerkleRoot(buildDeltaMerkleItems({
      nodes: incomingNodesRaw,
      antibodies: incomingAntibodiesRaw,
      tombstones: incomingTombstonesRaw,
    }))
    if (typeof deltaPack.merkleRoot !== 'string' || deltaPack.merkleRoot !== expected) {
      throw new Error(`CRDT Merkle root mismatch: expected ${expected}, got ${deltaPack.merkleRoot}`)
    }
  }

  let applied = 0
  let skipped = 0
  let mergedWitnesses = 0
  let tombstoned = 0
  let antibodiesMerged = 0
  let mutated = false

  const cols = tableColumns(store.db, 'node')

  const execute = () => {
    // 1. Merge tombstones first (OR-Set remove-wins dominance).
    const tombById = new Map()
    const tombByClaimHash = new Map()
    const registerTomb = tomb => {
      tombById.set(tomb.id, tomb)
      if (tomb.claim_hash) tombByClaimHash.set(tomb.claim_hash, tomb)
    }

    for (const row of listRawTombstones(store, scope)) {
      registerTomb(normalizeTombstoneForSync(row))
    }

    for (const rawTomb of incomingTombstonesRaw) {
      if (!rawTomb || !rawTomb.id) { skipped++; continue }
      const incoming = normalizeTombstoneForSync(rawTomb)
      const local = tombById.get(incoming.id)
      if (!local) {
        writeNormalizedTombstone(store, scope, incoming)
        registerTomb(incoming)
        tombstoned++
        mutated = true
      } else {
        const merged = mergeTwoTombstones(local, incoming)
        if (canonicalJson(merged) !== canonicalJson(local)) {
          writeNormalizedTombstone(store, scope, merged)
          registerTomb(merged)
          mutated = true
        } else {
          skipped++
        }
      }
    }

    // 2. Load local nodes (strictly ignoring personal notes for sync safety).
    const localRows = store.db.prepare('SELECT * FROM node WHERE scope=?').all(scope)
    const localById = new Map()
    const localPersonalIds = new Set()
    for (const row of localRows) {
      if (String(row.privacy_tier ?? 'repo').toLowerCase() === 'personal') {
        localPersonalIds.add(String(row.id))
        continue
      }
      if (row.tx_id !== null && row.tx_id !== undefined) continue
      localById.set(String(row.id), normalizeNodeForSync(row))
    }

    // 3. Ensure tombstones dominate ALL existing local syncable nodes.
    for (const [nodeId, localNode] of localById) {
      const tomb = isTombstonedBy(scope, nodeId, localNode.claim, tombById, tombByClaimHash)
      if (tomb && (localNode.state !== 'tombstoned' || localNode.pin !== 0)) {
        const candidates = [localNode.valid_to, tomb.created].filter(v => v !== null && v !== undefined && Number.isFinite(v))
        const updated = {
          ...localNode,
          state: 'tombstoned',
          pin: 0,
          valid_to: candidates.length ? Math.min(...candidates) : tomb.created,
        }
        writeNormalizedNode(store, scope, updated, cols)
        localById.set(nodeId, updated)
        tombstoned++
        mutated = true
      }
    }

    // 4. Merge incoming nodes.
    for (const rawNode of incomingNodesRaw) {
      if (!rawNode || !rawNode.id) { skipped++; continue }
      // Defense-in-depth: never import personal or uncommitted shadow nodes.
      if (String(rawNode.privacy_tier ?? 'repo').toLowerCase() === 'personal') { skipped++; continue }
      if (rawNode.tx_id !== null && rawNode.tx_id !== undefined) { skipped++; continue }
      if (localPersonalIds.has(String(rawNode.id))) { skipped++; continue }

      const incoming = normalizeNodeForSync(rawNode)
      const local = localById.get(incoming.id)
      const tomb = isTombstonedBy(scope, incoming.id, incoming.claim, tombById, tombByClaimHash)
        || (local ? isTombstonedBy(scope, local.id, local.claim, tombById, tombByClaimHash) : null)

      if (!local) {
        let toInsert = incoming
        if (tomb || incoming.state === 'tombstoned') {
          const candidates = [incoming.valid_to, tomb?.created].filter(v => v !== null && v !== undefined && Number.isFinite(v))
          toInsert = {
            ...incoming,
            state: 'tombstoned',
            pin: 0,
            valid_to: candidates.length ? Math.min(...candidates) : (tomb?.created ?? incoming.seen),
          }
          tombstoned++
        }
        writeNormalizedNode(store, scope, toInsert, cols)
        localById.set(toInsert.id, toInsert)
        applied++
        mutated = true
        continue
      }

      const { merged, witnessesExpanded } = mergeTwoNodes(local, incoming, tomb)
      if (canonicalJson(merged) !== canonicalJson(local)) {
        writeNormalizedNode(store, scope, merged, cols)
        localById.set(merged.id, merged)
        applied++
        if (witnessesExpanded) mergedWitnesses++
        if (merged.state === 'tombstoned' && local.state !== 'tombstoned') tombstoned++
        mutated = true
      } else {
        skipped++
      }
    }

    // 5. Merge antibodies idempotently by id OR (err_sig_hi, err_sig_lo, paths_glob).
    const abById = new Map()
    const abBySig = new Map()
    const sigKey = ab => `${ab.err_sig_hi | 0}:${ab.err_sig_lo | 0}:${ab.paths_glob ?? ''}`
    const registerAb = ab => {
      abById.set(ab.id, ab)
      abBySig.set(sigKey(ab), ab)
    }

    for (const row of listRawAntibodies(store, scope)) {
      registerAb(normalizeAntibodyForSync(row))
    }

    for (const rawAb of incomingAntibodiesRaw) {
      if (!rawAb || !rawAb.id) { skipped++; continue }
      const incoming = normalizeAntibodyForSync(rawAb)
      if (!incoming.root_cause || !incoming.fix_recipe) { skipped++; continue }
      const local = abById.get(incoming.id) ?? abBySig.get(sigKey(incoming)) ?? null
      if (!local) {
        writeNormalizedAntibody(store, scope, incoming)
        registerAb(incoming)
        antibodiesMerged++
        mutated = true
      } else {
        const merged = mergeTwoAntibodies(local, incoming)
        if (canonicalJson(merged) !== canonicalJson(local)) {
          if (merged.id !== local.id && hasTable(store.db, 'antibody')) {
            store.db.prepare('DELETE FROM antibody WHERE id=? AND scope=?').run(local.id, scope)
            abById.delete(local.id)
          }
          writeNormalizedAntibody(store, scope, merged)
          registerAb(merged)
          antibodiesMerged++
          mutated = true
        } else {
          skipped++
        }
      }
    }

    if (mutated && typeof store.bumpGraphEpoch === 'function') {
      store.bumpGraphEpoch()
    }
  }

  if (typeof store.tx === 'function') {
    store.tx(execute)
  } else {
    execute()
  }

  // Compute canonical post-merge Merkle root over this store's syncable state.
  const postNodes = listRawSyncableNodes(store, scope, { sinceHlc: null, includeStack: true })
    .map(normalizeNodeForSync)
    .filter(n => n.privacy_tier !== 'personal')
    .sort((a, b) => compareStr(a.id, b.id))
  const postAntibodies = listRawAntibodies(store, scope)
    .map(normalizeAntibodyForSync)
    .sort((a, b) => compareStr(a.id, b.id))
  const postTombstones = listRawTombstones(store, scope)
    .map(normalizeTombstoneForSync)
    .sort((a, b) => compareStr(a.id, b.id))
  const merkleRoot = computeMerkleRoot(buildDeltaMerkleItems({
    nodes: postNodes,
    antibodies: postAntibodies,
    tombstones: postTombstones,
  }))

  return {
    ok: true,
    applied,
    skipped,
    mergedWitnesses,
    tombstoned,
    antibodiesMerged,
    merkleRoot,
  }
}
