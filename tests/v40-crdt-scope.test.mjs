import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.js'
import { clearGitContextCache, gitContext, hash, projectScope } from '../src/util.js'
import { resolveRepoContext } from '../src/scope-resolver.js'
import { computeMerkleRoot, exportCrdtDelta, mergeCrdtDelta } from '../src/crdt-sync.js'
import { MANAGED_END, MANAGED_START, projectHostRules } from '../src/rules-projection.js'

function makeTmpDir(t, prefix = 'soul-v40-crdt-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function hasV12Columns(store) {
  const cols = new Set(store.db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
  return cols.has('privacy_tier') && cols.has('hlc') && cols.has('witness_agents') && cols.has('belief_alpha') && cols.has('tx_id')
}

function insertNode(store, scope, n) {
  const cols = new Set(store.db.prepare('PRAGMA table_info(node)').all().map(c => c.name))
  const now = n.created ?? 1000
  const vals = {
    id: n.id,
    scope,
    kind: n.kind ?? 'decision',
    claim: n.claim,
    terms: JSON.stringify(n.terms ?? [n.claim.toLowerCase().slice(0, 12)]),
    anchor: n.anchor ?? null,
    hash: n.hash ?? null,
    source: n.source ?? 'agent',
    seq: n.seq ?? 0,
    pin: n.pin ? 1 : 0,
    valid_from: n.valid_from ?? now,
    valid_to: n.valid_to ?? null,
    recorded_at: now,
    weight: 1.0,
    support: 1,
    hits: 0,
    state: n.state ?? 'active',
    created: now,
    seen: n.seen ?? now,
    superseded_by: n.superseded_by ?? null,
    branch: n.branch ?? '*',
    paths_glob: n.paths_glob ?? null,
    git_sha: n.git_sha ?? null,
    event_time: n.event_time ?? now,
    stale_check: 0,
    q_value: n.q_value ?? 0.7,
    helpful: 0,
    harmful: 0,
    context_text: '',
    status: n.status ?? 'healthy',
    stress_reason: n.stress_reason ?? null,
    symbol_hash: n.symbol_hash ?? null,
    lobe_id: n.lobe_id ?? null,
    compiled_guardrail: n.compiled_guardrail ? 1 : 0,
    version: n.version ?? 1,
    agent_id: n.agent_id ?? 'dsh',
    belief_alpha: n.belief_alpha ?? 2.0,
    belief_beta: n.belief_beta ?? 1.0,
    witness_agents: JSON.stringify(n.witness_agents ?? []),
    env_verified: n.env_verified ? 1 : 0,
    privacy_tier: n.privacy_tier ?? 'repo',
    hlc: n.hlc ?? null,
    tx_id: n.tx_id ?? null,
  }
  const keys = Object.keys(vals).filter(k => cols.has(k))
  const placeholders = keys.map(() => '?').join(', ')
  store.db.prepare(`INSERT OR REPLACE INTO node(${keys.join(', ')}) VALUES (${placeholders})`)
    .run(...keys.map(k => vals[k]))
}

function makeTestStore(t) {
  let clock = 1_700_000_000_000
  const store = new Store(':memory:', { now: () => ++clock })
  t.after(() => store.close())
  // Ensure tests work seamlessly whether running against v11 or v12 Store.
  if (!hasV12Columns(store)) {
    const adds = [
      ['version', 'INTEGER NOT NULL DEFAULT 1'],
      ['agent_id', "TEXT DEFAULT 'dsh'"],
      ['belief_alpha', 'REAL NOT NULL DEFAULT 2.0'],
      ['belief_beta', 'REAL NOT NULL DEFAULT 1.0'],
      ['witness_agents', "TEXT NOT NULL DEFAULT '[]'"],
      ['env_verified', 'INTEGER NOT NULL DEFAULT 0'],
      ['privacy_tier', "TEXT NOT NULL DEFAULT 'repo'"],
      ['hlc', 'TEXT'],
      ['tx_id', 'TEXT'],
    ]
    for (const [col, decl] of adds) {
      store.db.exec(`ALTER TABLE node ADD COLUMN ${col} ${decl}`)
    }
  }
  return store
}

// ---------------------------------------------------------------------------
// 1. scope-resolver.js parity (normal git repo + subdir + git worktree)
// ---------------------------------------------------------------------------

test('resolveRepoContext matches dsh-soul projectScope byte-for-byte in normal repo, subdir, and worktree', t => {
  const dir = makeTmpDir(t, 'soul-scope-')
  const mainRepo = join(dir, 'repo-main')
  const worktreeDir = join(dir, 'repo-wt')
  const dshHome = join(dir, 'dsh-home')
  mkdirSync(mainRepo, { recursive: true })

  execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo, stdio: 'pipe' })
  writeFileSync(join(mainRepo, 'README.md'), '# hello\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: mainRepo, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, stdio: 'pipe' })
  execFileSync('git', ['worktree', 'add', '-b', 'feat-wt', worktreeDir], { cwd: mainRepo, stdio: 'pipe' })

  const subDir = join(mainRepo, 'nested', 'deep')
  mkdirSync(subDir, { recursive: true })
  clearGitContextCache()

  const expectedMainSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: mainRepo, encoding: 'utf8' }).trim().toLowerCase()
  const mainCtx = resolveRepoContext(mainRepo, { dshHome, profile: 'work' })
  const subCtx = resolveRepoContext(subDir, { dshHome, profile: 'work' })
  const wtCtx = resolveRepoContext(worktreeDir, { dshHome, profile: 'work' })

  // Byte-for-byte parity with existing dsh-soul projectScope / gitContext
  assert.equal(mainCtx.scope, projectScope(mainRepo))
  assert.equal(subCtx.scope, projectScope(subDir))
  assert.equal(wtCtx.scope, projectScope(worktreeDir))
  assert.equal(mainCtx.scope, subCtx.scope)
  assert.equal(mainCtx.scope, wtCtx.scope)

  assert.equal(mainCtx.isWorktree, false)
  assert.equal(wtCtx.isWorktree, true)
  assert.equal(mainCtx.branch, 'main')
  assert.equal(wtCtx.branch, 'feat-wt')
  assert.equal(mainCtx.headSha, expectedMainSha)
  assert.equal(wtCtx.headSha, expectedMainSha)
  assert.equal(mainCtx.headSha.slice(0, 12), gitContext(mainRepo, { fresh: true }).gitSha)
  assert.equal(mainCtx.defaultDbPath, join(dshHome, 'dsh-soul', 'work', 'evolve.sqlite'))
  assert.ok(mainCtx.gitDir)
  assert.ok(mainCtx.commonDir)
  assert.equal(wtCtx.commonDir.toLowerCase(), mainCtx.commonDir.toLowerCase())

  // Clean up git worktree registration before tempdir removal on Windows
  execFileSync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: mainRepo, stdio: 'pipe' })
})

