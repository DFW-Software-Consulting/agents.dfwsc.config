import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseShell, patchPaths } from '../shell.mjs'

const mutatingGit = /\bgit\b[\s\S]*\b(?:add|am|apply|branch|checkout|cherry-pick|clean|commit|merge|mv|pull|rebase|reset|restore|revert|rm|stash|switch|tag|worktree\s+(?:add|move|remove|repair|prune))\b/i
const mutatingSubs = new Set(['add', 'am', 'apply', 'branch', 'checkout', 'cherry-pick', 'clean', 'commit', 'merge', 'mv', 'pull', 'rebase', 'reset', 'restore', 'revert', 'rm', 'stash', 'switch', 'tag'])
const worktreeSubs = new Set(['add', 'move', 'remove', 'repair', 'prune'])
const editTools = ['edit', 'write', 'patch']

const PRIMARY = 'Mutating Git commands must run in a linked worktree.'
const UNRESOLVED = 'Mutating Git commands need a resolvable working directory (cwd is missing or a cd/-C target is dynamic); they must run in a linked worktree.'
export const UNPARSED = 'The safety guard cannot fully parse how this command runs git (unknown wrapper, alias, escaped or dynamic command word, or a script fed to a shell); run the git command plainly from the target directory, for example: cd /path/to/worktree && git commit -m "..."'
const EDIT_PRIMARY = 'File edits must run in a linked worktree.'
const EDIT_UNRESOLVED = 'File edits need a resolvable directory inside a git worktree; they must run in a linked worktree.'

export function isMutating(seg) {
  if (!seg.git) return false
  if (mutatingSubs.has(seg.git.sub)) return true
  return seg.git.sub === 'worktree' && worktreeSubs.has(seg.git.args.find((a) => !a.startsWith('-')))
}

// Every segment must be resolved. A resolved mutating git segment is judged in
// its own directory; an unresolved one (or any unresolved segment whose text
// names a mutating git command) is denied.
export function inspectWorktreeShell(event, config, git) {
  const { directory } = event
  if (!directory || config.value.safety?.requireLinkedWorktree !== true) return null
  const { segments } = parseShell(event.input?.command, { cwd: event.cwd })
  for (const seg of segments) {
    if (seg.git && !seg.opaque) {
      if (seg.git.dynamicSub || (seg.unresolved && mutatingGit.test(seg.text))) return UNPARSED
      if (!isMutating(seg)) continue
      if (seg.dir == null) return UNRESOLVED
      const primary = git.isPrimaryCheckout(seg.dir)
      if (primary === null) return UNRESOLVED // git could not inspect the directory
      if (primary) return PRIMARY
    } else if ((seg.unresolved || seg.opaque) && mutatingGit.test(seg.text)) {
      return UNPARSED
    }
  }
  return null
}

// A path in a directory that does not exist yet is judged at its nearest existing ancestor.
// A path outside any git repository cannot be a primary checkout and is allowed (false);
// null means git could not tell.
function primaryOf(dir, git) {
  let d = dir
  const first = git.isPrimaryCheckout(d)
  if (first !== null) return first
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d)
  const inside = typeof git.isInsideRepo === 'function' ? git.isInsideRepo(d) : true
  if (inside === false) return false
  if (inside === null) return null
  return git.isPrimaryCheckout(d)
}

export function inspectWorktreeEdit(event, config, git) {
  const { directory } = event
  if (!directory || config.value.safety?.requireLinkedWorktree !== true || !editTools.includes(event.tool)) return null
  const input = event.input ?? {}
  const base = event.cwd || directory
  const named = [
    ...(Array.isArray(input.paths) ? input.paths : []),
    input.path,
    input.filePath,
    ...patchPaths(input.patchText ?? input.patch),
  ].filter((p) => typeof p === 'string' && p)
  // Relative edit paths resolve against the cwd (or the project directory).
  const targets = named.length ? [...new Set(named.map((p) => dirname(resolve(base, p))))] : event.cwd ? [event.cwd] : []
  if (!targets.length) return 'File edits need a resolvable working directory; they must run in a linked worktree.'
  for (const target of targets) {
    const primary = primaryOf(target, git)
    if (primary === null) return EDIT_UNRESOLVED
    if (primary) return EDIT_PRIMARY
  }
  return null
}
