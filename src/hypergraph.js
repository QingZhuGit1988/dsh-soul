import { oneLine } from './util.js'
import { matchGlob } from './reflex.js'

const MAX_ERROR_TOKENS = 12

const ERROR_CODE_RE = /\b(?:SQLITE_[A-Z][A-Z0-9_]*|E[A-Z]{2,}[A-Z0-9_]*)\b/g
const ERROR_CLASS_RE = /\b[A-Z][A-Za-z0-9]*Error\b/g
const ERROR_KEYWORD_RE = /\b(?:locked|busy|timed\s+out|timeout|deadlock|denied|refused|corrupt|overflow|exhausted|oom|segfault|conflict|mismatch|not\s+found)\b/gi

function normPath(raw) {
  let s = String(raw ?? '').replaceAll('\\', '/').trim()
  s = s.replace(/\/{2,}/g, '/')
  while (s.startsWith('./')) s = s.slice(2)
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

function normRuntime(runtime) {
  const s = String(runtime ?? '').trim().toLowerCase()
  if (!s) return ''
  const m = s.match(/^(?:node|v)?(\d+)(?:\.\d+)*$/)
  if (m) return `node${m[1]}`
  const m2 = s.match(/node\s*(\d+)/)
  if (m2) return `node${m2[1]}`
  return s
}

function extractDirPrefixes(normLowerPath) {
  const parts = normLowerPath.split('/')
  const dirs = []
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join('/')
    if (dir) dirs.push(dir)
  }
  return dirs
}

function extractErrorTokens(errorText) {
  if (!errorText) return []
  const text = String(errorText)
  const out = []
  const seen = new Set()
  const add = raw => {
    const key = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, '_')
    if (!key || seen.has(key) || out.length >= MAX_ERROR_TOKENS) return
    seen.add(key)
    out.push(key)
  }

  for (const m of text.matchAll(ERROR_CODE_RE)) {
    // Skip normal capitalized words starting with E unless all caps or underscore code.
    const tok = m[0]
    if (/^[A-Z0-9_]+$/.test(tok)) add(tok)
  }
  for (const m of text.matchAll(ERROR_CLASS_RE)) {
    add(m[0])
  }
  for (const m of text.matchAll(ERROR_KEYWORD_RE)) {
    add(m[0])
  }
  return out
}

function normalizeCondition(cond) {
  if (!cond) return null
  if (typeof cond === 'string') {
    const idx = cond.indexOf(':')
    if (idx <= 0) return null
    const kind = cond.slice(0, idx).trim().toLowerCase()
    const key = cond.slice(idx + 1).trim()
    if (!kind || !key) return null
    const normKey = (kind === 'path' || kind === 'dir' || kind === 'glob')
      ? normPath(key).toLowerCase()
      : kind === 'runtime'
        ? normRuntime(key)
        : key.toLowerCase().replace(/\s+/g, '_')
    if (!normKey) return null
    return { kind, key: normKey, weight: 1.0 }
  }
  const kind = String(cond.kind ?? '').trim().toLowerCase()
  const rawKey = String(cond.key ?? '').trim()
  if (!kind || !rawKey) return null
  const normKey = (kind === 'path' || kind === 'dir' || kind === 'glob')
    ? normPath(rawKey).toLowerCase()
    : kind === 'runtime'
      ? normRuntime(rawKey)
      : rawKey.toLowerCase().replace(/\s+/g, '_')
  if (!normKey) return null
  const w = Number(cond.weight)
  const weight = Number.isFinite(w) && w > 0 ? w : 1.0
  return { kind, key: normKey, weight }
}

function dedupeConditions(conditions) {
  const byKey = new Map()
  for (let i = 0; i < conditions.length; i++) {
    const norm = normalizeCondition(conditions[i])
    if (!norm) continue
    const sig = `${norm.kind}:${norm.key}`
    const prev = byKey.get(sig)
    if (!prev || norm.weight > prev.weight) {
      byKey.set(sig, norm)
    }
  }
  return [...byKey.values()]
}

