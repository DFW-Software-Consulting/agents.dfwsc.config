// Recognises a COMPLETE command line that can only search, read Git, stage, commit or write pull request and
// issue text, so a guarded command named in its quoted words is data. Everything not recognised is `false`:
// never extend this by listing what is dangerous, and never judge one command of a line on its own, because
// files, descriptors, variables, functions, aliases and options carry over from one command to the next.
//
// Grammar: simple commands joined by `&&`, `;`, newline, or `|` into a filter. A word is bare (safe ASCII),
// 'single quoted' or "double quoted" (no $, backtick or backslash), optionally after `--name=`. Pieces are never
// glued together. Redirections: only `2>&1` and to /dev/null. One quoted heredoc, only as the message or body of
// the command it ends. No accepted command can create a file or variable that a later one would run: that is what
// makes the sequence safe, so keep it true for every command and option added here.
//
// Trusted, as for any command: what was configured before (Git config and hooks, PATH, aliases, shell options).

const BLANK = / */y
const SPACE = /[ \n]*/y
const EDGE = String.raw`(?=[ \n;|&]|$)`
const WORD = new RegExp(String.raw`(?:(--[a-z-]+=)?(?:'([^']*)'|"([^"$\x60\\]*)")|((?:--[a-z-]+=)?[\w@%+:,./-]+))${EDGE}`, 'y')
const REDIRECT = new RegExp(String.raw`(?:2>&1|[12]?> ?/dev/null)${EDGE}`, 'y')
const HEREDOC = /<<(['"])([A-Za-z_]\w*)\1 *\n/y
const JOIN = /&&|\|(?![|&])|;|\n|$/y
// Control characters (NUL, CR, ...), and what an interactive shell acts on even inside quotes: a tab (completion),
// `!` and a leading `^` (history).
const UNSAFE_TEXT = /[\x00-\x09\x0b-\x1f\x7f-\x9f!]|^\^/m

const words = (text) => new Set(text.split(' '))
// `short`: the whole token; letters that take a value are safe because values are checked like any other token.
const grep = {
  short: /^-[rRnilLcwxvohHsEFGPqaIABCme0-9]+$/,
  long: words('--recursive --line-number --ignore-case --files-with-matches --files-without-match --count --word-regexp --line-regexp --invert-match --only-matching --no-filename --with-filename --no-messages --extended-regexp --fixed-strings --basic-regexp --perl-regexp --quiet --silent --text --max-count --context --after-context --before-context --regexp --include --exclude --exclude-dir --color'),
}
const rg = {
  short: /^-[nilcwxvoFPqaABCmegtTSsuUHINLM0-9]+$/,
  long: words('--line-number --no-line-number --ignore-case --smart-case --case-sensitive --files-with-matches --files-without-match --count --word-regexp --line-regexp --invert-match --only-matching --with-filename --no-filename --fixed-strings --quiet --text --max-count --context --after-context --before-context --regexp --glob --iglob --type --type-not --hidden --no-ignore --follow --multiline --no-heading --heading --color --files --max-depth'),
}
// No -O/--open-files-in-pager, --output, --ext-diff or --textconv: they run a program or write a file.
const gitRead = {
  short: /^-[nilLcwvEFPGhHeqIaWpABCmsbuSM0-9]+$/,
  long: words('--grep --author --committer --since --until --after --before --max-count --skip --oneline --graph --decorate --all --branches --tags --remotes --merges --no-merges --first-parent --reverse --follow --patch --no-patch --stat --shortstat --numstat --name-only --name-status --diff-filter --unified --pretty --format --date --abbrev-commit --all-match --invert-grep --fixed-strings --extended-regexp --perl-regexp --ignore-case --line-number --files-with-matches --count --word-regexp --cached --staged --check --exit-code --quiet --color --no-color --short --porcelain --branch --untracked-files --abbrev-ref --show-toplevel --verify --others --exclude-standard'),
}
const gitSubs = {
  ...Object.fromEntries(['status', 'log', 'show', 'diff', 'grep', 'rev-parse', 'ls-files'].map((sub) => [sub, gitRead])),
  // Not -i/-p/-e, which open an editor.
  add: { short: /^-[AuNv]$/, long: words('--all --update --intent-to-add --verbose') },
  // A message is required (`needs`): without one, Git opens the configured editor on the previous message.
  commit: {
    short: /^-(?:m|am|a|q|s)$/,
    long: words('--message --all --quiet --signoff --amend --no-edit --allow-empty'),
    stdin: ['-F', '--file'],
    needs: ['-m', '-am', '--message', '-F', '--file', '--no-edit'],
  },
}
const ghText = {
  short: /^-[tbBHRdlarm]$/,
  long: words('--title --body --base --head --repo --draft --label --assignee --reviewer --milestone --add-label --remove-label --add-assignee --add-reviewer'),
  stdin: ['-F', '--body-file'],
}
const ghBody = { ...ghText, needs: ['-b', '--body', '-F', '--body-file'] }
const ghVerbs = { create: ghBody, comment: ghBody, edit: { ...ghText, needs: [...ghBody.needs, '-t', '--title'] } }

const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : null)
const isOption = (word) => word.startsWith('-')

// Every word that starts with `-` must be a known option wherever it stands, so it does not matter which options
// take a value: a wrong guess could only hide an option, and none can hide.
function knownOptions(args, spec, heredoc) {
  const end = args.indexOf('--')
  if (end >= 0 && args.slice(end + 1).some(isOption)) return false
  let fed = false
  const seen = new Set()
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]
    if (!isOption(word) || word === '--') continue
    seen.add(word.split('=')[0])
    if (spec.stdin?.includes(word)) {
      if (!heredoc || args[i + 1] !== '-') return false
      fed = true
      i += 1
    } else if (!spec.short.test(word) && !(spec.long.has(word.split('=')[0]) && !/^[^=]*=-/.test(word))) return false
  }
  return fed === heredoc && (!spec.needs || spec.needs.some((name) => seen.has(name)))
}

