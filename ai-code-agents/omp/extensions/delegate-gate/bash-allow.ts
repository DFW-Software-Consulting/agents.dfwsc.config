// The main agent's read-only bash: a deny-by-default allow-list, judged in process (no spawn). Pure.
//
// Rules, in the order they are applied:
// 1. Input keys: `command` (non-empty string, at most 1000 characters) and optional `timeout`
//    (number, 1..60). pty, notify, name and ready are accepted only when absent, null or false (omp adds them
//    as null/false to every call). Any other key (cwd, env, ...) is refused.
// 2. Grammar: literal words, single and double quotes holding literal text, and the separators
//    `|`, `&&`, `||`, `;`. Everything that expands, redirects, groups, backgrounds or hides a word is
//    refused (see scan()), so each word the shell would run is the literal word read here.
// 3. Every command's first word must be in COMMANDS; flags are an allow-list per command, matched
//    by exact spelling. An unlisted flag is refused: git accepts abbreviations (--ext for
//    --ext-diff, --outp for --output), so a refuse-list would leak. `git -C`, `-c`, `--git-dir`,
//    `--work-tree`, `--exec-path`, `--config-env` are not on the list.
// 4. Output is bounded: log and rev-list need a count of at most 100; patch output (git log -p,
//    git show, git diff, gh pr diff, gh run view --log, a git log with a per-file listing, a gh pr/issue view
//    without --json, gh repo view without --json) needs a final `| head -n N` with N at most 200, or a summary
//    flag where the command has one. `gh ... --json` takes an allow-list of small fields and needs no head.
//    `timeout` is optional: without it omp's own default applies. Other allowed commands (ls, git status, git branch,
//    git tag, gh list views, ...) have no limit, accepted. The head limits lines, not bytes.
//
// 5. Searching is not allowed: the main agent hands every lookup to a small worker. No command that searches file
//    names or contents is on the list (grep and its kin, find, fd, locate, tree, git grep, git ls-files, recursive ls),
//    and git log / rev-list refuse --grep, -S and -G (searching history by content). The refusal says so and names the
//    lookup agents (SEARCH_HELP). `git log --author` and `gh ... --search` search commit or issue metadata, not files,
//    and stay.
//
// Nothing here writes a working file or history; git status and git diff may refresh git's own .git/index stat cache.
//
// Not covered, accepted: a repo config planted in the session's own folder (core.fsmonitor,
// diff.external, a textconv driver) can still make git run a helper, as in Claude Code.

