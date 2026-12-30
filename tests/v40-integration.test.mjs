import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { Store } from '../src/store.js'
import { normalize, extract } from '../src/skeleton.js'
import { capture, recall, healNode, buildFrozenL0 } from '../src/memory.js'
import { recordSessionReads, broadcastInvalidation, drainInvalidations } from '../src/mesi.js'
import { beginCognitiveTx, stageShadowNode, commitCognitiveTx, rollbackCognitiveTx } from '../src/mem-tx.js'
import { recordAgentBelief, envTruthOverride, formatConsensusBadge, isConsensusAxiom } from '../src/consensus.js'
import { defineHyperedge, evaluateHypergraph, formatHyperedgeHint } from '../src/hypergraph.js'
import { exportCrdtDelta, mergeCrdtDelta } from '../src/crdt-sync.js'
import { projectHostRules } from '../src/rules-projection.js'
import { formatRecall } from '../src/format.js'
import { matchAntibody } from '../src/antibody.js'

function makeTempDir(prefix = 'dsh-soul-v40-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function createMockCtx() {
  const listeners = new Map()
  const commands = new Map()
  const tools = new Map()
  const sections = new Map()
  const services = new Map()
  return {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event)
        if (!list) return
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    async emitHook(event, ...args) {
      const list = listeners.get(event) ?? []
      let result
      for (const fn of list) result = await fn(...args)
      return result
    },
    commands: {
      register(def) {
        commands.set(def.name, def)
        return () => commands.delete(def.name)
      },
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    systemPrompt: {
      section(def) {
        sections.set(def.name, def)
        return () => sections.delete(def.name)
      },
    },
    provide(key, value) {
      services.set(key, value)
      return () => services.delete(key)
    },
    get(key) {
      return services.get(key)
    },
    commandsMap: commands,
    toolsMap: tools,
    sectionsMap: sections,
  }
}

test('v4.0 e2e: cross-agent MESI invalidation broadcast and single-shot drain', () => {
  const store = new Store(':memory:')
  const scope = 'repo:mesi-e2e'
  try {
    store.recordNodes(scope, {
      nodes: [
        { id: 'n-parent', kind: 'decision', claim: 'Use sqlite WAL mode for store', branch: '*', q_value: 0.85 },
        { id: 'n-child', kind: 'decision', claim: 'Backup snapshot uses VACUUM INTO', branch: '*', q_value: 0.8 },
      ],
      edges: [
        { src: 'n-child', dst: 'n-parent', rel: 'derived', w: 0.8 },
      ],
    })

    // Agent B (dsh) reads both nodes via recall/session
    const readCount = recordSessionReads(store, scope, 'sess-dsh-b', 'dsh', [
      { id: 'n-parent', version: 1 },
      { id: 'n-child', version: 1 },
    ])
    assert.equal(readCount, 2)

    // Agent A (claude-code) refactors/heals parent node
    const healed = healNode(store, scope, 'n-parent', 'Switch to single-writer SQLite mode', {
      session: 'sess-claude-a',
      sourceAgent: 'claude-code',
    })
    assert.equal(healed.ok, true)

    // Agent A must not receive self-invalidation
    const drainA = drainInvalidations(store, scope, 'sess-claude-a')
    assert.equal(drainA.events.length, 0)
    assert.equal(drainA.formatted, '')

    // Agent B drains [soul-mesi:INVALIDATE] once for parent + derived child
    const drainB1 = drainInvalidations(store, scope, 'sess-dsh-b')
    assert.equal(drainB1.events.length, 2)
    assert.match(drainB1.formatted, /\[soul-mesi:INVALIDATE\] claude-code invalidated n-parent/)
    assert.match(drainB1.formatted, /\[soul-mesi:INVALIDATE\] claude-code invalidated n-child/)

    // Second drain is empty (no repeated noise)
    const drainB2 = drainInvalidations(store, scope, 'sess-dsh-b')
    assert.equal(drainB2.events.length, 0)
    assert.equal(drainB2.formatted, '')

    // Explicit broadcast check
    const bc = broadcastInvalidation(store, scope, {
      sourceAgent: 'codex',
      sourceSession: 'sess-codex',
      nodeIds: ['n-parent'],
      reason: 'schema-update',
      maxHops: 0,
    })
    assert.equal(bc.invalidatedNodes.length, 1)
  } finally {
    store.close()
  }
})

