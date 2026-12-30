/**
 * Zero-daemon multi-host lifecycle hook bridge for dsh-soul v4.0.
 *
 * Normalizes hook JSON payloads from Claude Code, Cursor, Codex, and Antigravity
 * and executes strictly 0-LLM, append-only lifecycle operations:
 *   - session-start: compact frozen L0 constraints + working-frame handoff + MESI drain
 *   - post-tool:     reflex + SimHash antibody + MESI invalidation drain + conjunctive hypergraph
 *   - turn-end:      working_frame delta + explicit user rule capture + witness belief
 *   - pre-compact:   [working-state] block preserving 100% of dead_ends (<= 250 tok)
 */

import { existsSync } from 'node:fs'
import { Store } from './store.js'
import { collectReflexHints, formatReflexBlock } from './reflex.js'
import { matchAntibody, formatAntibodyHint } from './antibody.js'
import {
  emptyWorkingFrame,
  extractWorkingFrameDelta,
  mergeWorkingFrame,
  renderWorkingFrame,
} from './working-frame.js'
import { bounded, estTokens, hash, now as clockNow, oneLine, redactText } from './util.js'

const VALID_EVENTS = new Set(['session-start', 'post-tool', 'turn-end', 'pre-compact'])
const APPLY_PATCH_FILE_RE = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm
const ERROR_HINT_RE = /(?:^|\b)(?:error|typeerror|referenceerror|syntaxerror|assertionerror|exception|traceback|fatal|panic|enoent|eacces|econnrefused|etimedout|sqlite_busy|sqlite_error|failed|exit code [1-9]|command failed|报错|失败|异常)(?:\b|$)/i
const EXPLICIT_RULE_RE = /(?:^|\b)(?:always|never|must|do not|don't|forbid(?:den)?|required?|always use|never use|strictly)\b|(?:禁止|必须|永远|不要|切勿|严禁|统一使用|一律)/i

const PATH_EXTRACT_KEYS = [
  'file_path', 'filePath', 'path', 'filename', 'target_file', 'targetFile',
  'TargetFile', 'AbsolutePath', 'file', 'target', 'notebook_path',
]

// Cached optional v4 module loaders so repeated hook calls stay fast.
let optionalModulesPromise = null

async function loadOptionalModules() {
  if (!optionalModulesPromise) {
    optionalModulesPromise = Promise.all([
      import('./scope-resolver.js').catch(() => null),
      import('./mesi.js').catch(() => null),
      import('./hypergraph.js').catch(() => null),
      import('./consensus.js').catch(() => null),
    ]).then(([scopeResolver, mesi, hypergraph, consensus]) => ({
      scopeResolver,
      mesi,
      hypergraph,
      consensus,
    }))
  }
  return optionalModulesPromise
}

function normPath(raw) {
  if (typeof raw !== 'string') return ''
  let s = raw.trim().replaceAll('\\', '/')
  if (!s || s.length > 260) return ''
  if (/^https?:\/\//i.test(s)) return ''
  while (s.startsWith('./')) s = s.slice(2)
  return s
}

function pushUnique(arr, seen, value) {
  if (!value) return
  const key = String(value).toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  arr.push(value)
}

function textFromValue(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map(item => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object') {
          if (typeof item.text === 'string') return item.text
          if (typeof item.content === 'string') return item.content
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (typeof value === 'object') {
    if (typeof value.error === 'string' && value.error.trim()) return value.error
    if (typeof value.stderr === 'string' && value.stderr.trim()) {
      return value.stdout ? `${value.stderr}\n${value.stdout}` : value.stderr
    }
    if (typeof value.stdout === 'string' && value.stdout.trim()) return value.stdout
    if (typeof value.output === 'string' && value.output.trim()) return value.output
    if (typeof value.result === 'string' && value.result.trim()) return value.result
    if (typeof value.content === 'string' && value.content.trim()) return value.content
    if (typeof value.text === 'string' && value.text.trim()) return value.text
    if (typeof value.message === 'string' && value.message.trim()) return value.message
    try {
      return JSON.stringify(value)
    } catch {
      return ''
    }
  }
  return String(value)
}

function extractPathsFromObject(obj, out, seen) {
  if (!obj) return
  if (typeof obj === 'string') {
    if (obj.includes('***')) {
      APPLY_PATCH_FILE_RE.lastIndex = 0
      for (const m of obj.matchAll(APPLY_PATCH_FILE_RE)) {
        pushUnique(out, seen, normPath(m[1]))
      }
    }
    return
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (typeof item === 'string') pushUnique(out, seen, normPath(item))
      else extractPathsFromObject(item, out, seen)
    }
    return
  }
  if (typeof obj !== 'object') return

  for (const key of PATH_EXTRACT_KEYS) {
    if (typeof obj[key] === 'string') pushUnique(out, seen, normPath(obj[key]))
  }
  if (Array.isArray(obj.paths)) {
    for (const p of obj.paths) {
      if (typeof p === 'string') pushUnique(out, seen, normPath(p))
    }
  }
  if (Array.isArray(obj.files)) {
    for (const f of obj.files) {
      if (typeof f === 'string') pushUnique(out, seen, normPath(f))
      else if (f && typeof f === 'object') extractPathsFromObject(f, out, seen)
    }
  }
  for (const patchKey of ['patch', 'diff', 'input']) {
    if (typeof obj[patchKey] === 'string' && obj[patchKey].includes('***')) {
      APPLY_PATCH_FILE_RE.lastIndex = 0
      for (const m of obj[patchKey].matchAll(APPLY_PATCH_FILE_RE)) {
        pushUnique(out, seen, normPath(m[1]))
      }
    }
  }
}

function extractPathsFromCommand(cmd, out, seen) {
  if (typeof cmd !== 'string' || !cmd.trim()) return
  const matches = cmd.match(/(?:[A-Za-z]:\\|\/)?(?:[\w.@-]+[\\/]){1,}[\w.@-]+\.[A-Za-z0-9]{1,8}|[\w-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|json|yml|yaml|md|sql|toml|sh)\b/g)
  if (!matches) return
  for (const m of matches) {
    const p = normPath(m)
    if (p && !p.startsWith('..')) pushUnique(out, seen, p)
  }
}

function detectHostFormat(payload, agentId) {
  if (!payload || typeof payload !== 'object') return 'generic'
  if (payload.tool_name !== undefined || payload.tool_input !== undefined || payload.tool_response !== undefined || payload.hook_event_name !== undefined) {
    return 'claude-code'
  }
  if (payload.toolName !== undefined || payload.toolArgs !== undefined || payload.conversation_id !== undefined || payload.workspace_roots !== undefined) {
    return 'cursor'
  }
  if (payload['last-assistant-message'] !== undefined || payload.call_id !== undefined || payload.turn_id !== undefined) {
    return 'codex'
  }
  const lower = String(agentId ?? '').toLowerCase()
  if (lower.includes('claude')) return 'claude-code'
  if (lower.includes('cursor')) return 'cursor'
  if (lower.includes('codex')) return 'codex'
  if (lower.includes('antigravity') || lower.includes('gemini')) return 'antigravity'
  return 'generic'
}

/**
 * Normalize hook JSON payloads from Claude Code, Cursor, Codex, and Antigravity.
 */
export function extractHookPayloadContext(payload = {}, { agentId = 'external', cwd = null } = {}) {
  const data = payload && typeof payload === 'object' ? payload : {}
  const hostFormat = detectHostFormat(data, agentId)

  const resolvedCwd = cwd
    || (typeof data.cwd === 'string' && data.cwd.trim() ? data.cwd.trim() : null)
    || (Array.isArray(data.workspace_roots) && typeof data.workspace_roots[0] === 'string' ? data.workspace_roots[0] : null)
    || null

  const sessionId = String(
    data.session_id
    ?? data.sessionId
    ?? data.conversation_id
    ?? data.conversationId
    ?? data.turn_id
    ?? `${agentId || 'external'}-default`,
  ).trim() || 'default'

  const tool = String(
    data.tool_name
    ?? data.toolName
    ?? data.tool
    ?? data.name
    ?? '',
  ).trim()

  const toolInput = data.tool_input ?? data.toolArgs ?? data.parameters ?? data.args ?? data.arguments ?? data.input ?? null
  const toolResponse = data.tool_response ?? data.response ?? data.result ?? data.output ?? null

  const paths = []
  const pathSeen = new Set()
  extractPathsFromObject(data, paths, pathSeen)
  extractPathsFromObject(toolInput, paths, pathSeen)
  extractPathsFromObject(toolResponse, paths, pathSeen)

  const command = String(
    (toolInput && typeof toolInput === 'object' ? toolInput.command ?? toolInput.cmd : '')
    || data.command
    || data.cmd
    || '',
  ).trim()
  if (command) extractPathsFromCommand(command, paths, pathSeen)

  const symbols = []
  const symSeen = new Set()
  if (Array.isArray(data.symbols)) {
    for (const s of data.symbols) {
      if (typeof s === 'string' && s.trim()) pushUnique(symbols, symSeen, s.trim())
    }
  }
  if (toolInput && typeof toolInput === 'object') {
    for (const k of ['symbol', 'pattern', 'query']) {
      if (typeof toolInput[k] === 'string' && toolInput[k].trim() && toolInput[k].trim().length <= 64) {
        pushUnique(symbols, symSeen, toolInput[k].trim())
      }
    }
  }

  const rawError = data.error
    ?? data.error_message
    ?? data.errorMessage
    ?? data.stderr
    ?? (toolResponse && typeof toolResponse === 'object'
      ? (toolResponse.error ?? toolResponse.stderr ?? (toolResponse.is_error || toolResponse.isError ? toolResponse.content ?? toolResponse.output : ''))
      : '')
    ?? ''

  const exitCode = Number(
    data.exitCode
    ?? data.exit_code
    ?? (toolResponse && typeof toolResponse === 'object' ? (toolResponse.exitCode ?? toolResponse.exit_code ?? toolResponse.code) : undefined),
  )
  const explicitIsError = Boolean(
    data.isError
    || data.is_error
    || data.status === 'error'
    || data.status === 'failed'
    || (toolResponse && typeof toolResponse === 'object' && (toolResponse.isError || toolResponse.is_error || toolResponse.success === false))
    || (Number.isFinite(exitCode) && exitCode !== 0),
  )

  const responseText = textFromValue(toolResponse)
  const mainText = textFromValue(
    data.text
    ?? data.prompt
    ?? data.last_assistant_message
    ?? data['last-assistant-message']
    ?? data.message
    ?? '',
  )
  const text = mainText || responseText

  let error = textFromValue(rawError).trim()
  if (!error && explicitIsError) {
    error = (responseText || mainText || '').trim()
  } else if (!error && responseText && ERROR_HINT_RE.test(responseText)) {
    error = responseText.trim()
  }

  const messages = []
  if (Array.isArray(data.messages)) {
    for (const m of data.messages) {
      if (m && typeof m === 'object') messages.push(m)
    }
  }
  if (Array.isArray(data.transcript)) {
    for (const m of data.transcript) {
      if (m && typeof m === 'object') messages.push(m)
    }
  }
  if (!messages.length) {
    if (typeof data.prompt === 'string' && data.prompt.trim()) {
      messages.push({ role: 'user', content: data.prompt.trim() })
    }
    if (typeof data.text === 'string' && data.text.trim()) {
      messages.push({ role: data.role || 'assistant', content: data.text.trim() })
    }
    const assistantMsg = data.last_assistant_message ?? data['last-assistant-message']
    if (typeof assistantMsg === 'string' && assistantMsg.trim()) {
      messages.push({ role: 'assistant', content: assistantMsg.trim() })
    }
    if (tool && (paths.length || error)) {
      messages.push({
        type: 'tool/result',
        name: tool,
        isError: Boolean(error || explicitIsError),
        content: error || responseText || command,
      })
    }
  }

  const branch = typeof data.branch === 'string' && data.branch.trim() ? data.branch.trim() : null

  return {
    agentId: String(agentId || 'external').trim() || 'external',
    cwd: resolvedCwd,
    sessionId,
    tool,
    paths,
    symbols,
    command,
    error: bounded(error, 2000),
    isError: Boolean(error || explicitIsError),
    text: bounded(text, 4000),
    messages,
    transcript: data.transcript ?? data.transcript_path ?? null,
    branch,
    hostFormat,
  }
}

function safeClaim(raw, limit = 320) {
  return bounded(oneLine(redactText(String(raw ?? '').trim())), limit)
}

function resolveDefaultDbPath() {
  const dshHome = process.env.DSH_HOME || ''
  if (dshHome) return `${dshHome.replace(/[\\/]+$/, '')}/dsh-soul/default/evolve.sqlite`
  return null
}

function formatL0Constraints(store, scope, branch, maxItems = 8, maxTokens = 180) {
  if (!store || typeof store.activeNodes !== 'function') return { text: '', nodes: [] }
  const rows = store.activeNodes(scope, 200, {
    includeSuperseded: false,
    includeRetired: false,
    branch: branch && branch !== '*' ? branch : null,
  })
  const eligible = rows
    .filter(n => n && n.claim && (n.pin || n.kind === 'constraint' || n.source === 'user' || n.env_verified))
    .sort((a, b) =>
      ((b.pin ? 1 : 0) - (a.pin ? 1 : 0))
      || ((b.kind === 'constraint' ? 1 : 0) - (a.kind === 'constraint' ? 1 : 0))
      || (Number(b.q_value ?? 0.5) - Number(a.q_value ?? 0.5)))

  if (!eligible.length) return { text: '', nodes: [] }

  const lines = ['[soul-l0]']
  const picked = []
  let used = estTokens(lines[0])
  for (const n of eligible) {
    if (picked.length >= maxItems) break
    const tag = n.pin ? 'PIN' : (n.kind === 'constraint' ? 'RULE' : 'FACT')
    const line = `- [${tag}] ${bounded(oneLine(n.claim), 180)} (id:${n.id})`
    const cost = estTokens(`\n${line}`)
    if (used + cost > maxTokens) continue
    lines.push(line)
    picked.push(n)
    used += cost
  }
  if (!picked.length) return { text: '', nodes: [] }
  return { text: lines.join('\n'), nodes: picked }
}

function extractExplicitRules(payload, ctx) {
  const candidates = []
  const pushRule = (claim, kind = 'constraint', source = 'user', pin = true, pathsGlob = null) => {
    const clean = safeClaim(claim, 320)
    if (!clean || clean.length < 6) return
    candidates.push({ claim: clean, kind, source, pin, paths_glob: pathsGlob })
  }

  const data = payload && typeof payload === 'object' ? payload : {}
  for (const key of ['rules', 'constraints', 'nodes']) {
    const list = data[key]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item === 'string') {
        pushRule(item, 'constraint', 'user', true)
      } else if (item && typeof item === 'object' && item.claim) {
        const isHighSignal = item.source === 'user' || item.kind === 'constraint' || item.pin === true
        if (isHighSignal) {
          pushRule(
            item.claim,
            item.kind || 'constraint',
            item.source || 'user',
            item.pin !== undefined ? Boolean(item.pin) : item.kind === 'constraint',
            typeof item.paths_glob === 'string' ? item.paths_glob : null,
          )
        }
      }
    }
  }

  for (const msg of ctx.messages) {
    if (!msg || typeof msg !== 'object') continue
    const role = String(msg.role ?? '').toLowerCase()
    const source = String(msg.source ?? '').toLowerCase()
    if (role !== 'user' && source !== 'user' && msg.kind !== 'constraint') continue
    const text = textFromValue(msg.content ?? msg.text ?? '')
    if (!text) continue
    if (msg.kind === 'constraint') {
      pushRule(text, 'constraint', 'user', true)
      continue
    }
    for (const line of text.split(/[\r\n]+|(?<=[。！？!?])\s*/)) {
      const trimmed = line.trim()
      if (trimmed.length >= 8 && trimmed.length <= 260 && EXPLICIT_RULE_RE.test(trimmed)) {
        pushRule(trimmed, 'constraint', 'user', false)
      }
    }
  }

  // Dedupe by claim
  const seen = new Set()
  return candidates.filter(r => {
    const k = r.claim.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/**
 * Execute a zero-daemon lifecycle hook event cleanly against a dsh-soul Store.
 * Never throws unhandled errors; returns `{ ok: false, error, latencyMs }` on failure.
 */
export async function runLifecycleHook(event, payload = {}, {
  dbPath = null,
  scope = null,
  branch = null,
  cwd = null,
  agentId = 'external',
  store = null,
} = {}) {
  const t0 = performance.now()
  const normEvent = String(event ?? '').trim().toLowerCase()
  if (!VALID_EVENTS.has(normEvent)) {
    return {
      ok: false,
      event: normEvent,
      error: `Unsupported hook event: ${normEvent || '(empty)'}`,
      latencyMs: Number((performance.now() - t0).toFixed(3)),
    }
  }

  const ctx = extractHookPayloadContext(payload, { agentId, cwd })
  const effectiveCwd = cwd || ctx.cwd || process.cwd()

  let ownedStore = null
  let activeStore = store
  try {
    const mods = await loadOptionalModules()
    const repo = mods.scopeResolver?.resolveRepoContext
      ? mods.scopeResolver.resolveRepoContext(effectiveCwd)
      : null

    const resolvedDbPath = dbPath || repo?.defaultDbPath || resolveDefaultDbPath()
    const resolvedScope = scope || repo?.scope || 'default'
    const resolvedBranch = branch || ctx.branch || repo?.branch || '*'

    if (!activeStore) {
      if (!resolvedDbPath) {
        return {
          ok: false,
          event: normEvent,
          scope: resolvedScope,
          branch: resolvedBranch,
          error: 'Unable to resolve database path; pass --db or set DSH_HOME',
          latencyMs: Number((performance.now() - t0).toFixed(3)),
        }
      }
      // For read-oriented events when DB does not exist yet, return graceful empty success.
      if (!existsSync(resolvedDbPath) && (normEvent === 'session-start' || normEvent === 'post-tool' || normEvent === 'pre-compact')) {
        return {
          ok: true,
          event: normEvent,
          scope: resolvedScope,
          branch: resolvedBranch,
          context: '',
          ...(normEvent === 'post-tool'
            ? { reflexCount: 0, antibodyHits: 0, mesiCount: 0, hyperCount: 0 }
            : {}),
          latencyMs: Number((performance.now() - t0).toFixed(3)),
        }
      }
      ownedStore = new Store(resolvedDbPath, { rankedRecall: true })
      activeStore = ownedStore
    }

    const canMesi = Boolean(mods.mesi) && typeof activeStore.drainMesiEvents === 'function'
    const canHyper = Boolean(mods.hypergraph) && typeof activeStore.listHyperedges === 'function'
    const canConsensus = Boolean(mods.consensus) && typeof activeStore.updateNodeBelief === 'function'

    if (normEvent === 'session-start') {
      const blocks = []
      const l0 = formatL0Constraints(activeStore, resolvedScope, resolvedBranch)
      if (l0.text) blocks.push(l0.text)

      if (l0.nodes.length && canMesi && typeof mods.mesi.recordSessionReads === 'function') {
        try {
          mods.mesi.recordSessionReads(activeStore, resolvedScope, ctx.sessionId, ctx.agentId, l0.nodes)
        } catch { /* non-fatal */ }
      }

      if (typeof activeStore.getWorkingFrame === 'function') {
        const frame = activeStore.getWorkingFrame(resolvedScope, ctx.sessionId)
        if (frame) {
          const rendered = renderWorkingFrame(frame, { maxTokens: 160 })
          if (rendered) blocks.push(rendered)
        }
      }

      let mesiCount = 0
      if (canMesi && typeof mods.mesi.drainInvalidations === 'function') {
        const drained = mods.mesi.drainInvalidations(activeStore, resolvedScope, ctx.sessionId, { limit: 4 })
        if (drained?.events?.length) {
          mesiCount = drained.events.length
          if (drained.formatted) blocks.push(drained.formatted)
        }
      }

      return {
        ok: true,
        event: normEvent,
        scope: resolvedScope,
        branch: resolvedBranch,
        context: blocks.join('\n\n'),
        constraintCount: l0.nodes.length,
        mesiCount,
        latencyMs: Number((performance.now() - t0).toFixed(3)),
      }
    }

    if (normEvent === 'post-tool') {
      const blocks = []

      // 1. Append-only Reflex
      const reflexHints = collectReflexHints(activeStore, resolvedScope, {
        paths: ctx.paths,
        symbols: ctx.symbols,
        branch: resolvedBranch,
        maxItems: 2,
        maxTokens: 80,
      })
      const reflexBlock = formatReflexBlock(reflexHints)
      if (reflexBlock) blocks.push(reflexBlock)

      if (reflexHints.length && canMesi && typeof mods.mesi.recordSessionReads === 'function') {
        try {
          mods.mesi.recordSessionReads(activeStore, resolvedScope, ctx.sessionId, ctx.agentId, reflexHints)
        } catch { /* non-fatal */ }
      }

      // 2. SimHash Antibody on error
      let antibodyHits = 0
      if (ctx.isError && ctx.error) {
        const matches = matchAntibody(activeStore, resolvedScope, ctx.error, {
          paths: ctx.paths,
          maxDistance: 4,
          limit: 2,
        })
        if (matches.length) {
          antibodyHits = matches.length
          const lines = matches.map(m => formatAntibodyHint(m)).filter(Boolean)
          if (lines.length) blocks.push(lines.join('\n'))
        }
      }

      // 3. Semantic MESI invalidation drain
      let mesiCount = 0
      if (canMesi && typeof mods.mesi.drainInvalidations === 'function') {
        const drained = mods.mesi.drainInvalidations(activeStore, resolvedScope, ctx.sessionId, { limit: 4 })
        if (drained?.events?.length) {
          mesiCount = drained.events.length
          if (drained.formatted) blocks.push(drained.formatted)
        }
      }

      // 4. Conjunctive Hypergraph evaluation
      let hyperCount = 0
      if (canHyper && typeof mods.hypergraph.evaluateHypergraph === 'function') {
        const hyperMatches = mods.hypergraph.evaluateHypergraph(activeStore, resolvedScope, {
          os: process.platform,
          runtime: process.version,
          paths: ctx.paths,
          symbols: ctx.symbols,
          errorText: ctx.error,
          tools: ctx.tool ? [ctx.tool] : [],
        }, { limit: 2, touch: false })
        if (Array.isArray(hyperMatches) && hyperMatches.length) {
          hyperCount = hyperMatches.length
          const hint = mods.hypergraph.formatHyperedgeHint?.(hyperMatches)
          if (hint) blocks.push(hint)
        }
      }

      return {
        ok: true,
        event: normEvent,
        scope: resolvedScope,
        branch: resolvedBranch,
        context: blocks.join('\n'),
        reflexCount: reflexHints.length,
        antibodyHits,
        mesiCount,
        hyperCount,
        latencyMs: Number((performance.now() - t0).toFixed(3)),
      }
    }

    if (normEvent === 'turn-end') {
      const ts = typeof activeStore.now === 'function' ? activeStore.now() : clockNow()
      let workingFrameUpdated = false
      if (typeof activeStore.upsertWorkingFrame === 'function') {
        const prev = (typeof activeStore.getWorkingFrame === 'function'
          ? activeStore.getWorkingFrame(resolvedScope, ctx.sessionId)
          : null) || emptyWorkingFrame(ctx.sessionId)
        const delta = extractWorkingFrameDelta(ctx.messages, { currentGoal: prev.goal })
        if (ctx.paths.length) delta.active_surface = [...(delta.active_surface ?? []), ...ctx.paths]
        const merged = mergeWorkingFrame(prev, delta, { now: ts })
        activeStore.upsertWorkingFrame(resolvedScope, ctx.sessionId, merged)
        workingFrameUpdated = true
      }

      const rules = extractExplicitRules(payload, ctx)
      let capturedRules = 0
      let beliefCount = 0
      if (rules.length && typeof activeStore.recordNodes === 'function') {
        const hlc = mods.mesi?.createHlcClock && mods.mesi?.tickHlc
          ? mods.mesi.tickHlc(mods.mesi.createHlcClock(ctx.agentId), ts)
          : null

        for (const rule of rules) {
          const nodeId = hash(`${resolvedScope}\u0000${resolvedBranch}\u0000${rule.kind}\u0000${rule.claim}`).slice(0, 16)
          const node = {
            id: nodeId,
            kind: rule.kind,
            claim: rule.claim,
            branch: resolvedBranch,
            paths_glob: rule.paths_glob ?? null,
            pin: rule.pin,
            source: rule.source,
            agent_id: ctx.agentId,
            ...(hlc ? { hlc } : {}),
          }
          activeStore.recordNodes(resolvedScope, { nodes: [node] })
          capturedRules++

          if (canConsensus && typeof mods.consensus.recordAgentBelief === 'function') {
            try {
              const stored = typeof activeStore.nodeRow === 'function' ? (activeStore.nodeRow(nodeId) ?? node) : node
              mods.consensus.recordAgentBelief(activeStore, resolvedScope, stored, {
                agentId: ctx.agentId,
                domain: rule.kind,
                positive: true,
                envVerified: false,
                hlc,
              })
              beliefCount++
            } catch { /* non-fatal */ }
          }
        }
      }

      return {
        ok: true,
        event: normEvent,
        scope: resolvedScope,
        branch: resolvedBranch,
        sessionId: ctx.sessionId,
        context: '',
        workingFrameUpdated,
        capturedRules,
        beliefCount,
        latencyMs: Number((performance.now() - t0).toFixed(3)),
      }
    }

    // pre-compact
    let frame = (typeof activeStore.getWorkingFrame === 'function'
      ? activeStore.getWorkingFrame(resolvedScope, ctx.sessionId)
      : null) || emptyWorkingFrame(ctx.sessionId)

    if (ctx.messages.length || ctx.paths.length || ctx.error) {
      const ts = typeof activeStore.now === 'function' ? activeStore.now() : clockNow()
      const delta = extractWorkingFrameDelta(ctx.messages, { currentGoal: frame.goal })
      if (ctx.paths.length) delta.active_surface = [...(delta.active_surface ?? []), ...ctx.paths]
      if (ctx.error) delta.dead_ends = [...(delta.dead_ends ?? []), safeClaim(ctx.error, 140)]
      frame = mergeWorkingFrame(frame, delta, { now: ts })
      if (typeof activeStore.upsertWorkingFrame === 'function') {
        activeStore.upsertWorkingFrame(resolvedScope, ctx.sessionId, frame)
      }
    }

    const rendered = renderWorkingFrame(frame, { maxTokens: 250 })
    return {
      ok: true,
      event: normEvent,
      scope: resolvedScope,
      branch: resolvedBranch,
      sessionId: ctx.sessionId,
      context: rendered,
      tokens: estTokens(rendered),
      deadEndCount: Array.isArray(frame.dead_ends) ? frame.dead_ends.length : 0,
      latencyMs: Number((performance.now() - t0).toFixed(3)),
    }
  } catch (err) {
    return {
      ok: false,
      event: normEvent,
      error: String(err?.message || err),
      latencyMs: Number((performance.now() - t0).toFixed(3)),
    }
  } finally {
    if (ownedStore) {
      try { ownedStore.close() } catch { /* ignore */ }
    }
  }
}