// A local:// target (omp's session-local store, where plan files and reply drafts are written; docs:
// resolve-tool-runtime.md, tools/write.md). The docs do not say how the resolver treats a leading
// slash, encoded dots or control characters, so the gate accepts only plain name segments (letters,
// digits, dot, underscore, hyphen; not starting with a dot) separated by single slashes.
const LOCAL_TARGET = /^local:\/\/[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/
export function isLocalTarget(path: unknown): path is string {
  return typeof path === "string" && path.length <= 200 && LOCAL_TARGET.test(path)
}

// The one command with a file argument for `wc`: the length of a reply draft. It is matched as a whole, byte for byte,
// so nothing can be added to it. omp's shell serves local:// paths to its own in-process `wc`.
const COUNT_DRAFT = "wc -m "
const isDraftCount = (command: string) => command.startsWith(COUNT_DRAFT) && isLocalTarget(command.slice(COUNT_DRAFT.length))

const HELPER_KEYS = new Set(["pty", "notify", "name", "ready"])
const MAX_COMMAND = 1000
const MAX_COUNT = 100 // git log, rev-list and the gh list commands
const MAX_LINES = 200 // head and tail, and the final `| head -n N` of an unbounded command

const own = <T,>(table: Record<string, T>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined)
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const q = (s: string) => JSON.stringify(s)

// ---------------------------------------------------------------------------------------------
// Grammar

type Seg = { words: string[]; sep?: string } // sep: how this segment joins the next one

// Splits the command into segments of literal words, or returns the reason it is refused.
function scan(text: string): Seg[] | string {
  const segs: Seg[] = []
  let words: string[] = []
  let word = ""
  let inWord = false
  const endWord = () => {
    if (inWord) words.push(word)
    word = ""
    inWord = false
  }
  const endSeg = (sep: string): string | undefined => {
    endWord()
    if (words.length === 0) return `an empty command around "${sep}"`
    segs.push({ words, sep })
    words = []
    return undefined
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const code = text.charCodeAt(i)
    if (c === "\n") return "a newline"
    if (code < 0x20 && c !== "\t") return `a control character (code ${code})`
    if (code === 0x7f) return "a control character (DEL)"
    if (code > 0x7e) return `non-ASCII text (${q(c)})`
    if (c === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return "an unbalanced quote (')"
      const body = text.slice(i + 1, end)
      for (const ch of body) {
        const k = ch.charCodeAt(0)
        if ((k < 0x20 && ch !== "\t") || k === 0x7f) return "a control character inside quotes"
        if (k > 0x7e) return `non-ASCII text (${q(ch)})`
      }
      word += body
      inWord = true
      i = end
      continue
    }
    if (c === '"') {
      let j = i + 1
      let body = ""
      for (; j < text.length && text[j] !== '"'; j++) {
        const d = text[j]
        if (d === "$" || d === "`" || d === "\\" || d === "!") return `${q(d)} inside double quotes`
        const k = d.charCodeAt(0)
        if ((k < 0x20 && d !== "\t") || k === 0x7f) return "a control character inside quotes"
        if (k > 0x7e) return `non-ASCII text (${q(d)})`
        body += d
      }
      if (j >= text.length) return 'an unbalanced quote (")'
      word += body
      inWord = true
      i = j
      continue
    }
    if (c === " " || c === "\t") {
      endWord()
      continue
    }
    if (c === "|") {
      const sep = text[i + 1] === "|" ? "||" : "|"
      const err = endSeg(sep)
      if (err) return err
      i += sep.length - 1
      continue
    }
    if (c === "&") {
      if (text[i + 1] !== "&") return `a lone "&" (background job, "&>", or "|&")`
      const err = endSeg("&&")
      if (err) return err
      i += 1
      continue
    }
    if (c === ";") {
      const err = endSeg(";")
      if (err) return err
      continue
    }
    if (c === "$" || c === "`") return `${q(c)} (expansion)`
    if (c === ">" || c === "<") return `${q(c)} (redirect)`
    if (c === "(" || c === ")") return `${q(c)} (subshell)`
    if (c === "{" || c === "}") return `${q(c)} (brace expansion or group)`
    if (c === "\\") return `"\\" (escape)`
    if (c === "!") return `"!" (history expansion or negation)`
    if (c === "*" || c === "?" || c === "[" || c === "]") return `${q(c)} (an unquoted glob; quote it)`
    if (c === "~" && !inWord) return `a leading "~" (home expansion)`
    if (c === "~" && (text[i - 1] === "=" || text[i - 1] === ":")) return `a "~" right after an unquoted "${text[i - 1]}" (home expansion)` // HEAD~1 and a quoted '=~' stay allowed
    if (c === "#" && !inWord) return `"#" (comment)`
    word += c
    inWord = true
  }
  endWord()
  if (words.length === 0) return segs.length ? `an empty command after "${segs[segs.length - 1].sep}"` : "an empty command"
  segs.push({ words })
  return segs
}

// ---------------------------------------------------------------------------------------------
// Flag specs

type Check = (value: string) => string | undefined // an error description, or undefined when the value is fine
const num = (max: number): Check => (v) => (!/^[0-9]{1,6}$/.test(v) ? "needs a plain number" : Number(v) > max ? `is above the limit of ${max}` : undefined)
const free: Check = () => undefined
// `--json` takes only small fields: piped JSON is one line, so `| head` does not bound it. Bodies, comments, reviews,
// commits, files and user lists are read through the text view, which `| head -n N` can cut.
const jsonFields = (allowed: string[]): Check => {
  const set = new Set(allowed)
  return (v) => {
    for (const f of v.split(",")) {
      if (!set.has(f)) return `has the field ${q(f)}, which is not on the allow-list (${allowed.join(",")}); use the text view with \`| head -n N\` for bodies and comments`
    }
    return undefined
  }
}
const repo: Check = (v) => {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v)) return "needs OWNER/REPO (no host)"
  return v.split("/").some((part) => part === "." || part === "..") ? 'has "." or ".." as owner or repo' : undefined
}

type ValueFlag = { check: Check; attachedOnly?: boolean; optional?: boolean; counts?: boolean }
type Parsed = { flags: Set<string>; values: Map<string, string>; positional: string[]; counted: boolean }
type Need = undefined | "head" | { refuse: string }
type Spec = {
  bare?: string[] // exact words taking no value (a long flag, a short flag or a fixed cluster)
  short?: string // characters allowed in a cluster of short flags without value (-sb, -la)
  values?: Record<string, ValueFlag> // "--name" (value attached with = or the next word) and "-x" (attached or next word)
  digits?: Check // -N (git log -5, head -5): a count
  sub?: string // the first positional word must be this (git stash list)
  positional?: false | ((word: string, p: Parsed) => string | undefined) // false: none; default: any word not starting with "-"
  dashdash?: boolean // `--` may end the flags
  need?: (p: Parsed, shown: string) => Need
  pipeOnly?: boolean // only as a later stage of a pipe (head, tail, wc): no file arguments, never the first command
}