test('v4.0 e2e: MemTX speculative tx isolation, evidence gate, rollback antibody, and commit', () => {
  const store = new Store(':memory:')
  const scope = 'repo:memtx-e2e'
  try {
    // 1) Rollback scenario: shadow node invisible to peers + publishes dead-end antibody
    const txAbort = beginCognitiveTx(store, scope, { agentId: 'dsh', sessionId: 's1', label: 'try-redis' })
    stageShadowNode(store, scope, txAbort.txId, {
      id: 'shadow-bad',
      kind: 'decision',
      claim: 'Switch auth cache to imaginary-redis-v9',
    })

    // Invisible to peers
    const peerVisible = store.activeNodes(scope, 100)
    assert.equal(peerVisible.some(n => n.id === 'shadow-bad'), false)

    // Rejected commit without evidence
    const rejected = commitCognitiveTx(store, scope, txAbort.txId, { evidence: {} })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.reason, 'evidence_required')

    // Rollback leaves 0% hallucination leak + publishes dead-end antibody
    const rolled = rollbackCognitiveTx(store, scope, txAbort.txId, {
      reason: 'imaginary-redis failed',
      deadEndRecipe: 'Do not use imaginary-redis-v9; stay on SQLite WAL',
      errorText: 'ERR_MODULE_NOT_FOUND: imaginary-redis-v9',
      pathsGlob: 'src/cache/**',
    })
    assert.equal(rolled.ok, true)
    assert.equal(rolled.deletedShadow, 1)
    assert.ok(rolled.antibodyId)
    assert.equal(store.nodeRow('shadow-bad'), null)
    const abHits = matchAntibody(store, scope, 'ERR_MODULE_NOT_FOUND: imaginary-redis-v9', { paths: ['src/cache/auth.js'] })
    assert.equal(abHits.length, 1)

    // 2) Commit scenario: succeeds with testPass: true
    const txOk = beginCognitiveTx(store, scope, { agentId: 'dsh', sessionId: 's2', label: 'verified-fix' })
    stageShadowNode(store, scope, txOk.txId, {
      id: 'shadow-good',
      kind: 'decision',
      claim: 'Pin node >=24 for node:sqlite',
    })
    assert.equal(store.activeNodes(scope, 100).some(n => n.id === 'shadow-good'), false)

    const committed = commitCognitiveTx(store, scope, txOk.txId, {
      evidence: { testPass: true },
      sourceAgent: 'dsh',
    })
    assert.equal(committed.ok, true)
    assert.equal(committed.promoted, 1)
    assert.ok(committed.revId)
    assert.equal(store.activeNodes(scope, 100).some(n => n.id === 'shadow-good'), true)
  } finally {
    store.close()
  }
})

test('v4.0 e2e: Byzantine 2-family Bayesian consensus + envTruthOverride + recall badge', () => {
  const store = new Store(':memory:')
  const scope = 'repo:consensus-e2e'
  try {
    store.recordNodes(scope, {
      nodes: [
        { id: 'c-node', kind: 'decision', claim: 'Always use ESM import syntax in src/', q_value: 0.6 },
      ],
    })

    // Single family (dsh = deepseek) does NOT reach consensus axiom
    const b1 = recordAgentBelief(store, scope, 'c-node', { agentId: 'dsh', positive: true })
    assert.equal(b1.consensus, false)
    assert.equal(b1.isAxiom, false)

    // Second independent family (claude-code = anthropic) -> [CONSENSUS] axiom
    const b2 = recordAgentBelief(store, scope, 'c-node', { agentId: 'claude-code', positive: true })
    assert.equal(b2.consensus, true)
    assert.equal(b2.isAxiom, true)
    assert.ok(b2.qValue >= 0.90)
    const rowAfter2 = store.nodeRow('c-node')
    assert.equal(formatConsensusBadge(rowAfter2), '[CONSENSUS]')
    assert.equal(isConsensusAxiom(rowAfter2), true)

    // Surfaced in recall + formatRecall
    const rec = recall(store, scope, 'ESM import syntax', { hybrid: true, includeV3Meta: true })
    assert.equal(rec.hits.length, 1)
    assert.equal(rec.hits[0].consensusBadge, '[CONSENSUS]')
    const md = formatRecall(rec)
    assert.match(md, /\[CONSENSUS\]/)

    // envTruthOverride(verified: true) -> [AXIOM]
    const evOk = envTruthOverride(store, scope, 'c-node', { verified: true, reason: 'tests_passed' })
    assert.equal(evOk.envVerified, true)
    assert.equal(formatConsensusBadge(store.nodeRow('c-node')), '[AXIOM]')

    // envTruthOverride(verified: false) -> refutes axiom & clamps Q <= 0.1
    const evFail = envTruthOverride(store, scope, 'c-node', { verified: false, reason: 'syntax_error' })
    assert.equal(evFail.envVerified, false)
    assert.ok(evFail.qValue <= 0.1)
    assert.equal(formatConsensusBadge(store.nodeRow('c-node')), '')
  } finally {
    store.close()
  }
})

