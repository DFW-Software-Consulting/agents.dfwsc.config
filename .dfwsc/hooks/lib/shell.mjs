import { homedir } from 'node:os'
import { basename, resolve } from 'node:path'

// Best-effort shell parser for the gates. It is not a full shell: it lexes a
// command, builds lists / and-or chains / pipelines / ( ) and { } groups,
// unwraps `bash -c`, `eval`, heredocs and here-strings fed to a shell, strips
// env prefixes and a small set of known wrappers, and tracks `cd` / `git -C` so
// gates can judge the directory each command runs in.
//
// Fail closed on uncertainty: a directory or push target that cannot be known
// statically is `null` / `targetUnresolved`; a segment the parser does not fully
// model (unknown wrapper around git, opaque command word, script from a pipe,
// git alias, dynamic git sub-command) is marked `unresolved` and carries its
// text so gates can deny it when git/gh appears in it.
//
// Scoping: `( )`, every element of a multi-command pipeline and `&` jobs get
// their own copy of the directory state; `{ }` shares it. Commands are assumed
// to succeed, except that a `||` alternative makes a changed directory unknown
// (`cd X || exit` keeps X).

const MAX_DEPTH = 5
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'esac', '!', '{', '}', 'time'])
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/
const WRAPPERS = new Set(['command', 'builtin', 'exec', 'nohup', 'sudo', 'doas', 'nice', 'timeout', 'env', 'time'])
// Commands that only print or search their arguments and never run them.
const DATA_ONLY = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'ls', 'wc', 'head', 'tail', 'test', '[', 'true', 'false', ':'])
const GIT_WORD = /(?:^|[^\w.-])(?:git|gh)(?:$|[^\w.-])/

/** Does this text name git or gh as a word (not `.git`, `github`, `--git-dir`)? */
export const mentionsGit = (text) => typeof text === 'string' && GIT_WORD.test(text)

function readBalanced(str, i) {
  // str[i] is the char after "(" ; returns index of matching ")".
  let depth = 1
  let j = i
  while (j < str.length) {
    const c = str[j]
    if (c === '\\') j += 1
    else if (c === "'") { j = str.indexOf("'", j + 1); if (j < 0) return str.length }
    else if (c === '"') {
      j += 1
      while (j < str.length && str[j] !== '"') { if (str[j] === '\\') j += 1; j += 1 }
    } else if (c === '(') depth += 1
    else if (c === ')') { depth -= 1; if (depth === 0) return j }
    j += 1
  }
  return str.length
}

function readBacktick(str, i) {
  let j = i
  while (j < str.length && str[j] !== '`') { if (str[j] === '\\') j += 1; j += 1 }
  return j
}

const ANSI = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' }
// Decodes one escape of a $'...' string; str[j] is the char after the backslash.
function ansiEscape(str, j) {
  const c = str[j]
  if (ANSI[c]) return { ch: ANSI[c], end: j + 1 }
  const hex = (n, from) => {
    const m = str.slice(from, from + n).match(/^[0-9a-fA-F]+/)
    return m ? { ch: String.fromCodePoint(Number.parseInt(m[0], 16)), end: from + m[0].length } : { ch: c, end: j + 1 }
  }
  if (c === 'x') return hex(2, j + 1)
  if (c === 'u') return hex(4, j + 1)
  if (c === 'U') return hex(8, j + 1)
  const oct = str.slice(j, j + 3).match(/^[0-7]+/)
  if (oct) return { ch: String.fromCharCode(Number.parseInt(oct[0], 8)), end: j + oct[0].length }
  return { ch: c ?? '', end: j + 1 }
}

const REDIRS = ['&>>', '&>', '<<<', '<<-', '<<', '<>', '<&', '>&', '>>', '>|', '<', '>']

