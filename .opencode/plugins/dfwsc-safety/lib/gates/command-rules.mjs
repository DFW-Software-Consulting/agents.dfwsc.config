import { isHarmlessCommand } from '../harmless-command.mjs'
import { commandLines } from '../text.mjs'
import { ghPrPattern, parseShell } from '../shell.mjs'

// Segment-level checks run on the parsed command (wrappers, env prefixes, -C,
// multi-line text). The line regexes stay as a backstop: deny if either hits. They read the raw text, so they
// also match a command that only names a guarded one; isHarmlessCommand is the only thing that skips them, and
// only for a whole command line it fully recognises. The segment checks always run.
const bypassEnv = /^(?:HUSKY|SKIP)$/i
const commitRunners = new Set(['npm', 'npx', 'yarn', 'pnpm', 'bun', 'make', 'lefthook', 'pre-commit', 'cz', 'git-cz'])
const valueOpts = new Set(['-m', '-F', '-C', '-c', '-t', '--message', '--file', '--author', '--date'])
const forceLong = /^--force(?:-with-lease|-if-includes)?(?:=.*)?$/
const credit = String.raw`(?:co-?authored-by:[^\n]*(?:claude|anthropic)|generated\s+(?:with|by|using)[^\n]*(?:claude|anthropic)|claude[\s-]*code)`
const commitCredit = new RegExp(String.raw`\bgit\b[\s\S]*\bcommit\b[\s\S]*${credit}`, 'i')
const ghPrText = ghPrPattern('create|edit|comment|review')
const prCredit = new RegExp(String.raw`${ghPrText.source}[\s\S]*${credit}`, 'i')
const attribution = { test: (text) => commitCredit.test(text) || prCredit.test(text) }
// `--no-verify` and the abbreviations git accepts for it (fail closed: also the ambiguous --no-v / --no-ve / --no-ver).
const noVerify = /^--no-v(?:e(?:r(?:i(?:fy?)?)?)?)?$/
const pushValueOpts = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec'])
// Destination of a push refspec as a branch name: strips `+`, `<src>:` and `refs/heads/` / `heads/`.
const dst = (p) => p.replace(/^\+/, '').split(':').pop().replace(/^(?:refs\/)?heads\//, '')
// A remote given as a URL or path (not a configured remote name): has no remote-tracking HEAD to probe.
const isRemoteUrl = (remote) => typeof remote === 'string' && /^(?:[.~/\\]|[A-Za-z]:|.*:)/.test(remote)

// Options of a git sub-command, skipping the values of message-style options.
function flagsOf(args, extra = new Set()) {
  const flags = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--') break
    if (valueOpts.has(args[i]) || extra.has(args[i])) { i += 1; continue }
    if (args[i].startsWith('-')) flags.push(args[i])
  }
  return flags
}
const positionals = (args, extra = new Set()) => {
  const out = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--') { out.push(...args.slice(i + 1)); break }
    if (valueOpts.has(args[i]) || extra.has(args[i])) { i += 1; continue }
    if (!args[i].startsWith('-')) out.push(args[i])
  }
  return out
}

// `--no-verify` (or an abbreviation), or for commit `-n` inside a short-flag
// cluster that comes before any value-taking flag (-m/-F/-C/-c/-t): in
// `-mnothing` the n belongs to the value. For push, -n is --dry-run.
const clusterValueFlags = new Set(['m', 'F', 'C', 'c', 't'])
function skipsHooks(args, sub) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a === '--') break
    if (noVerify.test(a)) return true
    if (a.startsWith('--')) { if (!a.includes('=') && valueOpts.has(a)) i += 1; continue }
    if (!a.startsWith('-') || a === '-' || sub !== 'commit') continue
    for (let c = 1; c < a.length; c += 1) {
      if (a[c] === 'n') return true
      if (clusterValueFlags.has(a[c])) { if (c === a.length - 1) i += 1; break }
    }
  }
  return false
}
// The OpenCode automation HTTP route schedules shell commands this guard never sees. Only a parsed
// segment whose executable is an HTTP client (or `opencode api`) with the path as an argument is denied;
// grep/cat/git or `opencode api` to another path are not.
const httpClients = new Set(['curl', 'wget', 'http', 'https', 'httpie', 'xh'])
const automationRoute = /experimental\/automation/i
const gitConfigEnv = /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+)$/i

// The rule's own regexes on a parsed `git <sub> <args>`, so quoting cannot hide it (`zsh -c "git clean -fd"`).
const sameRule = (id, ...subs) => (seg) => subs.includes(seg.git?.sub)
  && rules.find((rule) => rule.id === id).patterns.some((pattern) => pattern.test(['git', seg.git.sub, ...seg.git.args].join(' ')))

