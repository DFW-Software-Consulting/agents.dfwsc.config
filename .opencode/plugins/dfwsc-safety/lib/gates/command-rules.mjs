import { basename } from 'node:path'
import { isHarmlessCommand } from '../harmless-command.mjs'
import { commandLines } from '../text.mjs'
import { ghPrArgs, ghPrPattern, parseShell } from '../shell.mjs'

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

// Pull request merges are a person's job. Only parsed commands are judged (the rule has no line patterns), so a
// quoted mention never matches.
const mergeLead = 'A person must merge. Give the user this command to run in their own terminal: '
const repoName = /^(?:[\w.-]+\/){1,2}[\w.-]+$/
const mergeDenial = (number, repo) => ({
  message: `${mergeLead}gh pr merge ${/^\d+$/.test(number) ? number : '<number>'} --repo ${repoName.test(repo) ? repo : '<owner>/<repo>'}`,
})
const pullMergePath = /^(?:repos|repositories)\/((?:[^/]+\/){1,2})pulls\/([^/]+)\/merge$/i
// The branch merge API can put a pull request's commits on the default branch.
const branchMergePath = /^(?:repos\/(?:[^/]+\/[^/]+|\$\w+)|repositories\/[^/]+)\/merges$/i
const mergeMutation = /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\s*\(/
const graphqlLiterals = /\x22\x22\x22[\s\S]*?\x22\x22\x22|"(?:\\.|[^"\\\n])*"|#[^\n]*/g
const prMergeText = ghPrPattern('merge')
const apiMergeText = new RegExp(String.raw`\b(?:gh\s+api|curl|wget)\b[\s\S]*(?:\bpulls\/[^/\s]+\/merge\b|${mergeMutation.source})`)
const mergeText = (text) => prMergeText.test(text) || apiMergeText.test(text)
const githubUrl = /^(?:https?:\/\/)?(?:(?:[^/@]*@)?api\.github\.com(?::\d+)?\/|[^/]+\/api\/(?:v3\/|graphql\b))/i
const isRead = (method) => method === 'GET' || method === 'HEAD'

const mutates = (query) => mergeMutation.test(query.replace(graphqlLiterals, ' '))
// A request body: judge its `query` field; one that is not JSON is judged as it stands.
function bodyMutates(body) {
  try {
    const query = JSON.parse(body)?.query
    return typeof query === 'string' && mutates(query)
  } catch {
    return mergeMutation.test(body)
  }
}

