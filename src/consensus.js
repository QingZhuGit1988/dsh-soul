const FAMILY_RULES = [
  { family: 'human', tokens: new Set(['human', 'user', 'manual']) },
  { family: 'deepseek', tokens: new Set(['dsh', 'deepseek']) },
  { family: 'anthropic', tokens: new Set(['claude', 'anthropic', 'sonnet', 'opus', 'haiku']) },
  { family: 'openai', tokens: new Set(['codex', 'gpt', 'openai', 'o1', 'o3']) },
  { family: 'google', tokens: new Set(['gemini', 'antigravity', 'palm']) },
]

const FAMILY_SUBSTRING_FALLBACK = [
  { family: 'deepseek', re: /deepseek/ },
  { family: 'anthropic', re: /claude|anthropic|sonnet|opus|haiku/ },
  { family: 'openai', re: /codex|openai|gpt\d/ },
  { family: 'google', re: /gemini|antigravity|palm/ },
]

const EPS = 1e-6

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value
}

function finitePositive(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return n > EPS ? n : EPS
}

function normAgentId(agentId) {
  const s = String(agentId ?? 'dsh').trim().toLowerCase()
  return s || 'dsh'
}

function normDomain(domain) {
  const s = String(domain ?? 'general').trim().toLowerCase()
  return s || 'general'
}

/**
 * Map an agent or model identifier to an independent model family.
 * Prevents same-family sybil votes from reaching cross-agent consensus.
 */
export function modelFamilyOf(agentId) {
  if (agentId == null) return 'unknown'
  const raw = String(agentId).trim().toLowerCase()
  if (!raw) return 'unknown'

  const tokens = raw.split(/[^a-z0-9]+/).filter(Boolean)
  for (const rule of FAMILY_RULES) {
    for (const tok of tokens) {
      if (rule.tokens.has(tok)) return rule.family
    }
  }
  for (const rule of FAMILY_SUBSTRING_FALLBACK) {
    if (rule.re.test(raw)) return rule.family
  }
  return 'unknown'
}

/**
 * Safely parse a JSON array string or array of witness agent IDs into
 * a deduplicated lowercase string array.
 */
