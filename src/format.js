import { bounded, oneLine } from './util.js'
import { STRESSED_BADGE } from './healer.js'
import { formatConsensusBadge } from './consensus.js'

const cleanCell = (value, max = 140) => {
  const s = oneLine(String(value ?? '')).replaceAll('|', '\\|').trim()
  return max > 0 ? bounded(s, max) : s
}

const fmtNum = (value, digits = 2) => {
  const n = Number(value)
  return Number.isFinite(n) ? n.toFixed(digits) : '-'
}

const fmtTime = value => {
  if (value === null || value === undefined || value === '') return 'never'
  if (typeof value === 'string') return value
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 'never'
  try { return new Date(n).toISOString().replace('T', ' ').slice(0, 19) + 'Z' } catch { return String(value) }
}

function provenanceOf(item) {
  if (!item || typeof item !== 'object') return '-'
  const parts = []
  if (item.session && Number.isInteger(Number(item.seq)) && Number(item.seq) >= 0) {
    parts.push(`[${oneLine(String(item.session))}#${Number(item.seq)}]`)
  } else if (Number.isInteger(Number(item.seq)) && Number(item.seq) >= 0) {
    parts.push(`[#${Number(item.seq)}]`)
  }
  if (item.anchor && !String(item.anchor).startsWith('seq:')) {
    parts.push(oneLine(String(item.anchor)))
  }
  if (item.git_sha ?? item.gitSha) {
    parts.push(`@${String(item.git_sha ?? item.gitSha).slice(0, 7)}`)
  }
  return parts.length ? parts.join(' ') : '-'
}

function statusTagsOf(item, { history = false } = {}) {
  const tags = []
  if (item?.pin) tags.push('pin')
  if (item?.valid_to != null || item?.superseded_by || item?.supersededBy) {
    const by = item.superseded_by ?? item.supersededBy
    tags.push(history && by ? `superseded:${by}` : 'superseded')
  }
  if (item?.stale_check || item?.needsVerify) tags.push('needs-verify')
  if (item?.status === 'stressed') tags.push('stressed')
  if (item?.contradictedBy || item?.contradicted) tags.push('contradicted')
  if (item?.state && item.state !== 'active') tags.push(String(item.state))
  return tags.length ? tags.map(t => `[${t}]`).join(' ') : 'active'
}

/**
 * Format `/soul status` output as a concise, scannable Markdown summary.
 */
export function formatStatus(info = {}) {
  const mode = info.mode ?? 'auto'
  const profile = info.profile ?? 'default'
  const scope = info.scope ?? 'unknown'
  const branch = info.branch ?? '*'
  const counts = info.counts ?? {}
  const active = counts.active ?? info.active ?? info.byState?.active ?? 0
  const pinned = counts.pinned ?? info.pinned ?? 0
  const stale = counts.stale ?? info.stale ?? info.byState?.stale ?? 0
  const retired = counts.retired ?? info.retired ?? info.byState?.retired ?? 0
  const tombstoned = counts.tombstoned ?? info.tombstoned ?? info.byState?.tombstoned ?? 0
  const edges = info.edges ?? counts.edges ?? 0
  const spans = info.spans ?? counts.spans ?? 0

  const l0Tokens = info.l0Tokens ?? info.l0?.tokens ?? null
  const l0Budget = info.l0Budget ?? info.l0?.budget ?? null
  const cacheFrozen = info.cacheFrozen ?? info.l0?.frozen ?? true
  const cacheLabel = cacheFrozen ? 'frozen (KV-cache safe)' : 'unfrozen'

  const lines = [
    `## dsh-soul Status (${mode})`,
    `- Profile / Scope: \`${cleanCell(profile, 48)}\` · \`${cleanCell(scope, 80)}\` (branch: \`${cleanCell(branch, 48)}\`)`,
    `- Memory Nodes: ${active} active · ${pinned} pinned · ${stale} stale · ${retired} retired${tombstoned ? ` · ${tombstoned} tombstoned` : ''}`,
    `- Graph / Spans: ${edges} edges · ${spans} indexed spans`,
  ]

  if (l0Tokens !== null) {
    const budgetPart = l0Budget ? ` / ${l0Budget} tok` : ' tok'
    lines.push(`- L0 Prefix: ${l0Tokens}${budgetPart} · ${cacheLabel}`)
  } else {
    lines.push(`- L0 Prefix: ${cacheLabel}`)
  }

  if (info.lastDream !== undefined || info.dream !== undefined) {
    const dream = info.lastDream ?? info.dream
    const dreamText = typeof dream === 'object' && dream
      ? `${fmtTime(dream.at ?? dream.timestamp)}${dream.stage ? ` (${dream.stage})` : ''}`
      : fmtTime(dream)
    lines.push(`- Last Auto-Dream: ${dreamText}`)
  }

  if (info.watch || info.openWatches !== undefined) {
    const watch = info.watch
    if (watch && typeof watch === 'object') {
      lines.push(`- Open Watch: rev \`${cleanCell(watch.rev ?? watch.id, 16)}\` (${watch.remaining ?? '?'} tasks remaining)`)
    } else if (typeof info.openWatches === 'number') {
      lines.push(`- Open Watches: ${info.openWatches}`)
    }
  }

  if (info.mirrorPath) {
    lines.push(`- Mirror: \`${cleanCell(info.mirrorPath, 140)}\``)
  }

  return lines.join('\n')
}

