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

// Credential detection is deliberately assignment-context based.  A credential-looking word in prose
// (for example "Token: refresh handled") is not enough; the right hand side must be a literal.
// A bare `key` / `foreign_key` / `primary_key` is a lookup or schema name, not a credential.
const credentialName = /(?:api[_-]?key|secret|token|password|(?:secret|private|access|service[_-]?role|signing|encryption|master)[_-]?key)$/i
const canonicalCredentialName = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_')
const placeholderValue = /^(?:x+|\*+|example|dummy|changeme|placeholder|redacted|fake|test|secret|password)$/i
// A variable reference that is wholly a name: upper-case or lower-case, never mixed (`$Xhunter2` is not
// "$X followed by a secret" and is not accepted).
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
// `${VAR:-d}` / `${VAR:=d}` carry a default (judged); `${VAR:?msg}` / `${VAR?msg}` carry an error message, no value.
// `${NAME}`, `${NAME:-default}`, `${NAME:=default}`, Spring/Compose `${NAME:default}` (also an empty default), `${NAME:?error}`.
// Braces are counted, so a default may itself hold a reference: `${A:-${B}}`.
const bracedHead = /^([A-Z_][A-Z0-9_]*)(?::?[-=]([\s\S]*)|:?\?[\s\S]*|:([\s\S]*))?$/
// Maven resource-filtering token: a dotted lower-case property name, `@db.password@` (never a bare `@word@`).
const filterToken = /^@[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+@$/

/** Index of the `}` closing the `${` at `from` (braces counted), or -1. */
function closingBrace(text, from) {
  let depth = 0
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1
    else if (text[i] === '}') { depth -= 1; if (depth === 0) return i }
  }
  return -1
}

// Nested defaults (`${A:-${B:-...}}`) are judged recursively; deeper than this is not a reference.
const maxDepth = 16

/** Is the text between `${` and `}` a name with no default, or with an empty or benign one? */
function benignReference(inner, depth) {
  const head = inner.match(bracedHead)
  if (!head) return false
  const fallback = head[2] ?? head[3]
  return fallback === undefined || fallback === '' || benignValue(fallback, depth + 1)
}

/** Is `value` one or more whole `${NAME...}` references whose defaults are empty or benign? */
function referenceSequence(value, depth) {
  let pos = 0
  while (pos < value.length) {
    if (!value.startsWith('${', pos) || value.startsWith('${{', pos)) return false
    const close = closingBrace(value, pos + 1)
    if (close < 0 || !benignReference(value.slice(pos + 2, close), depth)) return false
    pos = close + 1
  }
  return pos > 0
}
// Substitutions are exempt only when they are exactly `gh auth token`. Any other lookup takes an argument
// (a name, a path, a reference) in which a literal secret could ride, in a form the base gate denied.
function plainLookup(inner) {
  return inner === 'gh auth token'
}