// A parsed segment after judging it; the segment's shown name is used in messages.
function parseArgs(spec: Spec, args: string[], shown: string): Parsed | string {
  const p: Parsed = { flags: new Set(), values: new Map(), positional: [], counted: false }
  const values = spec.values ?? {}
  const bare = new Set(spec.bare ?? [])
  let dd = false
  const addPositional = (w: string): string | undefined => {
    if (spec.positional === false) return `${shown} takes no arguments (${q(w)})`
    if (typeof spec.positional === "function") {
      const err = spec.positional(w, p)
      if (err) return err
    }
    p.positional.push(w)
    return undefined
  }
  let consume = false // set by takeValue when it used the next word as the value
  const takeValue = (flag: string, vf: ValueFlag, attached: string | undefined, word: string, next: () => string | undefined): string | undefined => {
    let v = attached
    if (v === undefined && !vf.attachedOnly) {
      const n = next()
      if (n !== undefined && !n.startsWith("-")) {
        v = n
        consume = true
      } else if (n !== undefined && !vf.optional) return `${q(word)}: ${flag} needs a value, got ${q(n)}`
    }
    if (v === undefined) return vf.optional ? undefined : `${q(word)}: ${flag} needs a value`
    const err = vf.check(v)
    if (err) return `${q(word)}: the value ${q(v)} ${err}`
    p.values.set(flag, v)
    if (vf.counts) p.counted = true
    return undefined
  }
  for (let i = 0; i < args.length; i++) {
    const w = args[i]
    consume = false
    const next = () => args[i + 1]
    if (dd) {
      const err = addPositional(w)
      if (err) return err
      continue
    }
    if (w === "--") {
      if (!spec.dashdash) return `${q(w)} is not on the read-only list for ${shown}`
      dd = true
      p.flags.add("--")
      continue
    }
    if (!w.startsWith("-") || w === "-") {
      const err = addPositional(w)
      if (err) return err
      continue
    }
    if (bare.has(w)) {
      p.flags.add(w)
      continue
    }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=")
      const name = eq < 0 ? w : w.slice(0, eq)
      const vf = own(values, name)
      if (!vf) return `${q(w)} is not on the read-only list for ${shown}`
      const err = takeValue(name, vf, eq < 0 ? undefined : w.slice(eq + 1), w, next)
      if (err) return err
      if (consume) i++
      continue
    }
    if (spec.digits && /^-[0-9]+$/.test(w)) {
      const err = spec.digits(w.slice(1))
      if (err) return `${q(w)}: the count ${q(w.slice(1))} ${err}`
      p.counted = true
      continue
    }
    // A cluster of short flags: -sb, -la, -n5, -fn5 (refused at the f).
    let ok = true
    for (let j = 1; j < w.length; j++) {
      const ch = w[j]
      const vf = own(values, `-${ch}`)
      if (vf) {
        const rest = w.slice(j + 1)
        const err = takeValue(`-${ch}`, vf, rest === "" ? undefined : rest, w, next)
        if (err) return err
        if (consume) i++
        break
      }
      if (!(spec.short ?? "").includes(ch)) {
        ok = false
        break
      }
      p.flags.add(`-${ch}`)
    }
    if (!ok) return `${q(w)} is not on the read-only list for ${shown}`
  }
  return p
}

// ---------------------------------------------------------------------------------------------
// git

const LISTING = ["--stat", "--numstat", "--name-only", "--name-status", "--summary", "--compact-summary", "--raw"] // one line per changed file
const SUMMARY = ["--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--no-patch", "-s", "--compact-summary"]
const PATCH = ["-p", "--patch", "-U", "--unified"]
const hasAny = (p: Parsed, names: string[]) => names.some((n) => p.flags.has(n) || p.values.has(n))

const COUNT: Record<string, ValueFlag> = { "-n": { check: num(MAX_COUNT), counts: true }, "--max-count": { check: num(MAX_COUNT), counts: true } }
const DIFF_BARE = ["--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--summary", "--no-patch", "--compact-summary", "--raw", "-p", "--patch", "--no-color", "--color=never", "--no-ext-diff", "--no-textconv", "--minimal", "--ignore-all-space", "--ignore-space-change", "--ignore-blank-lines", "--find-renames", "--no-renames"]
const DIFF_VALUES: Record<string, ValueFlag> = { "-U": { check: num(1000) }, "--unified": { check: num(1000) }, "--diff-filter": { check: free } }