function formatSpanHandle(span, depth) {
  const from = span.from ?? span.seq ?? 0
  const to = span.to ?? from
  const range = from === to ? `seq ${from}` : `seq ${from}-${to}`
  const sess = span.session ? `${oneLine(String(span.session))} ` : ''
  const raw = oneLine(String(span.window ?? span.excerpt ?? span.text ?? '')).trim()
  const limit = depth === 'l2' ? 400 : 80
  const snippet = bounded(raw, limit)
  return `- [${sess}${range}] ${snippet || '(empty)'}`
}

/**
 * Format `soul_recall` / `/soul recall` results into a compact L1 (or detailed L2) Markdown card.
 * Keeps default L1 payloads around ~350-700 tokens instead of 6-10 KB raw JSON.
 */
export function formatRecall(result = {}, { depth = 'l1', history = false } = {}) {
  const level = String(depth || 'l1').toLowerCase() === 'l2' ? 'l2' : 'l1'
  const hits = Array.isArray(result?.hits)
    ? result.hits
    : Array.isArray(result?.nodes) ? result.nodes : []
  const neighbors = Array.isArray(result?.neighbors)
    ? result.neighbors
    : Array.isArray(result?.neighbours) ? result.neighbours : []
  const spans = Array.isArray(result?.spans)
    ? result.spans
    : Array.isArray(result?.excerpts) ? result.excerpts : []

  const query = result?.query ? ` for "${cleanCell(result.query, 80)}"` : ''
  const lines = [
    `### Recall (${level.toUpperCase()}${history ? ', history' : ''})${query}`,
  ]

  if (!hits.length && !neighbors.length && !spans.length) {
    lines.push('_No matching memories or spans found._')
    return lines.join('\n')
  }

  const maxHits = level === 'l2' ? 10 : 5
  const shownHits = hits.slice(0, maxHits)
  if (shownHits.length) {
    lines.push('id | kind | Q | status | claim | source')
    lines.push('---|------|---|--------|-------|-------')
    for (const item of shownHits) {
      const id = cleanCell(item.id ?? '-', 24)
      const kind = cleanCell(item.kind ?? '-', 14)
      const q = fmtNum(item.q_value ?? item.qValue ?? 0.5, 2)
      const status = statusTagsOf(item, { history })
      const rawConsensus = item?.consensusBadge ?? formatConsensusBadge(item)
      // Avoid redundantly prefixing `[AXIOM]` onto a plain `[pin]` row when neither
      // objective env verification nor an explicit consensusBadge is present.
      const consensus = (rawConsensus === '[AXIOM]' && item?.pin && !item?.env_verified && !item?.consensusBadge)
        ? ''
        : rawConsensus
      const stress = item?.status === 'stressed' ? STRESSED_BADGE : ''
      const badgeStr = [consensus, stress].filter(Boolean).join(' ')
      const prefix = badgeStr ? `${badgeStr} ` : ''
      const claim = `${prefix}${cleanCell(item.claim ?? item.text ?? '', level === 'l2' ? 280 : 120)}`
      const src = provenanceOf(item)
      lines.push(`${id} | ${kind} | ${q} | ${status} | ${claim} | ${src}`)
      if (level === 'l2' && item.excerpt) {
        lines.push(`  > ${cleanCell(item.excerpt, 360)}`)
      }
    }
    if (hits.length > shownHits.length) {
      lines.push(`_(+${hits.length - shownHits.length} more hits; use depth=l2 or refine query)_`)
    }
  }

  const maxNeighbors = level === 'l2' ? 8 : 4
  const shownNeighbors = neighbors.slice(0, maxNeighbors)
  if (shownNeighbors.length) {
    lines.push('', 'Neighbors:')
    for (const nb of shownNeighbors) {
      const rel = nb.rel ? ` via ${nb.rel}` : ''
      lines.push(`- ${cleanCell(nb.id ?? '-', 20)} (${cleanCell(nb.kind ?? 'node', 12)}${rel}): ${cleanCell(nb.claim ?? nb.text ?? '', 100)}`)
    }
  }

  const maxSpans = level === 'l2' ? 8 : 5
  const shownSpans = spans.slice(0, maxSpans)
  if (shownSpans.length) {
    lines.push('', 'Spans:')
    for (const span of shownSpans) {
      lines.push(formatSpanHandle(span, level))
    }
  }

  return lines.join('\n')
}

