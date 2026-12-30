/**
 * One-command non-destructive host installer for dsh-soul v4.0.
 *
 * Generates and safely merges MCP server and lifecycle hook configurations for:
 *   - claude-code: .claude/settings.json (hooks + MCP)
 *   - cursor:      .cursor/mcp.json (+ hooks/rules notes)
 *   - codex:       ~/.codex/config.toml (TOML MCP block)
 *   - antigravity: ~/.gemini/antigravity/mcp_config.json (MCP JSON)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const SUPPORTED_HOSTS = ['claude-code', 'cursor', 'codex', 'antigravity']

const TOML_MARKER_START = '# dsh-soul:managed:start'
const TOML_MARKER_END = '# dsh-soul:managed:end'

const CLAUDE_HOOK_EVENTS = [
  ['SessionStart', 'session-start'],
  ['PostToolUse', 'post-tool'],
  ['Stop', 'turn-end'],
  ['PreCompact', 'pre-compact'],
]

function shellQuote(value) {
  const s = String(value ?? '')
  if (/^[A-Za-z0-9_./:\\-]+$/.test(s)) return s
  return `"${s.replaceAll('"', '\\"')}"`
}

function tomlString(value) {
  return JSON.stringify(String(value ?? ''))
}

function normalizeCliPath(cliPath) {
  if (!cliPath || typeof cliPath !== 'string') {
    return resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'bin', 'dsh-soul.js')
  }
  return resolve(cliPath)
}

function buildMcpEntry(cliPath, dbPath = null) {
  const args = [cliPath, 'mcp']
  if (dbPath) args.push('--db', resolve(dbPath))
  return {
    command: 'node',
    args,
  }
}

function buildClaudeHookCommand(cliPath, hookEvent, dbPath = null) {
  const parts = ['node', shellQuote(cliPath), 'hook', hookEvent, '--agent', 'claude-code']
  if (dbPath) parts.push('--db', shellQuote(resolve(dbPath)))
  return parts.join(' ')
}

function buildCodexTomlBlock(cliPath, dbPath = null, profile = 'default') {
  const mcp = buildMcpEntry(cliPath, dbPath)
  const argsToml = mcp.args.map(tomlString).join(', ')
  const lines = [
    TOML_MARKER_START,
    '[mcp_servers.dsh-soul]',
    `command = ${tomlString(mcp.command)}`,
    `args = [${argsToml}]`,
  ]
  if (profile && profile !== 'default') {
    lines.push(`env = { DSH_SOUL_PROFILE = ${tomlString(profile)} }`)
  }
  lines.push(TOML_MARKER_END)
  return `${lines.join('\n')}\n`
}

/**
 * Generate structured host configuration snippet and default target path.
 */
export function generateHostConfig(host, { cliPath = null, dbPath = null, profile = 'default' } = {}) {
  const normHost = String(host ?? '').trim().toLowerCase()
  if (!SUPPORTED_HOSTS.includes(normHost)) {
    throw new Error(`Unsupported host "${host}". Supported hosts: ${SUPPORTED_HOSTS.join(', ')}`)
  }

  const resolvedCli = normalizeCliPath(cliPath)
  const mcpEntry = buildMcpEntry(resolvedCli, dbPath)

  if (normHost === 'claude-code') {
    const hooks = {}
    for (const [claudeEvent, soulEvent] of CLAUDE_HOOK_EVENTS) {
      hooks[claudeEvent] = [
        {
          hooks: [
            {
              type: 'command',
              command: buildClaudeHookCommand(resolvedCli, soulEvent, dbPath),
            },
          ],
        },
      ]
    }
    const config = {
      mcpServers: {
        'dsh-soul': mcpEntry,
      },
      hooks,
    }
    return {
      host: normHost,
      format: 'json',
      defaultTargetPath: join(process.cwd(), '.claude', 'settings.json'),
      config,
      snippet: JSON.stringify(config, null, 2),
      notes: [
        'Registers dsh-soul MCP server and zero-daemon hooks (SessionStart, PostToolUse, Stop, PreCompact).',
        'Existing mcpServers and hook entries are preserved on install.',
      ],
    }
  }

  if (normHost === 'cursor') {
    const config = {
      mcpServers: {
        'dsh-soul': mcpEntry,
      },
    }
    const hooksNote = [
      'Cursor MCP config enables all 8 dsh-soul tools and soul://branch/current resource.',
      `Optional hook bridge: node ${shellQuote(resolvedCli)} hook post-tool --agent cursor`,
      'Project pinned axioms into Cursor rules: dsh-soul project-rules --targets cursor',
    ].join('\n')
    return {
      host: normHost,
      format: 'json',
      defaultTargetPath: join(process.cwd(), '.cursor', 'mcp.json'),
      config,
      snippet: JSON.stringify(config, null, 2),
      hooksNote,
      notes: [hooksNote],
    }
  }

  if (normHost === 'codex') {
    const snippet = buildCodexTomlBlock(resolvedCli, dbPath, profile)
    return {
      host: normHost,
      format: 'toml',
      defaultTargetPath: join(homedir(), '.codex', 'config.toml'),
      config: {
        mcp_servers: {
          'dsh-soul': {
            command: mcpEntry.command,
            args: mcpEntry.args,
            ...(profile && profile !== 'default' ? { env: { DSH_SOUL_PROFILE: profile } } : {}),
          },
        },
      },
      snippet,
      notes: [
        'Appends or updates [mcp_servers.dsh-soul] inside managed comments in ~/.codex/config.toml.',
        'All other Codex configuration sections are preserved untouched.',
      ],
    }
  }

  // antigravity
  const config = {
    mcpServers: {
      'dsh-soul': {
        ...mcpEntry,
        ...(profile && profile !== 'default' ? { env: { DSH_SOUL_PROFILE: profile } } : {}),
      },
    },
  }
  return {
    host: normHost,
    format: 'json',
    defaultTargetPath: join(homedir(), '.gemini', 'antigravity', 'mcp_config.json'),
    config,
    snippet: JSON.stringify(config, null, 2),
    notes: [
      'Configures dsh-soul as a stdio MCP server for Google Antigravity.',
      'Existing mcpServers entries are preserved on install.',
    ],
  }
}