test('v4.0 e2e: Conjunctive Hypergraph 0% single-condition false fire vs 100% full context hit', () => {
  const store = new Store(':memory:')
  const scope = 'repo:hyper-e2e'
  try {
    defineHyperedge(store, scope, {
      id: 'hy-win-sqlite',
      action: 'Use VACUUM INTO instead of raw cp on Windows SQLite WAL DBs',
      conditions: [
        { kind: 'os', key: 'win32' },
        { kind: 'glob', key: 'src/store*.js' },
        { kind: 'err', key: 'sqlite_busy' },
      ],
      threshold: 0.75,
      qValue: 0.92,
    })

    // Single condition: 1/3 = 33% < 75% -> 0% false fire
    const single = evaluateHypergraph(store, scope, {
      os: 'win32',
      paths: ['README.md'],
      errorText: '',
    })
    assert.equal(single.length, 0)

    // Full context: 3/3 = 100% >= 75% -> hit
    const full = evaluateHypergraph(store, scope, {
      os: 'win32',
      paths: ['src/store.js'],
      errorText: 'Error: SQLITE_BUSY: database is locked',
    }, { touch: true })
    assert.equal(full.length, 1)
    assert.equal(full[0].ratio, 1)
    const hint = formatHyperedgeHint(full)
    assert.match(hint, /\[soul-hyper\] \(100%, 3\/3, Q=0\.92\)/)
  } finally {
    store.close()
  }
})

