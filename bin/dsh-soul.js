#!/usr/bin/env node
/**
 * dsh-soul CLI (v4.0.0):
 *   dsh-soul mcp           [--db <path>] [--scope <scope>] [--cwd <dir>] [--branch <branch>]
 *   dsh-soul hook          <session-start|post-tool|turn-end|pre-compact> [--agent <name>] [--db <path>] [--scope <scope>] [--cwd <dir>]
 *   dsh-soul install       <claude-code|cursor|codex|antigravity> [--db <path>] [--target <path>] [--dry-run]
 *   dsh-soul sync-export   --out <file> [--db <path>] [--scope <scope>] [--cwd <dir>]
 *   dsh-soul sync-import   --in <file> [--db <path>] [--scope <scope>] [--cwd <dir>]
 *   dsh-soul project-rules [--targets agents,claude,cursor] [--db <path>] [--cwd <dir>] [--dry-run]
 *   dsh-soul snapshot      --db <path> --out <dest>
 *   dsh-soul status        [--db <path>] [--scope <scope>] [--cwd <dir>]
 *   dsh-soul --help | -h
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Store } from '../src/store.js'
import { createMcpServer } from '../src/mcp-server.js'
import { runLifecycleHook } from '../src/hook-bridge.js'
import { SUPPORTED_HOSTS, installHostConfig } from '../src/host-installer.js'

const CLI_FILE = fileURLToPath(import.meta.url)

function parseFlags(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h') {
      flags.help = true
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      } else {
        const key = arg.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positional.push(arg)
    }
  }
  return { flags, positional }
}

function printHelp() {
  console.log([
    'dsh-soul CLI (v4.0.0)',
    '',
    'Usage:',
    '  dsh-soul mcp           [--db <path>] [--scope <scope>] [--cwd <dir>] [--branch <branch>]',
    '  dsh-soul hook          <session-start|post-tool|turn-end|pre-compact> [--agent <name>] [--db <path>] [--scope <scope>] [--cwd <dir>]',
    '  dsh-soul install       <claude-code|cursor|codex|antigravity> [--db <path>] [--target <path>] [--dry-run]',
    '  dsh-soul sync-export   --out <file> [--db <path>] [--scope <scope>] [--cwd <dir>]',
    '  dsh-soul sync-import   --in <file> [--db <path>] [--scope <scope>] [--cwd <dir>]',
    '  dsh-soul project-rules [--targets agents,claude,cursor] [--db <path>] [--cwd <dir>] [--dry-run]',
    '  dsh-soul snapshot      --db <path> --out <dest>',
    '  dsh-soul status        [--db <path>] [--scope <scope>] [--cwd <dir>]',
    '  dsh-soul --help | -h',
  ].join('\n'))
}

function requireFlag(flags, key) {
  const value = flags[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Missing required flag: --${key} <value>`)
  }
  return value.trim()
}

function optionalFlag(flags, key, fallback = null) {
  const value = flags[key]
  return typeof value === 'string' && value.trim() ? value.trim() : fallback
}

async function resolveContext(flags) {
  const cwd = optionalFlag(flags, 'cwd', process.cwd())
  const explicitDb = optionalFlag(flags, 'db')
  const explicitScope = optionalFlag(flags, 'scope')
  const explicitBranch = optionalFlag(flags, 'branch')

  let repo = null
  try {
    const mod = await import('../src/scope-resolver.js')
    if (typeof mod.resolveRepoContext === 'function') {
      repo = mod.resolveRepoContext(cwd)
    }
  } catch { /* optional fallback */ }

  return {
    cwd,
    repoRoot: repo?.repoRoot || cwd,
    dbPath: explicitDb || repo?.defaultDbPath || null,
    scope: explicitScope || repo?.scope || 'default',
    branch: explicitBranch || repo?.branch || '*',
  }
}

async function readStdinText() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function hasNodeColumn(db, name) {
  try {
    return db.prepare('PRAGMA table_info(node)').all().some(col => col.name === name)
  } catch {
    return false
  }
}

function snapshotDatabase(store, destPath) {
  if (!destPath || destPath === ':memory:') {
    throw new Error('Snapshot destination must be a file path (not ":memory:")')
  }
  if (typeof store.snapshotTo === 'function') {
    return store.snapshotTo(destPath)
  }
  const absDest = resolve(destPath)
  mkdirSync(dirname(absDest), { recursive: true })
  const escaped = absDest.replaceAll("'", "''")
  store.db.exec(`VACUUM INTO '${escaped}'`)
  return absDest
}

