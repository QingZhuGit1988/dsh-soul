/**
 * Zero-dependency MCP stdio JSON-RPC 2.0 server for dsh-soul v4.0.
 * Exposes 8 tools:
 *   - soul_recall, soul_absorb, soul_heal, soul_fork (v3.5 core, enhanced w/ provenance & MESI)
 *   - soul_reflex, soul_check_error, soul_working_frame, soul_tx (v4.0 additions)
 * and 1 dynamic resource (`soul://branch/current`) backed by a dsh-soul SQLite Store.
 *
 * Supports both Content-Length framed and newline-delimited JSON-RPC over stdio.
 * CRITICAL: stdout carries strictly JSON-RPC messages. Never log to stdout.
 */

import { fileURLToPath } from 'node:url'
import { Store } from './store.js'
import { rankedRecall } from './graph-search.js'
import { collectReflexHints, formatReflexBlock } from './reflex.js'
import { matchAntibody, formatAntibodyHint } from './antibody.js'
import { emptyWorkingFrame, mergeWorkingFrame, renderWorkingFrame } from './working-frame.js'
import { bounded, hash, now as clockNow, oneLine, redactText } from './util.js'

const RESOURCE_URI = 'soul://branch/current'
const ALLOWED_KINDS = new Set(['constraint', 'decision', 'artifact', 'progress'])
const DEFAULT_PROTOCOL_VERSION = '2024-11-05'