/**
 * Format `/soul why` glass-box scoring breakdown (`BM25 | PPR | Decay A | Utility Q`) and provenance.
 */
export function formatWhy(trace = null) {
  if (!trace || typeof trace !== 'object') {
    return '## Recall Provenance (why)\n_No recent recall or L0 trace recorded._'
  }
  const items = Array.isArray(trace.items)
    ? trace.items
    : Array.isArray(trace.hits) ? trace.hits : []
  const lines = ['## Recall Provenance (why)']
  if (trace.query) lines.push(`- Query: "${cleanCell(trace.query, 100)}"`)
  if (trace.mode) lines.push(`- Mode: \`${cleanCell(trace.mode, 32)}\``)
  if (trace.router || trace.weights) {
    const w = trace.router ?? trace.weights
    const parts = Object.entries(w).map(([k, v]) => `${k}=${fmtNum(v, 2)}`)
    if (parts.length) lines.push(`- Edge Router: ${parts.join(', ')}`)
  }

  if (!items.length) {
    lines.push('_No scored candidates in trace._')
    return lines.join('\n')
  }

  lines.push('', 'id | BM25 | PPR | Decay A | Utility Q | Score | Provenance')
  lines.push('---|------|-----|---------|-----------|-------|-----------')
  for (const item of items.slice(0, 12)) {
    const s = item.scores ?? item
    const id = cleanCell(item.id ?? '-', 24)
    const bm25 = fmtNum(s.bm25 ?? s.lex ?? s.lexical, 3)
    const ppr = fmtNum(s.ppr ?? s.graph, 3)
    const decay = fmtNum(s.decay ?? s.A ?? s.availability, 3)
    const q = fmtNum(s.q ?? s.q_value ?? s.qValue ?? s.utility, 2)
    const total = fmtNum(s.score ?? s.total ?? s.final, 3)
    const prov = provenanceOf(item)
    lines.push(`${id} | ${bm25} | ${ppr} | ${decay} | ${q} | ${total} | ${prov}`)
  }
  return lines.join('\n')
}

/**
 * Format `/soul doctor` diagnostic output covering DB integrity, stale files, L0 pressure,
 * `AGENTS.md` conflicts, and `errorRing` recent errors.
 */
