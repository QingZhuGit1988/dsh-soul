/**
 * Benchmark: Byzantine Cross-Agent Consensus & Conjunctive Hypergraph (`bench/consensus-hypergraph.mjs`)
 *
 * Measures:
 *   1. 500-hyperedge evaluation latency p50 / p95 / max (target: < 2.0 ms)
 *   2. Single-condition false positive rate (target: 0.0%)
 *   3. Conjunctive hit rate (target: 100.0%)
 *   4. 2-family cross-agent consensus confidence uplift vs 1-family / same-family
 *
 * Run:
 *   node bench/consensus-hypergraph.mjs
 */

import { performance } from 'node:perf_hooks'
import {
  recordAgentBelief,
  betaStats,
  formatConsensusBadge,
} from '../src/consensus.js'
import {
  defineHyperedge,
  evaluateHypergraph,
  formatHyperedgeHint,
} from '../src/hypergraph.js'

const OS_LIST = ['win32', 'linux', 'darwin']
const RT_LIST = ['node24', 'node22', 'node20']
const DIRS = ['src/db', 'src/net', 'src/auth', 'src/fs', 'src/rpc', 'src/cache', 'src/cli', 'src/mcp']
const ERRS = ['sqlite_busy', 'enoent', 'econnrefused', 'etimedout', 'eacces', 'eaddrinuse', 'epipe', 'deadlock']

function percentile(samples, p) {
  const sorted = [...samples].sort((a, b) => a - b)
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, idx)]
}

function buildHyperedgeStore(count = 500) {
  const edges = []
  const store = {
    upsertHyperedge(scope, entry) {
      edges.push({
        id: entry.id,
        scope,
        target_node_id: entry.targetNodeId ?? null,
        action: entry.action,
        conditions: entry.conditions,
        threshold: entry.threshold,
        q_value: entry.qValue,
        hits: 0,
        agent_id: entry.agentId,
        privacy_tier: entry.privacyTier,
      })
    },
    listHyperedges: () => edges,
  }

  for (let i = 0; i < count; i++) {
    const os = OS_LIST[i % OS_LIST.length]
    const rt = RT_LIST[Math.floor(i / 3) % RT_LIST.length]
    const dir = DIRS[i % DIRS.length]
    const err = ERRS[i % ERRS.length]
    defineHyperedge(store, 'bench', {
      id: `he-${String(i).padStart(4, '0')}`,
      action: `Apply mitigation #${i} for ${err.toUpperCase()} in ${dir} (${os}/${rt})`,
      threshold: 0.75,
      qValue: 0.75 + ((i % 5) * 0.05),
      conditions: [
        { kind: 'os', key: os },
        { kind: 'runtime', key: rt },
        { kind: 'glob', key: `${dir}/**/*.js` },
        { kind: 'err', key: err },
      ],
    })
  }
  return { store, edges }
}

const { store: hStore } = buildHyperedgeStore(500)

// Build 200 conjunctive hit contexts and 200 single-condition decoy contexts
const hitContexts = []
const decoyContexts = []
for (let i = 0; i < 200; i++) {
  const os = OS_LIST[i % OS_LIST.length]
  const rt = RT_LIST[Math.floor(i / 3) % RT_LIST.length]
  const dir = DIRS[i % DIRS.length]
  const err = ERRS[i % ERRS.length]
  hitContexts.push({
    os,
    runtime: rt,
    paths: [`${dir}/sub/mod_${i}.js`],
    errorText: `Error: ${err.toUpperCase()} during operation`,
  })
  // Only 1 matching condition family (os overlaps with many rules, others do not match any edge)
  decoyContexts.push({
    os,
    runtime: 'node16',
    paths: [`unrelated/path_${i}.txt`],
    errorText: 'CustomHarmlessWarning',
  })
}

// Warmup
for (let i = 0; i < 50; i++) {
  evaluateHypergraph(hStore, 'bench', hitContexts[i % hitContexts.length], { limit: 2 })
}

// Benchmark latency & hit/false-positive rates
const samples = []
let hitCount = 0
for (let i = 0; i < 1000; i++) {
  const ctx = hitContexts[i % hitContexts.length]
  const t0 = performance.now()
  const matches = evaluateHypergraph(hStore, 'bench', ctx, { limit: 2 })
  formatHyperedgeHint(matches)
  samples.push(performance.now() - t0)
  if (matches.length > 0) hitCount++
}