/**
 * Extract normalized deduplicated conjunctive context conditions from runtime metadata.
 * Produces `{ kind, key }` items across `os`, `runtime`, `path`, `dir`, `symbol`, `tool`, and `err`.
 */
export function extractContextConditions({
  os = process.platform,
  runtime = process.version,
  paths = [],
  symbols = [],
  errorText = '',
  tools = [],
} = {}) {
  const seen = new Set()
  const out = []
  const push = (kind, rawKey) => {
    const key = String(rawKey ?? '').trim().toLowerCase()
    if (!kind || !key) return
    const sig = `${kind}:${key}`
    if (seen.has(sig)) return
    seen.add(sig)
    out.push({ kind, key })
  }

  if (os) push('os', os)
  const rt = normRuntime(runtime)
  if (rt) push('runtime', rt)

  if (Array.isArray(paths)) {
    for (let i = 0; i < paths.length; i++) {
      const p = normPath(paths[i]).toLowerCase()
      if (!p) continue
      push('path', p)
      const dirs = extractDirPrefixes(p)
      for (let j = 0; j < dirs.length; j++) {
        push('dir', dirs[j])
      }
    }
  }

  if (Array.isArray(symbols)) {
    for (let i = 0; i < symbols.length; i++) {
      push('symbol', symbols[i])
    }
  }

  if (Array.isArray(tools)) {
    for (let i = 0; i < tools.length; i++) {
      push('tool', tools[i])
    }
  }

  if (errorText) {
    const errTokens = extractErrorTokens(errorText)
    for (let i = 0; i < errTokens.length; i++) {
      push('err', errTokens[i])
    }
  }

  return out
}

/**
 * Normalize and persist a conjunctive firing hyperedge.
 */
export function defineHyperedge(store, scope, {
  id,
  targetNodeId = null,
  action,
  conditions = [],
  threshold = 0.75,
  qValue = 0.8,
  agentId = 'dsh',
  privacyTier = 'repo',
  hlc = null,
} = {}) {
  if (!id) throw new Error('defineHyperedge requires id')
  if (!action) throw new Error('defineHyperedge requires action')

  const normConditions = dedupeConditions(Array.isArray(conditions) ? conditions : [])
  const rawThresh = Number(threshold)
  const normThreshold = Number.isFinite(rawThresh)
    ? Math.max(0.01, Math.min(1.0, rawThresh))
    : 0.75
  const rawQ = Number(qValue)
  const normQ = Number.isFinite(rawQ)
    ? Math.max(0, Math.min(1, rawQ))
    : 0.8

  const record = {
    id: String(id),
    targetNodeId: targetNodeId ?? null,
    action: String(action),
    conditions: normConditions,
    threshold: normThreshold,
    qValue: normQ,
    hits: 0,
    agentId: String(agentId ?? 'dsh'),
    privacyTier: String(privacyTier ?? 'repo'),
    hlc: hlc ?? null,
  }

  if (store && typeof store.upsertHyperedge === 'function') {
    store.upsertHyperedge(scope, record)
  }

  return {
    ...record,
    scope,
    q_value: normQ,
  }
}

/**
 * Evaluate conjunctive hyperedges against an execution context.
 * Fires only when `matchedWeight / totalWeight >= threshold` AND `matchedCount >= minMatched`.
 * Supports `kind === 'glob'` matched against `context.paths` via `matchGlob`.
 */