export function formatDoctor(report = {}) {
  const integrity = report.integrity ?? {}
  const dbOk = integrity.integrity === 'ok' && (integrity.foreignKeys ?? 0) === 0
  const staleFiles = Array.isArray(report.staleFiles) ? report.staleFiles : []
  const staleCount = report.staleCount ?? staleFiles.length
  const l0 = report.l0 ?? {}
  const pinnedTokens = l0.pinnedTokens ?? 0
  const l0Budget = l0.budget ?? 550
  const l0Ratio = l0Budget > 0 ? pinnedTokens / l0Budget : 0
  const l0Pressure = l0Ratio > 0.7

  const conflicts = Array.isArray(report.agentsConflicts)
    ? report.agentsConflicts
    : Array.isArray(report.conflicts) ? report.conflicts : []
  const errors = Array.isArray(report.errorRing)
    ? report.errorRing
    : Array.isArray(report.errors) ? report.errors : []

  const hasIssues = !dbOk || staleCount > 0 || l0Pressure || conflicts.length > 0 || errors.length > 0
  const overall = !dbOk ? 'ERROR' : hasIssues ? 'WARN' : 'OK'

  const lines = [
    `## dsh-soul Doctor [${overall}]`,
    `- SQLite Integrity: ${integrity.integrity ?? 'unknown'} · FK violations: ${integrity.foreignKeys ?? 0}${integrity.schemaVersion ? ` · schema v${integrity.schemaVersion}` : ''}${integrity.epoch !== undefined ? ` · epoch ${integrity.epoch}` : ''}`,
    `- Stale Files / Nodes: ${staleCount}${staleFiles.length ? ` (${staleFiles.slice(0, 5).map(f => cleanCell(typeof f === 'string' ? f : (f.path ?? f.anchor ?? f.id), 48)).join(', ')})` : ''}`,
    `- L0 Pin Budget Pressure: ${pinnedTokens} / ${l0Budget} tok (${Math.round(l0Ratio * 100)}%)${l0Pressure ? ' [WARN: pins exceed 70% of L0 budget]' : ''}`,
    `- AGENTS.md / CLAUDE.md Conflicts: ${conflicts.length}`,
  ]

  if (conflicts.length) {
    for (const conflict of conflicts.slice(0, 6)) {
      const claim = cleanCell(conflict.node?.claim ?? conflict.claim ?? '-', 80)
      const axiom = cleanCell(conflict.axiom?.text ?? conflict.axiom ?? '-', 80)
      const reason = cleanCell(conflict.reason ?? 'conflict', 32)
      lines.push(`  - [${reason}] memory "${claim}" vs axiom "${axiom}"`)
    }
  }

  lines.push(`- Recent Caught Errors (errorRing): ${errors.length}`)
  if (errors.length) {
    for (const err of errors.slice(-8)) {
      const at = fmtTime(err.at ?? err.time ?? err.ts)
      const where = cleanCell(err.where ?? err.source ?? err.code ?? 'runtime', 32)
      const msg = cleanCell(err.message ?? err.error ?? String(err), 120)
      lines.push(`  - [${at}] ${where}: ${msg}`)
    }
  }

  if (hasIssues) {
    lines.push('', '_Tip: run `/soul doctor --reindex` to rebuild derived indexes or `/soul sync` to refresh MEMORY.md._')
  }

  return lines.join('\n')
}

function buildSimpleLineDiff(before, after, maxLines = 40) {
  const oldLines = String(before ?? '').split(/\r?\n/)
  const newLines = String(after ?? '').split(/\r?\n/)
  const oldSet = new Set(oldLines)
  const newSet = new Set(newLines)
  const diff = []
  for (const line of oldLines) {
    if (!newSet.has(line)) diff.push(`- ${line}`)
  }
  for (const line of newLines) {
    if (!oldSet.has(line)) diff.push(`+ ${line}`)
  }
  if (diff.length > maxLines) {
    return [...diff.slice(0, maxLines), `... (${diff.length - maxLines} more diff lines)`]
  }
  return diff
}

/**
 * Format an evolution proposal / episode diff & ACE atomic bullet summary for human review.
 */
