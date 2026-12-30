import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/store.js'
import {
  modelFamilyOf,
  distinctFamilies,
  betaStats,
  parseWitnessAgents,
  getAgentPrior,
  recordAgentBelief,
  envTruthOverride,
  isConsensusAxiom,
  formatConsensusBadge,
} from '../src/consensus.js'
import {
  extractContextConditions,
  defineHyperedge,
  evaluateHypergraph,
  formatHyperedgeHint,
} from '../src/hypergraph.js'

function createMockStore() {
  const nodes = new Map()
  const profiles = new Map()
  const hyperedges = new Map()
  const touches = []

  return {
    nodes,
    profiles,
    hyperedges,
    touches,
    seedNode(node) {
      nodes.set(node.id, {
        belief_alpha: 2,
        belief_beta: 1,
        witness_agents: '[]',
        env_verified: 0,
        pin: 0,
        q_value: 0.5,
        state: 'active',
        ...node,
      })
      return nodes.get(node.id)
    },
    node(id) {
      return nodes.get(id) ?? null
    },
    updateNodeBelief(nodeId, { belief_alpha, belief_beta, witness_agents, env_verified, q_value, hlc }) {
      const cur = nodes.get(nodeId) ?? { id: nodeId }
      const next = {
        ...cur,
        belief_alpha,
        belief_beta,
        witness_agents: Array.isArray(witness_agents) ? JSON.stringify(witness_agents) : witness_agents,
        env_verified,
        q_value,
        hlc: hlc ?? cur.hlc ?? null,
      }
      nodes.set(nodeId, next)
      return next
    },
    getAgentProfile(scope, agentId, domain = 'general') {
      return profiles.get(`${scope}:${agentId}:${domain}`) ?? null
    },
    upsertAgentProfile(scope, { agentId, domain = 'general', alpha = 2.0, beta = 2.0 }) {
      const row = { scope, agent_id: agentId, domain, alpha, beta, updated_at: Date.now() }
      profiles.set(`${scope}:${agentId}:${domain}`, row)
      return row
    },
    listAgentProfiles(scope) {
      return [...profiles.values()].filter(p => p.scope === scope)
    },
    upsertHyperedge(scope, entry) {
      const row = {
        id: entry.id,
        scope,
        target_node_id: entry.targetNodeId ?? null,
        action: entry.action,
        conditions: entry.conditions.map(c => ({ kind: c.kind, key: c.key, weight: c.weight ?? 1.0 })),
        threshold: entry.threshold ?? 0.75,
        q_value: entry.qValue ?? 0.8,
        hits: entry.hits ?? 0,
        agent_id: entry.agentId ?? 'dsh',
        privacy_tier: entry.privacyTier ?? 'repo',
        hlc: entry.hlc ?? null,
        updated_at: Date.now(),
      }
      hyperedges.set(entry.id, row)
      return row
    },
    listHyperedges(scope) {
      return [...hyperedges.values()].filter(e => e.scope === scope)
    },
    touchHyperedge(id, { deltaHits = 1 } = {}) {
      touches.push(id)
      const row = hyperedges.get(id)
      if (row) row.hits += deltaHits
    },
    deleteHyperedge(id) {
      return hyperedges.delete(id)
    },
  }
}

test('modelFamilyOf maps independent model families accurately', () => {
  assert.equal(modelFamilyOf('dsh'), 'deepseek')
  assert.equal(modelFamilyOf('deepseek-r1'), 'deepseek')
  assert.equal(modelFamilyOf('claude'), 'anthropic')
  assert.equal(modelFamilyOf('claude-code'), 'anthropic')
  assert.equal(modelFamilyOf('claude-3.5-sonnet'), 'anthropic')
  assert.equal(modelFamilyOf('opus-4'), 'anthropic')
  assert.equal(modelFamilyOf('haiku'), 'anthropic')
  assert.equal(modelFamilyOf('codex'), 'openai')
  assert.equal(modelFamilyOf('gpt-4o'), 'openai')
  assert.equal(modelFamilyOf('openai/o3-mini'), 'openai')
  assert.equal(modelFamilyOf('o1'), 'openai')
  assert.equal(modelFamilyOf('gemini-2.5-pro'), 'google')
  assert.equal(modelFamilyOf('antigravity'), 'google')
  assert.equal(modelFamilyOf('palm-2'), 'google')
  assert.equal(modelFamilyOf('human'), 'human')
  assert.equal(modelFamilyOf('user'), 'human')
  assert.equal(modelFamilyOf('manual:review'), 'human')
  assert.equal(modelFamilyOf('mystery-bot'), 'unknown')
  assert.equal(modelFamilyOf(''), 'unknown')
  assert.equal(modelFamilyOf(null), 'unknown')
})