export function evaluateHypergraph(store, scope, context = {}, {
  limit = 2,
  minMatched = 1,
  touch = false,
} = {}) {
  if (limit <= 0) return []

  let edges
  if (Array.isArray(store)) {
    edges = store
  } else if (store && typeof store.listHyperedges === 'function') {
    edges = store.listHyperedges(scope)
  } else {
    return []
  }
  if (!Array.isArray(edges) || !edges.length) return []

  const extracted = Array.isArray(context)
    ? context
    : extractContextConditions(context)
  const condSet = new Set()
  for (let i = 0; i < extracted.length; i++) {
    const c = extracted[i]
    if (c && c.kind && c.key) {
      condSet.add(`${String(c.kind).toLowerCase()}:${String(c.key).toLowerCase()}`)
    }
  }

  const rawPaths = []
  if (!Array.isArray(context) && Array.isArray(context?.paths)) {
    for (let i = 0; i < context.paths.length; i++) {
      const p = normPath(context.paths[i])
      if (p) rawPaths.push(p)
    }
  }

  const matches = []
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]
    if (!edge || (edge.scope && scope && edge.scope !== scope)) continue
    const conds = edge.conditions
    if (!Array.isArray(conds) || !conds.length) continue

    let totalWeight = 0
    let matchedWeight = 0
    let matchedCount = 0
    const matchedConditions = []

    for (let j = 0; j < conds.length; j++) {
      const c = conds[j]
      if (!c) continue
      const kind = String(c.kind ?? '').toLowerCase()
      const rawKey = String(c.key ?? '')
      if (!kind || !rawKey) continue
      const wRaw = Number(c.weight)
      const w = Number.isFinite(wRaw) && wRaw > 0 ? wRaw : 1.0
      totalWeight += w

      let hit = false
      if (kind === 'glob') {
        for (let k = 0; k < rawPaths.length; k++) {
          if (matchGlob(rawPaths[k], rawKey)) {
            hit = true
            break
          }
        }
      } else {
        const key = (kind === 'path' || kind === 'dir')
          ? normPath(rawKey).toLowerCase()
          : kind === 'runtime'
            ? normRuntime(rawKey)
            : rawKey.toLowerCase().replace(/\s+/g, '_')
        hit = condSet.has(`${kind}:${key}`)
      }

      if (hit) {
        matchedWeight += w
        matchedCount += 1
        matchedConditions.push({ kind, key: rawKey.toLowerCase(), weight: w })
      }
    }

    if (totalWeight <= 0 || matchedCount < minMatched) continue
    const ratio = matchedWeight / totalWeight
    const threshold = Number.isFinite(Number(edge.threshold)) ? Number(edge.threshold) : 0.75
    if (ratio + 1e-9 < threshold) continue

    const qVal = Number.isFinite(Number(edge.q_value ?? edge.qValue))
      ? Number(edge.q_value ?? edge.qValue)
      : 0.8

    matches.push({
      id: String(edge.id),
      scope: edge.scope ?? scope,
      targetNodeId: edge.target_node_id ?? edge.targetNodeId ?? null,
      action: edge.action,
      threshold,
      ratio,
      matchedCount,
      totalConditions: conds.length,
      matchedWeight,
      totalWeight,
      matchedConditions,
      q_value: qVal,
      hits: Number(edge.hits ?? 0),
      agent_id: edge.agent_id ?? edge.agentId ?? 'dsh',
      privacy_tier: edge.privacy_tier ?? edge.privacyTier ?? 'repo',
    })
  }

  matches.sort((a, b) => {
    if (Math.abs(b.ratio - a.ratio) > 1e-9) return b.ratio - a.ratio
    if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount
    if (Math.abs(b.q_value - a.q_value) > 1e-9) return b.q_value - a.q_value
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })

  const selected = matches.slice(0, limit)
  if (touch && selected.length && store && typeof store.touchHyperedge === 'function') {
    for (let i = 0; i < selected.length; i++) {
      store.touchHyperedge(selected[i].id)
    }
  }
  return selected
}

/**
 * Format matched conjunctive hyperedges into a compact append-only `[soul-hyper]` block.
 * Returns `''` when matches is empty.
 */
export function formatHyperedgeHint(matches) {
  if (!Array.isArray(matches) || !matches.length) return ''
  return matches.map(m => {
    const pct = Math.round(Number(m.ratio ?? 0) * 100)
    const matched = Number(m.matchedCount ?? 0)
    const total = Number(m.totalConditions ?? 0)
    const q = Number(m.q_value ?? m.qValue ?? 0.8).toFixed(2)
    return `[soul-hyper] (${pct}%, ${matched}/${total}, Q=${q}) ${oneLine(m.action ?? '')} (id:${m.id})`
  }).join('\n')
}