function knownCommand([prog, ...args], heredoc) {
  if (prog === 'grep') return knownOptions(args, grep, heredoc)
  if (prog === 'rg') return knownOptions(args, rg, heredoc)
  if (prog === 'cd') return !heredoc && args.length === 1 && /^[^-+]/.test(args[0])
  if (prog === 'git') {
    let i = 0
    while (args[i] === '--no-pager' || (args[i] === '-C' && args[i + 1] && !isOption(args[i + 1]))) i += args[i] === '-C' ? 2 : 1
    const spec = own(gitSubs, args[i])
    return spec !== null && knownOptions(args.slice(i + 1), spec, heredoc)
  }
  if (prog === 'gh' && (args[0] === 'pr' || args[0] === 'issue')) {
    const spec = own(ghVerbs, args[1])
    return spec !== null && knownOptions(args.slice(2), spec, heredoc)
  }
  return false
}

// Programs a pipe may feed: they read it and print, whatever it holds.
function knownFilter([prog, ...args]) {
  if (prog === 'head' || prog === 'tail') return /^-(?:n ?)?\d+$/.test(args.join(' '))
  if (prog === 'wc') return args.length <= 1 && args.every((arg) => /^-[lwc]$/.test(arg))
  if (prog === 'cat') return args.length === 0
  return (prog === 'grep' || prog === 'rg') && knownCommand([prog, ...args], false)
}

/** True only when the whole command line parses under the grammar above and every command in it is recognised. */
export function isHarmlessCommand(text) {
  if (typeof text !== 'string' || UNSAFE_TEXT.test(text)) return false
  let at = 0
  const eat = (pattern) => {
    pattern.lastIndex = at
    const match = pattern.exec(text)
    if (match) at = pattern.lastIndex
    return match
  }
  let heredocUsed = false
  let previous = null // operator before the command being read; null before the first one
  for (;;) {
    eat(SPACE)
    if (at === text.length) return previous === ';' || previous === '\n'
    const argv = []
    for (;;) {
      eat(BLANK)
      if (argv.length && eat(REDIRECT)) continue
      const word = eat(WORD)
      if (!word) break
      // The program is a bare word: a quoted or glued one is not worth modelling.
      if (!argv.length && word[4] === undefined) return false
      argv.push(word[4] ?? (word[1] ?? '') + (word[2] ?? word[3]))
    }
    if (!argv.length) return false
    const opened = eat(HEREDOC)
    if (opened) {
      if (heredocUsed || previous === '|') return false
      heredocUsed = true
      const lines = text.slice(at).split('\n')
      const last = lines.indexOf(opened[2])
      // Shells differ on a backslash that ends a line of the body.
      if (last < 0 || lines.slice(0, last).some((line) => line.endsWith('\\'))) return false
      at = Math.min(text.length, at + lines.slice(0, last + 1).join('\n').length + 1)
    }
    const join = opened ? '\n' : eat(JOIN)?.[0]
    if (join === undefined) return false
    if (previous === '|' ? !knownFilter(argv) : !knownCommand(argv, Boolean(opened))) return false
    if (argv[0] === 'cd' && join === '|') return false
    previous = join || '\n'
  }
}
