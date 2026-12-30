import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bounded, oneLine, redactText } from './util.js'

export const MANAGED_START = '<!-- dsh-soul:managed:start -->'
export const MANAGED_END = '<!-- dsh-soul:managed:end -->'

const TARGET_FILES = Object.freeze({
  agents: 'AGENTS.md',
  claude: 'CLAUDE.md',
  cursor: join('.cursor', 'rules', 'soul.mdc'),
})

function modelFamilyOf(agentId) {
  const s = String(agentId ?? '').trim().toLowerCase()
  if (!s) return 'unknown'
  if (/(?:dsh|deepseek)/.test(s)) return 'deepseek'
  if (/(?:claude|sonnet|opus|haiku|anthropic)/.test(s)) return 'anthropic'
  if (/(?:codex|gpt|openai|\bo1\b|\bo3\b)/.test(s)) return 'openai'
  if (/(?:gemini|antigravity|palm|google)/.test(s)) return 'google'
  if (/(?:human|user|manual)/.test(s)) return 'human'
  return 'unknown'
}

function parseWitnessAgents(raw) {
  let list = []
  if (Array.isArray(raw)) list = raw
  else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) list = parsed
    } catch {
      list = []
    }
  }
  return [...new Set(list.map(v => String(v ?? '').trim().toLowerCase()).filter(Boolean))]
}

function betaMean(alpha = 2, beta = 1) {
  const a = Number.isFinite(Number(alpha)) && Number(alpha) > 0 ? Number(alpha) : 2
  const b = Number.isFinite(Number(beta)) && Number(beta) > 0 ? Number(beta) : 1
  return a / (a + b)
}

function isConsensusAxiomLocal(node) {
  if (node?.pin) return true
  if (node?.env_verified) return true
  const families = new Set(
    parseWitnessAgents(node?.witness_agents)
      .map(modelFamilyOf)
      .filter(f => f && f !== 'unknown'),
  )
  return families.size >= 2 && betaMean(node?.belief_alpha ?? 2, node?.belief_beta ?? 1) >= 0.85
}

function badgeFor(node) {
  if (node?.pin || node?.env_verified) return '[AXIOM] '
  const families = new Set(
    parseWitnessAgents(node?.witness_agents)
      .map(modelFamilyOf)
      .filter(f => f && f !== 'unknown'),
  )
  if (families.size >= 2 && betaMean(node?.belief_alpha ?? 2, node?.belief_beta ?? 1) >= 0.85) {
    return '[CONSENSUS] '
  }
  return ''
}

function loadCandidateNodes(store, scope) {
  if (typeof store.activeNodes === 'function') {
    const cap = Math.max(Number(store.maxNodes ?? 500) || 500, 1000)
    return store.activeNodes(scope, cap) ?? []
  }
  if (store.db) {
    return store.db.prepare("SELECT * FROM node WHERE scope=? AND state='active' AND valid_to IS NULL").all(scope)
  }
  return []
}

function renderManagedBlock(rules) {
  const lines = [
    MANAGED_START,
    '## Project Memory Invariants (dsh-soul)',
    '',
  ]
  if (!rules.length) {
    lines.push('_No high-confidence rules projected yet._')
  } else {
    for (const rule of rules) {
      const q = rule.qValue.toFixed(2)
      lines.push(`- ${rule.badge}${rule.claim} (Q=${q})`)
    }
  }
  lines.push(MANAGED_END)
  return lines.join('\n')
}

function renderNewFileContent(target, block) {
  if (target === 'cursor') {
    return [
      '---',
      'description: Project memory invariants managed by dsh-soul',
      'globs: "*"',
      'alwaysApply: true',
      '---',
      '',
      block,
      '',
    ].join('\n')
  }
  const heading = target === 'claude' ? '# CLAUDE.md' : '# AGENTS.md'
  return `${heading}\n\n${block}\n`
}

function spliceManagedBlock(existing, block) {
  const startIdx = existing.indexOf(MANAGED_START)
  const endIdx = existing.indexOf(MANAGED_END)
  if (startIdx !== -1 && endIdx !== -1 && startIdx < endIdx) {
    return existing.slice(0, startIdx) + block + existing.slice(endIdx + MANAGED_END.length)
  }
  if (existing.length === 0) return `${block}\n`
  const sep = existing.endsWith('\n\n') ? '' : (existing.endsWith('\n') ? '\n' : '\n\n')
  return `${existing}${sep}${block}\n`
}

/**
 * Project high-Q pinned / consensus axioms into multi-host rule files (`AGENTS.md`,
 * `CLAUDE.md`, `.cursor/rules/soul.mdc`) strictly within managed markers, preserving
 * 100% of user content outside the markers.
 */
export function projectHostRules(store, scope, repoRoot, {
  targets = ['agents', 'claude', 'cursor'],
  dryRun = false,
  minQ = 0.85,
  maxRules = 25,
} = {}) {
  if (!store || !scope) throw new Error('projectHostRules requires store and scope')
  if (!repoRoot || typeof repoRoot !== 'string') throw new Error('projectHostRules requires repoRoot')

  const eligible = loadCandidateNodes(store, scope)
    .filter(node => {
      if (!node) return false
      if (String(node.privacy_tier ?? 'repo').toLowerCase() === 'personal') return false
      if (node.state && node.state !== 'active') return false
      if (node.valid_to !== null && node.valid_to !== undefined) return false
      if (node.tx_id !== null && node.tx_id !== undefined) return false
      if (!isConsensusAxiomLocal(node)) return false
      const q = Number.isFinite(Number(node.q_value)) ? Number(node.q_value) : 0.5
      return q >= minQ
    })
    .sort((a, b) =>
      (Number(Boolean(b.pin)) - Number(Boolean(a.pin)))
      || (Number(Boolean(b.env_verified)) - Number(Boolean(a.env_verified)))
      || ((Number(b.q_value) || 0.5) - (Number(a.q_value) || 0.5))
      || ((Number(a.created) || 0) - (Number(b.created) || 0))
      || String(a.id).localeCompare(String(b.id)))

  const seenClaims = new Set()
  const rules = []
  for (const node of eligible) {
    if (rules.length >= maxRules) break
    const claim = bounded(oneLine(redactText(String(node.claim ?? '').trim())), 400).trim()
    if (!claim) continue
    const key = claim.toLowerCase()
    if (seenClaims.has(key)) continue
    seenClaims.add(key)
    rules.push({
      id: node.id,
      claim,
      badge: badgeFor(node),
      qValue: Number.isFinite(Number(node.q_value)) ? Number(node.q_value) : 0.5,
    })
  }

  const block = renderManagedBlock(rules)
  const files = []

  for (const rawTarget of targets) {
    const target = String(rawTarget).trim().toLowerCase()
    const rel = TARGET_FILES[target]
    if (!rel) {
      throw new Error(`Unsupported rules projection target: ${rawTarget}`)
    }
    const filePath = join(repoRoot, rel)
    const existed = existsSync(filePath)
    const existing = existed ? readFileSync(filePath, 'utf8') : ''
    const nextContent = existed
      ? spliceManagedBlock(existing, block)
      : renderNewFileContent(target, block)

    const action = !existed ? 'create' : (nextContent === existing ? 'unchanged' : 'update')
    if (!dryRun && action !== 'unchanged') {
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, nextContent, 'utf8')
    }

    files.push({
      target,
      path: filePath,
      action,
      bytes: Buffer.byteLength(nextContent, 'utf8'),
    })
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    ruleCount: rules.length,
    files,
  }
}
