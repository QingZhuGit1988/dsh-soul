import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { hash } from './util.js'

function normalizePath(p) {
  const s = String(p).replaceAll('\\', '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

function safeRealpath(p) {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

function readGitHeadFull(gitDir, commonDir) {
  let head = ''
  try {
    head = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim()
  } catch {
    return { branch: '*', headSha: null }
  }
  if (!head) return { branch: '*', headSha: null }

  if (head.startsWith('ref:')) {
    const ref = head.slice(4).trim()
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : (ref || '*')
    let headSha = null
    for (const base of [gitDir, commonDir]) {
      if (!base) continue
      try {
        const raw = readFileSync(resolve(base, ref), 'utf8').trim()
        if (/^[0-9a-f]{7,40}$/i.test(raw)) {
          headSha = raw.toLowerCase()
          break
        }
      } catch {
        /* try next base */
      }
    }
    if (!headSha && commonDir) {
      try {
        const packed = readFileSync(resolve(commonDir, 'packed-refs'), 'utf8')
        for (const line of packed.split(/\r?\n/)) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue
          const sp = line.indexOf(' ')
          if (sp > 0 && line.slice(sp + 1).trim() === ref) {
            const candidate = line.slice(0, sp).trim()
            if (/^[0-9a-f]{7,40}$/i.test(candidate)) {
              headSha = candidate.toLowerCase()
              break
            }
          }
        }
      } catch {
        /* no packed-refs */
      }
    }
    return { branch, headSha }
  }

  if (/^[0-9a-f]{7,40}$/i.test(head)) {
    return { branch: 'HEAD', headSha: head.toLowerCase() }
  }
  return { branch: '*', headSha: null }
}

/**
 * Pure node:fs Git repository & worktree resolver (0 subprocesses).
 * Computes a scope hash byte-for-byte identical to `dsh-soul`'s `projectScope()` / `gitContext()`.
 */
export function resolveRepoContext(cwd = process.cwd(), { dshHome = null, profile = 'default' } = {}) {
  const inputCwd = resolve(String(cwd ?? process.cwd()))
  const canonical = safeRealpath(inputCwd)

  let dir = canonical
  let gitDir = null
  let commonDir = null
  let repoRoot = null
  let isWorktree = false

  for (;;) {
    const dotGit = resolve(dir, '.git')
    let st = null
    try {
      st = statSync(dotGit)
    } catch {
      st = null
    }
    if (st) {
      if (st.isDirectory()) {
        gitDir = safeRealpath(dotGit)
        commonDir = gitDir
        repoRoot = dir
        isWorktree = false
      } else if (st.isFile()) {
        try {
          const text = readFileSync(dotGit, 'utf8')
          const match = text.match(/^\s*gitdir:\s*(.+?)\s*$/m)
          if (match) {
            const resolvedGitDir = safeRealpath(resolve(dir, match[1]))
            gitDir = resolvedGitDir
            repoRoot = dir
            let resolvedCommon = resolvedGitDir
            try {
              const rel = readFileSync(resolve(resolvedGitDir, 'commondir'), 'utf8').trim()
              if (rel) resolvedCommon = resolve(resolvedGitDir, rel)
            } catch {
              /* no commondir */
            }
            commonDir = safeRealpath(resolvedCommon)
            isWorktree = true
          }
        } catch {
          /* unreadable .git file */
        }
      }
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  let scope
  if (commonDir) {
    // Byte-for-byte identical to `gitContext()` in src/util.js:
    // when basename(commonDir) === '.git', hash normalizePath(dirname(commonDir)).
    const target = basename(commonDir).toLowerCase() === '.git' ? dirname(commonDir) : commonDir
    scope = `project:${hash(normalizePath(target))}`
  } else {
    scope = `project:${hash(normalizePath(canonical))}`
  }

  const { branch, headSha } = gitDir
    ? readGitHeadFull(gitDir, commonDir)
    : { branch: '*', headSha: null }

  const resolvedHome = (typeof dshHome === 'string' && dshHome.trim())
    ? dshHome.trim()
    : (process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))
  const resolvedProfile = (typeof profile === 'string' && profile.trim()) ? profile.trim() : 'default'
  const defaultDbPath = join(resolvedHome, 'dsh-soul', resolvedProfile, 'evolve.sqlite')

  return {
    repoRoot,
    gitDir,
    commonDir,
    scope,
    branch,
    headSha,
    defaultDbPath,
    isWorktree,
  }
}