async function main() {
  const { flags, positional } = parseFlags(process.argv.slice(2))
  const cmd = positional[0] || ''

  if (flags.help || cmd === 'help' || (!cmd && positional.length === 0)) {
    printHelp()
    return
  }

  if (cmd === 'mcp') {
    const ctx = await resolveContext(flags)
    if (!ctx.dbPath) {
      throw new Error('Unable to resolve database path; pass --db <path> or set DSH_HOME')
    }
    const server = createMcpServer({
      dbPath: ctx.dbPath,
      scope: optionalFlag(flags, 'scope') || ctx.scope,
      branch: optionalFlag(flags, 'branch') || ctx.branch,
      cwd: ctx.cwd,
    })
    const stdio = server.startStdio(process.stdin, process.stdout)
    const shutdown = async () => {
      await stdio.stop()
      server.close()
      process.exit(0)
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    return
  }

  if (cmd === 'hook') {
    const event = positional[1] || ''
    if (!event) {
      throw new Error('Missing hook event: session-start | post-tool | turn-end | pre-compact')
    }
    const raw = (await readStdinText()).trim()
    let payload = {}
    if (raw) {
      try {
        payload = JSON.parse(raw)
      } catch (err) {
        console.log(JSON.stringify({ ok: false, event, error: `Invalid JSON payload on stdin: ${err?.message || err}` }))
        process.exitCode = 1
        return
      }
    }
    const result = await runLifecycleHook(event, payload, {
      dbPath: optionalFlag(flags, 'db'),
      scope: optionalFlag(flags, 'scope'),
      branch: optionalFlag(flags, 'branch'),
      cwd: optionalFlag(flags, 'cwd'),
      agentId: optionalFlag(flags, 'agent', 'external'),
    })
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 1
    return
  }

  if (cmd === 'install') {
    const host = positional[1] || ''
    if (!SUPPORTED_HOSTS.includes(host)) {
      throw new Error(`Invalid or missing host "${host}". Supported: ${SUPPORTED_HOSTS.join(', ')}`)
    }
    const result = installHostConfig(host, {
      targetPath: optionalFlag(flags, 'target'),
      cliPath: CLI_FILE,
      dbPath: optionalFlag(flags, 'db'),
      profile: optionalFlag(flags, 'profile', 'default'),
      dryRun: Boolean(flags['dry-run']),
    })
    console.log(JSON.stringify(result, null, 2))
    if (!result.ok) process.exitCode = 1
    return
  }

  if (cmd === 'sync-export') {
    const outPath = resolve(requireFlag(flags, 'out'))
    const ctx = await resolveContext(flags)
    if (!ctx.dbPath || !existsSync(ctx.dbPath)) {
      throw new Error(`Database not found: ${ctx.dbPath || '(unresolved)'}`)
    }
    const { exportCrdtDelta } = await import('../src/crdt-sync.js')
    const store = new Store(ctx.dbPath, { readOnly: true })
    try {
      const delta = exportCrdtDelta(store, ctx.scope, {
        sinceHlc: optionalFlag(flags, 'since-hlc'),
        sourceAgent: optionalFlag(flags, 'agent', 'cli'),
      })
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, `${JSON.stringify(delta, null, 2)}\n`, 'utf8')
      console.log(JSON.stringify({
        ok: true,
        scope: ctx.scope,
        out: outPath,
        nodes: delta.nodes?.length ?? 0,
        antibodies: delta.antibodies?.length ?? 0,
        tombstones: delta.tombstones?.length ?? 0,
        merkleRoot: delta.merkleRoot,
      }, null, 2))
    } finally {
      store.close()
    }
    return
  }

  if (cmd === 'sync-import') {
    const inPath = resolve(requireFlag(flags, 'in'))
    if (!existsSync(inPath)) {
      throw new Error(`Delta file not found: ${inPath}`)
    }
    const ctx = await resolveContext(flags)
    if (!ctx.dbPath) {
      throw new Error('Unable to resolve database path; pass --db <path> or set DSH_HOME')
    }
    const delta = JSON.parse(readFileSync(inPath, 'utf8'))
    const { mergeCrdtDelta } = await import('../src/crdt-sync.js')
    const store = new Store(ctx.dbPath, { rankedRecall: true })
    try {
      const result = mergeCrdtDelta(store, ctx.scope, delta)
      console.log(JSON.stringify({ ...result, scope: ctx.scope, in: inPath }, null, 2))
    } finally {
      store.close()
    }
    return
  }

  if (cmd === 'project-rules') {
    const ctx = await resolveContext(flags)
    if (!ctx.dbPath || !existsSync(ctx.dbPath)) {
      throw new Error(`Database not found: ${ctx.dbPath || '(unresolved)'}`)
    }
    const targetsRaw = optionalFlag(flags, 'targets', 'agents,claude,cursor')
    const targets = targetsRaw.split(',').map(s => s.trim()).filter(Boolean)
    const dryRun = Boolean(flags['dry-run'])
    const { projectHostRules } = await import('../src/rules-projection.js')
    const store = new Store(ctx.dbPath, { readOnly: true })
    try {
      const result = projectHostRules(store, ctx.scope, ctx.repoRoot, { targets, dryRun })
      console.log(JSON.stringify(result, null, 2))
    } finally {
      store.close()
    }
    return
  }

  if (cmd === 'snapshot') {
    const dbPath = requireFlag(flags, 'db')
    const outPath = requireFlag(flags, 'out')
    if (!existsSync(dbPath)) {
      throw new Error(`Database not found: ${dbPath}`)
    }
    const store = new Store(dbPath)
    try {
      const dest = snapshotDatabase(store, outPath) || resolve(outPath)
      console.log(JSON.stringify({ ok: true, db: resolve(dbPath), out: dest }, null, 2))
    } finally {
      store.close()
    }
    return
  }

  if (cmd === 'status') {
    const ctx = await resolveContext(flags)
    const dbPath = ctx.dbPath
    const scope = ctx.scope
    if (!dbPath || !existsSync(dbPath)) {
      throw new Error(`Database not found: ${dbPath || '(unresolved)'}`)
    }
    const store = new Store(dbPath, { readOnly: true })
    try {
      const schemaVersion = store.db.prepare('PRAGMA user_version').get()?.user_version ?? 0
      const hasStatus = hasNodeColumn(store.db, 'status')
      const hasTxId = hasNodeColumn(store.db, 'tx_id')
      const txFilter = hasTxId ? 'AND tx_id IS NULL' : ''
      const counts = store.db.prepare(`
        SELECT
          COUNT(*) AS total,
          COUNT(CASE WHEN state = 'active' AND valid_to IS NULL ${txFilter} THEN 1 END) AS active,
          COUNT(CASE WHEN state = 'active' AND valid_to IS NULL ${txFilter} AND pin = 1 THEN 1 END) AS pinned,
          ${hasStatus ? `COUNT(CASE WHEN state = 'active' AND valid_to IS NULL ${txFilter} AND status = 'stressed' THEN 1 END)` : '0'} AS stressed
        FROM node
        WHERE scope = ?
      `).get(scope)

      let branches = [{ scope, branch_id: '*', parent_branch_id: null, label: 'root', created_at: 0 }]
      if (typeof store.listBranches === 'function') {
        const rows = store.listBranches(scope)
        if (Array.isArray(rows) && rows.length) branches = rows
      } else if (typeof store.readMeta === 'function') {
        const raw = store.readMeta(`mcp:branches:${scope}`)
        if (raw) {
          try {
            const parsed = JSON.parse(raw)
            if (Array.isArray(parsed) && parsed.length) branches = [...branches, ...parsed]
          } catch { /* ignore malformed meta */ }
        }
      }

      console.log(JSON.stringify({
        db: resolve(dbPath),
        scope,
        branch: ctx.branch,
        schemaVersion,
        counts: {
          active: counts?.active ?? 0,
          pinned: counts?.pinned ?? 0,
          stressed: counts?.stressed ?? 0,
          total: counts?.total ?? 0,
        },
        stats: store.memoryStats(scope),
        branches,
      }, null, 2))
    } finally {
      store.close()
    }
    return
  }

  console.error(`Unknown command: ${cmd}`)
  printHelp()
  process.exitCode = 1
}

main().catch(err => {
  console.error(err?.message || err)
  process.exit(1)
})
