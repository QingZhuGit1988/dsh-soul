import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { extractHookPayloadContext, runLifecycleHook } from '../src/hook-bridge.js'
import { SUPPORTED_HOSTS, generateHostConfig, installHostConfig } from '../src/host-installer.js'
import { createMcpServer } from '../src/mcp-server.js'
import { Store } from '../src/store.js'
import { recordAntibody } from '../src/antibody.js'
import { estTokens } from '../src/util.js'

const CLI_PATH = resolve('bin/dsh-soul.js')

function makeTmpDir(prefix = 'soul-v40-universal-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function tryImport(spec) {
  try {
    return await import(spec)
  } catch {
    return null
  }
}

test('extractHookPayloadContext normalizes Claude Code, Cursor, Codex, and Antigravity payloads', () => {
  const claude = extractHookPayloadContext({
    hook_event_name: 'PostToolUse',
    session_id: 'cc-sess-1',
    tool_name: 'Bash',
    tool_input: { command: 'node tests/auth.test.mjs', file_path: 'src/auth/jwt.js' },
    tool_response: { stderr: 'SQLITE_BUSY: database is locked', exit_code: 1 },
  }, { agentId: 'claude-code' })
  assert.equal(claude.hostFormat, 'claude-code')
  assert.equal(claude.agentId, 'claude-code')
  assert.equal(claude.sessionId, 'cc-sess-1')
  assert.equal(claude.tool, 'Bash')
  assert.ok(claude.paths.includes('src/auth/jwt.js'))
  assert.ok(claude.paths.includes('tests/auth.test.mjs'))
  assert.equal(claude.isError, true)
  assert.match(claude.error, /SQLITE_BUSY/)

  const cursor = extractHookPayloadContext({
    conversation_id: 'cur-1',
    workspace_roots: ['C:/repo/app'],
    toolName: 'edit_file',
    toolArgs: { filePath: 'src\\db\\pool.ts' },
    result: 'ok',
  }, { agentId: 'cursor' })
  assert.equal(cursor.hostFormat, 'cursor')
  assert.equal(cursor.sessionId, 'cur-1')
  assert.equal(cursor.cwd, 'C:/repo/app')
  assert.ok(cursor.paths.includes('src/db/pool.ts'))
  assert.equal(cursor.isError, false)

  const codex = extractHookPayloadContext({
    turn_id: 'cdx-1',
    call_id: 'call-9',
    tool: 'apply_patch',
    args: { patch: '*** Update File: src/core/router.js\n@@\n+test' },
    exit_code: 0,
    'last-assistant-message': 'Updated router.js cleanly',
  }, { agentId: 'codex' })
  assert.equal(codex.hostFormat, 'codex')
  assert.ok(codex.paths.includes('src/core/router.js'))
  assert.match(codex.text, /Updated router\.js/)

  const agy = extractHookPayloadContext({
    session_id: 'agy-1',
    tool: 'run_command',
    paths: ['src/mcp-server.js'],
    error: 'ENOENT: no such file or directory',
    text: 'Check missing config file',
  }, { agentId: 'antigravity' })
  assert.equal(agy.hostFormat, 'antigravity')
  assert.equal(agy.sessionId, 'agy-1')
  assert.ok(agy.paths.includes('src/mcp-server.js'))
  assert.equal(agy.isError, true)
  assert.match(agy.error, /ENOENT/)
})