// A diff or show with no summary flag prints patches: it needs the final `| head -n N`.
const patchNeed = (p: Parsed): Need => (hasAny(p, SUMMARY) && !hasAny(p, PATCH) ? undefined : "head")
const countNeed = () => (p: Parsed, shown: string): Need => (p.counted ? (hasAny(p, PATCH) || hasAny(p, LISTING) ? "head" : undefined) : { refuse: `${shown} is unbounded: give -n N, --max-count=N or -N with N at most ${MAX_COUNT}` })
const noPositionalUnless = (flags: string[]) => (word: string, p: Parsed) => (flags.some((f) => p.flags.has(f)) ? undefined : `${q(word)} would create or change something here; names are allowed only after ${flags.join(" or ")}`)

// A signature placeholder (%G?, %GG, %GS, ... also %+G, %-G, % G) makes git run gpg; a literal %%G is refused too.
const format: Check = (v) =>
  /%[-+ ]?G/.test(v)
    ? "has a signature placeholder (%G...), which makes git run gpg"
    : /%[-+ ]?[Tt]/.test(v) || /^raw$/i.test(v)
      ? `prints a tree id (%T, %t, raw), which \`git show <tree>\` turns into a file listing. ${SEARCH_HELP}`
      : undefined
const SORT_KEYS = /^-?(refname|version:refname|v:refname|committerdate|authordate|creatordate|taggerdate|objectsize)$/ // `signature` runs gpg
const sort: Check = (v) => (SORT_KEYS.test(v) ? undefined : "is not on the allow-list (refname, version:refname, v:refname, committerdate, authordate, creatordate, taggerdate, objectsize, each with an optional leading -)")

// `git diff /elsewhere/a /elsewhere/b` is a plain file compare outside the repo: refuse absolute paths and any `..`
// path segment. Revision ranges (main..HEAD, a...b) have no `..` segment and stay allowed.
const EMPTY_TREES = ["4b825dc642cb6eb9a060e54bf8d69288fbee4904", "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"] // git's empty tree, SHA-1 and SHA-256

