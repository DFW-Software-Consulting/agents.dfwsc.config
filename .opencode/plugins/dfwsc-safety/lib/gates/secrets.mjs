import { readFileSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import { changeSet, run as gitRun } from '../git-state.mjs'
import { parseShell } from '../shell.mjs'

// Opt-in: the core only calls this gate when config.safety.secrets.enabled === true.
const namePatterns = [
  [/^\.env$/i, 'environment file'],
  [/^\.env\.(?!example$|sample$)/i, 'environment file'],
  [/\.pem$/i, 'PEM file'],
  [/\.key$/i, 'key file'],
  [/^id_rsa(?!.*\.pub$)/i, 'SSH private key'],
  [/^credentials.*\.json$/i, 'credentials file'],
  [/\.(p12|pfx)$/i, 'certificate bundle'],
]

const contentPatterns = [
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key header'],
  [/\b[sr]k_live_[0-9A-Za-z]{10,}/, 'a live payment key'],
  [/\bxox[bap]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
]

// GitHub tokens are judged one by one so a fixture whose body is a run of consecutive characters
// (abc...xyz0123456789) can be told apart from a real, random one.
const githubToken = /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g
function sequentialBody(token) {
  const body = token.replace(/^(?:ghp_|github_pat_)/, '').replaceAll('_', '')
  let steps = 0
  for (let i = 1; i < body.length; i += 1) if (body.charCodeAt(i) === body.charCodeAt(i - 1) + 1) steps += 1
  // A random token has about one consecutive pair in sixty; a counting fixture has nearly all of them.
  return body.length > 1 && steps / (body.length - 1) >= 0.75
}
const hasGithubToken = (text) => [...text.matchAll(githubToken)].some((m) => !sequentialBody(m[0]))

// Generic key/secret/token/password assignment. The quoted value is judged on its own: a value
// that is wholly a placeholder, a reference or a command substitution is skipped (never a substring
// match); anything else is a hit.
const genericCredential = /(?:api[_-]?key|secret|token|password)\s*[:=]\s*(['"])/gi
const placeholderValue = /^(?:x+|\*+|example|dummy|changeme|placeholder|redacted|fake|test|secret|password)$/i
// A variable reference that is wholly a name: upper-case or lower-case, never mixed (`$Xhunter2` is not
// "$X followed by a secret" and is not accepted), and each `_` part is a word, so `$XDEADBEEF1234` is not either.
const variableName = (name) => (/^[A-Z_][A-Z0-9_]*$/.test(name) || /^[a-z_][a-z0-9_]*$/.test(name))
  && name.split('_').every((part) => /^[A-Za-z]*\d{0,2}$/.test(part))
// Words that make a value an unmistakable placeholder: `your_token_here`, `replace-with-your-secret`, `some-default`.
const placeholderWords = new Set(['your', 'my', 'the', 'a', 'an', 'some', 'insert', 'replace', 'put', 'add', 'enter', 'set', 'with', 'real', 'actual', 'value', 'here', 'goes', 'token', 'key', 'secret', 'password', 'pass', 'api', 'access', 'auth', 'id', 'name', 'user', 'username', 'url', 'host', 'default', 'example', 'dummy', 'fake', 'sample', 'placeholder', 'changeme', 'redacted', 'todo', 'tbd', 'none', 'null', 'test', 'foo', 'bar', 'xxx', 'github', 'private', 'client', 'app', 'bearer', 'string'])
const placeholderMarkers = new Set(['your', 'my', 'here', 'goes', 'insert', 'replace', 'enter', 'placeholder', 'example', 'dummy', 'fake', 'sample', 'changeme', 'redacted', 'todo', 'tbd', 'default', 'xxx'])
function placeholderPhrase(value) {
  const words = value.toLowerCase().split(/[-_ ]+/).filter(Boolean)
  return words.length > 0 && words.every((w) => placeholderWords.has(w)) && words.some((w) => placeholderMarkers.has(w))
}
// Case-sensitive: an upper-case env var reference, or a lower-case hint such as <your-token-here>
// (it must contain a space, "-" or "_" so a bare <realvalue1234> is not a placeholder).
const bracketHint = /^<(?=[a-z0-9 _-]*[ _-])[a-z0-9 _-]+>$/
const envReference = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/
const bracedReference = /^\$\{([A-Z_][A-Z0-9_]*)(?::?-([^}]*))?\}$/
// Substitutions are exempt only when they are exactly `gh auth token`. Any other lookup takes an argument
// (a name, a path, a reference) in which a literal secret could ride, in a form the base gate denied.
function plainLookup(inner) {
  return inner === 'gh auth token'
}

/** Is the whole value a reference, lookup or placeholder rather than a literal credential? */
function benignValue(value) {
  if (placeholderValue.test(value) || bracketHint.test(value) || envReference.test(value) || placeholderPhrase(value)) return true
  const bare = value.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/)
  if (bare) return variableName(bare[1])
  const braced = value.match(bracedReference)
  if (braced) return braced[2] === undefined || braced[2] === '' || benignValue(braced[2])
  const sub = value.match(/^\$\(([\s\S]*)\)$/) ?? value.match(/^`([^`]*)`$/)
  return Boolean(sub) && plainLookup(sub[1])
}

/** The quoted values assigned to key/secret/token/password names in `text`. */
function credentialValues(text) {
  const values = []
  for (const match of text.matchAll(genericCredential)) {
    const start = match.index + match[0].length
    let end = start
    if (text.startsWith('$(', start) || text[start] === '`') {
      // A whole command substitution may contain quotes of its own: find its end first.
      const close = text[start] === '`' ? text.indexOf('`', start + 1) : closingParen(text, start + 2)
      const stop = close < 0 ? -1 : close + 1
      if (stop > 0 && text[stop] === match[1]) { values.push(text.slice(start, stop)); continue }
    }
    while (end < text.length && text[end] !== '"' && text[end] !== "'") end += 1
    values.push(text.slice(start, end))
  }
  return values
}
function closingParen(text, from) {
  let depth = 1
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1
    else if (text[i] === ')') { depth -= 1; if (depth === 0) return i }
  }
  return -1
}