test('runLifecycleHook executes session-start, post-tool, turn-end, pre-compact, and rejects invalid events', async () => {
  const tmp = makeTmpDir()
  const dbPath = join(tmp.dir, 'soul.sqlite')
  const scope = 'hook-scope'
  const store = new Store(dbPath, { rankedRecall: true })
  try {
    const mesi = await tryImport('../src/mesi.js')
    const hyper = await tryImport('../src/hypergraph.js')

    store.recordNodes(scope, {
      nodes: [
        {
          id: 'l0-pin-1',
          kind: 'constraint',
          claim: 'Never use raw string interpolation in SQL queries',
          paths_glob: 'src/db/**',
          pin: true,
          source: 'user',
        },
        {
          id: 'l0-reflex-1',
          kind: 'constraint',
          claim: 'Always set busy_timeout=5000 before WAL writes',
          paths_glob: 'src/db/**',
          pin: false,
          source: 'correction',
        },
      ],
    })

    recordAntibody(store, scope, {
      errorText: 'SQLITE_BUSY: database is locked at src/db/pool.js:42',
      rootCause: 'Concurrent SQLite writers without busy_timeout',
      fixRecipe: 'Set PRAGMA busy_timeout=5000 and retry transaction',
      pathsGlob: 'src/db/**',
    })

    store.upsertWorkingFrame(scope, 'sess-h1', {
      goal: 'Stabilize SQLite concurrency',
      dead_ends: ['Tried disabling WAL mode; broke concurrent readers'],
      hypotheses: ['busy_timeout resolves lock contention'],
      active_surface: ['src/db/pool.js'],
    })

    const hasMesi = Boolean(mesi && typeof store.enqueueMesiEvent === 'function' && typeof store.drainMesiEvents === 'function')
    if (hasMesi) {
      store.enqueueMesiEvent(scope, {
        targetSession: 'sess-h1',
        sourceAgent: 'claude-code',
        nodeId: 'l0-pin-1',
        newVersion: 2,
        reason: 'updated SQL rule',
        hlc: '000000000000001-000000-claude-code',
      })
    }

    const hasHyper = Boolean(hyper && typeof store.listHyperedges === 'function' && typeof store.upsertHyperedge === 'function')
    if (hasHyper) {
      hyper.defineHyperedge(store, scope, {
        id: 'he-sqlite-busy',
        action: 'Wrap SQLite writes in retry loop with exponential backoff',
        conditions: [
          { kind: 'glob', key: 'src/db/**' },
          { kind: 'err', key: 'sqlite_busy' },
        ],
        threshold: 0.9,
      })
    }

    // 1. session-start returns L0 + handoff + pending MESI
    const ss = await runLifecycleHook('session-start', {
      session_id: 'sess-h1',
    }, { store, scope, branch: '*', agentId: 'cursor' })
    assert.equal(ss.ok, true)
    assert.equal(ss.event, 'session-start')
    assert.match(ss.context, /SQL queries/)
    assert.match(ss.context, /\[working-state\]/)
    assert.match(ss.context, /disabling WAL mode/)
    if (hasMesi) {
      assert.equal(ss.mesiCount, 1)
      assert.match(ss.context, /soul-mesi:INVALIDATE/)
    }

    // 2. post-tool with Claude Code payload (reflex + antibody + hypergraph)
    if (hasMesi) {
      store.enqueueMesiEvent(scope, {
        targetSession: 'sess-cc',
        sourceAgent: 'codex',
        nodeId: 'l0-reflex-1',
        newVersion: 2,
        reason: 'updated WAL timeout',
        hlc: '000000000000002-000000-codex',
      })
    }
    const ptClaude = await runLifecycleHook('post-tool', {
      session_id: 'sess-cc',
      tool_name: 'Bash',
      tool_input: { file_path: 'src/db/pool.js', command: 'node test.js' },
      tool_response: { stderr: 'SQLITE_BUSY: database is locked at src/db/pool.js:99', exit_code: 1 },
    }, { store, scope, branch: '*', agentId: 'claude-code' })
    assert.equal(ptClaude.ok, true)
    assert.ok(ptClaude.reflexCount >= 1)
    assert.equal(ptClaude.antibodyHits, 1)
    assert.match(ptClaude.context, /\[soul-reflex\]/)
    assert.match(ptClaude.context, /\[soul-antibody\]/)
    if (hasMesi) {
      assert.equal(ptClaude.mesiCount, 1)
      assert.match(ptClaude.context, /soul-mesi:INVALIDATE/)
    }
    if (hasHyper) {
      assert.ok(ptClaude.hyperCount >= 1)
      assert.match(ptClaude.context, /\[soul-hyper\]/)
    }

    // 3. post-tool with Cursor payload
    const ptCursor = await runLifecycleHook('post-tool', {
      conversation_id: 'sess-cur',
      toolName: 'read_file',
      toolArgs: { filePath: 'src/db/pool.js' },
      result: 'file content ok',
    }, { store, scope, branch: '*', agentId: 'cursor' })
    assert.equal(ptCursor.ok, true)
    assert.ok(ptCursor.reflexCount >= 1)
    assert.equal(ptCursor.antibodyHits, 0)

    // 4. turn-end persists working_frame delta + captures explicit rule
    const te = await runLifecycleHook('turn-end', {
      session_id: 'sess-turn',
      messages: [
        { role: 'user', content: 'Always keep MCP stdout strictly JSON-RPC with zero debug logs.' },
        { role: 'assistant', content: 'Failed when writing console.log to stdout in src/mcp-server.js' },
      ],
      rules: [
        { claim: 'Use node:sqlite WAL mode for cross-agent sharing', kind: 'constraint', source: 'user', pin: true },
      ],
    }, { store, scope, branch: '*', agentId: 'claude-code' })
    assert.equal(te.ok, true)
    assert.equal(te.workingFrameUpdated, true)
    assert.ok(te.capturedRules >= 2)
    if (typeof store.updateNodeBelief === 'function') {
      assert.ok(te.beliefCount >= 2)
    }

    // 5. pre-compact preserves dead_ends within <= 250 tokens
    const pc = await runLifecycleHook('pre-compact', {
      session_id: 'sess-turn',
    }, { store, scope, branch: '*', agentId: 'claude-code' })
    assert.equal(pc.ok, true)
    assert.match(pc.context, /\[working-state\]/)
    assert.match(pc.context, /console\.log/)
    assert.ok(pc.tokens <= 250, `expected <= 250 tokens, got ${pc.tokens}`)
    assert.ok(estTokens(pc.context) <= 250)

    // 6. Invalid event degrades cleanly without throwing
    const bad = await runLifecycleHook('bogus-event', {}, { store, scope })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /Unsupported hook event/)
  } finally {
    store.close()
    tmp.cleanup()
  }
})

