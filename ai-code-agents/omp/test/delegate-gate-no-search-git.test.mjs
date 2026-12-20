// Review follow-up to delegate-gate-no-search.test.mjs: git pathspecs, tree targets and revision searches can
// list or match file names too, and omp adds null/false helper keys to every bash call. Inputs are plain data.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { decideGate } = await import(join(ompRoot, "extensions/delegate-gate/decide.ts"))
const { makeExtension } = await import(join(ompRoot, "extensions/delegate-gate/index.ts"))

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0)
const bash = (input, over) => decideGate({ tool: "bash", input, agentKind: "main", offFile: { exists: false }, env: {}, now: NOW, ...over })
const run = (command, over) => bash({ command }, over)
const EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

const REFUSED = [
  // pathspec globs and magic, with and without --, in every command that takes paths
  "git diff --name-only HEAD~5 HEAD -- '*pattern*'", "git diff --name-only HEAD~5 HEAD '*pattern*'", `git diff --name-only ${EMPTY} HEAD -- '*.ts'`, "git diff --stat -- 'src/*.ts'", "git diff --name-only -- 'src/?.ts'", "git diff --name-only -- 'src/[ab].ts'",
  "git log -n 100 --name-only --pretty=format: -- '*.ts'", "git log -n 5 -- 'src/*'", "git log -n 5 '*.ts'", "git log -n 5 --oneline -- ':(glob)**/*.ts'", "git log -n 5 -- ':!src'", "git log -n 5 -- ':/'",
  "git show HEAD --stat -- '*.ts'", "git show HEAD --name-only -- ':(top)x'", "git blame HEAD -- '*.ts' | head -n 5", "git status -- '*.ts'", "git status -s ':(glob)**'",
  // tree targets
  "git show HEAD:", "git show HEAD:src | head -n 20", "git show HEAD:src/ | head -n 20", "git show HEAD~2:README.md | head -n 20", "git show main:README.md | head -n 20", "git show :README.md | head -n 20", "git show 'HEAD^{tree}' | head -n 20",
  "git diff --name-only HEAD:src HEAD~1:src", "git log -n 5 HEAD:src", "git rev-parse HEAD:src", "git rev-parse 'HEAD^{tree}'", "git rev-list -n 5 HEAD:src",
  `git diff --name-only ${EMPTY} HEAD`, `git diff --name-only ${EMPTY}..HEAD`, `git diff --stat ${EMPTY}...HEAD`, "git diff --name-only 4b825dc HEAD", "git show 4b825dc642cb | head -n 5", "git diff --stat 6ef19b41225c HEAD",
  "git log -n 1 --format=%T", "git log -n 1 --format=%t", "git show HEAD --format=%T --no-patch | head -n 5", "git log -n 1 --pretty=raw", "git show HEAD --format=raw | head -n 5",
  // text searches through revisions
  "git show ':/fix'", "git log -n 5 ':/fix'", "git log -n 5 'HEAD^{/fix}'", "git show 'HEAD^{/fix}' --stat", "git log -n 5 'main@{/x}'",
  "git blame -L '/foo/,+5' src/a.ts | head -n 20", "git blame -L '/foo/,/bar/' src/a.ts | head -n 20", "git blame -L ':funcname' src/a.ts | head -n 20", "git blame -L '^/x/,5' src/a.ts | head -n 5",
]

test("main: git pathspec globs, tree targets and revision text searches are refused, with the lookup hint", () => {
  for (const command of REFUSED) {
    const r = run(command)
    assert.equal(r.block, true, command)
    assert.match(r.reason, /codebase-locator/, command)
  }
})

test("main: the git and gh forms it needs to coordinate stay allowed", () => {
  for (const command of [
    "git status", "git status -sb", "git diff --stat", "git diff --stat origin/main...HEAD", "git diff --name-only main..branch", "git diff --stat HEAD~1..HEAD", "git diff -- path/to/file | head -n 100", "git diff --stat -- path/to/file",
    "git log -n 5", "git log -n 5 -- path/to/file", "git log -n 5 --oneline -- src", "git show abc1234 --stat | head -n 50", "git show HEAD --stat | head -n 50", "git show HEAD~2 --stat | head -n 50",
    "git blame -L 1,20 src/a.ts | head -n 20", "git blame -L 5,+10 src/a.ts | head -n 20", "git blame -L 5, src/a.ts | head -n 20", "git rev-parse HEAD", "git rev-parse --abbrev-ref HEAD", "git rev-list --count HEAD", "git log -n 5 --format=%h",
    "git log -n 5 --author='A B'", "git branch --list 'feat/*'", "git tag -l 'v1.*'", "gh pr view 5 --json state", "gh pr view 5 | head -n 100", "gh pr list --limit 20", "gh pr checks 5", "gh pr diff 5 --name-only", "gh issue view 3 | head -n 100", "gh run view 1",
  ]) assert.deepEqual(run(command), { block: false }, command)
})

test("subagents still get every git form", () => {
  for (const command of ["git diff --name-only HEAD~5 HEAD -- '*.ts'", "git show HEAD:src", "git log -n 5 ':/fix'", "git blame -L '/x/,+3' f", "git log -n 1 --format=%T", "git ls-files"]) assert.equal(run(command, { agentKind: "sub" }).block, false, command)
})

test("bash input keys: omp's helper keys are accepted when absent, null or false; truthy and unknown keys are refused by name", () => {
  const OK = [{}, { pty: false }, { pty: null }, { notify: null }, { name: null }, { ready: null }, { pty: false, notify: null, name: null, ready: null, timeout: 30 }, { notify: false }]
  for (const extra of OK) assert.deepEqual(bash({ command: "git status", ...extra }), { block: false }, JSON.stringify(extra))
  for (const [extra, key] of [[{ pty: true }, "pty"], [{ pty: "yes" }, "pty"], [{ pty: 1 }, "pty"], [{ notify: "done" }, "notify"], [{ name: "x" }, "name"], [{ ready: "ok" }, "ready"], [{ cwd: "/x" }, "cwd"], [{ cwd: null }, "cwd"], [{ env: null }, "env"], [{ pty: false, extra: false }, "extra"]]) {
    const r = bash({ command: "git status", ...extra })
    assert.equal(r.block, true, JSON.stringify(extra))
    assert.match(r.reason, new RegExp(`"${key}"`), JSON.stringify(extra))
  }
  assert.equal(bash({ command: "grep x f", pty: false, notify: null }).block, true)
})

test("wiring: a relative directory read is judged against the session folder (ctx.cwd), not the process folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-cwd-"))
  mkdirSync(join(dir, "pkgdir"))
  writeFileSync(join(dir, "f.txt"), "x")
  const handlers = {}
  makeExtension({ env: {}, offFile: join(dir, "delegate-gate.off") })({ on: (n, f) => void (handlers[n] = f) })
  const main = { agent: { kind: "main" }, cwd: dir }
  const call = (path, ctx) => handlers.tool_call({ type: "tool_call", toolName: "read", toolCallId: "t", input: { path } }, ctx)
  assert.equal((await call("pkgdir", main)).block, true)
  assert.equal((await call("pkgdir:1-5", main)).block, true)
  assert.equal(await call("f.txt", main), undefined)
  assert.equal(await call("pkgdir", { agent: { kind: "sub" }, cwd: dir }), undefined)
})