const segmentChecks = {
  'hook-bypass': (seg) => {
    if (Object.keys(seg.env).some((k) => bypassEnv.test(k)) && (seg.git || commitRunners.has(seg.prog))) return true
    if (!seg.git) return false
    if (seg.git.configs.some((c) => /^core\.hooksPath\s*=/i.test(c))) return true
    if (Object.keys(seg.env).some((k) => gitConfigEnv.test(k))) return true
    if (seg.git.sub === 'config') {
      const pos = positionals(seg.git.args)
      if (pos.length >= 2 && /^core\.hookspath$/i.test(pos[0])) return true
    }
    if (!['commit', 'push', 'merge', 'rebase', 'am'].includes(seg.git.sub)) return false
    return skipsHooks(seg.git.args, seg.git.sub)
  },
  'force-push': (seg) => {
    if (seg.git?.sub !== 'push') return false
    return flagsOf(seg.git.args).some((f) => forceLong.test(f) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f))
      || positionals(seg.git.args).some((p) => p.startsWith('+'))
  },
  'default-branch-push': (seg, ctx) => {
    if (seg.git?.sub !== 'push') return false
    if (seg.git.targetUnresolved) {
      return { message: 'The push target could not be determined (dynamic argument); push a literal feature branch, not the default branch.' }
    }
    const configured = ctx.protectedBranches
    if (configured !== undefined && !(Array.isArray(configured) && configured.every((b) => typeof b === 'string' && b !== ''))) {
      return { message: 'safety.protectedBranches in .dfwsc/config.json must be an array of non-empty branch names; pushes are blocked until it is fixed.' }
    }
    const args = seg.git.args
    // --all and --mirror update every branch, the default branch included.
    if (flagsOf(args, pushValueOpts).some((f) => f === '--all' || f === '--mirror')) {
      return { message: 'git push --all and --mirror update the default branch; push a literal feature branch: git push origin <branch>.' }
    }
    const [remoteArg, ...refspecs] = positionals(args, pushValueOpts)
    const protectedSet = new Set(['main', 'master', ...(configured ?? [])])
    const git = ctx.git
    const probing = typeof git?.defaultBranch === 'function'
    const unknown = { message: 'The branch this push would update could not be determined; push a literal feature branch: git push origin <branch>.' }
    const noDir = { message: 'The directory this push runs in could not be resolved (dynamic cd/-C target or GIT_DIR), so the remote default branch cannot be checked; use a literal path: cd <path> && git push origin <branch>.' }
    const probeFailed = (error) => ({ message: `The remote's default branch could not be probed (${error?.message ?? error}); fix git or list the branch in safety.protectedBranches, then retry.` })
    const nonLiteral = /[*?[\]^~\\\s]/
    const dsts = refspecs.map(dst)
    // Destinations that are not a literal branch/ref name (globs etc.) can match the default branch.
    if (dsts.some((d) => nonLiteral.test(d))) {
      return { message: 'This push refspec has a wildcard or non-literal destination and could update the default branch; push a literal feature branch: git push origin <branch>.' }
    }
    if (dsts.some((d) => protectedSet.has(d))) return true
    // No refspec (or HEAD / @) pushes the current branch. Needs the injected git probe.
    const current = refspecs.length === 0 ? !args.some((a) => ['--tags', '--delete', '-d'].includes(a)) : refspecs.some((p) => p === 'HEAD' || p === '@')
    const needsBranch = current && typeof git?.currentBranch === 'function'
    const needsProbe = probing && !isRemoteUrl(remoteArg) && (current || dsts.length > 0)
    // --work-tree/--git-dir (before the sub-command) redirect git away from the directory it runs in, so a
    // probe there would not see the repo git pushes from.
    const redirected = seg.argv.slice(0, Math.max(0, seg.argv.indexOf('push'))).some((a) => /^--(?:work-tree|git-dir)(?:=|$)/.test(a))
    if ((needsBranch || needsProbe) && (seg.dir == null || redirected)) return noDir
    let branch = null
    if (needsBranch) {
      branch = git.currentBranch(seg.dir)
      if (branch == null) return unknown
    }
    if (needsProbe) {
      try {
        const remote = remoteArg ?? (typeof git.pushRemote === 'function' ? git.pushRemote(seg.dir, branch) : 'origin')
        let head = git.defaultBranch(seg.dir, remote)
        if (head == null && remote !== 'origin') head = git.defaultBranch(seg.dir, 'origin')
        if (head) protectedSet.add(head)
      } catch (error) {
        return probeFailed(error)
      }
    }
    if (dsts.some((d) => protectedSet.has(d))) return true
    return branch != null && protectedSet.has(branch)
  },
  'branch-delete': (seg) => {
    if (seg.git?.sub !== 'branch') return false
    const flags = flagsOf(seg.git.args)
    const shorts = flags.filter((f) => !f.startsWith('--')).map((f) => f.slice(1)).join('')
    const del = flags.includes('--delete') || /[dD]/.test(shorts)
    const force = flags.includes('--force') || /f/.test(shorts) || /D/.test(shorts)
    return del && force
  },
  'hard-reset': sameRule('hard-reset', 'reset'),
  'git-clean': sameRule('git-clean', 'clean'),
  'forced-checkout': sameRule('forced-checkout', 'checkout', 'switch'),
  'forced-worktree-removal': sameRule('forced-worktree-removal', 'worktree'),
  'automation-route': (seg) => {
    const client = httpClients.has(seg.prog) || (seg.prog === 'opencode' && seg.argv[1] === 'api')
    return client && seg.argv.slice(1).some((arg) => automationRoute.test(arg))
  },
  'agent-attribution': (seg) => {
    const text = seg.raw ?? ''
    return /\b(?:commit|pr)\b/.test(text) && attribution.test(text)
  },
}