function isDshSoulHookGroup(group) {
  if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return false
  return group.hooks.some(h => typeof h?.command === 'string' && h.command.includes('dsh-soul') && h.command.includes(' hook '))
}

function mergeJsonHostConfig(existingText, generated) {
  let base = {}
  if (existingText !== null) {
    const trimmed = existingText.trim()
    if (trimmed) {
      base = JSON.parse(trimmed)
      if (!base || typeof base !== 'object' || Array.isArray(base)) {
        throw new Error('Existing JSON config root must be an object')
      }
    }
  }

  const merged = { ...base }
  const nextServers = {
    ...(base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers) ? base.mcpServers : {}),
    ...(generated.config.mcpServers || {}),
  }
  merged.mcpServers = nextServers

  if (generated.config.hooks) {
    const existingHooks = base.hooks && typeof base.hooks === 'object' && !Array.isArray(base.hooks)
      ? { ...base.hooks }
      : {}
    for (const [eventName, newGroups] of Object.entries(generated.config.hooks)) {
      const current = Array.isArray(existingHooks[eventName]) ? existingHooks[eventName] : []
      const preserved = current.filter(g => !isDshSoulHookGroup(g))
      existingHooks[eventName] = [...preserved, ...newGroups]
    }
    merged.hooks = existingHooks
  }

  return `${JSON.stringify(merged, null, 2)}\n`
}

function mergeTomlHostConfig(existingText, generated) {
  const block = generated.snippet.trimEnd()
  if (existingText === null || !existingText.trim()) {
    return `${block}\n`
  }

  // Case 1: existing managed marker block — replace in place.
  const startIdx = existingText.indexOf(TOML_MARKER_START)
  const endIdx = existingText.indexOf(TOML_MARKER_END)
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingText.slice(0, startIdx)
    const after = existingText.slice(endIdx + TOML_MARKER_END.length)
    return `${before}${block}${after.startsWith('\n') ? after : `\n${after}`}`
  }

  // Case 2: existing unmanaged [mcp_servers.dsh-soul] table — replace that table section only.
  const sectionRe = /^\[mcp_servers\.(?:"dsh-soul"|'dsh-soul'|dsh-soul)\]\s*$/m
  const match = sectionRe.exec(existingText)
  if (match) {
    const start = match.index
    const rest = existingText.slice(start + match[0].length)
    const nextHeader = /^\[[^\]]+\]/m.exec(rest)
    const end = nextHeader ? start + match[0].length + nextHeader.index : existingText.length
    const before = existingText.slice(0, start).replace(/\s*$/, '')
    const after = existingText.slice(end).replace(/^\s*/, '')
    const parts = [before, block, after].filter(Boolean)
    return `${parts.join('\n\n')}\n`
  }

  // Case 3: append cleanly preserving existing content.
  const trimmedEnd = existingText.replace(/\s*$/, '')
  return `${trimmedEnd}\n\n${block}\n`
}

/**
 * Non-destructively install (or preview with `dryRun: true`) dsh-soul config for a host.
 */
export function installHostConfig(host, {
  targetPath = null,
  cliPath = null,
  dbPath = null,
  profile = 'default',
  dryRun = true,
} = {}) {
  const generated = generateHostConfig(host, { cliPath, dbPath, profile })
  const resolvedTarget = resolve(targetPath || generated.defaultTargetPath)
  const exists = existsSync(resolvedTarget)
  const existingText = exists ? readFileSync(resolvedTarget, 'utf8') : null

  let preview
  if (generated.format === 'toml') {
    preview = mergeTomlHostConfig(existingText, generated)
  } else {
    try {
      preview = mergeJsonHostConfig(existingText, generated)
    } catch (err) {
      return {
        ok: false,
        host: generated.host,
        targetPath: resolvedTarget,
        dryRun: Boolean(dryRun),
        action: 'error',
        error: `Failed to parse existing config ${resolvedTarget}: ${err?.message || err}`,
        preview: '',
      }
    }
  }

  const normalizedExisting = existingText === null ? null : existingText.replace(/\r\n/g, '\n')
  const normalizedPreview = preview.replace(/\r\n/g, '\n')
  const action = !exists
    ? 'create'
    : (normalizedExisting === normalizedPreview ? 'unchanged' : 'update')

  if (!dryRun && action !== 'unchanged') {
    mkdirSync(dirname(resolvedTarget), { recursive: true })
    writeFileSync(resolvedTarget, preview, 'utf8')
  }

  return {
    ok: true,
    host: generated.host,
    targetPath: resolvedTarget,
    dryRun: Boolean(dryRun),
    action,
    preview,
  }
}