// A word that can match or list file names: a pathspec glob (`*`, `?`, `[`) or magic (leading `:`), a `REV:` or `REV:path`
// tree target (`git show HEAD:dir` lists a directory), `^{...}` (`^{tree}`, `^{/text}`), `@{/text}`, or the empty tree
// (diffing against it lists every file). `:/text` searches commit messages. The parent can `read` a file itself.
const NO_NAME_SEARCH = (w: string): string | undefined => {
  const bad = /[*?[]/.test(w) || w.startsWith(":") || w.includes(":") || w.includes("^{") || w.includes("@{") || w.split(/\.{2,3}/).some((p) => /^[0-9a-f]{4,64}$/i.test(p) && EMPTY_TREES.some((t) => t.startsWith(p.toLowerCase())))
  return bad ? `${q(w)} can list or match file names or search history (a pathspec glob or magic, a REV:path tree target, ^{...}, @{...} or the empty tree). ${SEARCH_HELP}` : undefined
}
const BLAME_RANGE: Check = (v) => (/^[0-9]+(,([+-]?[0-9]+)?)?$/.test(v) ? undefined : `is not a plain line range (N,M N,+M N,); a regex or :funcname range searches the file. ${SEARCH_HELP}`)

const INSIDE_PATH = (w: string): string | undefined => (w.startsWith("/") || w.split("/").includes("..") ? `${q(w)} is an absolute path or has a ".." segment` : undefined)
const INSIDE = (w: string): string | undefined => INSIDE_PATH(w) ?? NO_NAME_SEARCH(w)

const GIT: Record<string, Spec> = {
  status: { bare: ["-s", "--short", "-b", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2", "--long", "--no-ahead-behind", "--ahead-behind", "--show-stash", "--untracked-files=no", "--untracked-files=normal", "--untracked-files=all", "-uno", "-unormal", "-uall"], short: "sb", dashdash: true, positional: NO_NAME_SEARCH },
  diff: { bare: [...DIFF_BARE, "--cached", "--staged", "--merge-base", "-w", "-b", "-M", "-s"], short: "pwbMs", values: DIFF_VALUES, dashdash: true, positional: INSIDE, need: patchNeed },
  show: { bare: [...DIFF_BARE, "--oneline", "--abbrev-commit", "-w", "-b", "-M", "-s"], short: "pwbMs", values: { ...DIFF_VALUES, "--format": { check: format }, "--pretty": { check: format } }, dashdash: true, positional: NO_NAME_SEARCH, need: () => "head" }, // always: `git show --stat HEAD:bigfile` prints the blob
  log: {
    bare: [...DIFF_BARE, "--oneline", "--graph", "--decorate", "--no-decorate", "--abbrev-commit", "--no-merges", "--merges", "--first-parent", "--reverse", "--all", "--branches", "--tags", "--remotes", "--follow", "--date-order", "--topo-order", "--author-date-order", "--full-history", "--simplify-by-decoration", "--left-right", "--cherry-pick", "--cherry-mark", "--ancestry-path", "-s"],
    short: "ps",
    values: { ...COUNT, ...DIFF_VALUES, "--skip": { check: num(1000000) }, "--format": { check: format }, "--pretty": { check: format }, "--author": { check: free }, "--committer": { check: free }, "--since": { check: free }, "--until": { check: free }, "--after": { check: free }, "--before": { check: free }, "--date": { check: free } },
    digits: num(MAX_COUNT),
    dashdash: true,
    positional: NO_NAME_SEARCH,
    need: countNeed(),
  },
  "rev-list": {
    bare: ["--count", "--oneline", "--abbrev-commit", "--parents", "--no-merges", "--merges", "--first-parent", "--reverse", "--all", "--left-right", "--left-only", "--right-only", "--ancestry-path"],
    values: { ...COUNT, "--skip": { check: num(1000000) }, "--since": { check: free }, "--until": { check: free }, "--author": { check: free } },
    digits: num(MAX_COUNT),
    dashdash: true,
    positional: NO_NAME_SEARCH,
    need: (p, shown) => (p.counted || p.flags.has("--count") ? undefined : { refuse: `${shown} is unbounded: give --count or -n N, --max-count=N or -N with N at most ${MAX_COUNT}` }),
  },
  "rev-parse": { bare: ["--show-toplevel", "--abbrev-ref", "--verify", "--is-inside-work-tree", "--is-bare-repository", "--git-common-dir", "--absolute-git-dir", "--show-prefix", "--symbolic-full-name", "--short"], values: { "--short": { check: num(40), attachedOnly: true } }, dashdash: true, positional: NO_NAME_SEARCH },
  describe: { bare: ["--tags", "--always", "--long", "--exact-match", "--first-parent", "--all"], values: { "--abbrev": { check: num(40), attachedOnly: true }, "--match": { check: free } } },
  branch: {
    bare: ["-a", "-r", "-v", "-vv", "--all", "--remotes", "--verbose", "--list", "--show-current", "--no-color", "--color=never"],
    short: "arv",
    values: { "--contains": { check: free, optional: true }, "--merged": { check: free, optional: true }, "--no-merged": { check: free, optional: true }, "--points-at": { check: free }, "--sort": { check: sort } },
    positional: noPositionalUnless(["--list"]),
  },
  remote: { positional: false }, // bare `git remote` only: -v prints URLs, which can hold tokens
  worktree: { bare: ["--porcelain"], sub: "list" },
  stash: { sub: "list" },
  tag: {
    bare: ["-l", "--list", "--no-color", "--color=never"],
    short: "l",
    values: { "--contains": { check: free, optional: true }, "--merged": { check: free, optional: true }, "--no-merged": { check: free, optional: true }, "--points-at": { check: free }, "--sort": { check: sort } },
    positional: noPositionalUnless(["-l", "--list"]),
  },
  blame: { bare: ["-w", "-s", "-e", "--porcelain", "--line-porcelain"], short: "wse", values: { "-L": { check: BLAME_RANGE } }, dashdash: true, positional: NO_NAME_SEARCH, need: () => "head" },
}

// ---------------------------------------------------------------------------------------------
// gh

const REPO: Record<string, ValueFlag> = { "--repo": { check: repo }, "-R": { check: repo } }
const json = (allowed: string[]): Record<string, ValueFlag> => ({ "--json": { check: jsonFields(allowed) } })
const LIST: Record<string, ValueFlag> = { ...REPO, "--limit": { check: num(MAX_COUNT) }, "-L": { check: num(MAX_COUNT) }, "--state": { check: free }, "-s": { check: free }, "--author": { check: free }, "-A": { check: free }, "--assignee": { check: free }, "-a": { check: free }, "--label": { check: free }, "-l": { check: free }, "--search": { check: free }, "-S": { check: free } }

// Small fields only (names read from `gh <command> --json`; a newer gh lists a few more, an older one fewer).
const PR_FIELDS = ["number", "title", "state", "url", "id", "author", "baseRefName", "headRefName", "headRefOid", "isDraft", "mergeable", "mergeStateStatus", "mergeCommit", "mergedAt", "mergedBy", "reviewDecision", "createdAt", "updatedAt", "closedAt", "additions", "deletions", "changedFiles", "labels", "assignees", "milestone"]
const CHECK_FIELDS = ["bucket", "completedAt", "description", "event", "link", "name", "startedAt", "state", "workflow"]
const ISSUE_FIELDS = ["number", "title", "state", "stateReason", "url", "id", "author", "createdAt", "updatedAt", "closedAt", "labels", "assignees", "milestone"]
const RUN_FIELDS = ["attempt", "conclusion", "createdAt", "databaseId", "displayTitle", "event", "headBranch", "headSha", "name", "number", "startedAt", "status", "updatedAt", "url", "workflowDatabaseId", "workflowName"]
const REPO_FIELDS = ["name", "nameWithOwner", "owner", "description", "defaultBranchRef", "visibility", "isPrivate", "isArchived", "isFork", "url", "createdAt", "updatedAt", "pushedAt"]

// A text view prints the body (and with --comments the thread): it needs the final head. --json is small fields only,
// so it needs none, and it cannot be combined with --comments.
const viewNeed = (p: Parsed): Need => {
  if (!p.values.has("--json")) return "head"
  return p.flags.has("--comments") || p.flags.has("-c") ? { refuse: "--json cannot be combined with --comments; use the text view with `| head -n N`" } : undefined
}

const GH: Record<string, Spec> = {
  "pr view": { bare: ["--comments", "-c"], short: "c", values: { ...REPO, ...json([...PR_FIELDS, "statusCheckRollup"]) }, need: viewNeed },
  "pr list": { values: { ...LIST, ...json(PR_FIELDS), "--base": { check: free }, "-B": { check: free }, "--head": { check: free }, "-H": { check: free } } },
  "pr status": { bare: ["--conflict-status", "-c"], short: "c", values: { ...REPO, ...json(PR_FIELDS) } },
  "pr checks": { bare: ["--required"], values: { ...REPO, ...json(CHECK_FIELDS) } },
  "pr diff": { bare: ["--name-only"], values: { ...REPO, "--color": { check: free } }, need: (p) => (p.flags.has("--name-only") ? undefined : "head") },
  "issue view": { bare: ["--comments", "-c"], short: "c", values: { ...REPO, ...json(ISSUE_FIELDS) }, need: viewNeed },
  "issue list": { values: { ...LIST, ...json(ISSUE_FIELDS) } },
  "run list": { values: { ...REPO, ...json(RUN_FIELDS), "--limit": { check: num(MAX_COUNT) }, "-L": { check: num(MAX_COUNT) }, "--branch": { check: free }, "-b": { check: free }, "--workflow": { check: free }, "-w": { check: free }, "--status": { check: free }, "-s": { check: free }, "--user": { check: free }, "-u": { check: free }, "--event": { check: free }, "-e": { check: free }, "--commit": { check: free }, "-c": { check: free } } },
  "run view": { bare: ["--verbose", "-v", "--exit-status", "--log", "--log-failed"], short: "v", values: { ...REPO, ...json([...RUN_FIELDS, "jobs"]), "--job": { check: free }, "-j": { check: free }, "--attempt": { check: num(1000) }, "-a": { check: num(1000) } }, need: (p) => (p.flags.has("--log") || p.flags.has("--log-failed") ? "head" : undefined) },
  "repo view": { values: { ...REPO, ...json(REPO_FIELDS), "--branch": { check: free }, "-b": { check: free } }, need: (p) => (p.values.has("--json") ? undefined : "head") },
  "auth status": { positional: false }, // no flags: --hostname would take any host
}
// A URL positional (`gh pr view https://host/o/r/pull/1`) can name another host, and `gh repo view` takes OWNER/REPO only.
const noUrl = (w: string): string | undefined => (/:\/\/|@/.test(w) ? `${q(w)} names a host or a user; only a number, a branch or OWNER/REPO is allowed` : undefined)
for (const [key, spec] of Object.entries(GH)) if (spec.positional === undefined) spec.positional = key === "repo view" ? (w) => repo(w) && `${q(w)} ${repo(w)}` : noUrl

// ---------------------------------------------------------------------------------------------
// Plain readers

// head and tail: a count (-n N, -nN, -N) of at most 200; nothing else, so no follow, no byte counts. head, tail and wc
// read a pipe only: with a file argument a device path (//dev/zero, /./dev/zero) would never end.
const LINES: Record<string, ValueFlag> = { "-n": { check: num(MAX_LINES), counts: true } }

const READERS: Record<string, Spec> = {
  ls: { short: "lahA1trdSF", dashdash: true },
  pwd: { bare: ["-L", "-P"], positional: false },
  wc: { short: "lwcmL", positional: false, pipeOnly: true },
  head: { values: LINES, digits: num(MAX_LINES), positional: false, pipeOnly: true },
  tail: { values: LINES, digits: num(MAX_LINES), positional: false, pipeOnly: true },
  stat: { short: "L", values: { "-c": { check: free }, "--format": { check: free } }, dashdash: true },
  which: { short: "a" },
  date: { short: "uR", bare: ["--utc"], positional: (w) => (w.startsWith("+") ? undefined : `${q(w)} could set the clock; only a +FORMAT is allowed`) },
  whoami: { positional: false },
  uname: { short: "asrmnopv", positional: false },
}

// ---------------------------------------------------------------------------------------------
// Searching

// Shown in every refusal of a search (shell, grep and glob tools, directory or pattern reads). It names the lookup agents that
// exist (agents/ holds codebase-locator and Explore; scout and sonic are omp's built-ins) and says not to retry, so
// the main agent spawns a worker once instead of looping on another way to search.
export const SEARCH_HELP =
  "The main agent does not search file names or contents: hand every lookup, even a single named path, to a small lookup subagent through the task tool: `scout` or `sonic` (generic lookup), `codebase-locator` or `Explore` (locate or search), and use its answer. Do not retry this search in the main session with another tool, flag or shell form: delegating it is the next step. The gate allows plain-file reads, but read only worker-named skill text/result evidence files and hand-backs; never reread source."

const SEARCH_COMMANDS = new Set(["grep", "egrep", "fgrep", "rgrep", "zgrep", "zegrep", "zfgrep", "bzgrep", "xzgrep", "rg", "ripgrep", "ag", "ack", "ack-grep", "pt", "sift", "ugrep", "ug", "find", "gfind", "fd", "fdfind", "locate", "mlocate", "plocate", "slocate", "tree", "fzf", "ast-grep", "sg", "semgrep", "ctags"])
const WRAPPERS = new Set(["env", "command", "xargs", "sudo", "doas", "nice", "ionice", "time", "exec", "nohup", "setsid", "builtin", "timeout", "stdbuf", "watch"])
const base = (w: string) => (w.split("/").pop() ?? w).toLowerCase()
const refuseSearch = (shown: string) => `${q(shown.slice(0, 60))} searches file names or contents. ${SEARCH_HELP}`

// Returns the refusal when the segment searches by name, by flag or through a wrapper, or undefined.
function searchRefusal(words: string[]): string | undefined {
  const shown = words.join(" ")
  // The command itself, also behind env, xargs, sudo, VAR=x and similar wrappers, with any path or capitals.
  for (let i = 0; i < Math.min(words.length, 6); i++) {
    if (i > 0 && !(WRAPPERS.has(base(words[0])) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) break
    if (SEARCH_COMMANDS.has(base(words[i]))) return refuseSearch(shown)
  }
  if (base(words[0]) === "git") {
    // `git grep`, also behind global options (`git -C dir grep`, `git --no-pager grep`).
    if (words.slice(1, 8).some((w) => w.toLowerCase() === "grep") && (words[1].startsWith("-") || words[1].toLowerCase() === "grep")) return refuseSearch(shown)
    // Searching history by content or message.
    if (words.slice(1).some((w) => /^--grep(=|$)/.test(w) || /^-[SG]/.test(w) || /^--pickaxe/.test(w) || /^--(invert-grep|all-match)$/.test(w))) return refuseSearch(shown)
    if (words.slice(1, 4).includes("ls-files")) return refuseSearch(shown) // lists every tracked file name
  }
  if (words[0] === "ls" && words.slice(1).some((w) => w === "--recursive" || /^-[A-Za-z]*R/.test(w))) return refuseSearch(shown)
  return undefined
}

// ---------------------------------------------------------------------------------------------
// Judging

type Judged = { parsed: Parsed; need: Need; pipeOnly?: boolean }

function judge(words: string[]): Judged | string {
  const searched = searchRefusal(words)
  if (searched) return searched
  const first = words[0]
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return `the word ${q(first)} sets a variable; the main agent's bash does not keep or pass state`
  if (first === "git") {
    let i = 1
    if (words[i] === "--no-pager") i++
    const sub = words[i]
    if (sub === undefined) return "git needs a subcommand"
    if (sub.startsWith("-")) return `the git option ${q(sub)} is not on the read-only list (git -C, -c, --git-dir, --work-tree, --exec-path and --config-env can run code from another place)`
    const spec = own(GIT, sub)
    if (!spec) return `the git subcommand ${q(sub)} is not on the read-only list`
    return finish(spec, words.slice(i + 1), `git ${sub}`)
  }
  if (first === "gh") {
    if (words[1] === undefined) return "gh needs a command"
    if (words[1].startsWith("-")) return `the gh option ${q(words[1])} is not on the read-only list`
    if (words[2] === undefined || words[2].startsWith("-")) return `${q(`gh ${[words[1], words[2]].filter(Boolean).join(" ")}`)} is not on the read-only list`
    const key = `${words[1]} ${words[2]}`
    const spec = own(GH, key)
    if (!spec) return `${q(`gh ${key}`)} is not on the read-only list`
    return finish(spec, words.slice(3), `gh ${key}`)
  }
  const spec = own(READERS, first)
  if (!spec) return `the command ${q(first)} is not on the read-only list`
  return finish(spec, words.slice(1), first)
}

function finish(spec: Spec, args: string[], shown: string): Judged | string {
  const parsed = parseArgs(spec, args, shown)
  if (typeof parsed === "string") return parsed
  if (spec.sub) {
    if (parsed.positional[0] !== spec.sub) return `${shown} must be followed by ${q(spec.sub)}${parsed.positional[0] ? `, not ${q(parsed.positional[0])}` : ""}`
    if (parsed.positional.length > 1) return `${shown} ${spec.sub} takes no arguments (${q(parsed.positional[1])})`
  }
  const need = spec.need?.(parsed, shown)
  if (need && typeof need === "object") return need.refuse
  return { parsed, need, pipeOnly: spec.pipeOnly }
}

// A bounded head: `head -n N` with a count, N at most 200, and no file.
const isBoundedHead = (words: string[], j: Judged | string): boolean => words[0] === "head" && typeof j !== "string" && j.parsed.counted && j.parsed.positional.length === 0

// Returns a description of what is wrong with a main-agent bash call, or undefined when the call is allowed.
export function badBashInput(input: unknown): string | undefined {
  if (!isRecord(input)) return "(unrecognised bash input)"
  for (const key of Object.keys(input)) {
    if (key === "command" || key === "timeout") continue
    // omp fills these helper keys into every call (pty false, notify/name/ready null): fine while they are off.
    if (HELPER_KEYS.has(key)) {
      const v = input[key]
      if (v === undefined || v === null || v === false) continue
      return `the input key ${q(key)} must be absent, null or false (a background, pty or named shell is not read-only)`
    }
    return `the input key ${q(key)} is not allowed (only command and timeout)`
  }
  const command = input.command
  if (typeof command !== "string" || command.trim() === "") return "command must be a non-empty string"
  if (command.length > MAX_COMMAND) return `command is ${command.length} characters; the limit is ${MAX_COMMAND}`
  if (input.timeout !== undefined) {
    const t = input.timeout
    if (typeof t !== "number" || !Number.isFinite(t) || t < 1 || t > 60) return `timeout ${q(String(t))} must be a number from 1 to 60`
  }
  if (isDraftCount(command)) return undefined
  const segs = scan(command)
  if (typeof segs === "string") return `${segs} is not allowed`
  const judged = segs.map((s) => judge(s.words))
  for (const j of judged) if (typeof j === "string") return j
  for (let i = 0; i < segs.length; i++) {
    if ((judged[i] as Judged).pipeOnly && !(i > 0 && segs[i - 1].sep === "|")) return `${q(segs[i].words[0])} reads a pipe only: use it after \`|\`, with no file argument (the read tool reads files)`
  }
  const last = segs.length - 1
  for (let i = 0; i < segs.length; i++) {
    const j = judged[i] as Judged
    if (j.need !== "head") continue
    const shown = segs[i].words.join(" ").slice(0, 80)
    const piped = i === last - 1 && segs[i].sep === "|" && isBoundedHead(segs[last].words, judged[last])
    if (!piped) return `${shown} prints a lot: end the whole command with \`| head -n N\` (N at most ${MAX_LINES}) directly after it (or use a summary flag such as --stat or --name-only where there is one)`
  }
  return undefined
}