test('resolveRepoContext handles non-git directory and detached HEAD cleanly', t => {
  const dir = makeTmpDir(t, 'soul-scope-nogit-')
  const plain = join(dir, 'plain')
  mkdirSync(plain, { recursive: true })
  clearGitContextCache()

  const plainCtx = resolveRepoContext(plain, { dshHome: join(dir, 'home') })
  assert.equal(plainCtx.repoRoot, null)
  assert.equal(plainCtx.gitDir, null)
  assert.equal(plainCtx.commonDir, null)
  assert.equal(plainCtx.isWorktree, false)
  assert.equal(plainCtx.branch, '*')
  assert.equal(plainCtx.headSha, null)
  assert.equal(plainCtx.scope, projectScope(plain))

  // Detached HEAD check via fake .git directory
  const detached = join(dir, 'detached')
  mkdirSync(join(detached, '.git'), { recursive: true })
  const fakeSha = '0123456789abcdef0123456789abcdef01234567'
  writeFileSync(join(detached, '.git', 'HEAD'), `${fakeSha}\n`, 'utf8')
  const detachedCtx = resolveRepoContext(detached, { dshHome: join(dir, 'home') })
  assert.equal(detachedCtx.branch, 'HEAD')
  assert.equal(detachedCtx.headSha, fakeSha)
  assert.equal(detachedCtx.scope, projectScope(detached))
})

// ---------------------------------------------------------------------------
// 2. crdt-sync.js Merkle root, commutativity, idempotence, tombstones, privacy
// ---------------------------------------------------------------------------