const conflictLine = /^(?:<{7}|>{7})(?: |$)/
const prose = /\.(?:md|markdown|txt|rst|adoc)$/i

function secretName(path) {
  const base = basename(path)
  return namePatterns.find(([pattern]) => pattern.test(base))?.[1] ?? null
}

function secretText(text) {
  const known = contentPatterns.find(([pattern]) => pattern.test(text))?.[1]
  if (known) return known
  if (hasGithubToken(text)) return 'a GitHub token'
  for (const value of credentialValues(text)) {
    if (value.length >= 12 && !benignValue(value)) return 'a hard-coded credential'
  }
  return null
}

/** Message text from -m/--message/-F/--file arguments of a `git commit`. */
function messageText(args, dir) {
  const parts = []
  const file = (name) => {
    try { parts.push(readFileSync(resolve(dir, name), 'utf8')) } catch { /* missing file: nothing to scan */ }
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') break
    if (a === '-m' || a === '--message') parts.push(args[++i] ?? '')
    else if (a.startsWith('--message=')) parts.push(a.slice(10))
    else if (a === '-F' || a === '--file') file(args[++i] ?? '')
    else if (a.startsWith('--file=')) file(a.slice(7))
    else if (/^-[A-Za-z]*m./.test(a) && !a.startsWith('--')) parts.push(a.slice(a.indexOf('m') + 1))
  }
  return parts.join('\n')
}

const optionsWithValue = new Set(['-m', '--message', '-F', '--file', '-C', '-c', '--author', '--date', '--cleanup', '-t', '--template'])

/** Does this `git commit` take non-staged content (-a, explicit paths)? */
function commitStages(args) {
  let afterDashes = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (afterDashes) return true
    if (a === '--') { afterDashes = true; continue }
    if (a === '--all' || a === '--include') return true
    if (a.startsWith('--')) { if (!a.includes('=') && optionsWithValue.has(a)) i++; continue }
    if (a.startsWith('-') && a.length > 1) {
      if (/^-[A-Za-z]*a/.test(a)) return true
      if (optionsWithValue.has(a)) i++
      continue
    }
    return true // positional argument: a path
  }
  return false
}

