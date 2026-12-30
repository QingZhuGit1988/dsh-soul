import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { createMcpServer } from '../src/mcp-server.js'
import { Store } from '../src/store.js'

const CLI_PATH = resolve('bin/dsh-soul.js')

function makeTmpDir(prefix = 'soul-v35-mcp-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return {
    dir,
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('MCP server supports initialize, notifications/initialized, ping, tools/list, and resources/list', async () => {
  const tmp = makeTmpDir()
  const dbPath = join(tmp.dir, 'soul.sqlite')
  const server = createMcpServer({ dbPath, scope: 'proj-a' })
  try {
    const initRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    })
    assert.equal(initRes.jsonrpc, '2.0')
    assert.equal(initRes.id, 1)
    assert.equal(initRes.result.protocolVersion, '2024-11-05')
    assert.equal(initRes.result.serverInfo.name, 'dsh-soul')
    assert.equal(initRes.result.serverInfo.version, '4.0.0')
    assert.ok(initRes.result.capabilities.tools)
    assert.ok(initRes.result.capabilities.resources)

    const notifRes = await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    assert.equal(notifRes, null)

    const pingRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.deepEqual(pingRes.result, {})

    const toolsRes = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const toolNames = toolsRes.result.tools.map(tool => tool.name)
    assert.deepEqual(toolNames, [
      'soul_recall',
      'soul_absorb',
      'soul_heal',
      'soul_fork',
      'soul_reflex',
      'soul_check_error',
      'soul_working_frame',
      'soul_tx',
    ])

    const resList = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' })
    assert.equal(resList.result.resources.length, 1)
    assert.equal(resList.result.resources[0].uri, 'soul://branch/current')
  } finally {
    server.close()
    tmp.cleanup()
  }
})

test('MCP tools cover absorb (with redaction), recall, heal, fork, and resources/read', async () => {
  const tmp = makeTmpDir()
  const dbPath = join(tmp.dir, 'soul.sqlite')
  const server = createMcpServer({ dbPath, scope: 'proj-b' })
  try {
    // Absorb a node containing a secret token — must be redacted.
    // Put secret at the end because redact() redacts `api_key=...` through end-of-line.
    const absorbRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'soul_absorb',
        arguments: {
          claim: 'Auth service uses JWT RS256 in src/auth/jwt.ts api_key=super-secret-value-12345',
          kind: 'constraint',
          pin: true,
          paths_glob: 'src/auth/**',
        },
      },
    })
    assert.equal(absorbRes.result.isError, false)
    const absorbedText = absorbRes.result.content[0].text
    assert.match(absorbedText, /\[REDACTED\]/)
    assert.doesNotMatch(absorbedText, /super-secret-value-12345/)
    const idMatch = absorbedText.match(/Absorbed node ([a-f0-9]+)/)
    assert.ok(idMatch, `expected node id in: ${absorbedText}`)
    const firstId = idMatch[1]

    // Recall should find the absorbed node.
    const recallRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'soul_recall',
        arguments: { query: 'JWT RS256 src/auth/jwt.ts', limit: 5 },
      },
    })
    assert.equal(recallRes.result.isError, false)
    assert.match(recallRes.result.content[0].text, new RegExp(firstId))
    assert.match(recallRes.result.content[0].text, /JWT RS256/)

    // Resource read reflects counts and recent nodes.
    const readRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'resources/read',
      params: { uri: 'soul://branch/current' },
    })
    const resource = JSON.parse(readRes.result.contents[0].text)
    assert.equal(resource.scope, 'proj-b')
    assert.equal(resource.branch, '*')
    assert.equal(resource.counts.active, 1)
    assert.equal(resource.counts.pinned, 1)
    assert.ok(resource.recentNodes.some(n => n.id === firstId))

    // Heal supersedes the old node.
    const healRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'soul_heal',
        arguments: {
          nodeId: firstId,
          correction: 'Auth service migrated to EdDSA tokens in src/auth/jwt.ts',
        },
      },
    })
    assert.equal(healRes.result.isError, false)
    assert.match(healRes.result.content[0].text, new RegExp(`Healed ${firstId} ->`))

    // Recall after heal finds the new claim, not the superseded one.
    const recallAfter = await server.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'soul_recall',
        arguments: { query: 'Auth service EdDSA jwt.ts', limit: 5 },
      },
    })
    assert.match(recallAfter.result.content[0].text, /EdDSA/)
    assert.doesNotMatch(recallAfter.result.content[0].text, /RS256/)

    // Fork creates child branch and switches active branch.
    const forkRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: {
        name: 'soul_fork',
        arguments: { branch: 'feat-auth-v2', parentBranch: '*', label: 'Auth migration' },
      },
    })
    assert.equal(forkRes.result.isError, false)
    assert.match(forkRes.result.content[0].text, /feat-auth-v2/)

    const afterFork = await server.handleMessage({
      jsonrpc: '2.0',
      id: 16,
      method: 'resources/read',
      params: { uri: 'soul://branch/current' },
    })
    const forkedResource = JSON.parse(afterFork.result.contents[0].text)
    assert.equal(forkedResource.branch, 'feat-auth-v2')
    assert.ok(forkedResource.branches.some(b => b.branch_id === 'feat-auth-v2'))
  } finally {
    server.close()
    tmp.cleanup()
  }
})