// Substitutions become `$x`: one path segment that repoName and the number check reject, so a denial message
// only ever holds literal values.
const apiPath = (url) => url
  .replace(/\$\([^)]*\)|\$\{[^}]*\}|`[^`]*`/g, () => '$x')
  .replace(/^(?:https?:\/\/[^/]*|(?:[^/]*@)?api\.github\.com[^/]*)/i, '')
  .replace(/[?#].*$/, '')
  .replace(/\/{2,}/g, '/')
  .replace(/^\/|\/$/g, '')
  .replace(/^api\/(?:v3\/)?/, '')

// `[name, value]` options and positionals. `values` names the options that take one, so a value is never read
// as an option (`--body --help` is not a help request).
function scanOptions(args, values) {
  const opts = []
  const rest = []
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a === '--') { rest.push(...args.slice(i + 1)); break }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) opts.push([a.slice(0, eq), a.slice(eq + 1)])
      else opts.push([a, values.has(a) ? args[++i] : undefined])
    } else if (a.length > 1 && a.startsWith('-')) {
      for (let c = 1; c < a.length; c += 1) {
        const name = `-${a[c]}`
        if (!values.has(name)) { opts.push([name]); continue }
        opts.push([name, c < a.length - 1 ? a.slice(c + 1).replace(/^=/, '') : args[++i]])
        break
      }
    } else rest.push(a)
  }
  const all = (...names) => opts.filter(([name]) => names.includes(name)).map(([, value]) => value ?? '')
  const has = (...names) => opts.some(([name]) => names.includes(name))
  return { rest, all, has }
}

const words = (text) => new Set(text.split(' '))
const ghMergeValues = words('-b --body -F --body-file -t --subject -A --author-email --match-head-commit -R --repo --hostname')
const ghApiValues = words('-X --method -f --raw-field -F --field --input -H --header -q --jq -t --template -p --preview --cache --hostname')
const curlValues = words('-X -d -H -o -u -A -e -b -c -F -T -w -m -x -D -E -K -r -y -Y -z -C -P -Q -t --request --data --data-raw --data-binary --data-urlencode --data-ascii --json --form --form-string --upload-file --header --output --user --user-agent --referer --cookie --cookie-jar --write-out --max-time --connect-timeout --retry --retry-delay --retry-max-time --proxy --dump-header --cert --key --cacert --config --url --oauth2-bearer --resolve')
const curlData = ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json']
const wgetValues = words('--method --post-data --post-file --body-data --body-file --header -O --output-document -o --output-file -P --directory-prefix -U --user-agent --user --password -t --tries -T --timeout')

function ghMerge(seg, argv) {
  if (ghPrArgs(argv, 'merge')) {
    const { rest, all, has } = scanOptions(argv.slice(1), ghMergeValues)
    if (has('--help', '-h') || all('--disable-auto').some((v) => v === '' || v === 'true')) return false
    const selector = rest[2] ?? ''
    const url = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?=$|[/?#])/.exec(selector)
    return mergeDenial(url?.[2] ?? selector, url?.[1] ?? all('-R', '--repo').at(-1) ?? '')
  }
  const { rest, all, has } = scanOptions(argv.slice(1), ghApiValues)
  if (rest[0] !== 'api') return false
  const path = apiPath(rest[1] ?? '')
  if (path === 'graphql') {
    const queries = all('-f', '-F', '--field', '--raw-field').filter((v) => v.startsWith('query=')).map((v) => v.slice(6))
    return queries.some((q) => mutates(q === '@-' ? seg.stdinText ?? '' : q))
      || (all('--input').includes('-') && bodyMutates(seg.stdinText ?? ''))
  }
  const fields = has('-f', '-F', '--field', '--raw-field', '--input')
  const method = all('-X', '--method').at(-1)?.toUpperCase() ?? (fields ? 'POST' : 'GET')
  if (isRead(method)) return false
  const pull = pullMergePath.exec(path)
  if (pull) return mergeDenial(pull[2], pull[1].slice(0, -1))
  return branchMergePath.test(path)
}

// curl and wget, GitHub API URLs only.
function httpMerge(seg, urls, method, bodies) {
  if (isRead(method)) return false
  for (const url of urls.filter((candidate) => githubUrl.test(candidate))) {
    const path = apiPath(url)
    if (path === 'graphql') return bodies.some((b) => bodyMutates(b === '@-' ? seg.stdinText ?? '' : b))
    const pull = pullMergePath.exec(path)
    if (pull) return mergeDenial(pull[2], pull[1].slice(0, -1))
    if (branchMergePath.test(path)) return true
  }
  return false
}

function curlMerge(seg, argv) {
  const { rest, all, has } = scanOptions(argv.slice(1), curlValues)
  const implied = has('-I', '--head') ? 'HEAD'
    : has('-G', '--get') ? 'GET'
      : has('-T', '--upload-file') ? 'PUT'
        : has(...curlData, '-F', '--form', '--form-string') ? 'POST' : 'GET'
  const method = all('-X', '--request').at(-1)?.toUpperCase() ?? implied
  return httpMerge(seg, [...rest, ...all('--url')], method, all(...curlData))
}

function wgetMerge(seg, argv) {
  const { rest, all, has } = scanOptions(argv.slice(1), wgetValues)
  const method = all('--method').at(-1)?.toUpperCase() ?? (has('--post-data', '--post-file') ? 'POST' : 'GET')
  return httpMerge(seg, rest, method, all('--post-data', '--body-data'))
}

const mergeClients = new Map([['gh', ghMerge], ['curl', curlMerge], ['wget', wgetMerge]])
// Programs that run their arguments as a command the parser does not model.
const argRunners = words('xargs ssh stdbuf find setsid ionice flock watch parallel')
// These also take the whole command as one quoted word.
const oneWordRunners = words('ssh watch parallel flock')

function prMerge(seg) {
  if (seg.git) return false
  // Unknown script (dynamic `bash -c`/`eval`, pipe into a shell): judge the text.
  if (seg.opaque) return mergeText(seg.text)
  const client = mergeClients.get(seg.prog)
  if (client) return client(seg, seg.argv)
  if (!seg.unresolved && !argRunners.has(seg.prog)) return false
  // Wrapped: judge from the client's own word, so a quoted message that names the command is not a hit.
  const at = seg.argv.findIndex((a, i) => i > 0 && mergeClients.has(basename(a)))
  if (at > 0) return mergeClients.get(basename(seg.argv[at]))(seg, seg.argv.slice(at))
  return oneWordRunners.has(seg.prog) && seg.argv.slice(1).some((a) => /\s/.test(a) && mergeText(a))
}

const segmentChecks = {
  'pr-merge': prMerge,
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
    id: 'pr-merge',
    message: `${mergeLead}gh pr merge <number> --repo <owner>/<repo>`,
    patterns: [],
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