test('host-installer generates configs and non-destructively merges for all 4 supported hosts', () => {
  assert.deepEqual(SUPPORTED_HOSTS, ['claude-code', 'cursor', 'codex', 'antigravity'])
  const tmp = makeTmpDir()
  const dbPath = join(tmp.dir, 'soul.sqlite')
  try {
    for (const host of SUPPORTED_HOSTS) {
      const gen = generateHostConfig(host, { cliPath: CLI_PATH, dbPath })
      assert.equal(gen.host, host)
      assert.ok(gen.defaultTargetPath)
      assert.ok(gen.snippet.includes('dsh-soul'))
    }

    // Claude Code: dryRun writes nothing, real install preserves user server & hook, second run unchanged
    const claudeTarget = join(tmp.dir, '.claude', 'settings.json')
    mkdirSync(join(tmp.dir, '.claude'), { recursive: true })
    writeFileSync(claudeTarget, JSON.stringify({
      theme: 'dark',
      mcpServers: { other: { command: 'node', args: ['other.js'] } },
      hooks: {
        PostToolUse: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
      },
    }, null, 2))

    const ccDry = installHostConfig('claude-code', { targetPath: claudeTarget, cliPath: CLI_PATH, dbPath, dryRun: true })
    assert.equal(ccDry.ok, true)
    assert.equal(ccDry.dryRun, true)
    assert.equal(ccDry.action, 'update')
    assert.ok(!readFileSync(claudeTarget, 'utf8').includes('dsh-soul'))

    const ccReal = installHostConfig('claude-code', { targetPath: claudeTarget, cliPath: CLI_PATH, dbPath, dryRun: false })
    assert.equal(ccReal.ok, true)
    assert.equal(ccReal.action, 'update')
    const mergedClaude = JSON.parse(readFileSync(claudeTarget, 'utf8'))
    assert.equal(mergedClaude.theme, 'dark')
    assert.ok(mergedClaude.mcpServers.other)
    assert.ok(mergedClaude.mcpServers['dsh-soul'])
    assert.equal(mergedClaude.hooks.PostToolUse.length, 2)
    assert.equal(mergedClaude.hooks.PostToolUse[0].hooks[0].command, 'echo user-hook')
    assert.ok(mergedClaude.hooks.SessionStart.length === 1)
    assert.ok(mergedClaude.hooks.Stop.length === 1)
    assert.ok(mergedClaude.hooks.PreCompact.length === 1)

    const ccAgain = installHostConfig('claude-code', { targetPath: claudeTarget, cliPath: CLI_PATH, dbPath, dryRun: false })
    assert.equal(ccAgain.action, 'unchanged')

    // Cursor: create + preserve existing server
    const cursorTarget = join(tmp.dir, '.cursor', 'mcp.json')
    const curCreate = installHostConfig('cursor', { targetPath: cursorTarget, cliPath: CLI_PATH, dbPath, dryRun: false })
    assert.equal(curCreate.ok, true)
    assert.equal(curCreate.action, 'create')
    assert.ok(existsSync(cursorTarget))
    const curJson = JSON.parse(readFileSync(cursorTarget, 'utf8'))
    assert.ok(curJson.mcpServers['dsh-soul'])

    // Codex: TOML non-destructive merge & idempotent update
    const codexTarget = join(tmp.dir, 'config.toml')
    writeFileSync(codexTarget, 'model = "gpt-5"\n\n[mcp_servers.existing]\ncommand = "npx"\nargs = ["-y", "foo"]\n')
    const cdxDry = installHostConfig('codex', { targetPath: codexTarget, cliPath: CLI_PATH, dbPath, dryRun: true })
    assert.equal(cdxDry.ok, true)
    assert.equal(cdxDry.action, 'update')
    assert.ok(!readFileSync(codexTarget, 'utf8').includes('dsh-soul'))

    const cdxReal = installHostConfig('codex', { targetPath: codexTarget, cliPath: CLI_PATH, dbPath, dryRun: false })
    assert.equal(cdxReal.ok, true)
    const cdxText = readFileSync(codexTarget, 'utf8')
    assert.match(cdxText, /model = "gpt-5"/)
    assert.match(cdxText, /\[mcp_servers\.existing\]/)
    assert.match(cdxText, /\[mcp_servers\.dsh-soul\]/)

    const cdxAgain = installHostConfig('codex', { targetPath: codexTarget, cliPath: CLI_PATH, dbPath, dryRun: false })
    assert.equal(cdxAgain.action, 'unchanged')

    // Antigravity: create + invalid JSON protection
    const agyTarget = join(tmp.dir, 'agy-mcp.json')
    const agyCreate = installHostConfig('antigravity', { targetPath: agyTarget, cliPath: CLI_PATH, dbPath, dryRun: false })
    assert.equal(agyCreate.ok, true)
    assert.equal(agyCreate.action, 'create')
    assert.ok(JSON.parse(readFileSync(agyTarget, 'utf8')).mcpServers['dsh-soul'])

    const badJsonTarget = join(tmp.dir, 'broken.json')
    writeFileSync(badJsonTarget, '{not valid json')
    const badRes = installHostConfig('cursor', { targetPath: badJsonTarget, cliPath: CLI_PATH, dbPath, dryRun: false })
    assert.equal(badRes.ok, false)
    assert.equal(readFileSync(badJsonTarget, 'utf8'), '{not valid json')
  } finally {
    tmp.cleanup()
  }
})

