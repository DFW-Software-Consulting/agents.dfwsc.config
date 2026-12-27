import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

// Read-only git probes for the secrets, pr and completion gates.
export function run(directory, args, timeout = 10_000, input = undefined) {
  const result = spawnSync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout,
    input,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  })
  // A timeout or an output over maxBuffer leaves status null: not ok.
  return { ok: result.status === 0 && !result.error, out: result.stdout ?? '', err: result.stderr || result.error?.message || '' }
}

export function gitDir(directory) {
  const r = run(directory, ['rev-parse', '--path-format=absolute', '--absolute-git-dir'])
  return r.ok ? r.out.trim() : null
}

export function currentBranch(directory) {
  const r = run(directory, ['symbolic-ref', '--short', '-q', 'HEAD'])
  return r.ok ? r.out.trim() : null
}

export function branchExists(directory, branch) {
  return run(directory, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).ok
}

export function upstreamOf(directory, branch) {
  const r = run(directory, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{u}`])
  return r.ok ? r.out.trim() : null
}

export function unpushedCount(directory, branch) {
  const r = run(directory, ['rev-list', '--count', `${branch}@{u}..${branch}`])
  return r.ok ? Number.parseInt(r.out.trim(), 10) : null
}

function configValue(directory, key) {
  const r = run(directory, ['config', '--get', key])
  return r.ok ? r.out.trim() || null : null
}

/**
 * Where a pull request head branch was (or would be) pushed: the remote-tracking ref for
 * the same branch name on its push remote. Never the upstream of a differently named branch.
 * `explicitRemote` false (a --head owner:branch) refuses to fall back to "origin".
 * Returns { remote, ref, exists, ahead } where ahead is null when it cannot be counted;
 * remote is null when none is configured and a fallback is not allowed.
 */
export function pushState(directory, branch, { fallbackOrigin = true } = {}) {
  const remote = configValue(directory, `branch.${branch}.pushRemote`)
    ?? configValue(directory, 'remote.pushDefault')
    ?? configValue(directory, `branch.${branch}.remote`)
    ?? (fallbackOrigin ? 'origin' : null)
  if (!remote) return { remote: null, ref: null, exists: false, ahead: null }
  const ref = `refs/remotes/${remote}/${branch}`
  if (!run(directory, ['rev-parse', '--verify', '-q', ref]).ok) return { remote, ref, exists: false, ahead: null }
  const r = run(directory, ['rev-list', '--count', `${ref}..refs/heads/${branch}`])
  return { remote, ref, exists: true, ahead: r.ok ? Number.parseInt(r.out.trim(), 10) : null }
}

/**
 * Added lines per file from a unified diff: [{ file, line }].
 * Tracks hunk state: `+++ b/<path>` is a file header only before the first `@@`
 * of a file; inside a hunk every line starting with `+` is an added line, even
 * one whose content begins with "++ ".
 */
export function addedLines(diff) {
  const added = []
  let file = null
  let inHunk = false
  for (const row of diff.split('\n')) {
    if (row.startsWith('diff --git ')) { file = null; inHunk = false; continue }
    if (!inHunk) {
      // Git appends a TAB after the name when it contains a space; quoted-path form is `"b/..."`.
      if (row.startsWith('+++ ')) file = row.slice(4).replace(/\t+$/, '').replace(/^"|"$/g, '').replace(/^b\//, '')
      else if (row.startsWith('@@')) inHunk = true
      continue
    }
    if (row.startsWith('+') && file && file !== '/dev/null') added.push({ file, line: row.slice(1) })
  }
  return added
}

/**
 * Changes a commit would contain: staged, plus tracked worktree changes when
 * `tracked` (commit -a / paths, git add), plus untracked files when `untracked`
 * (git add -A / . / paths). `stage` is the old name for both.
 * `error` is set when a diff or listing could not be produced (failed, timed out,
 * over the output limit): the caller must not treat the change set as complete.
 * Untracked entries whose content is not scanned (nested repositories, which Git lists
 * as `dir/`; files over 1 MB; binary files; unreadable files) are skipped, as documented,
 * and listed in `skipped` as `{ name, reason }` so callers can disclose the limit.
 * Their names are still in `names`, so name-based rules (`.env`, `*.pem`) apply.
 */
export function changeSet(directory, { stage = false, tracked = stage, untracked = stage } = {}) {
  const names = new Set()
  const lines = []
  const skipped = []
  let error = null
  const fail = (what, r) => { error ??= `${what} failed${r.err ? `: ${r.err.trim().split('\n')[0]}` : ''}` }
  // Diff paths are relative to the repository root, so check-attr must run there too.
  const top = run(directory, ['rev-parse', '--show-toplevel'])
  const attrDir = (top.ok && top.out.trim()) || directory
  const collect = (args) => {
    const diff = run(directory, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U0', '--diff-filter=d', ...args])
    if (diff.ok) lines.push(...addedLines(diff.out))
    else fail(`git diff ${args.join(' ')}`.trim(), diff)
    const list = run(directory, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--diff-filter=d', ...args])
    if (list.ok) {
      const files = list.out.split('\n').filter(Boolean)
      files.forEach((n) => names.add(n))
      if (files.length) {
        // Paths go over stdin: a large change set would overflow the argv limit.
        const attrs = run(attrDir, ['check-attr', '--stdin', '-z', 'diff'], 10_000, `${files.join('\0')}\0`)
        if (!attrs.ok) fail('git check-attr diff', attrs)
        else if (hasExternalDiffDriver(directory, attrs.out)) {
          error ??= 'configured external diff driver cannot be used for secret scanning'
        }
      }
    } else fail(`git diff --name-only ${args.join(' ')}`.trim(), list)
  }
  collect(['--cached'])
  if (tracked) collect([])
  if (untracked) {
    const root = run(directory, ['rev-parse', '--show-toplevel']).out.trim() || directory
    const listed = run(root, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name'])
    if (!listed.ok) fail('git ls-files --others', listed)
    for (const name of listed.out.split('\0').filter(Boolean)) {
      names.add(name)
      const path = resolve(root, name)
      try {
        const stat = statSync(path)
        if (stat.isDirectory()) { skipped.push({ name, reason: 'nested repository' }); continue }
        if (stat.size > 1_000_000) { skipped.push({ name, reason: 'over 1 MB' }); continue }
        const content = readFileSync(path, 'utf8')
        if (content.includes('\0')) { skipped.push({ name, reason: 'binary' }); continue }
        for (const line of content.split('\n')) lines.push({ file: name, line })
      } catch { skipped.push({ name, reason: 'unreadable' }) }
    }
  }
  return { names: [...names], lines, skipped, error }
}

function hasExternalDiffDriver(directory, output) {
  const drivers = new Set()
  // `-z` output: path NUL attribute NUL value NUL, repeated.
  const fields = output.split('\0')
  for (let i = 2; i < fields.length; i += 3) {
    if (fields[i] && !['unspecified', 'unset'].includes(fields[i])) drivers.add(fields[i])
  }
  for (const driver of drivers) {
    for (const key of [`diff.${driver}.external`, `diff.${driver}.textconv`]) {
      const configured = run(directory, ['config', '--get', key])
      if (configured.ok && configured.out.trim()) return true
    }
  }
  return false
}

const BIG_FILE = 5 * 1024 * 1024
const MAX_UNTRACKED = 5000
const SNAPSHOT_BUDGET_MS = 8_000

/**
 * Fingerprint of the tree: "v2:" + sha256 over HEAD, `status`, the tracked content diff
 * and the content of untracked files. Null only when the directory is not a git repository.
 * A sub-step that fails or runs out of the time budget adds a marker (status:failed,
 * diff:failed, budget:exhausted, untracked:list-failed) instead of disabling the gate.
 * Known limits: uncommitted content inside a submodule is not seen; only the first 5000
 * untracked files (sorted) are hashed (marker untracked:capped); untracked files over 5 MB
 * count by path and size only; a diff over 32 MB (the output limit) is marked diff:failed.
 */
export function treeSnapshot(directory) {
  const deadline = Date.now() + SNAPSHOT_BUDGET_MS
  const hash = createHash('sha256')
  const add = (label, value) => hash.update(`${label}:${value.length}\n${value}\n`)
  // Runs a git step within the remaining budget; null (and a marker) once it is spent.
  const step = (args) => {
    const left = deadline - Date.now()
    if (left <= 0) { add('marker', 'budget:exhausted'); return null }
    return run(root, args, left)
  }
  const top = run(directory, ['rev-parse', '--show-toplevel'])
  if (!top.ok) return null
  const root = top.out.trim() || directory
  const status = step(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (status?.ok) add('status', status.out)
  else if (status) add('marker', 'status:failed')
  const head = step(['rev-parse', '--verify', '-q', 'HEAD'])
  add('head', head?.ok ? head.out.trim() : 'none')
  const diffArgs = ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-color']
  const diffs = head?.ok ? [[...diffArgs, 'HEAD']] : [[...diffArgs, '--cached'], diffArgs]
  for (const args of diffs) {
    const d = step(args)
    if (d?.ok) add('diff', createHash('sha256').update(d.out).digest('hex'))
    else if (d) add('marker', 'diff:failed')
  }
  const listed = step(['ls-files', '--others', '--exclude-standard', '-z', '--full-name'])
  if (listed?.ok) {
    const names = listed.out.split('\0').filter(Boolean).sort()
    for (const name of names.slice(0, MAX_UNTRACKED)) {
      const path = resolve(root, name)
      try {
        const st = lstatSync(path)
        if (st.isSymbolicLink()) add(`u ${name}`, `link ${readlinkSync(path)}`)
        else if (!st.isFile()) add(`u ${name}`, 'other')
        else if (st.size > BIG_FILE) add(`u ${name}`, `big ${st.size}`)
        else add(`u ${name}`, createHash('sha256').update(readFileSync(path)).digest('hex'))
      } catch { add(`u ${name}`, 'unreadable') }
    }
    if (names.length > MAX_UNTRACKED) add('marker', 'untracked:capped')
  } else if (listed) add('marker', 'untracked:list-failed')
  return `v2:${hash.digest('hex')}`
}

const stateName = 'dfwsc-completion.json'

function statePath(directory) {
  const dir = gitDir(directory)
  return dir ? resolve(dir, stateName) : null
}

function readState(path) {
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'))
    if (state && typeof state === 'object' && state.sessions && typeof state.sessions === 'object') return state
  } catch { /* missing, corrupt or half-written: treat as empty */ }
  return { schemaVersion: 1, sessions: {} }
}

export function readSnapshot(directory, sessionId) {
  const path = statePath(directory)
  if (!path || !existsSync(path)) return null
  return readState(path).sessions[sessionId] ?? null
}

/** Idempotent: writing the same value twice leaves the same file content. Never throws. */
export function writeSnapshot(directory, sessionId, snapshot) {
  const path = statePath(directory)
  if (!path) return false
  const sessions = { ...readState(path).sessions, [sessionId]: snapshot }
  // Keep the file small: remember only the 20 newest sessions.
  const keys = Object.keys(sessions)
  for (const key of keys.slice(0, Math.max(0, keys.length - 20))) delete sessions[key]
  // Atomic: write a temp file in the same directory, then rename over the state file.
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, sessions }))
    renameSync(tmp, path)
    return true
  } catch {
    try { rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
    return false
  }
}