test('parseWitnessAgents and distinctFamilies deduplicate and prevent unknown sybils', () => {
  assert.deepEqual(parseWitnessAgents('["DSH", "dsh", "Claude-Code", ""]'), ['dsh', 'claude-code'])
  assert.deepEqual(parseWitnessAgents(['GPT-4o', 'gpt-4o', '  user  ']), ['gpt-4o', 'user'])
  assert.deepEqual(parseWitnessAgents('{bad json'), [])
  assert.deepEqual(parseWitnessAgents(null), [])

  assert.deepEqual(distinctFamilies(['dsh', 'deepseek-v3']), ['deepseek'])
  assert.deepEqual(distinctFamilies(['dsh', 'claude-code', 'sonnet']), ['deepseek', 'anthropic'])
  assert.deepEqual(distinctFamilies(['dsh', 'mystery-bot']), ['deepseek'])
  assert.deepEqual(distinctFamilies(['unknown-a', 'unknown-b']), [])
})

test('betaStats computes finite bounded Beta statistics', () => {
  const neutral = betaStats(2, 2)
  assert.ok(Math.abs(neutral.mean - 0.5) < 1e-9)
  assert.ok(Math.abs(neutral.variance - 0.05) < 1e-9)
  assert.ok(Math.abs(neutral.uncertainty - Math.sqrt(0.05)) < 1e-9)

  const strong = betaStats(20, 1)
  assert.ok(strong.mean > 0.95)
  assert.ok(strong.uncertainty < neutral.uncertainty)

  const bad = betaStats(-5, NaN)
  assert.ok(Number.isFinite(bad.mean) && bad.mean >= 0 && bad.mean <= 1)
  assert.ok(Number.isFinite(bad.variance) && bad.variance >= 0)
  assert.ok(Number.isFinite(bad.uncertainty) && bad.uncertainty >= 0)
})

test('1-family repeated votes stay below consensus while 2-family promotes to axiom', () => {
  const store = createMockStore()
  const node = store.seedNode({ id: 'n1', claim: 'Use WAL mode', q_value: 0.5 })

  const r1 = recordAgentBelief(store, 'proj', node, { agentId: 'dsh', positive: true })
  assert.equal(r1.consensus, false)
  assert.equal(r1.isAxiom, false)
  assert.deepEqual(r1.families, ['deepseek'])
  assert.ok(r1.mean < 0.85)
  assert.equal(r1.qValue, 0.5)

  // Same family (deepseek-r1) must NOT trigger cross-agent consensus
  const rSame = recordAgentBelief(store, 'proj', store.node('n1'), { agentId: 'deepseek-r1', positive: true })
  assert.equal(rSame.consensus, false)
  assert.equal(rSame.isAxiom, false)
  assert.deepEqual(rSame.families, ['deepseek'])
  assert.equal(formatConsensusBadge(store.node('n1')), '')

  // Second independent family (anthropic) triggers consensus boost and axiom promotion
  const r2 = recordAgentBelief(store, 'proj', store.node('n1'), { agentId: 'claude-code', positive: true })
  assert.equal(r2.consensus, true)
  assert.equal(r2.isAxiom, true)
  assert.deepEqual(r2.families, ['deepseek', 'anthropic'])
  assert.ok(r2.mean >= 0.85)
  assert.ok(r2.qValue >= 0.90)
  assert.equal(isConsensusAxiom(store.node('n1')), true)
  assert.equal(formatConsensusBadge(store.node('n1')), '[CONSENSUS]')
})

test('negative vote does not count as confirming witness', () => {
  const store = createMockStore()
  const node = store.seedNode({ id: 'n-dispute', q_value: 0.5 })
  recordAgentBelief(store, 'proj', node, { agentId: 'dsh', positive: true })
  const r = recordAgentBelief(store, 'proj', store.node('n-dispute'), { agentId: 'codex', positive: false })
  assert.equal(r.consensus, false)
  assert.deepEqual(r.families, ['deepseek'])
  assert.ok(r.mean < 0.7)
})

