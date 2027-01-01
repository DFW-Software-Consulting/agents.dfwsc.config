// The main agent's read-only bash: a deny-by-default allow-list (extensions/delegate-gate/bash-allow.ts)
// called from decideGate. Inputs are plain data; nothing is executed.
import assert from "node:assert/strict"
import { mkdtempSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { decideGate, MAIN_TOOLS } = await import(join(ompRoot, "extensions/delegate-gate/decide.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/delegate-gate/index.ts"))

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0)
const HOUR = 3600 * 1000
const bash = (input, over) => decideGate({ tool: "bash", input, agentKind: "main", offFile: { exists: false }, env: {}, now: NOW, ...over })
const run = (command, over) => bash({ command }, over)

const ALLOWED = [
  "git status", "git status -sb", "git status --porcelain", "git --no-pager status", "git status --untracked-files=no", "git status -uno",
  "git diff --stat", "git diff --stat HEAD~1", "git diff --name-only main...HEAD", "git diff --cached --stat", "git diff --stat -- src/a.ts",
  "git diff | head -n 200", "git diff -U5 HEAD | head -n 50", "git diff --stat -p | head -n 200",
  "git log -n 5", "git log -5", "git log -n5", "git log --oneline --max-count=20", "git log --oneline -n 10 -- src", "git log --format=%h -n 3",
  "git log -p -n 3 | head -n 200", "git log --patch --max-count=2 | head -n 20",
  "git show --stat HEAD | head -n 50", "git show -s HEAD | head -n 20", "git show --name-only HEAD | head -n 20", "git show HEAD | head -n 100",
  "git rev-parse --show-toplevel", "git rev-parse --abbrev-ref HEAD", "git rev-list --count HEAD", "git rev-list -n 10 HEAD", "git rev-list --max-count=100 HEAD",
  "git branch -a", "git branch -vv", "git branch --show-current", "git branch --list 'feat/*'", "git branch --contains abc123", "git branch --merged main",
  "git remote", "git worktree list", "git stash list", "git tag -l", "git tag --list 'v1.*'",
  "git blame -L 1,20 src/a.ts | head -n 20", "git blame src/a.ts | head -n 50", "git diff main..HEAD | head -n 100", "git diff --stat main...HEAD", "git diff --stat -- src/a.ts", "git diff --stat HEAD~1..HEAD",
  "git describe --tags", "git describe --always --abbrev=8",
  "gh pr view 5 --repo a/b | head -n 100", "gh pr view 5 | head -n 100", "gh pr view --json title,state", "gh pr view 5 -R a/b --comments | head -n 100", "gh pr list --limit 20", "gh pr list -L 20 --state open", "gh pr status", "gh pr checks 5",
  "gh pr diff 5 --name-only", "gh pr diff 5 | head -n 200", "gh issue view 3 | head -n 100", "gh issue list --limit 10", "gh run list --limit 5", "gh run view 1", "gh run view 1 --log-failed | head -n 100", "gh run view 1 --log | head -n 200",
  "gh repo view --json name", "gh repo view a/b | head -n 50", "gh auth status",
  "ls", "ls -la", "ls -lah src", "pwd", "git status | wc -l", "git status | head -n 5", "git status | head -n5", "git status | head -5", "git log -n 50 | tail -n 20", "git log -n 50 | tail -20", "git log -n 50 | tail -n20", "ls | wc -l | head -n 3",
  "git status | head", "git status | tail", "stat a.txt", "which node", "date", "date +%s", "date -u", "whoami", "uname -a",
  "git status && git diff --stat", "git status; git log -n 3", "git status || pwd", "git status | head -n 20", "git status && git diff | head -n 20",
  "  git   status  ", "git\tstatus", 'git log --author="fix: x" -n 5', "git log --author='A B' -n 5",
]

test("main is allowed each quick read-only command", () => {
  for (const command of ALLOWED) assert.deepEqual(run(command), { block: false }, command)
})