test('computeMerkleRoot returns SHA-256("empty") on empty list and is order-independent', () => {
  assert.equal(computeMerkleRoot([]), hash('empty'))
  assert.equal(computeMerkleRoot(), hash('empty'))

  const itemsA = [{ b: 2, a: 1 }, { id: 'n2', claim: 'alpha' }, 'raw-string']
  const itemsB = ['raw-string', { claim: 'alpha', id: 'n2' }, { a: 1, b: 2 }]
  assert.equal(computeMerkleRoot(itemsA), computeMerkleRoot(itemsB))
  assert.notEqual(computeMerkleRoot(itemsA), computeMerkleRoot([...itemsA, 'extra']))
})

test('CRDT merge is provably commutative: merge(A,B) === merge(B,A) including equal-HLC tie-break', t => {
  const scope = 'project:crdt-commute'

  const seedA = store => {
    insertNode(store, scope, {
      id: 'n-shared',
      claim: 'Use pnpm workspaces for packages',
      hlc: '001735544000000-000001-agentA',
      agent_id: 'claude-code',
      witness_agents: ['claude-code'],
      belief_alpha: 4.0,
      belief_beta: 1.0,
      env_verified: 0,
      q_value: 0.78,
      created: 100,
      seen: 150,
    })
    insertNode(store, scope, {
      id: 'n-tie',
      claim: 'Tie variant alpha rule',
      hlc: '001735544000000-000005-tie',
      witness_agents: ['dsh'],
      belief_alpha: 3.0,
      belief_beta: 1.0,
      created: 100,
      seen: 200,
    })
    insertNode(store, scope, {
      id: 'n-only-a',
      claim: 'Only in replica A',
      hlc: '001735544000000-000002-agentA',
      created: 110,
      seen: 110,
    })
    store.upsertAntibody(scope, {
      id: 'ab-a',
      err_sig_hi: 101,
      err_sig_lo: 202,
      paths_glob: 'src/*.js',
      root_cause: 'Lock timeout A',
      fix_recipe: 'Enable WAL busy_timeout',
      q_value: 0.82,
      hits: 3,
      updated_at: 500,
    })
  }

  const seedB = store => {
    insertNode(store, scope, {
      id: 'n-shared',
      claim: 'Use pnpm workspaces with strict peer deps',
      hlc: '001735544000000-000003-agentB',
      agent_id: 'codex',
      witness_agents: ['codex'],
      belief_alpha: 2.5,
      belief_beta: 1.5,
      env_verified: 1,
      q_value: 0.91,
      created: 90,
      seen: 250,
    })
    insertNode(store, scope, {
      id: 'n-tie',
      claim: 'Tie variant beta rule',
      hlc: '001735544000000-000005-tie',
      witness_agents: ['gemini'],
      belief_alpha: 2.0,
      belief_beta: 2.0,
      created: 120,
      seen: 190,
    })
    insertNode(store, scope, {
      id: 'n-only-b',
      claim: 'Only in replica B',
      hlc: '001735544000000-000004-agentB',
      created: 130,
      seen: 130,
    })
    store.upsertAntibody(scope, {
      id: 'ab-b',
      err_sig_hi: 101,
      err_sig_lo: 202,
      paths_glob: 'src/*.js',
      root_cause: 'Lock timeout B',
      fix_recipe: 'Enable WAL busy_timeout=5000',
      q_value: 0.94,
      hits: 5,
      updated_at: 600,
    })
  }

  const storeA = makeTestStore(t)
  const storeB = makeTestStore(t)
  seedA(storeA)
  seedB(storeB)

  const deltaA = exportCrdtDelta(storeA, scope, { sourceAgent: 'claude-code' })
  const deltaB = exportCrdtDelta(storeB, scope, { sourceAgent: 'codex' })

  const resAB = mergeCrdtDelta(storeA, scope, deltaB)
  const resBA = mergeCrdtDelta(storeB, scope, deltaA)

  assert.equal(resAB.ok, true)
  assert.equal(resBA.ok, true)
  assert.equal(resAB.merkleRoot, resBA.merkleRoot)

  const finalA = exportCrdtDelta(storeA, scope)
  const finalB = exportCrdtDelta(storeB, scope)
  assert.equal(finalA.merkleRoot, finalB.merkleRoot)
  assert.deepEqual(finalA.nodes, finalB.nodes)
  assert.deepEqual(finalA.antibodies, finalB.antibodies)

  const shared = finalA.nodes.find(n => n.id === 'n-shared')
  assert.equal(shared.claim, 'Use pnpm workspaces with strict peer deps') // higher HLC won
  assert.deepEqual(shared.witness_agents, ['claude-code', 'codex']) // set union
  assert.equal(shared.env_verified, 1) // logical OR
  assert.equal(shared.belief_alpha, 4.0) // max
  assert.equal(shared.belief_beta, 1.5) // max
  assert.equal(shared.q_value, 0.91) // max

  const ab = finalA.antibodies
  assert.equal(ab.length, 1)
  assert.equal(ab[0].hits, 5)
  assert.equal(ab[0].q_value, 0.94)
})