const TOOL_DEFS = [
  {
    name: 'soul_recall',
    description: 'Recall relevant memories from the dsh-soul graph using contextualized FTS5 + directed PPR (RRF hybrid search).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Query or keywords to recall' },
        limit: { type: 'number', description: 'Maximum memories to return (default 5)' },
        branch: { type: 'string', description: 'Optional branch scope (defaults to active branch)' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'soul_absorb',
    description: 'Record a redacted memory node (decision, constraint, artifact, or progress) in dsh-soul.',
    inputSchema: {
      type: 'object',
      properties: {
        claim: { type: 'string', description: 'Memory claim text to record (redacted before storage)' },
        kind: { type: 'string', enum: ['constraint', 'decision', 'artifact', 'progress'], description: 'Node kind (default decision)' },
        pin: { type: 'boolean', description: 'Whether to pin this node as durable/exempt from pruning' },
        branch: { type: 'string', description: 'Optional branch name (defaults to active branch)' },
        paths_glob: { type: 'string', description: 'Optional file path glob scoping this memory' },
        source: { type: 'string', description: 'Source label (default mcp)' },
        privacy_tier: { type: 'string', enum: ['repo', 'personal'], description: 'Sync privacy tier (default repo)' },
      },
      required: ['claim'],
      additionalProperties: false,
    },
  },
  {
    name: 'soul_heal',
    description: 'Supersede an outdated memory node with a correction and propagate a stressed wave along derived edges.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: 'ID of the outdated node to heal' },
        correction: { type: 'string', description: 'Corrected claim text' },
        branch: { type: 'string', description: 'Optional branch name (defaults to target node or active branch)' },
      },
      required: ['nodeId', 'correction'],
      additionalProperties: false,
    },
  },
  {
    name: 'soul_fork',
    description: 'Fork an O(1) Copy-on-Write memory branch (paired with Git branches) and switch the active branch.',
    inputSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string', description: 'New child branch name' },
        parentBranch: { type: 'string', description: 'Parent branch name (default "*")' },
        label: { type: 'string', description: 'Optional human-readable label for the branch' },
      },
      required: ['branch'],
      additionalProperties: false,
    },
  },
  {
    name: 'soul_reflex',
    description: 'Return high-priority constraints and corrections matching touched file paths or symbols.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Touched file paths' },
        symbols: { type: 'array', items: { type: 'string' }, description: 'Touched code symbols' },
        branch: { type: 'string', description: 'Optional branch scope (defaults to active branch)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'soul_check_error',
    description: 'Match an error message or stack trace against stored SimHash error antibodies.',
    inputSchema: {
      type: 'object',
      properties: {
        errorText: { type: 'string', description: 'Raw error message or stack trace' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Optional relevant file paths' },
        maxDistance: { type: 'number', description: 'Maximum Hamming distance (default 4)' },
      },
      required: ['errorText'],
      additionalProperties: false,
    },
  },
  {
    name: 'soul_working_frame',
    description: 'Read or update the compact Plane-1 working_frame (goal, dead_ends, hypotheses, surface).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'update', 'clear'], description: 'Operation to perform (default get)' },
        session: { type: 'string', description: 'Session identifier (default mcp-default)' },
        goal: { type: 'string', description: 'Optional active goal to set' },
        deadEnd: { type: 'string', description: 'Optional dead end to append' },
        hypothesis: { type: 'string', description: 'Optional hypothesis to append' },
        path: { type: 'string', description: 'Optional active surface file path to append' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'soul_tx',
    description: 'Drive speculative MemTX cognitive transactions (begin, stage, commit, rollback, list).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['begin', 'stage', 'commit', 'rollback', 'list'], description: 'Transaction action' },
        txId: { type: 'string', description: 'Transaction ID (for stage/commit/rollback)' },
        claim: { type: 'string', description: 'Shadow node claim text (for stage)' },
        kind: { type: 'string', enum: ['constraint', 'decision', 'artifact', 'progress'], description: 'Shadow node kind (for stage)' },
        reason: { type: 'string', description: 'Reason for commit or rollback' },
        deadEndRecipe: { type: 'string', description: 'Optional dead-end recipe recorded as antibody on rollback' },
        evidence: { type: 'object', description: 'Objective commit evidence gate (testPass, gitCommit, humanConfirmed, force, supersededIds)' },
        parentBranch: { type: 'string', description: 'Parent branch for begin (default active branch)' },
        label: { type: 'string', description: 'Optional label for begin' },
        errorText: { type: 'string', description: 'Optional error text recorded as antibody on rollback' },
        pathsGlob: { type: 'string', description: 'Optional paths_glob for staged node or rollback antibody' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
]

function branchMetaKey(scope) {
  return `mcp:branches:${scope}`
}

function hasNodeColumn(db, name) {
  try {
    return db.prepare('PRAGMA table_info(node)').all().some(col => col.name === name)
  } catch {
    return false
  }
}

function safeClaimText(raw, limit = 400) {
  return bounded(oneLine(redactText(String(raw ?? '').trim())), limit)
}

function readMetaBranches(store, scope) {
  if (typeof store.readMeta !== 'function') return []
  const raw = store.readMeta(branchMetaKey(scope))
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function listAllBranches(store, scope) {
  if (typeof store.listBranches === 'function') {
    const rows = store.listBranches(scope)
    if (Array.isArray(rows) && rows.length) return rows
  }
  const metaBranches = readMetaBranches(store, scope)
  if (metaBranches.some(b => b?.branch_id === '*')) return metaBranches
  return [{ scope, branch_id: '*', parent_branch_id: null, label: 'root', created_at: 0 }, ...metaBranches]
}

function sanitizeBranch(value, fallback = '*') {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed || fallback
}

function sanitizeAgentId(value, fallback = 'mcp') {
  if (typeof value !== 'string') return fallback
  const trimmed = oneLine(value.trim())
  return trimmed ? bounded(trimmed, 64) : fallback
}

function uriToPath(uri) {
  if (typeof uri !== 'string') return null
  if (uri.startsWith('file://')) {
    try { return fileURLToPath(uri) } catch { return null }
  }
  return uri
}

function formatNodeLine(node, score = null, stressedPrefix = '', badge = '') {
  const status = node.status ?? (node.state === 'active' ? 'healthy' : node.state)
  const meta = [`kind=${node.kind}`, `status=${status}`, `branch=${node.branch ?? '*'}`]
  if (node.pin) meta.push('pinned')
  if (node.agent_id) meta.push(`agent=${node.agent_id}`)
  if (score !== null && Number.isFinite(score)) meta.push(`score=${Number(score).toFixed(4)}`)
  const badgePrefix = badge ? `${badge} ` : ''
  return `- [${node.id}] (${meta.join(', ')}) ${badgePrefix}${stressedPrefix}${node.claim}`
}

function stressedPrefixFor(node, healer) {
  if (typeof healer?.formatStressedPrefix === 'function') return healer.formatStressedPrefix(node)
  return node?.status === 'stressed' ? '[已存疑·待核实源码] ' : ''
}

function parseFramedMessages(state) {
  const messages = []
  while (state.buffer.length > 0) {
    let start = 0
    while (start < state.buffer.length && (state.buffer[start] === 0x0d || state.buffer[start] === 0x0a)) {
      start++
    }
    if (start > 0) {
      state.buffer = state.buffer.subarray(start)
      if (state.buffer.length === 0) break
    }

    const headPreview = state.buffer.subarray(0, Math.min(state.buffer.length, 32)).toString('ascii')
    if (/^content-length\s*:/i.test(headPreview) || /^content-type\s*:/i.test(headPreview)) {
      let sepIdx = state.buffer.indexOf('\r\n\r\n')
      let sepLen = 4
      if (sepIdx === -1) {
        sepIdx = state.buffer.indexOf('\n\n')
        sepLen = 2
      }
      if (sepIdx === -1) break
      const headerText = state.buffer.subarray(0, sepIdx).toString('ascii')
      const match = headerText.match(/content-length\s*:\s*(\d+)/i)
      if (!match) {
        state.buffer = state.buffer.subarray(sepIdx + sepLen)
        state.framing = 'content-length'
        messages.push({ parseError: true })
        continue
      }
      const len = Number(match[1])
      const bodyStart = sepIdx + sepLen
      if (state.buffer.length < bodyStart + len) break
      const raw = state.buffer.subarray(bodyStart, bodyStart + len).toString('utf8')
      state.buffer = state.buffer.subarray(bodyStart + len)
      state.framing = 'content-length'
      messages.push({ raw })
      continue
    }

    const nlIdx = state.buffer.indexOf(0x0a)
    if (nlIdx === -1) break
    const raw = state.buffer.subarray(0, nlIdx).toString('utf8').trim()
    state.buffer = state.buffer.subarray(nlIdx + 1)
    if (!raw) continue
    state.framing = 'ndjson'
    messages.push({ raw })
  }
  return messages
}

function resolveInitialContext({ dbPath, scope, branch, cwd, store }) {
  // Fast path: explicit dbPath/store and explicit scope require no resolver I/O.
  if ((store || dbPath) && scope) {
    return {
      dbPath,
      scope,
      branch: sanitizeBranch(branch, '*'),
      scopeExplicit: true,
    }
  }
  return {
    dbPath,
    scope: scope || null,
    branch: branch || null,
    cwd: cwd || process.cwd(),
    scopeExplicit: Boolean(scope),
  }
}

/**
 * Create a zero-dependency MCP JSON-RPC 2.0 server backed by a dsh-soul Store.
 */
export function createMcpServer({
  dbPath = null,
  scope = null,
  branch = null,
  cwd = null,
  name = 'dsh-soul',
  version = '4.0.0',
  store = null,
  sessionId = null,
} = {}) {
  const initCtx = resolveInitialContext({ dbPath, scope, branch, cwd, store })
  let activeScope = initCtx.scope || 'default'
  let activeBranch = sanitizeBranch(initCtx.branch, '*')
  let activeDbPath = initCtx.dbPath
  const scopeExplicit = initCtx.scopeExplicit
  let activeAgentId = 'mcp'
  let activeSessionId = sessionId || `mcp-${hash(`${activeScope}\u0000${clockNow()}\u0000${Math.random()}`).slice(0, 8)}`
  let ownsStore = !store
  let activeStore = store || (activeDbPath ? new Store(activeDbPath, { rankedRecall: true }) : null)

  let healerPromise = null
  let v4ModsPromise = null
  let activeStop = null

  const loadHealer = async () => {
    if (!healerPromise) healerPromise = import('./healer.js').catch(() => null)
    return healerPromise
  }

  const loadV4Mods = async () => {
    if (!v4ModsPromise) {
      v4ModsPromise = Promise.all([
        import('./scope-resolver.js').catch(() => null),
        import('./mesi.js').catch(() => null),
        import('./mem-tx.js').catch(() => null),
        import('./consensus.js').catch(() => null),
      ]).then(([scopeResolver, mesi, memTx, consensus]) => ({
        scopeResolver,
        mesi,
        memTx,
        consensus,
      }))
    }
    return v4ModsPromise
  }

  const ensureStore = async (hintCwd = null) => {
    if (activeStore && (scopeExplicit || !hintCwd)) return activeStore
    const mods = await loadV4Mods()
    const targetCwd = hintCwd || cwd || process.cwd()
    const repo = mods.scopeResolver?.resolveRepoContext
      ? mods.scopeResolver.resolveRepoContext(targetCwd)
      : null

    if (!scopeExplicit && repo?.scope) activeScope = repo.scope
    if (!branch && repo?.branch && activeBranch === '*') activeBranch = repo.branch
    if (!activeDbPath && repo?.defaultDbPath) activeDbPath = repo.defaultDbPath

    if (!activeStore) {
      if (!activeDbPath) {
        throw new Error('createMcpServer requires dbPath, store, or resolvable repo context (DSH_HOME)')
      }
      activeStore = new Store(activeDbPath, { rankedRecall: true })
      ownsStore = true
    }
    return activeStore
  }

  // Eagerly resolve when no store/dbPath was provided at construction is deferred to first call;
  // callers passing dbPath or store already have activeStore synchronously ready.
  const countOpenTx = s => {
    if (!s || typeof s.listMemTx !== 'function') return 0
    try {
      const rows = s.listMemTx(activeScope, { state: 'open', limit: 200 })
      return Array.isArray(rows) ? rows.length : 0
    } catch {
      return 0
    }
  }

  const countPendingMesi = s => {
    if (!s?.db) return 0
    try {
      const row = s.db.prepare(
        'SELECT COUNT(*) AS cnt FROM mesi_event WHERE scope = ? AND target_session = ? AND delivered = 0',
      ).get(activeScope, activeSessionId)
      return Number(row?.cnt ?? 0)
    } catch {
      return 0
    }
  }

  const buildBranchResource = s => {
    const hasStatus = hasNodeColumn(s.db, 'status')
    const hasStressReason = hasNodeColumn(s.db, 'stress_reason')
    const hasTxId = hasNodeColumn(s.db, 'tx_id')
    const branchFilter = activeBranch !== '*' ? "AND branch IN ('*', ?)" : "AND branch = '*'"
    const txFilter = hasTxId ? 'AND tx_id IS NULL' : ''
    const params = activeBranch !== '*' ? [activeScope, activeBranch] : [activeScope]

    const countsRow = s.db.prepare(`
      SELECT
        COUNT(*) AS total,
        COUNT(CASE WHEN state = 'active' AND valid_to IS NULL ${txFilter} THEN 1 END) AS active,
        COUNT(CASE WHEN state = 'active' AND valid_to IS NULL ${txFilter} AND pin = 1 THEN 1 END) AS pinned,
        ${hasStatus ? `COUNT(CASE WHEN state = 'active' AND valid_to IS NULL ${txFilter} AND status = 'stressed' THEN 1 END)` : '0'} AS stressed
      FROM node
      WHERE scope = ? ${branchFilter}
    `).get(...params)

    const recentRows = s.db.prepare(`
      SELECT id, kind, claim, branch, pin, state, valid_to, q_value, seen
        ${hasStatus ? ', status' : ''}
        ${hasStressReason ? ', stress_reason' : ''}
      FROM node
      WHERE scope = ? AND state = 'active' AND valid_to IS NULL ${txFilter} ${branchFilter}
      ORDER BY pin DESC, seen DESC
      LIMIT 10
    `).all(...params)

    const branches = listAllBranches(s, activeScope)
    return {
      scope: activeScope,
      branch: activeBranch,
      agentId: activeAgentId,
      openTxCount: countOpenTx(s),
      pendingMesiCount: countPendingMesi(s),
      counts: {
        active: countsRow?.active ?? 0,
        pinned: countsRow?.pinned ?? 0,
        stressed: countsRow?.stressed ?? 0,
        total: countsRow?.total ?? 0,
      },
      branches,
      recentNodes: recentRows.map(row => ({
        id: row.id,
        kind: row.kind,
        claim: row.claim,
        branch: row.branch ?? '*',
        pin: Boolean(row.pin),
        status: hasStatus ? (row.status ?? 'healthy') : 'healthy',
        stress_reason: hasStressReason ? (row.stress_reason ?? null) : null,
        q_value: row.q_value ?? 0.5,
        seen: row.seen,
      })),
    }
  }

  const withMesiDrain = (s, mods, result) => {
    if (!mods?.mesi?.drainInvalidations || typeof s.drainMesiEvents !== 'function') {
      return result
    }
    let drained
    try {
      drained = mods.mesi.drainInvalidations(s, activeScope, activeSessionId, { limit: 4 })
    } catch {
      return result
    }
    if (!drained?.events?.length) return result

    const nextContent = Array.isArray(result.content) ? result.content.map(c => ({ ...c })) : []
    if (drained.formatted) {
      if (nextContent.length && nextContent[0].type === 'text') {
        nextContent[0].text = `${nextContent[0].text}\n\n${drained.formatted}`
      } else {
        nextContent.push({ type: 'text', text: drained.formatted })
      }
    }
    return {
      ...result,
      content: nextContent,
      meta: {
        ...(result.meta && typeof result.meta === 'object' ? result.meta : {}),
        agentId: activeAgentId,
        mesiInvalidations: drained.events,
      },
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null
    const { id, method, params } = msg
    const hasId = id !== undefined && id !== null

    const ok = result => (hasId ? { jsonrpc: '2.0', id, result } : null)
    const err = (code, message) => (hasId ? { jsonrpc: '2.0', id, error: { code, message } } : null)

    try {
      if (method === 'initialize') {
        if (typeof params?.clientInfo?.name === 'string' && params.clientInfo.name.trim()) {
          activeAgentId = sanitizeAgentId(params.clientInfo.name, 'mcp')
          if (!sessionId) {
            activeSessionId = `mcp-${activeAgentId}`
          }
        }
        const rootHint = uriToPath(params?.rootUri)
          || uriToPath(params?.workspaceFolders?.[0]?.uri)
          || null
        if (rootHint && !scopeExplicit) {
          const mods = await loadV4Mods()
          const repo = mods.scopeResolver?.resolveRepoContext?.(rootHint)
          if (repo?.scope) activeScope = repo.scope
          if (!branch && repo?.branch && activeBranch === '*') activeBranch = repo.branch
          if (!activeDbPath && repo?.defaultDbPath && !activeStore) activeDbPath = repo.defaultDbPath
        }
        const protocolVersion = typeof params?.protocolVersion === 'string'
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION
        return ok({
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: { name, version },
        })
      }

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null
      }

      if (method === 'ping') {
        return ok({})
      }

      if (method === 'roots/list') {
        const s = await ensureStore()
        return ok({
          roots: [{ uri: RESOURCE_URI, name: `${activeScope}@${activeBranch}` }],
          scope: activeScope,
          branch: activeBranch,
          agentId: activeAgentId,
          ready: Boolean(s),
        })
      }

      if (method === 'tools/list') {
        return ok({ tools: TOOL_DEFS })
      }

      if (method === 'resources/list') {
        return ok({
          resources: [{
            uri: RESOURCE_URI,
            name: 'Current dsh-soul Branch',
            description: 'Active, pinned, and stressed counts, branch list, agent provenance, open MemTX count, pending MESI count, and recent key nodes.',
            mimeType: 'application/json',
          }],
        })
      }

      if (method === 'resources/read') {
        const uri = params?.uri
        if (uri !== RESOURCE_URI) return err(-32002, `Resource not found: ${uri}`)
        const s = await ensureStore()
        return ok({
          contents: [{
            uri: RESOURCE_URI,
            mimeType: 'application/json',
            text: JSON.stringify(buildBranchResource(s), null, 2),
          }],
        })
      }

      if (method === 'tools/call') {
        const toolName = params?.name
        const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
        const s = await ensureStore()
        const mods = await loadV4Mods()

        if (toolName === 'soul_recall') {
          const query = String(args.query ?? '').trim()
          if (!query) return err(-32602, 'query must be a non-empty string')
          const rawLimit = Number(args.limit)
          const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 5
          const targetBranch = sanitizeBranch(args.branch, activeBranch)
          const healer = await loadHealer()

          let mode = 'rrf-2ch'
          let entries = []
          try {
            const res = rankedRecall(s, activeScope, query, {
              limit,
              branch: targetBranch,
              includeSuperseded: false,
              includeRetired: false,
            })
            mode = res.mode ?? 'rrf-2ch'
            entries = (res.items ?? []).map(item => ({
              node: item.node,
              score: item.finalScore ?? item.score ?? null,
            }))
          } catch {
            mode = 'searchNodes-fallback'
            const rows = s.searchNodes(activeScope, query, limit, {
              branch: targetBranch,
              includeSuperseded: false,
              includeRetired: false,
            })
            entries = rows.map(node => ({ node, score: null }))
          }

          if (entries.length && mods.mesi?.recordSessionReads && typeof s.recordMesiRead === 'function') {
            try {
              mods.mesi.recordSessionReads(
                s,
                activeScope,
                activeSessionId,
                activeAgentId,
                entries.map(e => e.node),
              )
            } catch { /* non-fatal */ }
          }

          if (!entries.length) {
            return ok(withMesiDrain(s, mods, {
              content: [{ type: 'text', text: 'No matching dsh-soul memories found.' }],
              isError: false,
              meta: { agentId: activeAgentId },
            }))
          }

          const lines = entries.map(({ node, score }) => {
            const badge = mods.consensus?.formatConsensusBadge?.(node) || ''
            return formatNodeLine(node, score, stressedPrefixFor(node, healer), badge)
          })
          return ok(withMesiDrain(s, mods, {
            content: [{
              type: 'text',
              text: `Found ${entries.length} memory node(s) on branch "${targetBranch}" (${mode}):\n${lines.join('\n')}`,
            }],
            isError: false,
            meta: { agentId: activeAgentId, mode, count: entries.length },
          }))
        }

        if (toolName === 'soul_absorb') {
          const rawClaim = String(args.claim ?? '').trim()
          if (!rawClaim) return err(-32602, 'claim must be a non-empty string')
          const claim = safeClaimText(rawClaim, 400)
          const kind = ALLOWED_KINDS.has(args.kind) ? args.kind : 'decision'
          const pin = Boolean(args.pin)
          const targetBranch = sanitizeBranch(args.branch, activeBranch)
          const pathsGlob = typeof args.paths_glob === 'string' && args.paths_glob.trim()
            ? bounded(oneLine(args.paths_glob.trim()), 200)
            : null
          const source = typeof args.source === 'string' && args.source.trim()
            ? bounded(oneLine(args.source.trim()), 64)
            : activeAgentId
          const privacyTier = args.privacy_tier === 'personal' ? 'personal' : 'repo'
          const ts = typeof s.now === 'function' ? s.now() : clockNow()
          const hlc = mods.mesi?.createHlcClock && mods.mesi?.tickHlc
            ? mods.mesi.tickHlc(mods.mesi.createHlcClock(activeAgentId), ts)
            : null

          const nodeId = hash(`${activeScope}\u0000${targetBranch}\u0000${kind}\u0000${claim}`).slice(0, 16)
          const node = {
            id: nodeId,
            kind,
            claim,
            branch: targetBranch,
            paths_glob: pathsGlob,
            pin,
            source,
            agent_id: activeAgentId,
            privacy_tier: privacyTier,
            ...(hlc ? { hlc } : {}),
          }
          s.recordNodes(activeScope, { nodes: [node] })

          if (mods.consensus?.recordAgentBelief && typeof s.updateNodeBelief === 'function') {
            try {
              const stored = typeof s.nodeRow === 'function' ? (s.nodeRow(nodeId) ?? node) : node
              mods.consensus.recordAgentBelief(s, activeScope, stored, {
                agentId: activeAgentId,
                domain: kind,
                positive: true,
                envVerified: false,
                hlc,
              })
            } catch { /* non-fatal */ }
          }

          return ok(withMesiDrain(s, mods, {
            content: [{
              type: 'text',
              text: `Absorbed node ${nodeId} (${kind}${pin ? ', pinned' : ''}, agent=${activeAgentId}) on branch "${targetBranch}": ${claim}`,
            }],
            isError: false,
            meta: { nodeId, agentId: activeAgentId, branch: targetBranch, hlc },
          }))
        }

        if (toolName === 'soul_heal') {
          const nodeId = String(args.nodeId ?? '').trim()
          const rawCorrection = String(args.correction ?? '').trim()
          if (!nodeId || !rawCorrection) return err(-32602, 'nodeId and correction must be non-empty strings')

          const oldNode = s.nodeRow(nodeId)
          if (!oldNode || oldNode.scope !== activeScope) {
            return err(-32000, `Node not found: ${nodeId}`)
          }

          const correction = safeClaimText(rawCorrection, 400)
          const targetBranch = typeof args.branch === 'string' && args.branch.trim()
            ? args.branch.trim()
            : (oldNode.branch ?? activeBranch)
          const ts = typeof s.now === 'function' ? s.now() : clockNow()
          const hlc = mods.mesi?.createHlcClock && mods.mesi?.tickHlc
            ? mods.mesi.tickHlc(mods.mesi.createHlcClock(activeAgentId), ts)
            : null
          const newId = hash(`${activeScope}\u0000${targetBranch}\u0000${oldNode.kind}\u0000${correction}`).slice(0, 16)
          const newNode = {
            id: newId,
            kind: oldNode.kind,
            claim: correction,
            anchor: oldNode.anchor ?? null,
            paths_glob: oldNode.paths_glob ?? null,
            branch: targetBranch,
            pin: Boolean(oldNode.pin),
            source: 'correction',
            agent_id: activeAgentId,
            ...(hlc ? { hlc } : {}),
          }

          s.recordNodes(activeScope, {
            nodes: [newNode],
            edges: [{ src: newId, dst: nodeId, rel: 'supersedes', w: 1 }],
          })
          s.supersede(nodeId, ts, newId)

          const healer = await loadHealer()
          let quarantinedIds = [nodeId]
          let stressedIds = []
          if (typeof healer?.propagateSelfHealWave === 'function') {
            const wave = healer.propagateSelfHealWave(s, activeScope, newNode, [oldNode], { now: ts })
            quarantinedIds = wave?.quarantinedIds ?? quarantinedIds
            stressedIds = wave?.stressedIds ?? []
          } else if (typeof s.setNodeStatus === 'function') {
            s.setNodeStatus(nodeId, 'quarantined', `superseded_by:${newId}`)
          } else if (hasNodeColumn(s.db, 'status')) {
            const hasReason = hasNodeColumn(s.db, 'stress_reason')
            if (hasReason) {
              s.db.prepare("UPDATE node SET status='quarantined', stress_reason=? WHERE id=?")
                .run(`superseded_by:${newId}`, nodeId)
            } else {
              s.db.prepare("UPDATE node SET status='quarantined' WHERE id=?").run(nodeId)
            }
          }

          let broadcastCount = 0
          if (mods.mesi?.broadcastInvalidation && typeof s.enqueueMesiEvent === 'function') {
            try {
              const res = mods.mesi.broadcastInvalidation(s, activeScope, {
                sourceAgent: activeAgentId,
                sourceSession: activeSessionId,
                nodeIds: [nodeId, ...stressedIds],
                reason: `superseded_by:${newId}`,
                hlc,
              })
              broadcastCount = Number(res?.eventCount ?? 0)
            } catch { /* non-fatal */ }
          }

          return ok(withMesiDrain(s, mods, {
            content: [{
              type: 'text',
              text: `Healed ${nodeId} -> ${newId} (quarantined: ${quarantinedIds.length}, stressed: ${stressedIds.length}, mesiBroadcast: ${broadcastCount})`,
            }],
            isError: false,
            meta: { oldNodeId: nodeId, newNodeId: newId, agentId: activeAgentId, broadcastCount },
          }))
        }

        if (toolName === 'soul_fork') {
          const targetBranch = String(args.branch ?? '').trim()
          if (!targetBranch) return err(-32602, 'branch must be a non-empty string')
          const parentBranch = sanitizeBranch(args.parentBranch, '*')
          const label = args.label === null || args.label === undefined
            ? null
            : bounded(oneLine(String(args.label).trim()), 120) || null

          let created = null
          if (typeof s.forkBranch === 'function') {
            created = s.forkBranch(activeScope, targetBranch, parentBranch, label)
          } else {
            const existing = readMetaBranches(s, activeScope)
            const entry = {
              scope: activeScope,
              branch_id: targetBranch,
              parent_branch_id: parentBranch,
              label,
              created_at: typeof s.now === 'function' ? s.now() : clockNow(),
            }
            const next = existing.filter(b => b?.branch_id !== targetBranch)
            next.push(entry)
            s.writeMeta(branchMetaKey(activeScope), JSON.stringify(next))
            created = entry
          }

          activeBranch = targetBranch
          return ok(withMesiDrain(s, mods, {
            content: [{
              type: 'text',
              text: `Forked branch "${targetBranch}" from "${parentBranch}"${label ? ` (${label})` : ''} and switched active branch.`,
            }],
            isError: false,
            branch: created,
            meta: { agentId: activeAgentId },
          }))
        }

        if (toolName === 'soul_reflex') {
          const paths = Array.isArray(args.paths) ? args.paths.filter(p => typeof p === 'string') : []
          const symbols = Array.isArray(args.symbols) ? args.symbols.filter(x => typeof x === 'string') : []
          const targetBranch = sanitizeBranch(args.branch, activeBranch)
          const hints = collectReflexHints(s, activeScope, {
            paths,
            symbols,
            branch: targetBranch,
            maxItems: 5,
            maxTokens: 200,
          })
          const formatted = formatReflexBlock(hints)
          return ok(withMesiDrain(s, mods, {
            content: [{
              type: 'text',
              text: formatted || 'No matching reflex constraints found.',
            }],
            isError: false,
            meta: { agentId: activeAgentId, count: hints.length, hints },
          }))
        }

        if (toolName === 'soul_check_error') {
          const errorText = String(args.errorText ?? '').trim()
          if (!errorText) return err(-32602, 'errorText must be a non-empty string')
          const paths = Array.isArray(args.paths) ? args.paths.filter(p => typeof p === 'string') : []
          const maxDistance = Number.isFinite(Number(args.maxDistance)) ? Number(args.maxDistance) : 4
          const hits = matchAntibody(s, activeScope, errorText, {
            paths,
            maxDistance,
            limit: 5,
          })
          const lines = hits.map(h => formatAntibodyHint(h)).filter(Boolean)
          return ok(withMesiDrain(s, mods, {
            content: [{
              type: 'text',
              text: lines.length ? lines.join('\n') : 'No matching error antibodies found.',
            }],
            isError: false,
            meta: { agentId: activeAgentId, count: hits.length, hits },
          }))
        }

        if (toolName === 'soul_working_frame') {
          const action = String(args.action ?? 'get').trim().toLowerCase()
          const targetSession = typeof args.session === 'string' && args.session.trim()
            ? bounded(oneLine(args.session.trim()), 120)
            : 'mcp-default'
          const ts = typeof s.now === 'function' ? s.now() : clockNow()

          if (typeof s.getWorkingFrame !== 'function' || typeof s.upsertWorkingFrame !== 'function') {
            return err(-32000, 'working_frame is not supported by this database schema')
          }

          let frame
          if (action === 'clear') {
            frame = emptyWorkingFrame(targetSession)
            frame.updated_at = ts
            frame = s.upsertWorkingFrame(activeScope, targetSession, frame)
          } else if (action === 'update') {
            const prev = s.getWorkingFrame(activeScope, targetSession) || emptyWorkingFrame(targetSession)
            const delta = {
              session: targetSession,
              ...(typeof args.goal === 'string' && args.goal.trim() ? { goal: args.goal.trim() } : {}),
              dead_ends: typeof args.deadEnd === 'string' && args.deadEnd.trim() ? [args.deadEnd.trim()] : [],
              hypotheses: typeof args.hypothesis === 'string' && args.hypothesis.trim() ? [args.hypothesis.trim()] : [],
              active_surface: typeof args.path === 'string' && args.path.trim() ? [args.path.trim()] : [],
            }
            const merged = mergeWorkingFrame(prev, delta, { now: ts })
            frame = s.upsertWorkingFrame(activeScope, targetSession, merged)
          } else if (action === 'get') {
            frame = s.getWorkingFrame(activeScope, targetSession) || emptyWorkingFrame(targetSession)
          } else {
            return err(-32602, `Invalid action "${action}". Expected get, update, or clear.`)
          }

          const rendered = renderWorkingFrame(frame, { maxTokens: 250 })
          return ok(withMesiDrain(s, mods, {
            content: [{
              type: 'text',
              text: rendered || `Working frame for session "${targetSession}" is empty.`,
            }],
            isError: false,
            meta: { agentId: activeAgentId, action, session: targetSession, frame },
          }))
        }

        if (toolName === 'soul_tx') {
          const action = String(args.action ?? '').trim().toLowerCase()
          const memTx = mods.memTx
          if (!memTx) {
            return err(-32000, 'MemTX module (src/mem-tx.js) is unavailable')
          }

          if (action === 'list') {
            const txs = typeof s.listMemTx === 'function' ? s.listMemTx(activeScope) : []
            return ok(withMesiDrain(s, mods, {
              content: [{
                type: 'text',
                text: JSON.stringify(txs, null, 2),
              }],
              isError: false,
              meta: { agentId: activeAgentId, transactions: txs },
            }))
          }

          if (action === 'begin') {
            const parentBranch = sanitizeBranch(args.parentBranch, activeBranch)
            const res = memTx.beginCognitiveTx(s, activeScope, {
              agentId: activeAgentId,
              sessionId: activeSessionId,
              parentBranch,
              label: typeof args.label === 'string' ? args.label : null,
            })
            return ok(withMesiDrain(s, mods, {
              content: [{
                type: 'text',
                text: `Opened MemTX ${res.txId} on shadow branch "${res.branchId}" (parent: "${res.parentBranch}").`,
              }],
              isError: false,
              meta: { agentId: activeAgentId, tx: res },
            }))
          }

          const txId = String(args.txId ?? '').trim()
          if (!txId) return err(-32602, `txId is required for action "${action}"`)

          if (action === 'stage') {
            const rawClaim = String(args.claim ?? '').trim()
            if (!rawClaim) return err(-32602, 'claim is required for action "stage"')
            const kind = ALLOWED_KINDS.has(args.kind) ? args.kind : 'decision'
            const node = {
              kind,
              claim: safeClaimText(rawClaim, 400),
              paths_glob: typeof args.pathsGlob === 'string' && args.pathsGlob.trim() ? args.pathsGlob.trim() : null,
              agent_id: activeAgentId,
            }
            const staged = memTx.stageShadowNode(s, activeScope, txId, node)
            return ok(withMesiDrain(s, mods, {
              content: [{
                type: 'text',
                text: `Staged shadow node ${staged?.id ?? ''} in MemTX ${txId}: ${node.claim}`,
              }],
              isError: false,
              meta: { agentId: activeAgentId, txId, node: staged },
            }))
          }

          if (action === 'commit') {
            const evidence = args.evidence && typeof args.evidence === 'object' ? args.evidence : {}
            const res = memTx.commitCognitiveTx(s, activeScope, txId, {
              evidence,
              sourceAgent: activeAgentId,
              reason: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'tx-commit',
            })
            if (!res?.ok) {
              return ok(withMesiDrain(s, mods, {
                content: [{
                  type: 'text',
                  text: `MemTX ${txId} commit rejected: ${res?.reason ?? 'unknown'}`,
                }],
                isError: true,
                meta: { agentId: activeAgentId, result: res },
              }))
            }
            return ok(withMesiDrain(s, mods, {
              content: [{
                type: 'text',
                text: `Committed MemTX ${txId}: promoted ${res.promoted ?? 0} node(s), invalidated ${res.invalidatedCount ?? 0} peer read(s).`,
              }],
              isError: false,
              meta: { agentId: activeAgentId, result: res },
            }))
          }

          if (action === 'rollback') {
            const res = memTx.rollbackCognitiveTx(s, activeScope, txId, {
              reason: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'aborted',
              deadEndRecipe: typeof args.deadEndRecipe === 'string' && args.deadEndRecipe.trim() ? args.deadEndRecipe.trim() : null,
              errorText: typeof args.errorText === 'string' && args.errorText.trim() ? args.errorText.trim() : null,
              pathsGlob: typeof args.pathsGlob === 'string' && args.pathsGlob.trim() ? args.pathsGlob.trim() : null,
            })
            return ok(withMesiDrain(s, mods, {
              content: [{
                type: 'text',
                text: `Rolled back MemTX ${txId}: deleted ${res.deletedShadow ?? 0} shadow node(s)${res.antibodyId ? `, saved antibody ${res.antibodyId}` : ''}.`,
              }],
              isError: false,
              meta: { agentId: activeAgentId, result: res },
            }))
          }

          return err(-32602, `Invalid soul_tx action "${action}". Expected begin, stage, commit, rollback, or list.`)
        }

        return err(-32601, `Unknown tool: ${toolName}`)
      }

      if (!hasId) return null
      return err(-32601, `Method not found: ${method}`)
    } catch (e) {
      return err(-32000, String(e?.message || e))
    }
  }

  function startStdio(input = process.stdin, output = process.stdout) {
    const state = { buffer: Buffer.alloc(0), framing: 'ndjson' }
    let chain = Promise.resolve()
    let closed = false

    const writeResponse = obj => {
      const json = JSON.stringify(obj)
      if (state.framing === 'content-length') {
        const bytes = Buffer.byteLength(json, 'utf8')
        output.write(`Content-Length: ${bytes}\r\n\r\n${json}`)
      } else {
        output.write(`${json}\n`)
      }
    }

    const enqueueRaw = item => {
      chain = chain.then(async () => {
        if (item.parseError) {
          writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
          return
        }
        let msg
        try {
          msg = JSON.parse(item.raw)
        } catch {
          writeResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
          return
        }
        const res = await handleMessage(msg)
        if (res) writeResponse(res)
      }).catch(e => {
        process.stderr.write(`[dsh-soul mcp] ${e?.message || e}\n`)
      })
    }

    const onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      state.buffer = state.buffer.length ? Buffer.concat([state.buffer, buf]) : buf
      for (const item of parseFramedMessages(state)) enqueueRaw(item)
    }

    const onEnd = () => {
      const rest = state.buffer.toString('utf8').trim()
      state.buffer = Buffer.alloc(0)
      if (rest) enqueueRaw({ raw: rest })
    }

    const stop = async () => {
      if (closed) return
      closed = true
      input.off?.('data', onData)
      input.off?.('end', onEnd)
      await chain
    }

    input.on('data', onData)
    input.on('end', onEnd)
    activeStop = stop
    return { stop }
  }

  function close() {
    const stopping = activeStop
    activeStop = null
    if (stopping) stopping().catch(() => {})
    if (ownsStore && activeStore) {
      activeStore.close()
      activeStore = null
    }
  }

  return { handleMessage, startStdio, close }
}