/** Tokens: words, operators (; \n & && || | |& ( )), redirections and heredocs. */
function lex(str) {
  const toks = []
  let word = null
  const pending = []
  const startWord = (at) => {
    if (!word) word = { t: 'word', text: '', dyn: false, subs: [], start: at, end: at, quoted: false, escaped: false, ansi: false, glob: false }
  }
  const endWord = (at) => { if (word) { word.end = at; toks.push(word); word = null } }
  const op = (o, s, e) => toks.push({ t: 'op', op: o, start: s, end: e })
  let i = 0
  while (i < str.length) {
    const c = str[i]
    const next = str[i + 1]
    if (c === ' ' || c === '\t' || c === '\r') { endWord(i); i += 1; continue }
    if (c === '\n') {
      endWord(i)
      op('\n', i, i + 1)
      i += 1
      for (const hd of pending.splice(0)) {
        const bodyStart = i
        let bodyEnd = str.length
        while (i < str.length) {
          let eol = str.indexOf('\n', i)
          if (eol < 0) eol = str.length
          const line = str.slice(i, eol)
          const lineStart = i
          i = Math.min(eol + 1, str.length)
          if (line.trim() === hd.delim) { bodyEnd = lineStart; break }
        }
        hd.body = str.slice(bodyStart, bodyEnd)
        hd.raw = str.slice(bodyStart, i)
      }
      continue
    }
    if (c === '\\') {
      if (next === '\n') { i += 2; continue }
      startWord(i); word.text += next ?? ''; word.escaped = true; i += 2; continue
    }
    if (c === '#' && !word) {
      while (i < str.length && str[i] !== '\n') i += 1
      continue
    }
    if (c === '$' && next === "'") {
      startWord(i)
      word.ansi = true
      let j = i + 2
      while (j < str.length && str[j] !== "'") {
        if (str[j] === '\\' && j + 1 < str.length) { const r = ansiEscape(str, j + 1); word.text += r.ch; j = r.end; continue }
        word.text += str[j]
        j += 1
      }
      i = j + 1
      continue
    }
    if (c === "'") {
      startWord(i)
      word.quoted = true
      const end = str.indexOf("'", i + 1)
      const stop = end < 0 ? str.length : end
      word.text += str.slice(i + 1, stop)
      i = stop + 1
      continue
    }
    if (c === '"') {
      startWord(i)
      word.quoted = true
      i += 1
      while (i < str.length && str[i] !== '"') {
        const d = str[i]
        if (d === '\\' && i + 1 < str.length) {
          if (/[$`"\\\n]/.test(str[i + 1])) { word.text += str[i + 1]; word.escaped = true } else word.text += `\\${str[i + 1]}`
          i += 2
          continue
        }
        if (d === '$' && str[i + 1] === '(') {
          const end = readBalanced(str, i + 2)
          word.subs.push(str.slice(i + 2, end)); word.dyn = true
          word.text += str.slice(i, end + 1); i = end + 1; continue
        }
        if (d === '`') {
          const end = readBacktick(str, i + 1)
          word.subs.push(str.slice(i + 1, end)); word.dyn = true
          word.text += str.slice(i, end + 1); i = end + 1; continue
        }
        if (d === '$' && /[A-Za-z_{@*#?!$0-9]/.test(str[i + 1] ?? '')) word.dyn = true
        word.text += d
        i += 1
      }
      i += 1
      continue
    }
    if (c === '$' && next === '(') {
      startWord(i)
      const end = readBalanced(str, i + 2)
      word.subs.push(str.slice(i + 2, end)); word.dyn = true
      word.text += str.slice(i, end + 1); i = end + 1; continue
    }
    if (c === '$') {
      startWord(i)
      if (/[A-Za-z_{@*#?!$0-9]/.test(next ?? '')) word.dyn = true
      word.text += c; i += 1; continue
    }
    if (c === '`') {
      startWord(i)
      const end = readBacktick(str, i + 1)
      word.subs.push(str.slice(i + 1, end)); word.dyn = true
      word.text += str.slice(i, end + 1); i = end + 1; continue
    }
    if ((c === '<' || c === '>') && next === '(') {
      startWord(i)
      const end = readBalanced(str, i + 2)
      word.subs.push(str.slice(i + 2, end)); word.dyn = true
      word.text += str.slice(i, end + 1); i = end + 1; continue
    }
    if (c === '<' || c === '>' || (c === '&' && next === '>')) {
      // A bare number right before the operator is a file descriptor, not a word.
      if (word && /^\d+$/.test(word.text) && !word.quoted && !word.escaped) word = null
      else endWord(i)
      const r = REDIRS.find((o) => str.startsWith(o, i))
      const s = i
      i += r.length
      if (r === '<<' || r === '<<-') {
        while (str[i] === ' ' || str[i] === '\t') i += 1
        let delim = ''
        let quoted = false
        while (i < str.length && !/[\s;&|()<>]/.test(str[i])) {
          const q = str[i]
          if (q === "'" || q === '"') {
            quoted = true
            const end = str.indexOf(q, i + 1)
            const stop = end < 0 ? str.length : end
            delim += str.slice(i + 1, stop)
            i = stop + 1
            continue
          }
          if (q === '\\') { quoted = true; delim += str[i + 1] ?? ''; i += 2; continue }
          delim += q
          i += 1
        }
        const hd = { delim, quoted, body: '', raw: '' }
        if (delim) pending.push(hd)
        toks.push({ t: 'heredoc', hd, start: s, end: i })
        continue
      }
      toks.push({ t: 'redir', op: r, start: s, end: i })
      continue
    }
    if (c === ';' || c === '(' || c === ')') { endWord(i); op(c, i, i + 1); i += 1; continue }
    if (c === '|') {
      endWord(i)
      const o = next === '|' ? '||' : next === '&' ? '|&' : '|'
      op(o, i, i + o.length); i += o.length; continue
    }
    if (c === '&') {
      endWord(i)
      const o = next === '&' ? '&&' : '&'
      op(o, i, i + o.length); i += o.length; continue
    }
    startWord(i)
    if (c === '*' || c === '?' || c === '[') word.glob = true
    word.text += c
    i += 1
  }
  endWord(str.length)
  for (const w of toks) if (w.t === 'word' && (w.text === '[' || w.text === '[[')) w.glob = false
  return toks
}

const plainWord = (t, text) => t?.t === 'word' && t.text === text && !t.quoted && !t.escaped && !t.ansi

/** Tokens -> list: [{ chain: [{ pipeline: { cmds }, link }], bg }]. Tolerant of bad syntax. */
function parseTokens(toks) {
  let p = 0
  const isOp = (t, ...ops) => t?.t === 'op' && ops.includes(t.op)

  function seq(end) {
    const items = []
    let chain = []
    let link = null
    const flush = (bg) => { if (chain.length) items.push({ chain, bg }); chain = []; link = null }
    while (p < toks.length) {
      const t = toks[p]
      if (isOp(t, ')')) { p += 1; if (end === ')') break; continue }
      if (end === '}' && plainWord(t, '}')) { p += 1; break }
      if (isOp(t, ';', '\n', '&')) { p += 1; flush(t.op === '&'); continue }
      if (isOp(t, '&&', '||')) { p += 1; if (chain.length) link = t.op; continue }
      if (isOp(t, '|', '|&')) { p += 1; continue }
      if (chain.length && !link) flush(false)
      const pipeline = pipe(end)
      if (pipeline) chain.push({ pipeline, link })
      link = null
    }
    flush(false)
    return items
  }

  function pipe(end) {
    const from = p
    const cmds = []
    const first = command(end)
    if (first) cmds.push(first)
    while (isOp(toks[p], '|', '|&')) {
      p += 1
      const cmd = command(end)
      if (cmd) cmds.push(cmd)
    }
    if (p === from) p += 1
    return cmds.length ? { cmds } : null
  }

  function trailing(node) {
    while (p < toks.length && (toks[p].t === 'redir' || toks[p].t === 'heredoc')) {
      const t = toks[p++]
      if (t.t === 'heredoc') node.heredocs.push(t.hd)
      else node.redirs.push({ op: t.op, target: toks[p]?.t === 'word' ? toks[p++] : null })
      node.end = toks[p - 1].end
    }
    return node
  }

  function command(end) {
    const t = toks[p]
    if (!t) return null
    if (isOp(t, '(') || plainWord(t, '{')) {
      p += 1
      const kind = t.t === 'op' ? 'subshell' : 'group'
      const list = seq(kind === 'subshell' ? ')' : '}')
      return trailing({ kind, list, redirs: [], heredocs: [], start: t.start, end: toks[p - 1]?.end ?? t.end })
    }
    if (t.t === 'op') return null
    if (end === '}' && plainWord(t, '}')) return null
    const node = { kind: 'simple', words: [], redirs: [], heredocs: [], start: t.start, end: t.end }
    while (p < toks.length && toks[p].t !== 'op') {
      const w = toks[p++]
      if (w.t === 'heredoc') node.heredocs.push(w.hd)
      else if (w.t === 'redir') node.redirs.push({ op: w.op, target: toks[p]?.t === 'word' ? toks[p++] : null })
      else node.words.push(w)
      node.end = toks[p - 1].end
    }
    return node
  }

  return seq(null)
}

function resolveDir(base, arg) {
  if (!arg || arg.dyn || arg.text === '-') return null
  if (arg.text.startsWith('~')) {
    // Only an unquoted leading `~` or `~/` is the home directory; `~user` and quoted tildes stay unresolved.
    if (arg.quoted || arg.escaped || (arg.text !== '~' && !arg.text.startsWith('~/'))) return null
    return resolve(homedir(), arg.text.slice(2))
  }
  if (arg.text.startsWith('/')) return resolve(arg.text)
  return base == null ? null : resolve(base, arg.text)
}

const GIT_VALUE_OPTS = new Set(['--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path'])
const opaqueWord = (w) => Boolean(w && (w.dyn || w.escaped || w.ansi || w.glob))

function parseGit(args, baseDir) {
  const info = { sub: null, args: [], configs: [], targetUnresolved: false, aliased: false, dynamicSub: false }
  let dir = baseDir
  let i = 0
  for (; i < args.length; i += 1) {
    const a = args[i].text
    if (a === '-C') { dir = resolveDir(dir, args[i + 1]); i += 1 }
    else if (a === '-c') { info.configs.push(args[i + 1]?.text ?? ''); i += 1 }
    else if (a.startsWith('--config-env=')) info.configs.push(`${a.slice(13).split('=')[0]}=$env`)
    else if (a === '--config-env') { info.configs.push(`${(args[i + 1]?.text ?? '').split('=')[0]}=$env`); i += 1 }
    else if (a.startsWith('--work-tree=')) dir = resolveDir(dir, { text: a.slice(12), dyn: args[i].dyn, quoted: true })
    else if (a === '--work-tree') { dir = resolveDir(dir, args[i + 1]); i += 1 }
    else if (a.startsWith('--git-dir=')) dir = null
    else if (a === '--git-dir') { dir = null; i += 1 }
    else if (GIT_VALUE_OPTS.has(a)) i += 1
    else if (a.startsWith('-')) continue
    else break
  }
  info.sub = args[i]?.text ?? null
  info.dynamicSub = opaqueWord(args[i])
  info.aliased = info.configs.some((c) => /^\s*alias\./i.test(c))
  info.args = args.slice(i + 1).map((w) => w.text)
  const rest = args.slice(i + 1)
  if (info.sub === 'push') {
    info.targetUnresolved = rest.some((w) => !w.text.startsWith('-') && (w.dyn || /[$`]/.test(w.text)))
  }
  return { info, dir }
}

// Skips a known wrapper's own options. `env -C/--chdir` and `sudo -D/--chdir`
// change the directory the wrapped command runs in; `dir` carries that change.
// `env -S` runs its value as a command line: `split` carries it.
function skipWrapperArgs(prog, args, baseDir) {
  let i = 0
  let dir = baseDir
  let split = null
  const withValue = { sudo: ['-u', '-g', '-h', '-p', '-C', '-R', '-T'], doas: ['-u', '-C'], nice: ['-n'], env: ['-u'], timeout: ['-s', '-k'], exec: ['-a'] }[prog] ?? []
  const chdirShort = prog === 'env' ? '-C' : prog === 'sudo' ? '-D' : null
  while (i < args.length && args[i].text.startsWith('-') && args[i].text !== '-') {
    const a = args[i].text
    if (a === '--') { i += 1; break }
    if (prog === 'env' && (a === '-S' || a === '--split-string')) { split = args[i + 1] ?? null; i += 2; break }
    if (prog === 'env' && (a.startsWith('--split-string=') || /^-S./.test(a))) {
      split = { ...args[i], text: a.startsWith('-S') ? a.slice(2) : a.slice(15) }; i += 1; break
    }
    if (chdirShort && a === '--chdir') { dir = resolveDir(dir, args[i + 1]); i += 2; continue }
    if (chdirShort && a.startsWith('--chdir=')) { dir = resolveDir(dir, { text: a.slice(8), dyn: args[i].dyn, quoted: true }); i += 1; continue }
    if (chdirShort && a === chdirShort) { dir = resolveDir(dir, args[i + 1]); i += 2; continue }
    i += withValue.includes(a) ? 2 : 1
  }
  if (prog === 'timeout' && !split && i < args.length) i += 1 // duration
  return { n: i, dir, split }
}

// Shell options before the script: -c (script from the next operand), -s (stdin),
// -o/-O/+o/+O take a value, as do --rcfile/--init-file. Clusters like -eo pipefail.
function shellMode(args) {
  let i = 0
  let c = false
  let s = false
  while (i < args.length) {
    const a = args[i].text
    if (a === '--' || a === '-') { i += 1; break }
    if (a === '--rcfile' || a === '--init-file') { i += 2; continue }
    if (a.startsWith('--')) { i += 1; continue }
    if (/^[-+][A-Za-z]+$/.test(a)) {
      let values = 0
      for (const ch of a.slice(1)) {
        if (ch === 'c') c = true
        else if (ch === 's') s = true
        else if (ch === 'o' || ch === 'O') values += 1
      }
      i += 1 + values
      continue
    }
    break
  }
  if (c) return { mode: 'c', script: args[i] ?? null }
  if (s || i >= args.length) return { mode: 'stdin' }
  return { mode: 'file' }
}

class State {
  constructor(dir, env = {}) { this.dir = dir; this.env = { ...env } }
  clone() { return new State(this.dir, this.env) }
}

const rawOf = (node, cx) => [cx.src.slice(node.start, node.end), ...node.heredocs.map((h) => h.raw)].filter(Boolean).join('\n')
// `$(...)` and backtick substitutions in the body of an unquoted heredoc: the shell runs them.
function heredocSubs({ quoted, body }) {
  const subs = []
  for (let i = 0; !quoted && i < body.length; i += 1) {
    const c = body[i]
    if (c === '\\') i += 1
    else if (c === '$' && body[i + 1] === '(') { const end = readBalanced(body, i + 2); subs.push(body.slice(i + 2, end)); i = end }
    else if (c === '`') { const end = readBacktick(body, i + 1); subs.push(body.slice(i + 1, end)); i = end }
  }
  return subs
}
const withoutSubs = (text) => text.replace(/\$\([\s\S]*?\)|`[^`]*`/g, '')

function globMatches(pattern, name) {
  const re = pattern.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  try { return new RegExp(`^${re}$`).test(name) } catch { return false }
}

function runSeq(items, st, stdin, cx) {
  for (const { chain, bg } of items) runChain(chain, bg ? st.clone() : st, stdin, cx)
}

const isExit = ({ cmds }) => cmds.length === 1 && cmds[0].kind === 'simple' && ['exit', 'return'].includes(cmds[0].words[0]?.text)

function runChain(chain, st, stdin, cx) {
  const before = st.dir
  for (const { pipeline, link } of chain) {
    if (link === '||') {
      // Runs only if what came before failed: the directory it sees is unknown
      // when the chain changed it, and afterwards either branch's dir may hold.
      const alt = st.clone()
      if (st.dir !== before) alt.dir = null
      runPipeline(pipeline, alt, stdin, cx)
      if (isExit(pipeline)) continue
      if (alt.dir !== st.dir) st.dir = null
      continue
    }
    runPipeline(pipeline, st, stdin, cx)
  }
}

function runPipeline({ cmds }, st, stdin, cx) {
  if (cmds.length === 1) { runCommand(cmds[0], st, stdin, cx); return }
  const raw = [cx.src.slice(cmds[0].start, cmds[cmds.length - 1].end), ...cmds.flatMap((c) => c.heredocs.map((h) => h.raw))].join('\n')
  cmds.forEach((cmd, n) => {
    const s = st.clone()
    runCommand(cmd, s, n === 0 ? stdin : raw, cx)
    // Some shells run the last element in the current shell: its cd is unknown.
    if (n === cmds.length - 1 && s.dir !== st.dir) st.dir = null
  })
}

function runCommand(cmd, st, stdin, cx) {
  for (const sub of cmd.heredocs.flatMap(heredocSubs)) parse(sub, st.clone(), cx.depth + 1, cx.out)
  if (cmd.kind === 'subshell') runSeq(cmd.list, st.clone(), stdin, cx)
  else if (cmd.kind === 'group') runSeq(cmd.list, st, stdin, cx)
  else processSimple(cmd, st, stdin, cx)
}

function processSimple(node, st, stdin, cx) {
  const { depth, out } = cx
  const raw = rawOf(node, cx)
  for (const w of [...node.words, ...node.redirs.map((r) => r.target).filter(Boolean)]) {
    for (const sub of w.subs) parse(sub, st.clone(), depth + 1, out)
  }
  let words = node.words.slice()
  while (words.length && KEYWORDS.has(words[0].text)) words = words.slice(1)

  const env = { ...st.env }
  const local = {}
  while (words.length && ASSIGN.test(words[0].text)) {
    const eq = words[0].text.indexOf('=')
    local[words[0].text.slice(0, eq)] = words[0].text.slice(eq + 1)
    words = words.slice(1)
  }
  if (words.length === 0) { Object.assign(st.env, local); return }
  Object.assign(env, local)

  let wdir = st.dir
  const opaqueSeg = (extra = {}) => ({
    prog: basename(words[0].text), argv: words.map((w) => w.text), env, dir: wdir, raw, text: raw, opaque: true, unresolved: true, git: null, ...extra,
  })
  for (let guard = 0; guard < 6 && words.length; guard += 1) {
    const prog = basename(words[0].text)
    if (!WRAPPERS.has(prog) || opaqueWord(words[0])) break
    let rest = words.slice(1)
    const skipped = skipWrapperArgs(prog, rest, wdir)
    wdir = skipped.dir
    rest = rest.slice(skipped.n)
    while (prog === 'env' && rest.length && ASSIGN.test(rest[0].text)) {
      const eq = rest[0].text.indexOf('=')
      env[rest[0].text.slice(0, eq)] = rest[0].text.slice(eq + 1)
      rest = rest.slice(1)
    }
    if (skipped.split) {
      if (skipped.split.dyn || depth >= MAX_DEPTH) out.push(opaqueSeg())
      else parse([skipped.split.text, ...rest.map((w) => w.text)].join(' '), new State(wdir, env), depth + 1, out)
      return
    }
    words = rest
  }
  if (words.length === 0) return
  const cmdWord = words[0]
  const argv = words.map((w) => w.text)
  const prog = basename(argv[0])
  const args = words.slice(1)
  const stdinText = node.redirs.find((r) => r.op === '<<<')?.target?.text ?? node.heredocs.at(-1)?.body ?? null
  const seg = { prog, argv, env, dir: wdir, raw, text: `${raw}\n${argv.join(' ')}`, stdinText, opaque: false, unresolved: false, git: null }

  // Escaped, $'...', globbed or dynamic command words are not modelled.
  if (opaqueWord(cmdWord)) {
    if (['cd', 'pushd', 'popd'].includes(prog)) { st.dir = null; return }
    const name = cmdWord.glob ? (globMatches(prog, 'git') ? 'git' : globMatches(prog, 'gh') ? 'gh' : prog) : prog
    out.push({ ...seg, opaque: true, unresolved: true, text: `${raw}\n${[name, ...argv.slice(1)].join(' ')}` })
    return
  }
  if (prog === 'export' || prog === 'declare' || prog === 'readonly' || prog === 'typeset') {
    for (const a of args) if (ASSIGN.test(a.text)) st.env[a.text.slice(0, a.text.indexOf('='))] = a.text.slice(a.text.indexOf('=') + 1)
    return
  }
  if (prog === 'cd' || prog === 'pushd' || prog === 'popd') {
    let rest = args
    while (rest.length && /^-[LPe@]+$/.test(rest[0].text)) rest = rest.slice(1)
    if (rest[0]?.text === '--') rest = rest.slice(1)
    st.dir = prog === 'popd' || !rest[0] ? null : resolveDir(st.dir, rest[0])
    return
  }
  if (SHELLS.has(prog)) {
    const shell = shellMode(args)
    const inner = (text) => parse(text, new State(wdir, env), depth + 1, out)
    if (depth >= MAX_DEPTH) { out.push(opaqueSeg()); return }
    if (shell.mode === 'c') {
      if (!shell.script) return
      if (shell.script.dyn) out.push(opaqueSeg())
      else inner(shell.script.text)
      return
    }
    if (shell.mode === 'stdin') {
      const here = node.redirs.find((r) => r.op === '<<<')
      const file = node.redirs.find((r) => r.op === '<' || r.op === '<>')
      const doc = node.heredocs[node.heredocs.length - 1]
      if (here) {
        if (!here.target || here.target.dyn) out.push(opaqueSeg())
        else inner(here.target.text)
      } else if (doc) {
        if (doc.quoted || !/[$`\\]/.test(doc.body)) inner(doc.body)
        else out.push(opaqueSeg())
      } else if (file) out.push(opaqueSeg())
      else if (stdin != null) out.push(opaqueSeg({ raw: stdin, text: stdin }))
      return
    }
    out.push(opaqueSeg()) // script file: contents unknown
    return
  }
  if (prog === 'eval') {
    if (args.some((a) => a.dyn) || depth >= MAX_DEPTH) { out.push(opaqueSeg()); return }
    parse(args.map((a) => a.text).join(' '), wdir === st.dir ? st : new State(wdir, env), depth + 1, out)
    return
  }
  if (prog === 'source' || prog === '.') { out.push(opaqueSeg()); return }

  if (prog === 'git') {
    const { info, dir } = parseGit(args, wdir)
    seg.git = info
    seg.unresolved = info.aliased || info.dynamicSub
    // GIT_DIR / GIT_WORK_TREE redirect git away from the directory it runs in.
    seg.dir = env.GIT_DIR !== undefined || env.GIT_WORK_TREE !== undefined ? null : dir
  } else if (prog !== 'gh' && !DATA_ONLY.has(prog) && args.some((w) => mentionsGit(withoutSubs(w.text)))) {
    // git/gh appears, but not in a command position the parser understands
    // (stdbuf, xargs, find -exec, ssh, interpreters, ...).
    seg.unresolved = true
  }
  out.push(seg)
}

function parse(command, st, depth, out) {
  runSeq(parseTokens(lex(command)), st, null, { depth, out, src: command })
}

/**
 * Parse a shell command into segments.
 * Segment: { prog, argv, env, dir (string | null = unresolved), raw, text, opaque, unresolved,
 *            git: { sub, args, configs, targetUnresolved, aliased, dynamicSub } | null,
 *            stdinText: heredoc or here-string body fed to the command, on modelled commands only }.
 * `unresolved` segments were not fully modelled; gates match `text` against git/gh patterns.
 */
export function parseShell(command, { cwd = null } = {}) {
  const segments = []
  if (typeof command !== 'string') return { segments }
  const base = typeof cwd === 'string' && cwd ? cwd : null
  parse(command.replace(/\\\r?\n/g, ' '), new State(base), 0, segments)
  return { segments }
}

export function isGitSegment(seg, ...subs) {
  return Boolean(seg.git) && (subs.length === 0 || subs.includes(seg.git.sub))
}

const GH_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname'])

/** Arguments after `gh [global flags] pr [flags] <verb>`, or null when argv is not that. */
export function ghPrArgs(argv, verb) {
  if (!Array.isArray(argv) || basename(String(argv[0] ?? '')) !== 'gh') return null
  let i = 1
  const skipFlags = () => {
    while (i < argv.length && String(argv[i]).startsWith('-')) i += GH_VALUE_FLAGS.has(argv[i]) ? 2 : 1
  }
  skipFlags()
  if (argv[i] !== 'pr') return null
  i += 1
  skipFlags()
  return argv[i] === verb ? argv.slice(i + 1) : null
}

export const ghPrCreateArgs = (argv) => ghPrArgs(argv, 'create')

/** Is this argv (string[]) a `gh pr create`, global flags such as -R/--repo/--hostname included? */
export function isGhPrCreate(argv) {
  return ghPrCreateArgs(argv) !== null
}

// `gh [flags] pr [flags] <verb>` in raw text, for regex backstops.
const GH_FLAG = String.raw`(?:\s+(?:(?:-R|--repo|--hostname)(?:\s+|=)\S+|-R\S+))*`
export const ghPrPattern = (verbs) => new RegExp(String.raw`\bgh${GH_FLAG}\s+pr${GH_FLAG}\s+(?:${verbs})\b`, 'i')

/** File paths named by an apply_patch text: Add/Update/Delete File and Move to targets, unresolved. */
export function patchPaths(text) {
  if (typeof text !== 'string') return []
  return [...text.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map((m) => m[1])
}