export function formatEvolveDiff(proposal = null) {
  if (!proposal || typeof proposal !== 'object') {
    return '## Evolution Diff\n_No evolution proposal available._'
  }

  const target = proposal.target ?? proposal.component ?? proposal.path ?? 'unknown'
  const state = proposal.state ?? proposal.status ?? 'draft'
  const lines = [
    `## Evolution Diff: \`${cleanCell(target, 64)}\` (${cleanCell(state, 24)})`,
  ]
  if (proposal.episode || proposal.rev) {
    const meta = [
      proposal.episode ? `episode=${cleanCell(proposal.episode, 24)}` : null,
      proposal.rev ? `rev=${cleanCell(proposal.rev, 16)}` : null,
      proposal.parent ? `parent=${cleanCell(proposal.parent, 16)}` : null,
    ].filter(Boolean)
    lines.push(`- Lineage: ${meta.join(' · ')}`)
  }
  if (proposal.reason) lines.push(`- Reason: ${cleanCell(proposal.reason, 140)}`)
  if (proposal.lesson) {
    const lessonText = typeof proposal.lesson === 'string'
      ? proposal.lesson
      : (proposal.lesson.summary ?? proposal.lesson.id ?? '')
    if (lessonText) lines.push(`- Lesson: ${cleanCell(lessonText, 140)}`)
  }

  const ops = Array.isArray(proposal.ops)
    ? proposal.ops
    : Array.isArray(proposal.bullets) ? proposal.bullets : []
  if (ops.length) {
    lines.push('', '### ACE Atomic Bullet Deltas')
    for (const op of ops) {
      const action = String(op.op ?? op.action ?? 'UPDATE').toUpperCase()
      const bid = op.id ? ` [${cleanCell(op.id, 16)}]` : ''
      const phase = op.phase ? ` (phase:${cleanCell(op.phase, 16)})` : ''
      const text = cleanCell(op.text ?? op.content ?? op.claim ?? '', 140)
      lines.push(`- ${action}${bid}${phase}: ${text}`)
    }
  }

  let diffLines = []
  if (typeof proposal.diff === 'string' && proposal.diff.trim()) {
    diffLines = proposal.diff.trim().split(/\r?\n/)
  } else if (proposal.before !== undefined || proposal.after !== undefined) {
    diffLines = buildSimpleLineDiff(proposal.before, proposal.after)
  }
  if (diffLines.length) {
    lines.push('', '```diff', ...diffLines.slice(0, 60))
    if (diffLines.length > 60) lines.push(`... (${diffLines.length - 60} more lines)`)
    lines.push('```')
  }

  if (proposal.verdict || proposal.trials) {
    const t = proposal.trials ?? proposal.verdict
    if (typeof t === 'string') {
      lines.push('', `- Verdict: ${cleanCell(t, 120)}`)
    } else if (t && typeof t === 'object') {
      const parts = []
      if (t.qualityWins !== undefined) parts.push(`qualityWins=${t.qualityWins}`)
      if (t.efficiencyWins !== undefined) parts.push(`efficiencyWins=${t.efficiencyWins}`)
      if (t.regressions !== undefined) parts.push(`regressions=${t.regressions}`)
      if (t.passed !== undefined) parts.push(`passed=${t.passed}`)
      if (parts.length) lines.push('', `- Verification: ${parts.join(' · ')}`)
    }
  }

  return lines.join('\n')
}

/**
 * Format `/soul log [n]` memory revision history (`mem_rev`).
 */
export function formatMemRevs(revs = []) {
  const list = Array.isArray(revs) ? revs : []
  if (!list.length) return '## Memory Revisions\n_No revisions recorded yet._'
  const lines = ['## Memory Revisions', 'rev | parent | reason | time', '----|--------|--------|-----']
  for (const r of list) {
    lines.push(`${cleanCell(r.id, 20)} | ${cleanCell(r.parent ?? '-', 20)} | ${cleanCell(r.reason ?? '-', 32)} | ${fmtTime(r.created_at ?? r.createdAt)}`)
  }
  return lines.join('\n')
}

/**
 * Format `/soul diff <revA> <revB>` delta comparison between two `mem_rev` snapshots.
 */
export function formatMemRevDiff(diff = null) {
  if (!diff || typeof diff !== 'object') return '## Memory Revision Diff\n_No diff available._'
  const lines = [
    `## Memory Revision Diff: \`${cleanCell(diff.revA, 20)}\` -> \`${cleanCell(diff.revB, 20)}\``,
    `- Added: ${Array.isArray(diff.added) ? diff.added.length : 0} · Removed: ${Array.isArray(diff.removed) ? diff.removed.length : 0} · Changed: ${Array.isArray(diff.changed) ? diff.changed.length : 0}`,
  ]
  if (Array.isArray(diff.keys) && diff.keys.length) {
    lines.push(`- Keys: ${diff.keys.slice(0, 12).map(k => `\`${cleanCell(k, 28)}\``).join(', ')}`)
  }
  return lines.join('\n')
}

/**
 * Format COW memory branch list (`mem_branch`).
 */
export function formatBranches(branches = [], currentBranch = '*') {
  const list = Array.isArray(branches) ? branches : []
  if (!list.length) return '## Memory Branches\n- `*` (baseline)'
  const lines = ['## Memory Branches', 'branch | parent | label', '-------|--------|------']
  for (const b of list) {
    const id = b.branch_id ?? b.branchId ?? b.id ?? '*'
    const mark = id === currentBranch ? ' (current)' : ''
    lines.push(`\`${cleanCell(id, 40)}\`${mark} | \`${cleanCell(b.parent_branch_id ?? b.parentBranchId ?? '-', 40)}\` | ${cleanCell(b.label ?? '-', 60)}`)
  }
  return lines.join('\n')
}