test('CRDT merge is strictly idempotent: merge(A, A) never double-counts belief or antibody hits', t => {
  const scope = 'project:crdt-idem'
  const store = makeTestStore(t)
  insertNode(store, scope, {
    id: 'n1',
    claim: 'Always run tests before commit',
    hlc: '001735544000000-000001-dsh',
    witness_agents: ['dsh', 'claude-code'],
    belief_alpha: 3.5,
    belief_beta: 1.2,
    q_value: 0.88,
  })
  store.upsertAntibody(scope, {
    id: 'ab-1',
    err_sig_hi: 42,
    err_sig_lo: 99,
    paths_glob: null,
    root_cause: 'Missing await',
    fix_recipe: 'Add await keyword',
    q_value: 0.9,
    hits: 4,
    updated_at: 1000,
  })

  const delta1 = exportCrdtDelta(store, scope)
  const res1 = mergeCrdtDelta(store, scope, delta1)
  const res2 = mergeCrdtDelta(store, scope, delta1)

  assert.equal(res1.merkleRoot, delta1.merkleRoot)
  assert.equal(res2.merkleRoot, delta1.merkleRoot)
  assert.equal(res1.applied, 0)
  assert.equal(res2.applied, 0)
  assert.equal(res1.antibodiesMerged, 0)

  const after = exportCrdtDelta(store, scope)
  assert.equal(after.nodes[0].belief_alpha, 3.5)
  assert.equal(after.nodes[0].belief_beta, 1.2)
  assert.equal(after.antibodies[0].hits, 4)
})

test('Tombstones dominate stale and higher-HLC LWW writes (OR-Set remove-wins)', t => {
  const scope = 'project:crdt-tomb'
  const storeA = makeTestStore(t)
  const storeB = makeTestStore(t)

  // Store A has node n-dead and explicitly tombstones it
  insertNode(storeA, scope, {
    id: 'n-dead',
    claim: 'Use deprecated gulp build',
    pin: 1,
    hlc: '001735544000000-000001-a',
  })
  storeA.putTombstone(scope, { claim: 'Use deprecated gulp build', reason: 'migrated to vite', nodeId: 'n-dead' })

  // Store B still has the node active with a MUCH HIGHER HLC
  insertNode(storeB, scope, {
    id: 'n-dead',
    claim: 'Use deprecated gulp build',
    pin: 1,
    hlc: '001999999999999-000099-b',
  })

  const deltaA = exportCrdtDelta(storeA, scope)
  const deltaB = exportCrdtDelta(storeB, scope)

  // B pulls A -> tombstoned
  const rBA = mergeCrdtDelta(storeB, scope, deltaA)
  assert.equal(rBA.ok, true)
  const rowB = storeB.nodeRow('n-dead')
  assert.equal(rowB.state, 'tombstoned')
  assert.equal(rowB.pin, 0)

  // A pulls B (higher HLC active write) -> tombstone STILL dominates!
  const rAB = mergeCrdtDelta(storeA, scope, deltaB)
  assert.equal(rAB.ok, true)
  const rowA = storeA.nodeRow('n-dead')
  assert.equal(rowA.state, 'tombstoned')
  assert.equal(rowA.pin, 0)

  assert.equal(rAB.merkleRoot, rBA.merkleRoot)
})

test('mergeCrdtDelta rejects tampered Merkle root unless verifyMerkle: false', t => {
  const scope = 'project:crdt-merkle'
  const storeA = makeTestStore(t)
  const storeB = makeTestStore(t)
  insertNode(storeA, scope, {
    id: 'n1',
    claim: 'Use ESM modules',
    hlc: '001735544000000-000001-a',
  })

  const delta = exportCrdtDelta(storeA, scope)
  const tampered = structuredClone(delta)
  tampered.nodes[0].claim = 'Tampered claim'

  assert.throws(() => mergeCrdtDelta(storeB, scope, tampered), /Merkle root mismatch/i)
  assert.equal(storeB.nodeRow('n1'), null)

  const bypassed = mergeCrdtDelta(storeB, scope, tampered, { verifyMerkle: false })
  assert.equal(bypassed.ok, true)
  assert.equal(storeB.nodeRow('n1')?.claim, 'Tampered claim')
})