let falsePositives = 0
for (let i = 0; i < decoyContexts.length; i++) {
  const matches = evaluateHypergraph(hStore, 'bench', decoyContexts[i], { limit: 2 })
  if (matches.length > 0) falsePositives++
}

// Consensus uplift measurement
function makeBeliefStore() {
  const nodes = new Map()
  const profiles = new Map()
  return {
    nodes,
    node: id => nodes.get(id) ?? null,
    updateNodeBelief(id, patch) {
      const prev = nodes.get(id) ?? { id }
      nodes.set(id, { ...prev, ...patch })
    },
    getAgentProfile: (scope, agentId, domain) => profiles.get(`${scope}:${agentId}:${domain}`) ?? null,
    upsertAgentProfile(scope, { agentId, domain, alpha, beta }) {
      profiles.set(`${scope}:${agentId}:${domain}`, { scope, agent_id: agentId, domain, alpha, beta })
    },
  }
}

const bStore = makeBeliefStore()
const base = { id: 'rule-1', belief_alpha: 2, belief_beta: 1, witness_agents: '[]', env_verified: 0, q_value: 0.5 }
bStore.nodes.set('rule-1', base)
const baseMean = betaStats(2, 1).mean
const oneFam = recordAgentBelief(bStore, 'bench', base, { agentId: 'dsh', positive: true })
const sameFam = recordAgentBelief(bStore, 'bench', bStore.node('rule-1'), { agentId: 'deepseek-r1', positive: true })

// Separate node for clean 2-family comparison
const node2 = { id: 'rule-2', belief_alpha: 2, belief_beta: 1, witness_agents: '[]', env_verified: 0, q_value: 0.5 }
bStore.nodes.set('rule-2', node2)
recordAgentBelief(bStore, 'bench', node2, { agentId: 'dsh', positive: true })
const twoFam = recordAgentBelief(bStore, 'bench', bStore.node('rule-2'), { agentId: 'claude-code', positive: true })

const p50 = percentile(samples, 50)
const p95 = percentile(samples, 95)
const max = Math.max(...samples)
const fpr = (falsePositives / decoyContexts.length) * 100
const hitRate = (hitCount / 1000) * 100
const upliftVsOne = (twoFam.mean - oneFam.mean) * 100
const upliftVsSame = (twoFam.mean - sameFam.mean) * 100

console.log('=== Bench: Consensus & Conjunctive Hypergraph (500 edges, 1000 lookups) ===')
console.log(`hypergraph latency p50:       ${p50.toFixed(4)} ms`)
console.log(`hypergraph latency p95:       ${p95.toFixed(4)} ms  (target < 2.00 ms)`)
console.log(`hypergraph latency max:       ${max.toFixed(4)} ms`)
console.log(`single-condition FPR:         ${fpr.toFixed(1)}% (${falsePositives}/${decoyContexts.length})`)
console.log(`conjunctive hit rate:         ${hitRate.toFixed(1)}% (${hitCount}/1000)`)
console.log(`prior mean (alpha=2, beta=1): ${(baseMean * 100).toFixed(2)}%`)
console.log(`1-family (dsh):               ${(oneFam.mean * 100).toFixed(2)}% (axiom=${oneFam.isAxiom}, Q=${oneFam.qValue.toFixed(2)})`)
console.log(`same-family (dsh+deepseek):   ${(sameFam.mean * 100).toFixed(2)}% (axiom=${sameFam.isAxiom}, Q=${sameFam.qValue.toFixed(2)})`)
console.log(`2-family (dsh+claude-code):   ${(twoFam.mean * 100).toFixed(2)}% (axiom=${twoFam.isAxiom}, Q=${twoFam.qValue.toFixed(2)}, badge=${formatConsensusBadge(bStore.node('rule-2'))})`)
console.log(`consensus uplift vs 1-family: +${upliftVsOne.toFixed(2)} pp`)
console.log(`consensus uplift vs same-fam: +${upliftVsSame.toFixed(2)} pp`)