test('human confirmation triggers consensus boost and envTruthOverride overrides LLM', () => {
  const store = createMockStore()
  const node = store.seedNode({ id: 'n-human', q_value: 0.5 })

  const rHuman = recordAgentBelief(store, 'proj', node, { agentId: 'user', positive: true })
  assert.equal(rHuman.consensus, true)
  assert.deepEqual(rHuman.families, ['human'])
  assert.ok(rHuman.qValue >= 0.90)

  const envOk = envTruthOverride(store, 'proj', 'n-human', { verified: true, reason: 'tsc_pass' })
  assert.equal(envOk.envVerified, true)
  assert.equal(envOk.isAxiom, true)
  assert.ok(envOk.mean > 0.90)
  assert.ok(envOk.qValue >= 0.95)
  assert.equal(formatConsensusBadge(store.node('n-human')), '[AXIOM]')

  const envFail = envTruthOverride(store, 'proj', 'n-human', { verified: false, reason: 'test_fail' })
  assert.equal(envFail.envVerified, false)
  assert.equal(envFail.isAxiom, false)
  assert.ok(envFail.qValue <= 0.1)
  assert.equal(formatConsensusBadge(store.node('n-human')), '')
})

test('agent_profile reliability calibration updates prior weights per domain', () => {
  const store = createMockStore()
  const initial = getAgentPrior(store, 'proj', 'codex', 'sqlite')
  assert.deepEqual(initial, { alpha: 2, beta: 2, mean: 0.5, weight: 1.0 })

  for (let i = 0; i < 4; i++) {
    const n = store.seedNode({ id: `ok-${i}` })
    recordAgentBelief(store, 'proj', n, { agentId: 'codex', domain: 'sqlite', positive: true })
  }
  const goodPrior = getAgentPrior(store, 'proj', 'codex', 'sqlite')
  assert.ok(goodPrior.mean > 0.7)
  assert.ok(goodPrior.weight > 1.0)

  // Separate domain remains neutral
  const otherDomain = getAgentPrior(store, 'proj', 'codex', 'css')
  assert.equal(otherDomain.mean, 0.5)
  assert.equal(otherDomain.weight, 1.0)
})

test('extractContextConditions normalizes os, runtime, path, dir, symbol, tool, err', () => {
  const conds = extractContextConditions({
    os: 'win32',
    runtime: 'v24.3.0',
    paths: ['src\\db\\pool.js', './src/db/pool.js'],
    symbols: ['AcquireConn', 'acquireconn'],
    tools: ['Bash'],
    errorText: 'Error: SQLITE_BUSY: database is locked (ENOENT)',
  })

  const sigs = new Set(conds.map(c => `${c.kind}:${c.key}`))
  assert.ok(sigs.has('os:win32'))
  assert.ok(sigs.has('runtime:node24'))
  assert.ok(sigs.has('path:src/db/pool.js'))
  assert.ok(sigs.has('dir:src/db'))
  assert.ok(sigs.has('dir:src'))
  assert.ok(sigs.has('symbol:acquireconn'))
  assert.ok(sigs.has('tool:bash'))
  assert.ok(sigs.has('err:sqlite_busy'))
  assert.ok(sigs.has('err:locked'))
  assert.ok(sigs.has('err:enoent'))
  assert.equal(sigs.size, conds.length)
})

test('hypergraph blocks single-condition false fires and fires on conjunctive match incl. glob', () => {
  const store = createMockStore()
  defineHyperedge(store, 'proj', {
    id: 'h-win-sqlite',
    action: 'Set PRAGMA busy_timeout=5000 before opening SQLite on Windows Node 24',
    threshold: 0.75,
    qValue: 0.92,
    conditions: [
      { kind: 'os', key: 'win32' },
      { kind: 'runtime', key: 'node24' },
      { kind: 'glob', key: 'src/db/**/*.js' },
      { kind: 'err', key: 'sqlite_busy' },
    ],
  })

  // Single-condition overlap (1/4 = 0.25 < 0.75) -> 0 matches
  const single = evaluateHypergraph(store, 'proj', {
    os: 'win32',
    runtime: 'v20.0.0',
    paths: ['src/ui/app.js'],
    errorText: 'ECONNREFUSED',
  })
  assert.equal(single.length, 0)

  // Two-condition overlap (2/4 = 0.50 < 0.75) -> 0 matches
  const half = evaluateHypergraph(store, 'proj', {
    os: 'win32',
    runtime: 'v24.0.0',
    paths: ['src/ui/app.js'],
    errorText: 'ECONNREFUSED',
  })
  assert.equal(half.length, 0)

  // Full 4/4 conjunctive match -> fires and touches edge when touch: true
  const full = evaluateHypergraph(store, 'proj', {
    os: 'win32',
    runtime: 'v24.1.0',
    paths: ['src/db/nested/store.js'],
    errorText: 'SQLITE_BUSY: database is locked',
  }, { touch: true })
  assert.equal(full.length, 1)
  assert.equal(full[0].id, 'h-win-sqlite')
  assert.equal(full[0].ratio, 1)
  assert.equal(full[0].matchedCount, 4)
  assert.deepEqual(store.touches, ['h-win-sqlite'])

  // 3/4 match (0.75 >= 0.75) -> fires
  const threeFourths = evaluateHypergraph(store, 'proj', {
    os: 'linux',
    runtime: 'v24.1.0',
    paths: ['src/db/store.js'],
    errorText: 'SQLITE_BUSY',
  })
  assert.equal(threeFourths.length, 1)
  assert.equal(threeFourths[0].ratio, 0.75)

  const block = formatHyperedgeHint(full)
  assert.ok(block.startsWith('[soul-hyper]'))
  assert.ok(block.includes('100%, 4/4'))
  assert.ok(block.includes('id:h-win-sqlite'))
  assert.equal(formatHyperedgeHint([]), '')
})