test('0% personal privacy leak and secret redaction on export and merge', t => {
  const scope = 'project:crdt-privacy'
  const storeA = makeTestStore(t)
  const storeB = makeTestStore(t)

  const secretToken = 'sk-proj-1234567890abcdefghijklmnop'
  insertNode(storeA, scope, {
    id: 'n-personal',
    claim: 'PERSONAL_DIARY_NEVER_EXPORT private preference',
    privacy_tier: 'personal',
    hlc: '001735544000000-000001-a',
  })
  insertNode(storeA, scope, {
    id: 'n-tx-shadow',
    claim: 'UNCOMMITTED_SHADOW_NEVER_EXPORT draft',
    tx_id: 'tx-open-123',
    hlc: '001735544000000-000002-a',
  })
  insertNode(storeA, scope, {
    id: 'n-public-secret',
    claim: `API config uses api_key=${secretToken} in dev`,
    privacy_tier: 'repo',
    hlc: '001735544000000-000003-a',
  })
  storeA.upsertAntibody(scope, {
    id: 'ab-secret',
    err_sig_hi: 7,
    err_sig_lo: 8,
    root_cause: `Token leak ${secretToken}`,
    fix_recipe: `Remove password=supersecretvalue99 from env`,
    q_value: 0.9,
    hits: 1,
    updated_at: 1000,
  })

  const delta = exportCrdtDelta(storeA, scope)
  assert.equal(delta.nodes.length, 1)
  assert.equal(delta.nodes[0].id, 'n-public-secret')
  assert.ok(!JSON.stringify(delta).includes('PERSONAL_DIARY_NEVER_EXPORT'))
  assert.ok(!JSON.stringify(delta).includes('UNCOMMITTED_SHADOW_NEVER_EXPORT'))
  assert.ok(!JSON.stringify(delta).includes(secretToken))
  assert.ok(!JSON.stringify(delta).includes('supersecretvalue99'))
  assert.ok(delta.nodes[0].claim.includes('[REDACTED]'))
  assert.ok(delta.antibodies[0].fix_recipe.includes('[REDACTED]'))

  // Defense-in-depth: even a forged delta with personal node is ignored on merge
  const forgedNodes = [
    ...delta.nodes,
    { ...delta.nodes[0], id: 'n-forged-personal', privacy_tier: 'personal', claim: 'FORGED_PERSONAL' },
  ]
  const forgedPack = {
    ...delta,
    nodes: forgedNodes,
    merkleRoot: computeMerkleRoot([
      ...forgedNodes.map(data => ({ type: 'node', data })),
      ...delta.antibodies.map(data => ({ type: 'antibody', data })),
      ...delta.tombstones.map(data => ({ type: 'tombstone', data })),
    ]),
  }
  mergeCrdtDelta(storeB, scope, forgedPack)
  assert.equal(storeB.nodeRow('n-forged-personal'), null)
  assert.equal(storeB.nodeRow('n-public-secret')?.claim.includes('[REDACTED]'), true)
})

// ---------------------------------------------------------------------------
// 3. rules-projection.js
// ---------------------------------------------------------------------------