/**
 * Format Semantic MESI invalidation events & active reader summary (`/soul mesi`).
 */
export function formatMesiEvents(events = [], { readerCount = 0, pendingCount = null } = {}) {
  const list = Array.isArray(events) ? events : []
  const pending = pendingCount ?? list.filter(e => !e.delivered).length
  const lines = [
    '## Semantic MESI Coherence Bus',
    `- Pending Events: ${pending} · Active Readers: ${readerCount}`,
  ]
  if (!list.length) {
    lines.push('_No MESI invalidation events recorded._')
    return lines.join('\n')
  }
  lines.push('', 'id | source | node | version | delivered | reason')
  lines.push('---|--------|------|---------|-----------|-------')
  for (const ev of list.slice(0, 20)) {
    lines.push(
      `${cleanCell(ev.id ?? '-', 12)} | ${cleanCell(ev.source_agent ?? ev.sourceAgent ?? '-', 16)} | \`${cleanCell(ev.node_id ?? ev.nodeId ?? '-', 24)}\` | v${Number(ev.new_version ?? ev.newVersion ?? 1)} | ${ev.delivered ? 'yes' : 'no'} | ${cleanCell(ev.reason ?? '-', 48)}`,
    )
  }
  return lines.join('\n')
}

/**
 * Format MemTX speculative cognitive transaction list (`/soul tx list`).
 */
export function formatMemTxList(txs = []) {
  const list = Array.isArray(txs) ? txs : []
  if (!list.length) return '## Cognitive Transactions (MemTX)\n_No transactions recorded._'
  const lines = [
    '## Cognitive Transactions (MemTX)',
    'tx_id | state | agent | branch | label | created',
    '------|-------|-------|--------|-------|--------',
  ]
  for (const tx of list.slice(0, 25)) {
    lines.push(
      `\`${cleanCell(tx.tx_id ?? tx.txId ?? '-', 24)}\` | ${cleanCell(tx.state ?? '-', 12)} | ${cleanCell(tx.agent_id ?? tx.agentId ?? '-', 14)} | \`${cleanCell(tx.branch_id ?? tx.branchId ?? '-', 28)}\` | ${cleanCell(tx.summary ?? tx.label ?? '-', 32)} | ${fmtTime(tx.created_at ?? tx.createdAt)}`,
    )
  }
  return lines.join('\n')
}

/**
 * Format Byzantine Bayesian consensus summary (`/soul consensus [nodeId]`).
 */