test('upgraded MCP server exposes 8 tools, tracks clientInfo provenance, drains MESI, and drives MemTX', async () => {
  const tmp = makeTmpDir()
  const dbPath = join(tmp.dir, 'mcp-v4.sqlite')
  const scope = 'mcp-v4-scope'
  const store = new Store(dbPath, { rankedRecall: true })
  const server = createMcpServer({ store, scope, sessionId: 'sess-mcp-v4' })
  try {
    const mesi = await tryImport('../src/mesi.js')
    const memTx = await tryImport('../src/mem-tx.js')

    // Initialize with clientInfo.name -> provenance tracking
    const initRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', clientInfo: { name: 'claude-code', version: '1.0' } },
    })
    assert.equal(initRes.result.serverInfo.version, '4.0.0')

    const toolsRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.equal(toolsRes.result.tools.length, 8)
    const names = toolsRes.result.tools.map(t => t.name)
    for (const expected of [
      'soul_recall', 'soul_absorb', 'soul_heal', 'soul_fork',
      'soul_reflex', 'soul_check_error', 'soul_working_frame', 'soul_tx',
    ]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`)
    }

    // Absorb records provenance
    const absorbRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'soul_absorb',
        arguments: {
          claim: 'Always validate webhook HMAC signatures in src/webhooks/verify.js',
          kind: 'constraint',
          pin: true,
          paths_glob: 'src/webhooks/**',
        },
      },
    })
    assert.equal(absorbRes.result.isError, false)
    assert.equal(absorbRes.result.meta.agentId, 'claude-code')
    const nodeId = absorbRes.result.meta.nodeId
    const storedRow = store.nodeRow(nodeId)
    if (storedRow && 'agent_id' in storedRow) {
      assert.equal(storedRow.agent_id, 'claude-code')
    }

    // soul_reflex returns matching constraint
    const reflexRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'soul_reflex',
        arguments: { paths: ['src/webhooks/stripe.js'] },
      },
    })
    assert.equal(reflexRes.result.isError, false)
    assert.match(reflexRes.result.content[0].text, /HMAC signatures/)

    // soul_check_error matches SimHash antibody
    recordAntibody(store, scope, {
      errorText: 'TypeError: Cannot read properties of undefined (reading verifySignature) at src/webhooks/stripe.js:42',
      rootCause: 'Missing rawBody middleware before webhook verification',
      fixRecipe: 'Mount express.raw() on /webhooks route',
      pathsGlob: 'src/webhooks/**',
    })
    const errRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'soul_check_error',
        arguments: {
          errorText: 'TypeError: Cannot read properties of undefined (reading verifySignature) at src/webhooks/stripe.js:12',
          paths: ['src/webhooks/stripe.js'],
        },
      },
    })
    assert.equal(errRes.result.isError, false)
    assert.match(errRes.result.content[0].text, /express\.raw/)

    // soul_working_frame update / get / clear
    const wfUpdate = await server.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'soul_working_frame',
        arguments: {
          action: 'update',
          session: 'wf-1',
          goal: 'Fix webhook signature check',
          deadEnd: 'JSON body parser mutates raw bytes',
          path: 'src/webhooks/verify.js',
        },
      },
    })
    assert.equal(wfUpdate.result.isError, false)
    assert.match(wfUpdate.result.content[0].text, /JSON body parser/)

    const wfGet = await server.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'soul_working_frame', arguments: { action: 'get', session: 'wf-1' } },
    })
    assert.match(wfGet.result.content[0].text, /Fix webhook signature check/)

    // MESI drain appended automatically on next tool call
    if (mesi && typeof store.enqueueMesiEvent === 'function' && typeof store.drainMesiEvents === 'function') {
      store.enqueueMesiEvent(scope, {
        targetSession: 'sess-mcp-v4',
        sourceAgent: 'codex',
        nodeId,
        newVersion: 2,
        reason: 'rotated HMAC scheme',
        hlc: '000000000000003-000000-codex',
      })
      const readRes = await server.handleMessage({
        jsonrpc: '2.0',
        id: 8,
        method: 'resources/read',
        params: { uri: 'soul://branch/current' },
      })
      const branchInfo = JSON.parse(readRes.result.contents[0].text)
      assert.equal(branchInfo.agentId, 'claude-code')
      assert.equal(branchInfo.pendingMesiCount, 1)

      const recallDrain = await server.handleMessage({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'soul_recall', arguments: { query: 'webhook HMAC' } },
      })
      assert.match(recallDrain.result.content[0].text, /soul-mesi:INVALIDATE/)
      assert.equal(recallDrain.result.meta.mesiInvalidations.length, 1)
    }

    // soul_tx lifecycle (begin -> stage -> commit rejected -> rollback w/ antibody -> begin/stage/commit)
    if (memTx && typeof store.createMemTx === 'function') {
      const tx1 = await server.handleMessage({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'soul_tx', arguments: { action: 'begin', label: 'speculative-1' } },
      })
      const tx1Id = tx1.result.meta.tx.txId
      assert.ok(tx1Id)

      const stage1 = await server.handleMessage({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'soul_tx',
          arguments: { action: 'stage', txId: tx1Id, claim: 'Speculative wrong assumption', kind: 'decision' },
        },
      })
      assert.equal(stage1.result.isError, false)

      const rejectCommit = await server.handleMessage({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'soul_tx', arguments: { action: 'commit', txId: tx1Id, evidence: {} } },
      })
      assert.equal(rejectCommit.result.isError, true)
      assert.match(rejectCommit.result.content[0].text, /evidence_required/)

      const rb1 = await server.handleMessage({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'soul_tx',
          arguments: {
            action: 'rollback',
            txId: tx1Id,
            reason: 'test failed',
            deadEndRecipe: 'Do not cache raw webhook bodies globally',
            errorText: 'RangeError: webhook cache overflow',
          },
        },
      })
      assert.equal(rb1.result.isError, false)

      const tx2 = await server.handleMessage({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'soul_tx', arguments: { action: 'begin', label: 'verified-1' } },
      })
      const tx2Id = tx2.result.meta.tx.txId
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: {
          name: 'soul_tx',
          arguments: { action: 'stage', txId: tx2Id, claim: 'Verified webhook streaming fix', kind: 'decision' },
        },
      })
      const commit2 = await server.handleMessage({
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: {
          name: 'soul_tx',
          arguments: { action: 'commit', txId: tx2Id, evidence: { testPass: true } },
        },
      })
      assert.equal(commit2.result.isError, false)
      assert.match(commit2.result.content[0].text, /promoted 1/)
    }

    const resRead = await server.handleMessage({
      jsonrpc: '2.0',
      id: 17,
      method: 'resources/read',
      params: { uri: 'soul://branch/current' },
    })
    const info = JSON.parse(resRead.result.contents[0].text)
    assert.equal(info.agentId, 'claude-code')
    assert.equal(typeof info.openTxCount, 'number')
    assert.equal(typeof info.pendingMesiCount, 'number')
  } finally {
    server.close()
    store.close()
    tmp.cleanup()
  }
})

test('CLI supports v4.0.0 --help, install --dry-run, and hook stdin smoke test', () => {
  const tmp = makeTmpDir()
  const dbPath = join(tmp.dir, 'cli-v4.sqlite')
  try {
    const store = new Store(dbPath, { rankedRecall: true })
    store.recordNodes('cli-v4-scope', {
      nodes: [{
        id: 'cv4-1',
        kind: 'constraint',
        claim: 'Prefer zero-dependency Node ESM modules',
        paths_glob: 'src/**',
        pin: true,
      }],
    })
    store.close()

    const help = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' })
    assert.match(help, /v4\.0\.0/)
    assert.match(help, /dsh-soul hook/)
    assert.match(help, /dsh-soul install/)
    assert.match(help, /dsh-soul sync-export/)
    assert.match(help, /dsh-soul sync-import/)
    assert.match(help, /dsh-soul project-rules/)

    const target = join(tmp.dir, 'claude-settings.json')
    const installOut = execFileSync(process.execPath, [
      CLI_PATH, 'install', 'claude-code', '--db', dbPath, '--target', target, '--dry-run',
    ], { encoding: 'utf8' })
    const installJson = JSON.parse(installOut)
    assert.equal(installJson.ok, true)
    assert.equal(installJson.dryRun, true)
    assert.equal(existsSync(target), false)

    const hookPayload = JSON.stringify({
      session_id: 'cli-hook-1',
      tool_name: 'read_file',
      tool_input: { file_path: 'src/index.js' },
      tool_response: { stdout: 'ok' },
    })
    const hookOut = execFileSync(process.execPath, [
      CLI_PATH, 'hook', 'post-tool', '--agent', 'claude-code', '--db', dbPath, '--scope', 'cli-v4-scope',
    ], { input: hookPayload, encoding: 'utf8' })
    const hookJson = JSON.parse(hookOut)
    assert.equal(hookJson.ok, true)
    assert.equal(hookJson.event, 'post-tool')
    assert.ok(hookJson.reflexCount >= 1)
    assert.match(hookJson.context, /zero-dependency Node ESM/)
  } finally {
    tmp.cleanup()
  }
})