test('MCP server returns clean errors for unknown method, unknown tool, missing resource, and invalid params', async () => {
  const tmp = makeTmpDir()
  const server = createMcpServer({ dbPath: join(tmp.dir, 'soul.sqlite'), scope: 'err-scope' })
  try {
    const unknownMethod = await server.handleMessage({ jsonrpc: '2.0', id: 20, method: 'does/notExist' })
    assert.equal(unknownMethod.error.code, -32601)

    const unknownTool = await server.handleMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'soul_nonexistent', arguments: {} },
    })
    assert.equal(unknownTool.error.code, -32601)

    const unknownResource = await server.handleMessage({
      jsonrpc: '2.0',
      id: 22,
      method: 'resources/read',
      params: { uri: 'soul://unknown/resource' },
    })
    assert.equal(unknownResource.error.code, -32002)

    const badRecall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'soul_recall', arguments: { query: '   ' } },
    })
    assert.equal(badRecall.error.code, -32602)

    const badHeal = await server.handleMessage({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'soul_heal', arguments: { nodeId: 'missing-id', correction: 'new text' } },
    })
    assert.equal(badHeal.error.code, -32000)
  } finally {
    server.close()
    tmp.cleanup()
  }
})

test('startStdio supports both newline-delimited JSON and Content-Length framing', async () => {
  const tmp = makeTmpDir()
  try {
    // NDJSON transport
    {
      const server = createMcpServer({ dbPath: join(tmp.dir, 'ndjson.sqlite'), scope: 'stdio-1' })
      try {
        const input = new PassThrough()
        const output = new PassThrough()
        let out = ''
        output.on('data', chunk => { out += chunk.toString('utf8') })

        const stdio = server.startStdio(input, output)
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`)
        input.end()
        await new Promise(r => setTimeout(r, 30))
        await stdio.stop()

        const lines = out.trim().split('\n').map(l => JSON.parse(l))
        assert.equal(lines.length, 1)
        assert.equal(lines[0].id, 1)
        assert.deepEqual(lines[0].result, {})
      } finally {
        server.close()
      }
    }

    // Content-Length transport (with multibyte UTF-8 claim)
    {
      const server = createMcpServer({ dbPath: join(tmp.dir, 'framed.sqlite'), scope: 'stdio-2' })
      try {
        const input = new PassThrough()
        const output = new PassThrough()
        let rawOut = Buffer.alloc(0)
        output.on('data', chunk => { rawOut = Buffer.concat([rawOut, chunk]) })

        const stdio = server.startStdio(input, output)
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'soul_absorb', arguments: { claim: '中文记忆测试 Content-Length', kind: 'decision' } },
        })
        const frame = `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`
        input.write(frame)
        input.end()
        await new Promise(r => setTimeout(r, 40))
        await stdio.stop()

        const text = rawOut.toString('utf8')
        const sep = text.indexOf('\r\n\r\n')
        assert.ok(sep > 0, `expected Content-Length framing in: ${text}`)
        const header = text.slice(0, sep)
        const body = text.slice(sep + 4)
        const lenMatch = header.match(/Content-Length:\s*(\d+)/i)
        assert.ok(lenMatch)
        assert.equal(Number(lenMatch[1]), Buffer.byteLength(body, 'utf8'))
        const parsed = JSON.parse(body)
        assert.equal(parsed.id, 7)
        assert.match(parsed.result.content[0].text, /中文记忆测试/)
      } finally {
        server.close()
      }
    }
  } finally {
    tmp.cleanup()
  }
})

test('CLI supports --help, status, and WAL-safe snapshot smoke checks', () => {
  const tmp = makeTmpDir()
  const dbPath = join(tmp.dir, 'cli.sqlite')
  const snapPath = join(tmp.dir, 'backups', 'cli-snap.sqlite')
  try {
    // Seed a DB via Store
    const store = new Store(dbPath, { rankedRecall: true })
    store.recordNodes('cli-scope', {
      nodes: [{ id: 'cli-n1', kind: 'decision', claim: 'Use WAL snapshots for backups', pin: true }],
    })
    store.close()

    const helpOut = execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' })
    assert.match(helpOut, /dsh-soul mcp/)
    assert.match(helpOut, /dsh-soul snapshot/)
    assert.match(helpOut, /dsh-soul status/)

    const statusOut = execFileSync(process.execPath, [CLI_PATH, 'status', '--db', dbPath, '--scope', 'cli-scope'], {
      encoding: 'utf8',
    })
    const status = JSON.parse(statusOut)
    assert.equal(status.scope, 'cli-scope')
    assert.equal(status.counts.active, 1)
    assert.equal(status.counts.pinned, 1)

    const snapOut = execFileSync(process.execPath, [CLI_PATH, 'snapshot', '--db', dbPath, '--out', snapPath], {
      encoding: 'utf8',
    })
    const snapInfo = JSON.parse(snapOut)
    assert.equal(snapInfo.ok, true)
    assert.ok(existsSync(snapPath))

    // Verify snapshot is independently readable
    const snapStore = new Store(snapPath, { readOnly: true })
    try {
      const node = snapStore.nodeRow('cli-n1')
      assert.equal(node.claim, 'Use WAL snapshots for backups')
    } finally {
      snapStore.close()
    }
  } finally {
    tmp.cleanup()
  }
})