test('v4.0 e2e: Merkle-CRDT sync across two independent SQLite DBs (commutative, idempotent, 0 personal leak)', () => {
  const dir = makeTempDir('dsh-soul-crdt-')
  const dbA = new Store(join(dir, 'a.sqlite'))
  const dbB = new Store(join(dir, 'b.sqlite'))
  const dbC = new Store(join(dir, 'c.sqlite'))
  const scope = 'repo:crdt-e2e'
  try {
    dbA.recordNodes(scope, {
      nodes: [
        { id: 'shared-1', kind: 'decision', claim: 'Use strict ESM modules', privacy_tier: 'repo', hlc: '000000000000100-000000-a', witness_agents: ['dsh'], q_value: 0.8 },
        { id: 'priv-1', kind: 'constraint', claim: 'My private personal note', privacy_tier: 'personal', hlc: '000000000000200-000000-a' },
      ],
    })
    dbB.recordNodes(scope, {
      nodes: [
        { id: 'shared-1', kind: 'decision', claim: 'Use strict ESM modules', privacy_tier: 'repo', hlc: '000000000000150-000000-b', witness_agents: ['claude-code'], q_value: 0.85 },
        { id: 'shared-2', kind: 'decision', claim: 'Keep 0 runtime dependencies', privacy_tier: 'repo', hlc: '000000000000160-000000-b', witness_agents: ['claude-code'], q_value: 0.9 },
      ],
    })

    const deltaA = exportCrdtDelta(dbA, scope, { sourceAgent: 'dsh' })
    const deltaB = exportCrdtDelta(dbB, scope, { sourceAgent: 'claude-code' })

    // 0% personal privacy leak
    assert.equal(deltaA.nodes.some(n => n.id === 'priv-1'), false)

    // Merge A then B into C, and B then A into B (wait: compare canonical A+B vs B+A on fresh DBs)
    const dbAB = new Store(join(dir, 'ab.sqlite'))
    const dbBA = new Store(join(dir, 'ba.sqlite'))
    try {
      mergeCrdtDelta(dbAB, scope, deltaA)
      mergeCrdtDelta(dbAB, scope, deltaB)

      mergeCrdtDelta(dbBA, scope, deltaB)
      mergeCrdtDelta(dbBA, scope, deltaA)

      const outAB = exportCrdtDelta(dbAB, scope)
      const outBA = exportCrdtDelta(dbBA, scope)
      assert.equal(outAB.merkleRoot, outBA.merkleRoot)
      assert.equal(dbAB.nodeRow('priv-1'), null)
      assert.deepEqual(dbAB.nodeRow('shared-1').witness_agents.sort(), ['claude-code', 'dsh'])

      // Idempotent re-merge
      const rootBefore = outAB.merkleRoot
      mergeCrdtDelta(dbAB, scope, deltaA)
      mergeCrdtDelta(dbAB, scope, deltaB)
      assert.equal(exportCrdtDelta(dbAB, scope).merkleRoot, rootBefore)
    } finally {
      dbAB.close()
      dbBA.close()
    }
  } finally {
    dbA.close()
    dbB.close()
    dbC.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v4.0 e2e: universal rules projection preserves user content outside markers', () => {
  const dir = makeTempDir('dsh-soul-rules-')
  const store = new Store(':memory:')
  const scope = 'repo:rules-e2e'
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '# My Custom Team Rules\nKeep $& and $1 literal.\n', 'utf8')
    store.recordNodes(scope, {
      nodes: [
        { id: 'r1', kind: 'constraint', claim: 'Run npm test before committing', pin: 1, q_value: 0.95, privacy_tier: 'repo' },
        { id: 'r2', kind: 'constraint', claim: 'Secret personal reminder', pin: 1, q_value: 0.95, privacy_tier: 'personal' },
      ],
    })

    const res = projectHostRules(store, scope, dir, { targets: ['agents', 'claude', 'cursor'] })
    assert.equal(res.ok, true)
    assert.equal(res.ruleCount, 1)

    const agentsMd = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.match(agentsMd, /# My Custom Team Rules/)
    assert.match(agentsMd, /Keep \$& and \$1 literal\./)
    assert.match(agentsMd, /Run npm test before committing/)
    assert.doesNotMatch(agentsMd, /Secret personal reminder/)
    assert.ok(existsSync(join(dir, 'CLAUDE.md')))
    assert.ok(existsSync(join(dir, '.cursor', 'rules', 'soul.mdc')))
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v4.0 regression (DSH 0.4.0-rc.1): 严禁 constraint capture + exec.arguments JSON/object in post-execute', async () => {
  // 1) Skeleton `严禁` constraint extraction
  const events = [
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '严禁修改生产数据库迁移脚本。' }] } } },
  ]
  const blocks = normalize(events)
  const extracted = extract(blocks, { scope: 's' })
  assert.equal(extracted.nodes.length, 1)
  assert.equal(extracted.nodes[0].kind, 'constraint')
  assert.equal(extracted.nodes[0].pin, 1)
  assert.match(extracted.nodes[0].claim, /严禁修改生产数据库迁移脚本/)

  // 2) Live plugin `tools/post-execute` reads exec.arguments (JSON string & object)
  const dir = makeTempDir('dsh-soul-040-')
  const dbPath = join(dir, 'evolve.sqlite')
  const ctx = createMockCtx()
  const plugin = apply(ctx, { mode: 'auto', profile: 'test-040', database: dbPath })
  const agent = { session: { id: 'sess-040', header: { cwd: dir } } }
  try {
    const scope = plugin.components.cwdFor(agent) ? (await ctx.commandsMap.get('soul').handler({ agent, rawInput: 'status' })).text.match(/`([^`]+)`\s*\(branch:/)?.[1] : null
    assert.ok(scope)

    // Add a pinned rule with glob matching src/auth/login.js
    const addRes = await ctx.commandsMap.get('soul').handler({
      agent,
      rawInput: 'add 严禁修改 token 签名逻辑 --pin --glob src/auth/**',
    })
    assert.equal(addRes.kind, 'success')

    // DSH 0.4.0-rc.1 passes `exec.arguments` as a JSON string!
    const decision1 = await ctx.emitHook(
      'tools/post-execute',
      { name: 'edit_file', agent, arguments: JSON.stringify({ path: 'src/auth/login.js' }) },
      { content: [{ type: 'text', text: 'ok' }] },
      async () => ({ kind: 'accept', content: [{ type: 'text', text: 'ok' }] }),
    )
    const appended1 = (decision1?.content ?? []).map(b => b.text).join('\n')
    assert.match(appended1, /\[soul-reflex\]/)
    assert.match(appended1, /严禁修改 token 签名逻辑/)

    // Trigger error with exec.arguments as an object, then resolve -> antibody captures paths_glob
    await ctx.emitHook(
      'tools/post-execute',
      { name: 'edit_file', agent, arguments: { file_path: 'src/auth/token.js' } },
      { isError: true, content: [{ type: 'text', text: 'TypeError: Cannot read properties of undefined (reading sign)' }] },
      async () => ({ kind: 'accept', isError: true, content: [{ type: 'text', text: 'TypeError: Cannot read properties of undefined (reading sign)' }] }),
    )
    await ctx.emitHook(
      'tools/post-execute',
      { name: 'edit_file', agent, arguments: { file_path: 'src/auth/token.js' } },
      { isError: false, content: [{ type: 'text', text: 'fixed sign helper' }] },
      async () => ({ kind: 'accept', isError: false, content: [{ type: 'text', text: 'fixed sign helper' }] }),
    )
    const antibodies = plugin.store.listAntibodies(scope)
    assert.equal(antibodies.length, 1)
    assert.equal(antibodies[0].paths_glob, 'src/auth/token.js')

    // v4.0 /soul subcommands smoke test
    const txBegin = await ctx.commandsMap.get('soul').handler({ agent, rawInput: 'tx begin smoke' })
    assert.equal(txBegin.kind, 'success')
    const txList = await ctx.commandsMap.get('soul').handler({ agent, rawInput: 'tx list' })
    assert.match(txList.text, /Cognitive Transactions/)

    const mesiRes = await ctx.commandsMap.get('soul').handler({ agent, rawInput: 'mesi' })
    assert.match(mesiRes.text, /Semantic MESI Coherence Bus/)

    const consRes = await ctx.commandsMap.get('soul').handler({ agent, rawInput: 'consensus' })
    assert.match(consRes.text, /Byzantine Bayesian Consensus/)

    const hyperAdd = await ctx.commandsMap.get('soul').handler({
      agent,
      rawInput: `hyper add Check token expiry --cond os:${process.platform},glob:src/auth/** --threshold 0.75`,
    })
    assert.equal(hyperAdd.kind, 'success')
    const hyperList = await ctx.commandsMap.get('soul').handler({ agent, rawInput: 'hyper list' })
    assert.match(hyperList.text, /Check token expiry/)

    // Hyperedge fires via post-execute on matching path!
    const decision2 = await ctx.emitHook(
      'tools/post-execute',
      { name: 'read_file', agent, arguments: JSON.stringify({ file_path: 'src/auth/refresh.js' }) },
      { content: [{ type: 'text', text: 'file contents' }] },
      async () => ({ kind: 'accept', content: [{ type: 'text', text: 'file contents' }] }),
    )
    const appended2 = (decision2?.content ?? []).map(b => b.text).join('\n')
    assert.match(appended2, /\[soul-hyper\]/)
    assert.match(appended2, /Check token expiry/)

    // Sync export/import & project-rules commands
    const syncFile = join(dir, 'sync-pack.json')
    const expRes = await ctx.commandsMap.get('soul').handler({ agent, rawInput: `export-sync ${syncFile}` })
    assert.equal(expRes.kind, 'success')
    assert.match(expRes.text, /Merkle-CRDT Sync Export/)
    const impRes = await ctx.commandsMap.get('soul').handler({ agent, rawInput: `import-sync ${syncFile}` })
    assert.equal(impRes.kind, 'success')
    assert.match(impRes.text, /Merkle-CRDT Sync Import/)
    const projRes = await ctx.commandsMap.get('soul').handler({ agent, rawInput: 'project-rules --targets agents,cursor --dry-run' })
    assert.equal(projRes.kind, 'success')
    assert.match(projRes.text, /\[dry-run\] Projected/)

    // buildFrozenL0 defaults to 0 sync writes when recordReads is false
    const built = buildFrozenL0(plugin.store, scope, { sessionId: 'sess-readonly' })
    assert.ok(built.text.includes('严禁修改 token 签名逻辑'))
    const readers = plugin.store.db.prepare("SELECT COUNT(*) n FROM mesi_read_set WHERE scope=? AND session_id='sess-readonly'").get(scope).n
    assert.equal(readers, 0)

    // capture tags agent_id & privacy_tier
    capture(plugin.store, scope, [
      { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '必须使用 Node 24' }] } } },
    ], { agentId: 'claude-code', privacyTier: 'repo', hlc: '000000000000999-000000-cc' })
    const capRow = plugin.store.activeNodes(scope, 50).find(n => n.claim.includes('Node 24'))
    assert.ok(capRow)
    assert.equal(capRow.agent_id, 'claude-code')
    assert.equal(capRow.privacy_tier, 'repo')
    assert.equal(capRow.hlc, '000000000000999-000000-cc')
  } finally {
    await plugin.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