/** Is the whole value a reference, lookup or placeholder rather than a literal credential? */
function benignValue(value, depth = 0) {
  if (depth > maxDepth) return false
  if (placeholderValue.test(value) || bracketHint.test(value) || envReference.test(value) || placeholderPhrase(value)) return true
  const bare = value.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/)
  if (bare) return variableName(bare[1])
  // GitHub Actions / Jinja / Handlebars expression: a reference or path, not a quoted literal of its own
  const expression = value.match(/^\$?\{\{([^{}]*)\}\}$/)
  if (expression) return benignExpression(expression[1], depth)
  if (filterToken.test(value)) return true
  if (value.startsWith('${') && referenceSequence(value, depth)) return true
  const sub = value.match(/^\$\(([\s\S]*)\)$/) ?? value.match(/^`([^`]*)`$/)
  return Boolean(sub) && plainLookup(sub[1])
}

const quotedInExpression = /"([^"]*)"|'([^']*)'|`([^`]*)`/g
// A literal in a default position (`default "x"`, `|| 'x'`, `?? 'x'`) is a value the expression falls back to.
const defaultPosition = /(?:\bdefault\s+|\|\||\?\?)\s*$/
// Not credential-shaped: names with a separator (`myapp.fullname`, `GITHUB_TOKEN`, `database.password`),
// slash paths (`refs/heads/main`) and single plain words (`authorization`, `jwtSecret`), each with at most two digits per part.
const nameLike = /^[A-Za-z]+\d{0,2}(?:[._-][A-Za-z]+\d{0,2})+$/
const pathLike = /^[A-Za-z_.-]+\d{0,2}(?:\/[A-Za-z_.-]+\d{0,2})+$/
const plainWord = /^(?:[a-z]+|[A-Z][A-Z_]*)$/
/** Could this quoted string be a credential rather than a message, a name or a key? */
function credentialShaped(quoted) {
  return quoted.length >= 12 && !/\s/.test(quoted) && !nameLike.test(quoted) && !pathLike.test(quoted)
    && !plainWord.test(quoted) && !camelReference.test(quoted) && !pascalType.test(quoted)
}
/** Is the quoted string inside an expression a literal worth judging as a credential? */
function literalQuoted(quoted, before, depth) {
  if (quoted.length < 12 || benignValue(quoted, depth + 1)) return false
  return defaultPosition.test(before) || credentialShaped(quoted)
}
/** An expression body is benign unless it holds a credential-shaped or defaulted quoted literal. */
function benignExpression(inner, depth) {
  for (const m of inner.matchAll(quotedInExpression)) {
    if (literalQuoted(m[1] ?? m[2] ?? m[3], inner.slice(0, m.index), depth)) return false
  }
  return true
}

const filterPrefix = /@[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+@/y

/**
 * What is left of `text` once every recognised benign token is removed: balanced `${NAME...}` references
 * with empty or benign defaults, `${{ ... }}` expressions and `@dotted.name@` filter tokens.
 * Whatever cannot be recognised (an unbalanced `${`, a stray brace, a literal default) stays in the remainder.
 */
function literalRemainder(text, depth = 0) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const expression = text.startsWith('${{', i) ? 3 : text.startsWith('{{', i) ? 2 : 0
    if (expression) {
      const close = text.indexOf('}}', i + expression)
      if (close >= 0) {
        const inner = text.slice(i + expression, close)
        if (!/[{}]/.test(inner) && benignExpression(inner, depth)) { i = close + 2; continue }
      }
      if (expression === 3) { out += text.slice(i); break }
    }
    if (text.startsWith('${', i)) {
      const close = closingBrace(text, i + 1)
      if (close < 0) { out += text.slice(i); break }
      if (!benignReference(text.slice(i + 2, close), depth)) out += text.slice(i, close + 1)
      i = close + 1
      continue
    }
    if (text[i] === '@') {
      filterPrefix.lastIndex = i
      const m = filterPrefix.exec(text)
      if (m) { i += m[0].length; continue }
    }
    out += text[i]
    i += 1
  }
  return out
}

// A credential name followed by an assignment separator and an opening quote: `token = "..."`,
// `token := "..."`, `'password' => "..."`, `"api_key":"..."`, `Client(api_key="...")`, `String password = "...";`.
// Matched anywhere in the text (also inside commands and message bodies), as the base gate did.
// The separator is found first and the name read backwards from it, so a long run of name characters is
// never rescanned from every start position.
const quotedSeparator = /(?::=|=>|[:=])\s*["']/g
// Unquoted assignments are judged only where they are unmistakably assignments (never prose):
//  - a line (or `{`/`,`/`;`/`(` member) that starts `[export|ENV|const|- ] [obj.]name [:=] value`
//  - an `NAME=value` env word, `-e NAME=value` or `--flag=value` with no spaces around `=`
const leadingAssignment = /(?:^\s*(?:(?:export|set|ENV|ARG|readonly|local|declare\s+-x)\s+|(const|let|var)\s+|-\s+)?((?:[\w$]+\.)*)|([,{;(])\s*)(["']?)([\w$][\w$-]*)\4\s*(?::=|[:=])\s*(?!=)/g
const wordAssignment = /(?:^|[\s;(,"'])(?:--)?([A-Za-z_][\w-]*)=(?!=)/g
const bareStop = /[\s,;'"`()[\]#<>|&]/
const nameChar = /[\w$-]/
const commentLine = /^(?:#|\/\/|\/\*|\*|<!--)/
// Unquoted references in code: `process.env.X`, `config.database.password`, `hashedPassword`, never a random token.
const dottedReference = /^[A-Za-z_$][A-Za-z_$]*\d{0,2}(?:\??\.[A-Za-z_$][A-Za-z_$]*\d{0,2})+$/
const camelReference = /^[a-z_$][a-z]*\d{0,2}(?:[A-Z][a-z]+\d{0,2})+$/
const pascalType = /^[A-Z][a-z]+\d{0,2}(?:[A-Z][a-z]+\d{0,2})+$/
const identifierReference = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/
// A value is read through at most this many characters (a literal that long is a literal either way).
const maxValue = 512
// A line longer than this is scanned as its first and last halves; the work per line stays linear either way.
const maxLine = 1 << 20
// Stands in for a value that outlasts the window without a single judged literal: it is never benign.
const windowExhausted = 'value past the 512-character scan window'

/** The quoted literal after an opening quote (text starts at `start`) and the index of its closing quote. */
function quotedLiteral(line, start, quote) {
  if (line.startsWith('$(', start) || line[start] === '`') {
    // A whole command substitution may contain quotes of its own: find its end first.
    const close = line[start] === '`' ? line.indexOf('`', start + 1) : closingParen(line, start + 2)
    const stop = close < 0 ? -1 : close + 1
    if (stop > 0 && line[stop] === quote) return { text: line.slice(start, stop), end: stop }
  }
  let end = start
  while (end < line.length && line[end] !== quote) end += line[end] === '\\' && quote === '"' ? 2 : 1
  end = Math.min(end, line.length)
  return { text: line.slice(start, end), end }
}
function closingParen(text, from) {
  let depth = 1
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1
    else if (text[i] === ')') { depth -= 1; if (depth === 0) return i }
  }
  return -1
}

/** For every `{`, the index of its matching `}` (or -1), in one pass. */
function braceMatches(text) {
  const match = new Int32Array(text.length).fill(-1)
  const open = []
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '{') open.push(i)
    else if (text[i] === '}' && open.length) match[open.pop()] = i
  }
  return match
}

/** The quote (34 or 39) each position of `line` sits inside, or 0; backslash escapes the next character. */
function quoteStates(line) {
  const states = new Uint8Array(line.length + 1)
  let quote = 0
  for (let i = 0; i < line.length; i += 1) {
    states[i] = quote
    const c = line.charCodeAt(i)
    if (c === 92) { i += 1; if (i < line.length) states[i] = quote } else if (c === 34 || c === 39) {
      if (quote === 0) quote = c
      else if (quote === c) quote = 0
    }
  }
  states[line.length] = quote
  return states
}

/**
 * Read the value that starts at `from` the way a shell or dotenv file would: adjacent quoted and unquoted
 * segments concatenate (and so does a quoted segment after a quoted one separated by blanks).  Every segment
 * is split into recognised benign tokens and the rest.
 * Returns { literal, end, lone }: `literal` is everything that is not a recognised benign token
 * (empty only when the value is entirely benign), `lone` is true for a single unquoted segment.
 * `enclosing` is the quote the assignment itself sits inside; that quote ends the value.
 */
function scanValue(line, from, enclosing) {
  // Only a bounded window is read, so many assignments on one huge line cost O(window) each.
  const text = line.slice(from, from + maxValue)
  const matches = braceMatches(text)
  let pos = 0
  let literal = ''
  let segments = 0
  let quotedSeen = false
  let afterQuoted = false
  const take = (segment) => {
    segments += 1
    if (segment && !benignValue(segment)) literal += literalRemainder(segment)
  }
  for (;;) {
    const c = text.charCodeAt(pos)
    if (pos < text.length && (c === 34 || c === 39) && c !== enclosing) {
      const quoted = quotedLiteral(text, pos + 1, text[pos])
      take(quoted.text)
      quotedSeen = true
      afterQuoted = true
      pos = Math.min(quoted.end + 1, text.length)
      continue
    }
    if (afterQuoted && /\s/.test(text[pos] ?? '')) {
      let next = pos
      while (next < text.length && /\s/.test(text[next])) next += 1
      const n = text.charCodeAt(next)
      if (next < text.length && (n === 34 || n === 39) && n !== enclosing) { pos = next; continue }
    }
    // an unquoted segment
    const start = pos
    while (pos < text.length) {
      const ch = text[pos]
      if (ch === '{' && text[pos + 1] === '{') {
        const close = text.indexOf('}}', pos + 2)
        if (close >= 0) { pos = close + 2; continue }
      }
      if (ch === '$' && text[pos + 1] === '{') {
        if (text[pos + 2] === '{') {
          const close = text.indexOf('}}', pos + 3)
          if (close >= 0) { pos = close + 2; continue }
        } else if (matches[pos + 1] >= 0) { pos = matches[pos + 1] + 1; continue }
        pos += 2
        continue
      }
      if (ch === '}') {
        // a closing brace run that ends the value (`{ password: x }`) vs stray braces inside it (`${X}}L`)
        let k = pos
        while (text[k] === '}') k += 1
        if (k >= text.length || bareStop.test(text[k])) break
        pos = k
        continue
      }
      if (bareStop.test(ch)) {
        const code = text.charCodeAt(pos)
        if (code === enclosing && pos + 1 < text.length && !bareStop.test(text[pos + 1]) && text[pos + 1] !== '}') {
          pos += 1 // the enclosing string closes but its word goes on: `"password=${X}"literal`
          continue
        }
        // the other quote kind inside an enclosing string is ordinary text
        if (!((code === 34 || code === 39) && enclosing && code !== enclosing)) break
      }
      pos += 1
    }
    if (pos > start) { take(text.slice(start, pos)); afterQuoted = false }
    const nc = text.charCodeAt(pos)
    if (pos < text.length && (nc === 34 || nc === 39) && nc !== enclosing) continue
    break
  }
  const truncated = pos >= text.length && from + maxValue < line.length
  // The window ended before the value did: what was not judged is not assumed benign.
  if (truncated) literal += (literal ? ' ' : '') + windowExhausted
  return { literal, end: from + pos, lone: segments === 1 && !quotedSeen, truncated }
}

/** The credential-assignment value at `start` of a bare (unquoted) assignment, or null when it is not a literal token. */
function bareValue(line, start, { strict, code, enclosing }) {
  const first = line[start]
  if (start >= line.length || (first === '{' && !line.startsWith('{{', start)) || first === '[' || first === '(' || first === '"' || first === "'") return null
  const value = scanValue(line, start, enclosing)
  if (value.end === start) return null
  // A value longer than the window is judged by what was read; its tail is never mistaken for trailing prose.
  if (value.truncated) return value.literal || null
  const after = line.slice(value.end)
  if (after.startsWith('(') || after.startsWith('[')) return null // a call or lookup, not a literal
  // YAML/INI/code line: the value is the whole remainder (possibly with a terminator or comment); more text is prose.
  if (strict && !/^[\s,;})\]]*(?:(?:#|\/\/).*)?$/.test(after)) return null
  if (value.lone) {
    const raw = line.slice(start, value.end)
    if (/^(?:https?|ftp):\/\//i.test(raw)) return null
    if (dottedReference.test(raw) || camelReference.test(raw)) return null
    if (code && identifierReference.test(raw)) return null
    // A type annotation (`secret: SecretManagerServiceClient;`): PascalCase words ending the statement.
    if (pascalType.test(raw) && /^\s*;/.test(after)) return null
  }
  return value.literal || null
}

/** The name written immediately before the separator at `sep` (quoted or bare), or null. */
function nameBefore(line, sep) {
  let j = sep
  while (j > 0 && /\s/.test(line[j - 1])) j -= 1
  let quote = ''
  if (line[j - 1] === '"' || line[j - 1] === "'") { quote = line[j - 1]; j -= 1 }
  const end = j
  while (j > 0 && nameChar.test(line[j - 1])) j -= 1
  while (j < end && line[j] === '-') j += 1
  if (j === end || (quote && line[j - 1] !== quote)) return null
  return line.slice(j, end)
}

// A backtick literal (`password = \`...\``). Interpolations holding no string literal are references;
// a lower-case word followed by arguments is a shell command substitution (`cat /run/secrets/x`).
const backtickSeparator = /(?::=|=>|[:=])\s*`/g
const commandSubstitution = /^[a-z][\w.-]*(?:\s+\S+)+$/
function templateLiteral(content) {
  let out = ''
  let i = 0
  while (i < content.length) {
    if (content.startsWith('${', i)) {
      const close = closingBrace(content, i + 1)
      if (close >= 0) {
        const inner = content.slice(i + 2, close)
        if (benignReference(inner, 0) || (!/^[A-Z_][A-Z0-9_]*:?[-=]/.test(inner) && benignExpression(inner, 0))) { i = close + 1; continue }
      }
    }
    out += content[i]
    i += 1
  }
  return out && !commandSubstitution.test(out) && !benignValue(out) ? out : ''
}

/** Literal values of the credential assignments on one line. */
function lineValues(line, config, credential, values) {
  let states = null
  const enclosingAt = (index) => (states ??= quoteStates(line))[index]
  for (const match of line.matchAll(quotedSeparator)) {
    const name = nameBefore(line, match.index)
    if (!name || !credential(name)) continue
    const start = match.index + match[0].length - 1
    const { literal } = scanValue(line, start, enclosingAt(match.index))
    if (literal) values.push(literal)
  }
  for (const match of line.matchAll(backtickSeparator)) {
    const name = nameBefore(line, match.index)
    if (!name || !credential(name)) continue
    const start = match.index + match[0].length
    const window = line.slice(start, start + maxValue)
    const close = window.indexOf('`')
    const literal = templateLiteral(close < 0 ? window : window.slice(0, close))
    if (literal) values.push(literal)
    else if (close < 0 && window.length === maxValue && start + maxValue < line.length) values.push(windowExhausted)
  }
  if (commentLine.test(line)) return
  for (const match of line.matchAll(leadingAssignment)) {
    if (!credential(match[5])) continue
    // In a config file a dotted key (`spring.datasource.password=x`) is a property name, not an object member.
    const code = Boolean(match[1] || (!config && match[2]) || match[3])
    const start = match.index + match[0].length
    const value = bareValue(line, start, { strict: true, code, enclosing: enclosingAt(match.index) })
    if (value) values.push(value)
  }
  for (const match of line.matchAll(wordAssignment)) {
    if (!credential(match[1])) continue
    // Keyword arguments (`Client(url, api_key=settings_key)`) take code references, not literals.
    const code = /[(,]$/.test(line.slice(0, match.index + match[0].indexOf(match[1])).replace(/--$/, '').trimEnd())
    const start = match.index + match[0].length
    const value = bareValue(line, start, { strict: false, code, enclosing: enclosingAt(start - match[1].length - 1) })
    if (value) values.push(value)
  }
}

/** Extract literal values from credential assignments in code, CLI, env, YAML, JSON, INI and Compose text. */
function credentialValues(text, config = false) {
  const values = []
  const credential = (name) => credentialName.test(canonicalCredentialName(name))
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim().replace(/^\+\+\s+/, '')
    if (!line) continue
    if (line.length > maxLine) {
      lineValues(line.slice(0, maxLine / 2), config, credential, values)
      lineValues(line.slice(-maxLine / 2), config, credential, values)
    } else lineValues(line, config, credential, values)
  }
  return values
}
const conflictLine = /^(?:<{7}|>{7})(?: |$)/
const prose = /\.(?:md|markdown|txt|rst|adoc)$/i

function secretName(path) {
  const base = basename(path)
  return namePatterns.find(([pattern]) => pattern.test(base))?.[1] ?? null
}

const configFile = /(?:\.(?:properties|ini|conf|cfg|env)|(?:^|\/)\.env(?:\.[^/]*)?)$/i

/** `file` (optional) is the path the text came from; config file types judge dotted keys as property names. */
export function secretText(text, file) {
  const known = contentPatterns.find(([pattern]) => pattern.test(text))?.[1]
  if (known) return known
  if (hasGithubToken(text)) return 'a GitHub token'
  for (const value of credentialValues(text, typeof file === 'string' && configFile.test(file))) {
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
            const hit = secretText(line, name)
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
      const kind = secretText(line, file)
      if (kind) return `Commit would add ${kind} in "${file}". Remove it and use an environment variable or secret manager.`
      if (!prose.test(file) && conflictLine.test(line)) return `Commit would include an unresolved merge conflict marker in "${file}".`
    }
  }
  return null
}