test('evaluateHypergraph sorts by ratio DESC, matchedCount DESC, q_value DESC, id ASC', () => {
  const store = createMockStore()
  defineHyperedge(store, 'proj', {
    id: 'b-low-q',
    action: 'Low Q',
    threshold: 0.75,
    qValue: 0.7,
    conditions: ['os:linux', 'runtime:node24'],
  })
  defineHyperedge(store, 'proj', {
    id: 'a-high-q',
    action: 'High Q',
    threshold: 0.75,
    qValue: 0.95,
    conditions: ['os:linux', 'runtime:node24'],
  })
  defineHyperedge(store, 'proj', {
    id: 'c-more-conds',
    action: 'More conds',
    threshold: 0.75,
    qValue: 0.6,
    conditions: ['os:linux', 'runtime:node24', 'tool:bash'],
  })

  const matches = evaluateHypergraph(store, 'proj', {
    os: 'linux',
    runtime: 'v24.0.0',
    tools: ['bash'],
  }, { limit: 3 })
  assert.deepEqual(matches.map(m => m.id), ['c-more-conds', 'a-high-q', 'b-low-q'])
})

test('end-to-end interop with real v12 Store for consensus and hypergraph', () => {
  const store = new Store(':memory:')
  try {
    const scope = 'v12-interop'
    store.recordNodes(scope, { nodes: [{
      id: 'node-v12-1',
      kind: 'constraint',
      claim: 'Always enable busy_timeout for SQLite WAL writes',
      q_value: 0.5,
      belief_alpha: 2,
      belief_beta: 1,
      witness_agents: [],
      env_verified: 0,
    }] })

    const r1 = recordAgentBelief(store, scope, 'node-v12-1', { agentId: 'dsh', domain: 'db', positive: true })
    assert.equal(r1.consensus, false)
    const r2 = recordAgentBelief(store, scope, 'node-v12-1', { agentId: 'claude-code', domain: 'db', positive: true })
    assert.equal(r2.consensus, true)
    assert.equal(r2.isAxiom, true)
    assert.ok(r2.qValue >= 0.90)

    const persisted = store.nodeRow('node-v12-1')
    assert.equal(formatConsensusBadge(persisted), '[CONSENSUS]')
    assert.equal(store.listAgentProfiles(scope).length, 2)

    const envRes = envTruthOverride(store, scope, 'node-v12-1', { verified: true, reason: 'sqlite_check' })
    assert.equal(envRes.isAxiom, true)
    assert.equal(formatConsensusBadge(store.nodeRow('node-v12-1')), '[AXIOM]')

    defineHyperedge(store, scope, {
      id: 'he-v12',
      targetNodeId: 'node-v12-1',
      action: 'Enable busy_timeout=5000 on SQLITE_BUSY',
      threshold: 0.75,
      qValue: 0.9,
      conditions: [
        { kind: 'os', key: 'win32' },
        { kind: 'runtime', key: 'node24' },
        { kind: 'glob', key: 'src/store*.js' },
        { kind: 'err', key: 'sqlite_busy' },
      ],
    })

    const noFire = evaluateHypergraph(store, scope, {
      os: 'win32',
      runtime: 'v18.0.0',
      paths: ['README.md'],
      errorText: 'ENOENT',
    }, { touch: true })
    assert.equal(noFire.length, 0)

    const fired = evaluateHypergraph(store, scope, {
      os: 'win32',
      runtime: 'v24.0.0',
      paths: ['src/store.js'],
      errorText: 'SQLITE_BUSY: database is locked',
    }, { touch: true })
    assert.equal(fired.length, 1)
    assert.equal(fired[0].id, 'he-v12')
    assert.equal(store.listHyperedges(scope)[0].hits, 1)
  } finally {
    store.close()
  }
})