// [command, a pattern the block reason must match (the refused word or key)]
const REFUSED = [
  ["echo hi > f", />/], ["git status > f", />/], ["git status 2>&1", />/], ["git status >> f", />/], ["head -n 5 < f", /</],
  ["cp a b", /\bcp\b/], ["mv a b", /\bmv\b/], ["rm -r x", /\brm\b/], ["touch f", /\btouch\b/], ["mkdir d", /\bmkdir\b/], ["npm test", /\bnpm\b/], ["python3 -c 1", /python3/], ["sh -c ls", /\bsh\b/], ["bash -c ls", /\bbash\b/],
  ["git commit -m x", /commit/], ["git push", /push/], ["git add .", /\badd\b/], ["git checkout main", /checkout/], ["git reset --hard", /\breset\b/], ["git clean -fd", /\bclean\b/], ["git fetch", /fetch/], ["git pull", /\bpull\b/], ["git merge x", /\bmerge\b/], ["git rebase x", /rebase/], ["git apply p", /\bapply\b/], ["git am p", /\bam\b/], ["git restore f", /restore/], ["git switch x", /switch/], ["git cherry-pick x", /cherry-pick/], ["git revert x", /revert/],
  ["git stash", /stash/], ["git stash pop", /pop/], ["git stash drop", /drop/], ["git worktree add x", /\badd\b/], ["git worktree remove x", /remove/],
  ["git branch newname", /newname/], ["git branch -d x", /-d/], ["git branch -D x", /-D/], ["git branch -m a b", /-m/], ["git tag v1", /v1/], ["git tag -d v1", /-d/], ["git remote add o u", /\badd\b/], ["git remote set-url o u", /set-url/],
  ["git config --get remote.origin.url", /config/], ["git config --list", /config/], ["git config user.name x", /config/], ["git remote -v", /-v/], ["git remote --verbose", /--verbose/], ["git remote show origin", /show/],
  ["git show --stat HEAD", /git show/], ["git show -s HEAD", /git show/], ["git show --stat HEAD~1", /git show/], ["git blame -L 1,20 f", /git blame/], ["git blame f", /git blame/],
  ["tail -n 5 //dev/zero", /\/\/dev\/zero/], ["head -n 5 /./dev/zero", /\/dev\/zero/], ["wc -c ../../dev/zero", /dev\/zero/], ["head -n 5 a.txt", /head/], ["tail -n 5 a.txt", /tail/], ["wc -l a.txt", /\bwc\b/], ["head -n 5", /head/], ["tail -n 5", /tail/], ["wc -l", /\bwc\b/], ["head -n 5 && ls", /head/], ["ls ; head -n 5", /head/], ["ls || head -n 5", /head/], ["ls && wc -l", /\bwc\b/], ["ls | head -n 5 f", /head/], ["git status | wc -l a.txt", /a\.txt/],
  ["git diff /etc/passwd /etc/hosts", /\/etc\/passwd/], ["git diff --stat /tmp/a /tmp/b", /\/tmp\/a/], ["git diff --stat ../x ../y", /\.\.\/x/], ["git diff --stat -- ../x", /\.\.\/x/], ["git diff --stat a/../../b", /a\/\.\.\/\.\.\/b/], ["git diff --stat ..", /"\.\."/], ["git diff --stat -- /etc/hosts", /\/etc\/hosts/],
  ["gh pr view 5 --repo github.example.com/a/b", /github\.example\.com\/a\/b/], ["gh pr view 5 -R h/a/b", /h\/a\/b/], ["gh pr view https://ghe.example.com/a/b/pull/1", /ghe\.example\.com/], ["gh issue view https://ghe.example.com/a/b/issues/1", /ghe\.example\.com/], ["gh pr view git@ghe.example.com:a/b", /ghe\.example\.com/], ["gh repo view ghe.example.com/a/b --json name", /ghe\.example\.com\/a\/b/], ["gh repo view https://github.com/a/b --json name", /github\.com\/a\/b/],
  ["git diff --output=x", /--output=x/], ["git diff --output x", /--output/], ["git diff --outp=x", /--outp=x/], ["git diff --out=x", /--out=x/], ["git log -n 5 --output=x", /--output=x/], ["git diff --ext-diff", /--ext-diff/], ["git diff --ext", /--ext\b/], ["git diff --textconv", /--textconv/], ["git blame --open-files-in-pager", /--open-files-in-pager/], ["git grep -O x", /\bgrep\b/],
  ["git -c core.pager=x status", /-c/], ["git -C /x status", /-C/], ["git -C . status", /-C/], ["git --git-dir=x status", /--git-dir=x/], ["git --work-tree=x status", /--work-tree=x/], ["git --exec-path=x status", /--exec-path=x/], ["git --config-env=a=b status", /--config-env/], ["git --no-pager -C x status", /-C/], ["git --paginate status", /--paginate/],
  ["git log", /log/], ["git log --oneline", /log/], ["git log -n 500", /500/], ["git log -n 101", /101/], ["git log --max-count=1000", /1000/], ["git log -1000", /1000/], ["git log -n x", /\bx\b/], ["git log -n 5 -p", /patch|head/i], ["git log -n 5 --patch", /patch|head/i], ["git log -p -n 5 | head -n 500", /500/], ["git log -p -n 5 | head -n 5 | head -n 5", /\|/], ["git rev-list HEAD", /rev-list/], ["git rev-list -n 500 HEAD", /500/],
  ["git show HEAD", /show/], ["git show", /show/], ["git diff", /diff/], ["git diff HEAD~3", /diff/], ["git diff --stat -p", /patch|head/i], ["git diff | head -n 201", /201/], ["git diff | head -n 20 && git status", /head/], ["git diff; head -n 20 f", /head/], ["git diff | tail -n 20", /tail|head/], ["git diff | head", /head/], ["git diff | head -n 20 f", /head/], ["git ls-files", /ls-files/], ["git blame f", /blame/],
  ["gh pr diff 5", /diff/], ["gh run view 1 --log", /--log/], ["gh run view 1 --log-failed", /--log-failed/], ["gh pr view --web", /--web/], ["gh pr view -w", /-w/], ["gh pr checks 5 --watch", /--watch/], ["gh pr list --limit 500", /500/], ["gh repo view", /repo view/],
  ["gh api repos/a/b", /\bapi\b/], ["gh pr merge 5", /merge/], ["gh pr create", /create/], ["gh pr close 5", /close/], ["gh pr comment 5 -b x", /comment/], ["gh pr checkout 5", /checkout/], ["gh issue create", /create/], ["gh alias set a b", /alias/], ["gh extension install x", /extension/], ["gh auth login", /login/], ["gh auth status -t", /-t/], ["gh auth status --show-token", /--show-token/], ["gh run rerun 1", /rerun/], ["gh run watch 1", /watch/], ["gh run view 1 --web", /--web/], ["gh workflow run x", /workflow/], ["gh pr view 5 --template x", /--template/], ["gh pr view 5 --jq .a", /--jq/], ["gh", /gh/],
  ["sort -o o i", /sort/], ["sort f", /sort/], ["uniq a b", /uniq/], ["tee f", /tee/], ["find . -delete", /find/], ["find . -name x", /find/], ["rg x", /\brg\b/], ["cat f", /\bcat\b/], ["jq . f", /\bjq\b/], ["xargs ls", /xargs/], ["env", /\benv\b/], ["env git status", /\benv\b/], ["echo hi", /echo/], ["time git status", /\btime\b/], ["nice git status", /nice/], ["sudo ls", /sudo/], ["nohup ls", /nohup/], ["setsid ls", /setsid/], ["disown", /disown/], ["coproc ls", /coproc/], ["exec ls", /exec/], ["source x", /source/], [". x", /\./], ["export A=1", /export/], ["alias a=b", /alias/], ["unset A", /unset/], ["set -x", /\bset\b/], ["cd /x", /\bcd\b/], ["eval ls", /eval/], ["builtin ls", /builtin/], ["command ls", /command/], ["o2ctl mcp mount x -- sh", /o2ctl/], ["github pr list", /github/], ["gitlab mr list", /gitlab/],
  ["ls && cp x y", /\bcp\b/], ["git status; rm -r x", /\brm\b/], ["git status || rm x", /\brm\b/], ["git status | tee f", /tee/], ["git status |& cat", /&/], ["git status &", /&/], ["git status & git log -n 1", /&/], ["git status &>f", /&/], ["git status;", /empty/i], ["; git status", /empty/i], ["git status &&", /empty/i], ["git status ;; ls", /empty/i], ["| ls", /empty/i], ["", /empty|command/i],
  ["echo $(id)", /\$/], ["git log -n 1 --format=$HOME", /\$/], ["git status `id`", /`/], ["ls $HOME", /\$/], ['ls "$HOME"', /\$/], ["ls ${HOME}", /\$/], ["git status\nrm -rf x", /newline|control/i], ["git status\r", /control/i], ["git status\0", /control/i], ["git status\x1b", /control/i], ["ls (x)", /\(/], ["ls x)", /\)/], ["ls {a,b}", /\{/], ["ls }", /\}/], ["ls a\\ b", /\\/], ['ls "a\\"b"', /\\/],
  ["ls ~", /~/], ["ls ~/x", /~/], ["ls ~root", /~/], ["ls *", /\*/], ["ls a?", /\?/], ["ls [a]", /\[/], ["ls #x", /#/], ["ls !x", /!/], ['ls "a!b"', /!/], ["* status", /\*/], ["~/bin/git status", /~/],
  ["X=1 git status", /X=1/], ["GIT_PAGER=cat git status", /GIT_PAGER=cat/], ["git=x status", /git=x/],
  ['git log -n 1 --format="%h', /quote/i], ["git log -n 1 --format='%h", /quote/i], ['echo "a', /quote/i],
  ["tail -f a.txt", /-f/], ["tail -F a.txt", /-F/], ["tail --follow a.txt", /--follow/], ["tail -fn5 a.txt", /-fn5/], ["tail -nf5 a.txt", /-nf5/], ["tail -f -n 5 a.txt", /-f/], ["tail --pid=1 a", /--pid/], ["tail -n +5 a.txt", /\+5/], ["tail -n 500 a.txt", /500/], ["head -n 500 a.txt", /500/], ["head -n -5 a.txt", /-5/], ["head -c 100 a.txt", /-c/], ["head -qn5 a", /-qn5/], ["head -n 5 /dev/zero", /\/dev\/zero/], ["head --lines=5 a", /--lines/],
  ["date -s x", /-s/], ["date --set=x", /--set/], ["date 010112002026", /010112002026/], ["date -d @1", /-d/], ["ls -R", /-R/], ["ls --color=always", /--color/], ["wc -c /dev/zero", /\/dev\/zero/], ["stat -f x", /-f/], ["which -x y", /-x/], ["uname -x", /-x/], ["pwd x", /\bx\b/], ["whoami x", /\bx\b/],
  ["git status --no-pager", /--no-pager/], ["git --no-pager", /git/], ["git", /git/], ["git --version", /--version/], ["git help", /help/], ["git status -z; git frobnicate", /-z|frobnicate/], ["git log -n 1 --exec x", /--exec/], ["git diff -- --output=x", null], ["git st", /\bst\b/], ["/usr/bin/git status", /\/usr\/bin\/git/], ["./git status", /\.\/git/],
]

test("main is blocked on each refused form, and the reason names the word", () => {
  const wrong = []
  for (const [command, why] of REFUSED) {
    if (why === null) continue
    const r = run(command)
    const ok = r.block === true && [/Delegation gate/, why, /subagent/i].every((re) => re.test(r.reason))
    if (!ok) wrong.push({ command, want: String(why), got: r.reason ?? "allowed" })
  }
  assert.deepEqual(wrong, [])
})

test("after -- every word is a path: `git diff -- --output=x` is a pathspec, not a flag", () => {
  assert.equal(run("git diff --stat -- --output=x").block, false)
})

test("input keys: only command and timeout; every other key is refused and named", () => {
  for (const key of ["pty", "name", "notify", "ready", "cwd", "env", "async", "head", "tail", "background", "stdin", "shell"]) {
    const r = bash({ command: "git status", [key]: key === "pty" ? true : "x" })
    assert.equal(r.block, true, key)
    assert.match(r.reason, new RegExp(`\\b${key}\\b`), key)
  }
})

test("timeout must be a number from 1 to 60", () => {
  assert.equal(bash({ command: "git status", timeout: 30 }).block, false)
  assert.equal(bash({ command: "git status", timeout: 1 }).block, false)
  assert.equal(bash({ command: "git status", timeout: 60 }).block, false)
  for (const timeout of [600, 61, 0, -1, "30", NaN, Infinity, null, {}, [], true]) {
    const r = bash({ command: "git status", timeout })
    assert.equal(r.block, true, String(timeout))
    assert.match(r.reason, /timeout/)
  }
})

test("command must be a non-empty string of at most 1000 characters; the input must be a plain object", () => {
  for (const input of [{ command: "" }, { command: "   " }, {}, { command: 5 }, { command: null }, { command: ["git status"] }, { command: { a: 1 } }, null, undefined, "git status", 5, ["git status"]]) {
    const r = bash(input)
    assert.equal(r.block, true, JSON.stringify(input))
    assert.match(r.reason, /Delegation gate/)
  }
  const pad = "git status" + " ".repeat(990)
  assert.equal(pad.length, 1000)
  assert.equal(run(pad).block, false)
  const r = run(pad + " ")
  assert.equal(r.block, true)
  assert.match(r.reason, /1000/)
})

test("non-ASCII text is refused", () => {
  const r = run("git log -n 1 --grep=café")
  assert.equal(r.block, true)
  assert.match(r.reason, /non-ASCII/i)
})

test("off file name: refused for main with the gate on and with it off; a subagent keeps its own check", () => {
  const off = { exists: true, mtimeMs: NOW - HOUR }
  for (const over of [{}, { offFile: off }, { env: { OMP_DELEGATE_GATE: "off" } }]) {
    const r = run("git log -n 5 --grep=delegate-gate.off", over)
    assert.equal(r.block, true)
    assert.match(r.reason, /delegate-gate\.off/)
  }
  assert.equal(run("echo hi > ~/.omp/agent/delegate-gate.off", { agentKind: "sub" }).block, true)
  assert.equal(run("echo hi > f", { agentKind: "sub" }).block, false)
  assert.equal(run("rm -rf build && npm test", { agentKind: "sub" }).block, false)
  assert.equal(bash({ command: "ls", pty: true }, { agentKind: "sub" }).block, false)
})

test("gate off: an env or fresh off file gives main its old unrestricted bash back; expired or future-dated files do not", () => {
  const fresh = { exists: true, mtimeMs: NOW - HOUR }
  assert.equal(run("echo hi > f", { env: { OMP_DELEGATE_GATE: "off" } }).block, false)
  assert.equal(run("echo hi > f", { offFile: fresh }).block, false)
  assert.equal(bash({ command: "ls", pty: true }, { offFile: fresh }).block, false)
  for (const offFile of [{ exists: true, mtimeMs: NOW - 13 * HOUR }, { exists: true, mtimeMs: NOW + 5 * HOUR }]) {
    const r = run("echo hi > f", { offFile })
    assert.equal(r.block, true)
    assert.match(r.reason, /expired|future/)
    assert.equal(run("git status", { offFile }).block, false)
  }
})

test("a missing agent kind is treated as main, and the reason says so", () => {
  assert.equal(run("git status", { agentKind: undefined }).block, false)
  const r = run("echo hi > f", { agentKind: undefined })
  assert.equal(r.block, true)
  assert.match(r.reason, /could not be determined/)
})

test("MAIN_TOOLS lists bash", () => {
  assert.ok(MAIN_TOOLS.includes("bash"))
})

test("other tools are still blocked for main (eval, mounted commands as tools)", () => {
  for (const tool of ["eval", "github", "gitlab", "debug", "ssh", "ast_edit", "find"]) assert.equal(bash({ command: "ls" }, { tool }).block, true, tool)
})

const FULL = ["read", "glob", "grep", "task", "wait", "todo", "ask", "recall", "reflect", "retain", "context_notes", "new_context", "write", "edit", "bash", "eval", "github"]
function fakePi(all = FULL) {
  const handlers = {}
  const state = { active: [...all], sets: [] }
  const pi = {
    on: (name, fn) => void (handlers[name] = fn),
    getActiveTools: () => [...state.active],
    getAllTools: () => all.map((name) => ({ name })),
    setActiveTools: async (names) => {
      state.sets.push([...names])
      state.active = [...names]
    },
  }
  return { pi, handlers, state }
}
const tmpOff = () => join(mkdtempSync(join(tmpdir(), "gate-bash-")), "delegate-gate.off")
const agent = (kind) => ({ agent: { kind, id: "x", name: kind } })
const call = (input) => ({ type: "tool_call", toolName: "bash", toolCallId: "t1", input })

test("wiring: the main agent's active tools include bash; a runtime without bash does not get it added", async () => {
  const withBash = fakePi()
  makeExtension({ env: {}, offFile: tmpOff() })(withBash.pi)
  await withBash.handlers.session_start({}, agent("main"))
  assert.ok(withBash.state.active.includes("bash"))
  assert.ok(!withBash.state.active.includes("eval"))
  const without = fakePi(FULL.filter((n) => n !== "bash"))
  makeExtension({ env: {}, offFile: tmpOff() })(without.pi)
  await without.handlers.session_start({}, agent("main"))
  assert.ok(!without.state.active.includes("bash"))
})

test("wiring: tool_call allows main git status, blocks main echo > f, passes a subagent, and an input that throws blocks main only", async () => {
  const off = tmpOff()
  const { pi, handlers } = fakePi()
  makeExtension({ env: {}, offFile: off })(pi)
  const onCall = handlers.tool_call
  assert.equal(await onCall(call({ command: "git status" }), agent("main")), undefined)
  const blocked = await onCall(call({ command: "echo hi > f" }), agent("main"))
  assert.equal(blocked.block, true)
  assert.match(blocked.reason, /^\[delegate-gate\]/)
  assert.equal(await onCall(call({ command: "echo hi > f" }), agent("sub")), undefined)
  const hostile = { get command() { throw new Error("bad getter") } }
  assert.equal((await onCall(call(hostile), agent("main"))).block, true)
  assert.equal(await onCall(call(hostile), agent("sub")), undefined)
  assert.equal((await onCall(call({ command: "echo hi > f" }), undefined)).block, true)
  writeFileSync(off, "")
  assert.equal(await onCall(call({ command: "echo hi > f" }), agent("main")), undefined)
  const old = new Date(Date.now() - 13 * HOUR)
  utimesSync(off, old, old)
  assert.equal((await onCall(call({ command: "echo hi > f" }), agent("main"))).block, true)
  unlinkSync(off)
})

// The one file argument `wc` may take: the reply length is counted from a draft in the session's local:// store.
test("wc -m counts one local:// draft", () => {
  for (const command of ["wc -m local://reply-draft.md", "wc -m local://drafts/reply_1.txt"]) {
    assert.deepEqual(run(command), { block: false }, command)
  }
})

test("every wider form of the draft count is refused", () => {
  for (const command of [
    "wc -m reply.md", "wc -m /etc/passwd", "wc -m agent://a", "wc -m skill://x/SKILL.md", "wc -m file:///etc/passwd", "wc -m LOCAL://a",
    "wc -c local://a", "wc -l local://a", "wc local://a", "wc -ml local://a", "wc -m -l local://a", "wc --chars local://a", "wc -m -- local://a",
    "wc -m local://a local://b", "wc -m local://a b", "wc -m local://a /etc/passwd",
    "wc -m local://../a", "wc -m local://a/../b", "wc -m local://a/..", "wc -m local:///etc/passwd", "wc -m local://.hidden", "wc -m local://a/", "wc -m local://",
    "wc -m local://a%2e%2e", "wc -m local://a:1", "wc -m local://a?x=1", "wc -m local://*", "wc -m local://$X", "wc -m local://$(id)", "wc -m local://`id`",
    "wc -m 'local://a'", "wc  -m local://a", "wc -m local://a ", " wc -m local://a",
    "wc -m local://a | cat", "wc -m local://a && ls", "wc -m local://a; ls", "ls; wc -m local://a", "wc -m local://a > b", "wc -m < local://a",
    "wc -m local://a\nls", "wc -m local://a &", `wc -m local://${"a".repeat(200)}`,
  ]) assert.equal(run(command).block, true, JSON.stringify(command))
  // the off file's name stays refused, and the other input rules still apply
  assert.equal(run("wc -m local://delegate-gate.off").block, true)
  assert.equal(bash({ command: "wc -m local://a", cwd: "/" }).block, true)
  assert.equal(bash({ command: "wc -m local://a", pty: true }).block, true)
})