const rules = [
  {
    id: 'hook-bypass',
    message: 'Do not bypass repository hooks.',
    patterns: [
      /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*(?:^|\s)-n(?:\s|$)/i,
      /\bgit\b[\s\S]*\b(?:commit|push|merge|rebase|am)\b[\s\S]*--no-v(?:e(?:r(?:i(?:fy?)?)?)?)?(?![\w-])/i,
      /\bgit\b[\s\S]*\bcore\.hooksPath\s*=/i,
    ],
  },
  {
    id: 'force-push',
    message: 'Force pushes are disabled by the DFWSC safety guard.',
    patterns: [
      /\bgit\b[\s\S]*\bpush\b[\s\S]*(?:--force(?:-with-lease|-if-includes)?\b|(?:^|\s)-f(?:\s|$))/i,
      /\bgit\b[\s\S]*\bpush\b[\s\S]*(?:^|\s)\+[^\s;&|]+/i,
    ],
  },
  {
    id: 'default-branch-push',
    message: 'Push a feature branch and merge through a reviewed pull request; do not push directly to the default branch (main, master, the remote\'s default, or safety.protectedBranches).',
    patterns: [
      /\bgit\b[\s\S]*\bpush\b[\s\S]*(?:^|\s)(?:main|master)(?:\s|$)/i,
      /\bgit\b[\s\S]*\bpush\b[\s\S]*HEAD:(?:refs\/heads\/)?(?:main|master)(?:\s|$)/i,
    ],
  },
  {
    id: 'hard-reset',
    message: 'Hard resets can discard work.',
    patterns: [/\bgit\b[\s\S]*\breset\b[\s\S]*--hard\b/i],
  },
  {
    id: 'git-clean',
    message: 'git clean can permanently delete untracked work.',
    patterns: [/\bgit\b[\s\S]*\bclean\b[\s\S]*(?:^|\s)(?:-[a-z]*f[a-z]*|--force)(?:\s|$)/i],
  },
  {
    id: 'forced-checkout',
    message: 'Forced checkout or switch can discard work.',
    patterns: [
      /\bgit\b[\s\S]*\b(?:checkout|switch)\b[\s\S]*(?:--force\b|--discard-changes\b|(?:^|\s)-f(?:\s|$))/i,
    ],
  },
  {
    id: 'forced-worktree-removal',
    message: 'Forced worktree removal can discard work.',
    patterns: [/\bgit\b[\s\S]*\bworktree\s+remove\b[\s\S]*(?:--force\b|(?:^|\s)-[a-z]*f[a-z]*(?:\s|$))/i],
  },
  {
    id: 'branch-delete',
    message: 'Forced branch deletion is disabled.',
    patterns: [
      /\bgit\b[\s\S]*\bbranch\b[\s\S]*(?:^|\s)-[a-zA-Z]*D[a-zA-Z]*(?:\s|$)/,
      /\bgit\b[\s\S]*\bbranch\b[\s\S]*--delete\b[\s\S]*--force\b/,
      /\bgit\b[\s\S]*\bbranch\b[\s\S]*--force\b[\s\S]*--delete\b/,
    ],
  },
  {
    id: 'automation-route',
    message: 'Calling the OpenCode automation API is disabled by the DFWSC safety guard.',
    patterns: [],
  },
  {
    id: 'agent-attribution',
    readsMessages: true, // message text is what it looks for
    message: 'Commit and pull-request text must not credit a coding agent.',
    patterns: [
      /\bgit\b[\s\S]*\bcommit\b[\s\S]*(?:co-?authored-by:[^\n]*(?:claude|anthropic)|generated\s+(?:with|by|using)[^\n]*(?:claude|anthropic)|claude[\s-]*code)/i,
      prCredit,
    ],
  },
]

/**
 * Static command rules. `ctx` is optional: { cwd, git, protectedBranches } with git.currentBranch(dir)
 * enabling the no-refspec push check and git.defaultBranch(dir, remote) the remote-default check;
 * without a probe those are skipped. `protectedBranches` (safety config) only adds to main/master.
 */
export function inspectCommand(command, ctx = {}) {
  if (typeof command !== 'string' || command.trim() === '') return null
  const lines = commandLines(command)
  const harmless = isHarmlessCommand(command)
  const { segments } = parseShell(command, { cwd: ctx?.cwd ?? null })
  for (const rule of rules) {
    if ((rule.readsMessages || !harmless) && lines.some((line) => rule.patterns.some((pattern) => pattern.test(line)))) {
      return { id: rule.id, message: rule.message }
    }
    const check = segmentChecks[rule.id]
    if (!check) continue
    for (const seg of segments) {
      const hit = check(seg, ctx ?? {})
      if (hit) return { id: rule.id, message: hit.message ?? rule.message }
    }
  }
  return null
}