const root = (dir) => gitRun(dir, ['rev-parse', '--show-toplevel']).out.trim() || dir
const forceAdd = (args) => args.some((a) => a === '--force' || /^-[A-Za-z]*f/.test(a) && !a.startsWith('--'))

/**
 * `git add -f` stages ignored files too, which the untracked scan (--exclude-standard) skips.
 * Returns the ignored files such an add in `dir` would take (limited to its explicit paths, if any).
 */
function forcedIgnored(add, dir) {
  const root = gitRun(dir, ['rev-parse', '--show-toplevel']).out.trim() || dir
  const listed = gitRun(dir, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--full-name'])
  if (!listed.ok) return { names: [], error: 'git ls-files --ignored failed' }
  const paths = (() => {
    const out = []
    let dashes = false
    for (const a of add.git.args) {
      if (dashes) out.push(a)
      else if (a === '--') dashes = true
      else if (!a.startsWith('-')) out.push(a)
    }
    return out.filter((p) => p !== '.' && p !== ':/')
  })().map((p) => relative(root, resolve(add.dir ?? dir, p)))
  const names = listed.out.split('\0').filter(Boolean)
    .filter((n) => paths.length === 0 || paths.some((p) => p === '' || n === p || n.startsWith(`${p}/`)))
  return { names, error: null }
}

export function inspectSecrets(event, _config, _git) {
  const base = event.cwd || event.directory
  if (!base) return null
  const { segments } = parseShell(event.input?.command, { cwd: base })
  const commits = segments.filter((seg) => seg.git?.sub === 'commit')
  if (!commits.length) return null
  // git add stages tracked changes; without -u/--update it also stages untracked files.
  const adds = segments.filter((seg) => seg.git?.sub === 'add')
  const addsUntracked = adds.some((seg) => !seg.git.args.some((a) => a === '-u' || a === '--update'))

  for (const commit of commits) {
    if (commit.dir == null) return 'The commit directory could not be determined (dynamic cd/-C target or GIT_DIR); the staged changes cannot be scanned for secrets.'
    const message = secretText(messageText(commit.git.args, commit.dir))
    if (message) return `The commit message contains ${message}. Remove it before committing.`

    // commit -a and commit <paths> take tracked changes only; they never add untracked files.
    const { names, lines, error } = changeSet(commit.dir, { tracked: adds.length > 0 || commitStages(commit.git.args), untracked: addsUntracked })
    if (error) return `The staged changes could not be scanned for secrets (${error}); the commit is refused until the scan can run.`
    const forced = adds.filter((seg) => forceAdd(seg.git.args))
    for (const add of forced) {
      const ignored = forcedIgnored(add, add.dir ?? commit.dir)
      if (ignored.error) return `The forced add could not be scanned for secrets (${ignored.error}); the commit is refused until the scan can run.`
      for (const name of ignored.names) {
        const kind = secretName(name)
        if (kind) return `Commit would include ${kind} "${name}" (forced add of an ignored file). Do not force-add it.`
        try {
          const text = readFileSync(resolve(root(commit.dir), name), 'utf8')
          for (const line of text.split('\n')) {
            const hit = secretText(line)
            if (hit) return `Commit would add ${hit} in "${name}" (forced add of an ignored file).`
          }
        } catch { /* unreadable: skip */ }
      }
    }
    for (const name of names) {
      const kind = secretName(name)
      if (kind) return `Commit would include ${kind} "${name}". Unstage it and add it to .gitignore.`
    }
    for (const { file, line } of lines) {
      const kind = secretText(line)
      if (kind) return `Commit would add ${kind} in "${file}". Remove it and use an environment variable or secret manager.`
      if (!prose.test(file) && conflictLine.test(line)) return `Commit would include an unresolved merge conflict marker in "${file}".`
    }
  }
  return null
}