export function parseWitnessAgents(raw) {
  let list = null
  if (Array.isArray(raw)) {
    list = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return []
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) list = parsed
    } catch {
      return []
    }
  }
  if (!list) return []

  const seen = new Set()
  const out = []
  for (let i = 0; i < list.length; i++) {
    const s = String(list[i] ?? '').trim().toLowerCase()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

/**
 * Return unique recognized independent model families represented by witnessAgents.
 * Unknown agent identifiers are excluded to prevent sybil consensus spoofing.
 */
export function distinctFamilies(witnessAgents) {
  const witnesses = parseWitnessAgents(witnessAgents)
  const seen = new Set()
  const families = []
  for (let i = 0; i < witnesses.length; i++) {
    const fam = modelFamilyOf(witnesses[i])
    if (!fam || fam === 'unknown' || seen.has(fam)) continue
    seen.add(fam)
    families.push(fam)
  }
  return families
}

/**
 * Compute mean, variance, and standard-deviation uncertainty of Beta(alpha, beta).
 * Clamps inputs to strictly positive finite numbers so outputs are always finite.
 */
export function betaStats(alpha = 2, beta = 1) {
  const a = finitePositive(alpha, 2)
  const b = finitePositive(beta, 1)
  const sum = a + b
  const mean = clamp(a / sum, 0, 1)
  const variance = clamp((a * b) / (sum * sum * (sum + 1)), 0, 0.25)
  const uncertainty = Math.sqrt(variance)
  return { mean, variance, uncertainty }
}

/**
 * Retrieve the calibrated Beta reliability prior for an (agentId, domain) pair.
 * Falls back to neutral Beta(2, 2) prior with weight 1.0 when unavailable.
 */
export function getAgentPrior(store, scope, agentId = 'dsh', domain = 'general') {
  const normAgent = normAgentId(agentId)
  const normDom = normDomain(domain)
  const fallback = { alpha: 2, beta: 2, mean: 0.5, weight: 1.0 }
  if (!store || typeof store.getAgentProfile !== 'function') return fallback

  const row = store.getAgentProfile(scope, normAgent, normDom)
  if (!row) return fallback

  const alpha = finitePositive(row.alpha, 2)
  const beta = finitePositive(row.beta, 2)
  const { mean } = betaStats(alpha, beta)
  const weight = clamp(0.5 + mean, 0.25, 1.5)
  return { alpha, beta, mean, weight }
}

/**
 * True when a node is pinned, environment-verified, or backed by >= 2 independent
 * model families with posterior Beta mean >= 0.85.
 */
export function isConsensusAxiom(node) {
  if (!node) return false
  if (Boolean(node.pin) || Boolean(node.env_verified)) return true
  const families = distinctFamilies(parseWitnessAgents(node.witness_agents))
  if (families.length < 2) return false
  const stats = betaStats(node.belief_alpha ?? 2, node.belief_beta ?? 1)
  return stats.mean >= 0.85
}

/**
 * Format compact consensus status badge for rendered memory cards.
 */
export function formatConsensusBadge(node) {
  if (!node) return ''
  if (Boolean(node.pin) || Boolean(node.env_verified)) return '[AXIOM]'
  if (isConsensusAxiom(node)) return '[CONSENSUS]'
  return ''
}

function readNodeSnapshot(store, scope, nodeId) {
  if (!store || !nodeId) return null
  if (typeof store.nodeRow === 'function') {
    const row = store.nodeRow(nodeId)
    if (row) return row
  }
  if (typeof store.node === 'function') {
    const row = store.node(nodeId)
    if (row) return row
  }
  if (typeof store.activeNodes === 'function') {
    const rows = store.activeNodes(scope, 2000, { includeSuperseded: true, includeRetired: true, includeTx: true })
    if (Array.isArray(rows)) {
      const found = rows.find(r => r && r.id === nodeId)
      if (found) return found
    }
  }
  return null
}

/**
 * Record an agent's Bayesian belief update on a node and calibrate the agent's
 * domain reliability profile.
 *
 * When >= 2 independent model families (or a 'human' witness) confirm positively,
 * applies a multiplicative consensus boost (+1.5 bonus alpha, 1.15x consensus factor,
 * q_value floor 0.90).
 */
export function recordAgentBelief(store, scope, node, {
  agentId = 'dsh',
  domain = 'general',
  positive = true,
  envVerified = false,
  weight = 1.0,
  hlc = null,
} = {}) {
  const nodeObj = typeof node === 'string'
    ? (readNodeSnapshot(store, scope, node) ?? { id: node })
    : (node ?? {})
  const nodeId = nodeObj.id
  if (!nodeId) throw new Error('recordAgentBelief requires node.id')

  const normAgent = normAgentId(agentId)
  const normDom = normDomain(domain)
  const prior = getAgentPrior(store, scope, normAgent, normDom)
  const rawWeight = Number.isFinite(Number(weight)) && Number(weight) > 0 ? Number(weight) : 1.0
  const effWeight = rawWeight * prior.weight

  let alpha = finitePositive(nodeObj.belief_alpha, 2)
  let beta = finitePositive(nodeObj.belief_beta, 1)
  const witnesses = parseWitnessAgents(nodeObj.witness_agents)
  const prevFamilies = distinctFamilies(witnesses)
  const prevEnvVerified = Boolean(nodeObj.env_verified)
  const nextEnvVerified = prevEnvVerified || Boolean(envVerified)
  let qValue = Number.isFinite(Number(nodeObj.q_value)) ? clamp(Number(nodeObj.q_value), 0, 1) : 0.5

  const callerFamily = modelFamilyOf(normAgent)
  if (positive) {
    alpha += effWeight
    if (!witnesses.includes(normAgent)) witnesses.push(normAgent)
  } else {
    beta += effWeight
  }

  const families = distinctFamilies(witnesses)
  const isHumanConfirm = Boolean(positive) && callerFamily === 'human'
  const consensus = Boolean(positive) && (families.length >= 2 || isHumanConfirm)
  const joinedNewFamily = callerFamily !== 'unknown' && !prevFamilies.includes(callerFamily)
  const crossedConsensus = prevFamilies.length < 2 && families.length >= 2

  if (consensus && (crossedConsensus || isHumanConfirm || joinedNewFamily)) {
    alpha = (alpha + 1.5) * 1.15
  }
  if (consensus) {
    qValue = Math.max(qValue, 0.90)
  }
  if (envVerified) {
    qValue = Math.max(qValue, 0.95)
  }

  const stats = betaStats(alpha, beta)
  const updatedNodeView = {
    ...nodeObj,
    belief_alpha: alpha,
    belief_beta: beta,
    witness_agents: witnesses,
    env_verified: nextEnvVerified ? 1 : 0,
    q_value: qValue,
  }
  const isAxiom = isConsensusAxiom(updatedNodeView)

  if (store && typeof store.updateNodeBelief === 'function') {
    store.updateNodeBelief(nodeId, {
      belief_alpha: alpha,
      belief_beta: beta,
      witness_agents: JSON.stringify(witnesses),
      env_verified: nextEnvVerified ? 1 : 0,
      q_value: qValue,
      hlc,
    })
  }

  if (store && typeof store.upsertAgentProfile === 'function') {
    const nextProfileAlpha = prior.alpha + (positive ? rawWeight : 0)
    const nextProfileBeta = prior.beta + (positive ? 0 : rawWeight)
    store.upsertAgentProfile(scope, {
      agentId: normAgent,
      domain: normDom,
      alpha: nextProfileAlpha,
      beta: nextProfileBeta,
    })
  }

  return {
    nodeId,
    alpha,
    beta,
    mean: stats.mean,
    variance: stats.variance,
    uncertainty: stats.uncertainty,
    families,
    witnessAgents: witnesses,
    envVerified: nextEnvVerified,
    consensus,
    isAxiom,
    qValue,
  }
}

/**
 * Override LLM consensus assertions with objective environment truth
 * (compiler, test suite, or symbol-hash verification).
 */
export function envTruthOverride(store, scope, nodeId, {
  verified = true,
  reason = 'env_check',
  hlc = null,
} = {}) {
  if (!nodeId) throw new Error('envTruthOverride requires nodeId')
  const existing = readNodeSnapshot(store, scope, nodeId) ?? { id: nodeId }
  const witnesses = parseWitnessAgents(existing.witness_agents)
  const families = distinctFamilies(witnesses)
  let alpha = finitePositive(existing.belief_alpha, 2)
  let beta = finitePositive(existing.belief_beta, 1)
  let qValue = Number.isFinite(Number(existing.q_value)) ? clamp(Number(existing.q_value), 0, 1) : 0.5
  const isVerified = Boolean(verified)

  if (isVerified) {
    alpha = Math.max(alpha + 6.0, 10.0)
    qValue = Math.max(qValue, 0.95)
  } else {
    beta = Math.max(beta + 6.0, 10.0)
    qValue = Math.min(qValue, 0.1)
  }

  const envFlag = isVerified ? 1 : 0
  if (store && typeof store.updateNodeBelief === 'function') {
    store.updateNodeBelief(nodeId, {
      belief_alpha: alpha,
      belief_beta: beta,
      witness_agents: JSON.stringify(witnesses),
      env_verified: envFlag,
      q_value: qValue,
      hlc,
    })
  }

  const stats = betaStats(alpha, beta)
  const updatedNodeView = {
    ...existing,
    belief_alpha: alpha,
    belief_beta: beta,
    witness_agents: witnesses,
    env_verified: envFlag,
    q_value: qValue,
  }

  return {
    nodeId,
    verified: isVerified,
    reason: String(reason ?? 'env_check'),
    alpha,
    beta,
    mean: stats.mean,
    variance: stats.variance,
    uncertainty: stats.uncertainty,
    families,
    envVerified: isVerified,
    isAxiom: isConsensusAxiom(updatedNodeView),
    qValue,
  }
}