test('projectHostRules creates, updates, preserves user text outside markers, and supports dryRun', t => {
  const dir = makeTmpDir(t, 'soul-rules-')
  const scope = 'project:rules-test'
  const store = makeTestStore(t)

  // Eligible: pinned high-Q axiom
  insertNode(store, scope, {
    id: 'r-pin',
    claim: 'Use WAL mode for SQLite',
    pin: 1,
    q_value: 0.95,
    created: 100,
  })
  // Eligible: 2 independent families consensus with Beta mean >= 0.85 and Q >= 0.85
  insertNode(store, scope, {
    id: 'r-cons',
    claim: 'Run unit tests before pushing',
    pin: 0,
    q_value: 0.90,
    witness_agents: ['claude-code', 'codex'],
    belief_alpha: 6.0,
    belief_beta: 1.0,
    created: 200,
  })
  // Excluded: personal
  insertNode(store, scope, {
    id: 'r-personal',
    claim: 'Personal private rule',
    pin: 1,
    q_value: 0.99,
    privacy_tier: 'personal',
  })
  // Excluded: low Q
  insertNode(store, scope, {
    id: 'r-lowq',
    claim: 'Low confidence pinned rule',
    pin: 1,
    q_value: 0.50,
  })
  // Excluded: shadow tx_id
  insertNode(store, scope, {
    id: 'r-tx',
    claim: 'Uncommitted shadow rule',
    pin: 1,
    q_value: 0.99,
    tx_id: 'tx-1',
  })
  // Excluded: retired
  insertNode(store, scope, {
    id: 'r-retired',
    claim: 'Retired rule',
    pin: 1,
    q_value: 0.99,
    state: 'retired',
  })

  // Dry run writes nothing
  const dry = projectHostRules(store, scope, dir, { dryRun: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.ruleCount, 2)
  assert.equal(dry.files.length, 3)
  assert.ok(dry.files.every(f => f.action === 'create'))
  assert.equal(existsSync(join(dir, 'AGENTS.md')), false)
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false)
  assert.equal(existsSync(join(dir, '.cursor', 'rules', 'soul.mdc')), false)

  // Real create
  const created = projectHostRules(store, scope, dir)
  assert.ok(created.files.every(f => f.action === 'create'))
  const agentsPath = join(dir, 'AGENTS.md')
  const claudePath = join(dir, 'CLAUDE.md')
  const cursorPath = join(dir, '.cursor', 'rules', 'soul.mdc')

  const cursorContent = readFileSync(cursorPath, 'utf8')
  assert.ok(cursorContent.startsWith('---\n'))
  assert.ok(cursorContent.includes('alwaysApply: true'))
  assert.ok(cursorContent.includes(MANAGED_START))
  assert.ok(cursorContent.includes(MANAGED_END))
  assert.ok(cursorContent.includes('[AXIOM] Use WAL mode for SQLite (Q=0.95)'))
  assert.ok(cursorContent.includes('[CONSENSUS] Run unit tests before pushing (Q=0.90)'))
  assert.ok(!cursorContent.includes('Personal private rule'))
  assert.ok(!cursorContent.includes('Low confidence pinned rule'))
  assert.ok(!cursorContent.includes('Uncommitted shadow rule'))
  assert.ok(!cursorContent.includes('Retired rule'))

  // Add custom user text before AND after markers (including regex special $& / $1)
  const userHeader = '# My Repo Rules\n- Keep $& and $1 literal!\n\n'
  const userFooter = '\n\n## Team Notes\nDo not edit this footer.\n'
  writeFileSync(agentsPath, `${userHeader}${MANAGED_START}\nold content\n${MANAGED_END}${userFooter}`, 'utf8')

  // Add a third eligible rule and verify update preserves 100% of user text
  insertNode(store, scope, {
    id: 'r-env',
    claim: 'Node 24 ESM only',
    env_verified: 1,
    q_value: 0.92,
    created: 300,
  })
  const updated = projectHostRules(store, scope, dir, { targets: ['agents', 'claude', 'cursor'] })
  assert.ok(updated.files.every(f => f.action === 'update'))

  const updatedAgents = readFileSync(agentsPath, 'utf8')
  assert.ok(updatedAgents.startsWith(userHeader))
  assert.ok(updatedAgents.endsWith(userFooter))
  assert.ok(updatedAgents.includes('Node 24 ESM only'))
  assert.ok(!updatedAgents.includes('old content'))

  // Second run with no changes -> unchanged
  const unchanged = projectHostRules(store, scope, dir)
  assert.ok(unchanged.files.every(f => f.action === 'unchanged'))

  // Existing CLAUDE.md without markers -> appends cleanly without touching user prefix
  const customClaude = '# Custom Claude Instructions\nAlways be concise.'
  writeFileSync(claudePath, customClaude, 'utf8')
  projectHostRules(store, scope, dir, { targets: ['claude'] })
  const nextClaude = readFileSync(claudePath, 'utf8')
  assert.ok(nextClaude.startsWith(customClaude))
  assert.ok(nextClaude.includes(MANAGED_START))
  assert.ok(nextClaude.includes(MANAGED_END))
})