export function formatConsensusSummary(data = {}) {
  if (data.node) {
    const n = data.node
    const badge = formatConsensusBadge(n) || '(unverified)'
    const witnesses = Array.isArray(n.witness_agents) ? n.witness_agents : []
    const lines = [
      `## Consensus Belief: \`${cleanCell(n.id, 28)}\` ${badge}`,
      `- Claim: ${cleanCell(n.claim, 160)}`,
      `- Beta(${fmtNum(n.belief_alpha ?? 2, 2)}, ${fmtNum(n.belief_beta ?? 1, 2)}) · mean=${fmtNum(data.mean, 3)} · uncertainty=${fmtNum(data.uncertainty, 3)}`,
      `- Q-value: ${fmtNum(n.q_value ?? 0.5, 2)} · env_verified: ${n.env_verified ? 'yes' : 'no'}`,
      `- Independent Families (${(data.families ?? []).length}): ${(data.families ?? []).join(', ') || 'none'}`,
      `- Witnesses: ${witnesses.join(', ') || 'none'}`,
    ]
    return lines.join('\n')
  }

  const axioms = Array.isArray(data.axioms) ? data.axioms : []
  const profiles = Array.isArray(data.profiles) ? data.profiles : []
  const lines = [
    '## Byzantine Bayesian Consensus',
    `- Verified Axioms / Consensus Nodes: ${axioms.length} · Agent Profiles: ${profiles.length}`,
  ]
  if (axioms.length) {
    lines.push('', 'id | badge | Q | env | claim')
    lines.push('---|-------|---|-----|------')
    for (const a of axioms.slice(0, 15)) {
      lines.push(
        `${cleanCell(a.id, 22)} | ${formatConsensusBadge(a) || '-'} | ${fmtNum(a.q_value ?? 0.5, 2)} | ${a.env_verified ? 'yes' : 'no'} | ${cleanCell(a.claim, 96)}`,
      )
    }
  }
  if (profiles.length) {
    lines.push('', 'agent | domain | alpha | beta | mean')
    lines.push('------|--------|-------|------|-----')
    for (const p of profiles.slice(0, 15)) {
      const a = Number(p.alpha ?? 2)
      const b = Number(p.beta ?? 2)
      const mean = (a + b) > 0 ? a / (a + b) : 0.5
      lines.push(`${cleanCell(p.agent_id, 18)} | ${cleanCell(p.domain, 16)} | ${fmtNum(a, 2)} | ${fmtNum(b, 2)} | ${fmtNum(mean, 3)}`)
    }
  }
  if (!axioms.length && !profiles.length) lines.push('_No consensus axioms or agent profiles recorded yet._')
  return lines.join('\n')
}

/**
 * Format Conjunctive Firing Hypergraph rules (`/soul hyper list`).
 */
export function formatHyperedges(edges = []) {
  const list = Array.isArray(edges) ? edges : []
  if (!list.length) return '## Conjunctive Hypergraph\n_No hyperedges defined._'
  const lines = [
    '## Conjunctive Hypergraph',
    'id | threshold | hits | Q | conditions | action',
    '---|-----------|------|---|------------|-------',
  ]
  for (const e of list.slice(0, 25)) {
    const conds = Array.isArray(e.conditions)
      ? e.conditions.map(c => `${c.kind}:${c.key}`).join(', ')
      : '-'
    lines.push(
      `\`${cleanCell(e.id, 20)}\` | ${fmtNum(e.threshold ?? 0.75, 2)} | ${Number(e.hits ?? 0)} | ${fmtNum(e.q_value ?? 0.8, 2)} | ${cleanCell(conds, 48)} | ${cleanCell(e.action, 64)}`,
    )
  }
  return lines.join('\n')
}

/**
 * Format Merkle-CRDT export/import summary (`/soul export-sync` & `/soul import-sync`).
 */
export function formatCrdtMerge(result = {}, { direction = 'import', filePath = '' } = {}) {
  const root = String(result.merkleRoot ?? '').slice(0, 16)
  if (direction === 'export') {
    const nodes = Array.isArray(result.nodes) ? result.nodes.length : 0
    const antibodies = Array.isArray(result.antibodies) ? result.antibodies.length : 0
    const tombstones = Array.isArray(result.tombstones) ? result.tombstones.length : 0
    return [
      `## Merkle-CRDT Sync Export`,
      ...(filePath ? [`- File: \`${cleanCell(filePath, 140)}\``] : []),
      `- Nodes: ${nodes} · Antibodies: ${antibodies} · Tombstones: ${tombstones}`,
      `- Merkle Root: \`${root || '-'}\` (0 personal nodes exported)`,
    ].join('\n')
  }
  return [
    `## Merkle-CRDT Sync Import`,
    ...(filePath ? [`- File: \`${cleanCell(filePath, 140)}\``] : []),
    `- Applied: ${result.applied ?? 0} · Skipped: ${result.skipped ?? 0} · Merged Witnesses: ${result.mergedWitnesses ?? 0}`,
    `- Tombstoned: ${result.tombstoned ?? 0} · Antibodies Merged: ${result.antibodiesMerged ?? 0}`,
    `- Merkle Root: \`${root || '-'}\``,
  ].join('\n')
}
