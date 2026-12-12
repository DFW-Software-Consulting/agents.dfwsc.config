// Unit tests for the delegate-gate plugin: the primary session may not write files.
// Commands and inputs are plain data passed to decideGate/isShellWrite; nothing is executed.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ocRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { decideGate, isShellWrite, shellWriteTargets, offSwitchState, makeSetup, defaultWritablePaths } = await import(join(ocRoot, "plugins/delegate-gate/index.ts"))
const { readOffFile } = await import(join(ocRoot, "plugins/delegate-gate/off-switch.ts"))

const HOME = "/home/someone"
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0)
const HOUR = 3600 * 1000
const writablePaths = [`${HOME}/.opencode/memory`, `${HOME}/.opencode/plan`, "/tmp"]
const gate = (over) =>
  decideGate({
    tool: "write",
    input: { filePath: "/repo/src/a.ts", content: "x" },
    isPrimary: true,
    offFile: { exists: false },
    env: {},
    now: NOW,
    writablePaths,
    cwd: "/repo",
    home: HOME,
    ...over,
  })

test("primary session write, edit and patch are blocked with delegation and off-switch guidance", () => {
  for (const [tool, input] of [
    ["write", { filePath: "/repo/a.txt", content: "x" }],
    ["edit", { filePath: "/repo/a.txt", oldString: "a", newString: "b" }],
    ["patch", { patchText: "*** Begin Patch\n*** Update File: /repo/a.txt\n@@\n-a\n+b\n*** End Patch" }],
    ["apply_patch", { patchText: "*** Begin Patch\n*** Add File: /repo/new.txt\n+x\n*** End Patch" }],
  ]) {
    const result = gate({ tool, input })
    assert.equal(result.block, true, tool)
    assert.match(result.reason, /subagent/i)
    assert.match(result.reason, /delegate-gate\.off/)
    assert.match(result.reason, /OPENCODE_DELEGATE_GATE=off/)
  }
})

test("subagent session is never blocked", () => {
  assert.equal(gate({ isPrimary: false }).block, false)
  assert.equal(gate({ isPrimary: false, tool: "shell", input: { command: "echo hi > /repo/out.txt" } }).block, false)
})

test("a failed session lookup is treated as primary and the message says so", () => {
  const result = gate({ lookupFailed: true })
  assert.equal(result.block, true)
  assert.match(result.reason, /could not be determined|lookup/i)
})

test("read-only tools and read-only shell stay allowed for the primary", () => {
  assert.equal(gate({ tool: "read", input: { filePath: "/repo/a.ts" } }).block, false)
  assert.equal(gate({ tool: "grep", input: { pattern: "x" } }).block, false)
  assert.equal(gate({ tool: "subagent", input: { agent: "executor", prompt: "do it" } }).block, false)
  for (const command of [
    "git status --short",
    "ls -la | head",
    "cat a.txt | grep foo > /dev/null",
    "echo hi 2>&1",
    "node --test test/*.test.mjs 2>/dev/null",
    "sed -n '1,5p' a.txt",
    "sed 's/a/b/' a.txt",
    "perl -ne 'print if /x/' a.txt",
    "awk '{print $1}' a.txt",
    "grep -r '>' src",
    "cp a b && mv b c && mkdir d && touch e && rm f",
    "git diff > /dev/null",
    "if [ 1 -gt 0 ]; then echo ok; fi",
  ]) {
    assert.equal(isShellWrite(command), false, command)
    assert.equal(gate({ tool: "shell", input: { command } }).block, false, command)
  }
})

test("each shell write class is blocked for the primary", () => {
  for (const command of [
    "echo hi > /repo/out.txt",
    "echo hi >> /repo/out.txt",
    "echo hi >| /repo/out.txt",
    "echo hi &> /repo/out.txt",
    "echo hi 2> /repo/err.txt",
    "cat a.txt >out.txt",
    "ls | tee /repo/out.txt",
    "ls | tee -a /repo/out.txt",
    "sed -i 's/a/b/' /repo/f",
    "sed -i.bak 's/a/b/' /repo/f",
    "sed -ni 's/a/b/p' /repo/f",
    "sed --in-place 's/a/b/' /repo/f",
    "perl -pi -e 's/a/b/' /repo/f",
    "perl -i.bak -pe 's/a/b/' /repo/f",
    "awk -i inplace '{print}' /repo/f",
    "gawk -i inplace '{print}' /repo/f",
    "bash -c 'echo hi > /repo/out.txt'",
    "sh -c \"printf x > /repo/out.txt\"",
    "eval 'echo hi > /repo/out.txt'",
    "cd /repo && echo hi > out.txt",
    "git status; echo hi > /repo/out.txt",
    "cat <<EOF > /repo/out.txt\nhello\nEOF",
    "W=/repo; echo hi > $W/out.txt",
    "echo hi > ~/notes.txt",
  ]) {
    assert.equal(isShellWrite(command), true, command)
    const result = gate({ tool: "shell", input: { command } })
    assert.equal(result.block, true, command)
    assert.match(result.reason, /delegate/i)
  }
})

test("heredoc body text is not mistaken for a redirect", () => {
  assert.equal(isShellWrite("cat <<EOF\nuse a > b\nEOF"), false)
})

test("writes to the plan directory, memory directory and temp directory are allowed for the primary", () => {
  for (const filePath of [`${HOME}/.opencode/plan/p.md`, `${HOME}/.opencode/memory/m.md`, "/tmp/scratch/x.txt"]) {
    assert.equal(gate({ filePath, input: { filePath } }).block, false, filePath)
  }
  for (const command of [`echo x > ${HOME}/.opencode/plan/p.md`, `tee ${HOME}/.opencode/memory/m.md`, "echo x > /tmp/x.txt", "sed -i s/a/b/ /tmp/x.txt"]) {
    assert.equal(gate({ tool: "shell", input: { command } }).block, false, command)
  }
  assert.equal(gate({ input: { filePath: `${HOME}/.opencode/plan/../../.ssh/authorized_keys` } }).block, true)
  assert.equal(gate({ input: { filePath: `${HOME}/.opencode/memory-evil/x` } }).block, true)
  assert.equal(gate({ tool: "shell", input: { command: `echo x > ${HOME}/.opencode/plan/p.md > /repo/y` } }).block, true)
})

test("shellWriteTargets reports the redirect and tee targets", () => {
  assert.deepEqual(shellWriteTargets("echo a > /repo/a; ls | tee /repo/b"), ["/repo/a", "/repo/b"])
})

test("off file: fresh disables the gate, expired is ignored and noted, env also disables", () => {
  const fresh = { exists: true, mtimeMs: NOW - 2 * HOUR }
  const expired = { exists: true, mtimeMs: NOW - 13 * HOUR }
  assert.equal(gate({ offFile: fresh }).block, false)
  const stale = gate({ offFile: expired })
  assert.equal(stale.block, true)
  assert.match(stale.reason, /expired/i)
  assert.equal(gate({ env: { OPENCODE_DELEGATE_GATE: "off" } }).block, false)
  assert.equal(gate({ env: { OPENCODE_DELEGATE_GATE: "on" } }).block, true)
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW - 12 * HOUR + 1000 }, NOW), "active")
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW - 12 * HOUR - 1000 }, NOW), "expired")
  assert.equal(offSwitchState({ exists: false }, NOW), "none")
})

test("a patch whose paths cannot be read is blocked, not waved through", () => {
  assert.equal(gate({ tool: "patch", input: { patchText: "garbage" } }).block, true)
  assert.equal(gate({ tool: "write", input: {} }).block, true)
})

// ---- review fixes ------------------------------------------------------------

const blockedShell = (command, over = {}) => gate({ tool: "shell", input: { command }, ...over })

test("a double-quoted variable in a write target is resolved, and an unresolvable target is blocked", () => {
  assert.deepEqual(shellWriteTargets('W=/repo; echo x > "$W/f"', HOME), ["/repo/f"])
  for (const command of [
    'echo x > "$HOME/.bashrc"',
    'W=/repo; echo x > "$W/f"',
    'tee "$f"',
    'echo x > "$SOME_UNKNOWN/file"',
    "echo > $(mktemp)",
    "echo x > `mktemp`",
    "echo x > ${A:-b}/f",
    "echo x > '$HOME/.opencode/plan/x'",
  ]) {
    assert.equal(isShellWrite(command, () => false, HOME), true, command)
    assert.equal(blockedShell(command).block, true, command)
  }
  assert.equal(blockedShell('W=/tmp; echo x > "$W/f"').block, false)
  assert.equal(blockedShell(`echo x > "$HOME/.opencode/memory/m.md"`).block, false)
  assert.match(blockedShell('echo x > "$SOME_UNKNOWN/file"').reason, /SOME_UNKNOWN/)
})

test("heredoc markers inside quotes or arithmetic do not hide later lines", () => {
  for (const command of [
    "echo '<<X'\necho hi > /repo/f",
    'echo "<<X"\necho hi > /repo/f',
    "echo $((1<<n))\necho hi > /repo/f",
    "(( x = 1<<n ))\necho hi > /repo/f",
    "cat <<EOF\necho hi > /repo/f",
    "cat <<EOF\nbody\nEOF\necho hi > /repo/f",
    "cat <<A <<B\nx\nA\ny\nB\necho hi > /repo/f",
  ]) {
    assert.equal(blockedShell(command).block, true, command)
  }
  assert.equal(blockedShell("cat <<'EOF' > /tmp/x\nuse a > /repo/b\nEOF").block, false)
  assert.equal(blockedShell("cat <<-EOF\n\tuse a > b\n\tEOF").block, false)
})

test("an off file dated in the future is invalid beyond a 60 second skew", () => {
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW + 30 * 1000 }, NOW), "active")
  assert.notEqual(offSwitchState({ exists: true, mtimeMs: NOW + 61 * 1000 }, NOW), "active")
  assert.notEqual(offSwitchState({ exists: true, mtimeMs: NOW + 400 * 24 * HOUR }, NOW), "active")
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW - 12 * HOUR }, NOW), "expired")
  const result = gate({ offFile: { exists: true, mtimeMs: NOW + 400 * 24 * HOUR } })
  assert.equal(result.block, true)
  assert.match(result.reason, /future|invalid/i)
})

test("command substitution contents are scanned and export counts as an assignment", () => {
  for (const command of [
    'echo "$(cat a > /repo/f)"',
    "echo $(cat a > /repo/f)",
    "echo `cat a > /repo/f`",
    'echo "`cat a > /repo/f`"',
    "echo $(echo $(cat a > /repo/f))",
    "export F=/repo/x; echo > $F",
    "export F=/repo/x G=/repo/y; echo > $G",
  ]) {
    assert.equal(blockedShell(command).block, true, command)
  }
  for (const command of ['echo "$(cat a)"', "echo $(ls | grep x)", 'echo "$(date)" > /tmp/x', "export F=/tmp/x; echo > $F"]) {
    assert.equal(blockedShell(command).block, false, command)
  }
})

test("comparison operators in [[ ]] and (( )) are not writes", () => {
  for (const command of ["[[ a > b ]]", "(( a > b ))", "if [[ $a > $b ]]; then echo ok; fi", "[[ a < b ]] && echo ok", "(( a > b )) && echo ok", "((i>0)); echo ok"]) {
    assert.equal(isShellWrite(command), false, command)
    assert.equal(blockedShell(command).block, false, command)
  }
  assert.equal(blockedShell("[[ a > b ]] && echo x > /repo/f").block, true)
  assert.equal(blockedShell("(( a > b )); echo x > /repo/f").block, true)
  assert.equal(blockedShell("test a > b").block, true)
})

test("relative targets resolve against the tool call workdir, and a cd makes them unresolved", () => {
  assert.equal(blockedShell("echo hi > out.txt", { input: { command: "echo hi > out.txt", workdir: "/tmp/work" } }).block, false)
  assert.equal(blockedShell("echo hi > out.txt", { input: { command: "echo hi > out.txt", workdir: "/repo" } }).block, true)
  assert.equal(blockedShell("echo hi > out.txt", { input: { command: "echo hi > out.txt", cwd: "/tmp/work" } }).block, false)
  assert.equal(blockedShell("echo hi > out.txt", { cwd: "/tmp/w" }).block, false)
  for (const command of ["cd /tmp && echo x > out.txt", "pushd /tmp; echo x > out.txt", "(cd /tmp; echo x > out.txt)", "cd /tmp && tee out.txt"]) {
    const result = blockedShell(command, { cwd: "/tmp/w" })
    assert.equal(result.block, true, command)
    assert.match(result.reason, /absolute path/i, command)
    assert.match(result.reason, /delegate/i, command)
  }
  assert.equal(blockedShell("cd /tmp && echo x > /tmp/out.txt").block, false)
})

test("a symlink under an allowed directory that points elsewhere is not allowed", () => {
  const root = mkdtempSync(join(tmpdir(), "gate-link-"))
  const allowedDir = join(root, "allowed")
  const repo = join(root, "repo")
  mkdirSync(allowedDir)
  mkdirSync(repo)
  symlinkSync(repo, join(allowedDir, "link"))
  symlinkSync(join(repo, "not-yet"), join(allowedDir, "dangling"))
  const opts = { writablePaths: [allowedDir], cwd: allowedDir }
  assert.equal(gate({ ...opts, input: { filePath: join(allowedDir, "link", "f") } }).block, true)
  assert.equal(gate({ ...opts, input: { filePath: join(allowedDir, "dangling") } }).block, true)
  assert.equal(gate({ ...opts, tool: "shell", input: { command: `echo x > ${allowedDir}/link/f` } }).block, true)
  assert.equal(gate({ ...opts, input: { filePath: join(allowedDir, "fresh", "f") } }).block, false)
  assert.equal(gate({ ...opts, input: { filePath: join(allowedDir, "..", "repo", "f") } }).block, true)
  assert.equal(gate({ ...opts, input: { filePath: `${allowedDir}-evil/f` } }).block, true)
})

test("readOffFile treats a directory and a missing path as absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-off-"))
  assert.deepEqual(readOffFile(dir), { exists: false })
  assert.deepEqual(readOffFile(join(dir, "nope")), { exists: false })
  writeFileSync(join(dir, "f"), "")
  assert.equal(readOffFile(join(dir, "f")).exists, true)
})

// ---- wiring through a fake ctx ------------------------------------------------

function fakeCtx(sessions) {
  const hooks = {}
  const calls = []
  const ctx = {
    tool: { hook: async (name, fn) => void (hooks[`tool:${name}`] = fn) },
    session: {
      hook: async (name, fn) => void (hooks[`session:${name}`] = fn),
      get: async ({ sessionID }) => {
        calls.push(sessionID)
        const s = sessions(sessionID)
        if (s instanceof Error) throw s
        return s
      },
    },
  }
  return { ctx, hooks, calls }
}
const tmpOff = () => join(mkdtempSync(join(tmpdir(), "gate-wire-")), "delegate-gate.off")

test("wiring: primary gets one reminder from the context hook, a child gets none", async () => {
  const { ctx, hooks } = fakeCtx((id) => (id === "child" ? { id, parentID: "main" } : { id }))
  await makeSetup({ env: {}, offFile: tmpOff() })(ctx)
  const primary = { sessionID: "main", system: [] }
  await hooks["session:context"](primary)
  assert.equal(primary.system.length, 1)
  assert.match(primary.system[0].text, /coordinator/i)
  const child = { sessionID: "child", system: [] }
  await hooks["session:context"](child)
  assert.equal(child.system.length, 0)
})

test("wiring: execute.before blocks a primary write and lets a child write through", async () => {
  const { ctx, hooks } = fakeCtx((id) => (id === "child" ? { id, parentID: "main" } : { id }))
  await makeSetup({ env: {}, offFile: tmpOff() })(ctx)
  const run = hooks["tool:execute.before"]
  await assert.rejects(() => run({ tool: "write", input: { filePath: "/repo/a" }, sessionID: "main" }), /delegate-gate/)
  await run({ tool: "write", input: { filePath: "/repo/a" }, sessionID: "child" })
  await run({ tool: "read", input: { filePath: "/repo/a" }, sessionID: "main" })
  await assert.rejects(() => run({ tool: "shell", input: { command: "echo x > /repo/a" }, sessionID: "main" }), /delegate-gate/)
})

test("wiring: a failed session lookup blocks with the could-not-determine wording and is not cached", async () => {
  let fail = true
  const { ctx, hooks, calls } = fakeCtx((id) => (fail ? new Error("boom") : { id, parentID: "main" }))
  await makeSetup({ env: {}, offFile: tmpOff() })(ctx)
  const run = hooks["tool:execute.before"]
  await assert.rejects(() => run({ tool: "write", input: { filePath: "/repo/a" }, sessionID: "s1" }), /could not be determined/)
  fail = false
  await run({ tool: "write", input: { filePath: "/repo/a" }, sessionID: "s1" })
  assert.equal(calls.length, 2)
  await assert.rejects(() => run({ tool: "write", input: { filePath: "/repo/a" } }), /could not be determined/)
})

test("wiring: only a child result is cached, a primary answer is looked up again, and the cache is bounded", async () => {
  const kind = { value: "primary" }
  const { ctx, hooks, calls } = fakeCtx((id) => (kind.value === "child" ? { id, parentID: "main" } : { id }))
  await makeSetup({ env: {}, offFile: tmpOff() })(ctx)
  const run = hooks["tool:execute.before"]
  const write = (sessionID) => run({ tool: "write", input: { filePath: "/repo/a" }, sessionID })
  await assert.rejects(() => write("p1"), /delegate-gate/)
  kind.value = "child"
  await write("p1") // the session gained a parent: a stale primary answer must not stick
  await write("p1")
  assert.equal(calls.filter((c) => c === "p1").length, 2)
  for (let n = 0; n < 600; n++) await write(`c${n}`)
  const before = calls.length
  await write("c599")
  assert.equal(calls.length, before)
  await write("c0") // evicted, looked up again
  assert.equal(calls.length, before + 1)
})

// ---- round 2: subagent safety, comments, wrapped commands, perl flags ---------------

test("a child session is never rejected when the cwd or home lookup throws; a primary write still blocks", async () => {
  const boom = () => {
    throw new Error("cwd gone")
  }
  const { ctx, hooks } = fakeCtx((id) => (id === "child" ? { id, parentID: "main" } : { id }))
  await makeSetup({ env: {}, offFile: tmpOff(), cwd: boom, home: boom })(ctx)
  const run = hooks["tool:execute.before"]
  await run({ tool: "write", input: { filePath: "/repo/a" }, sessionID: "child" })
  await run({ tool: "shell", input: { command: "echo x > rel.txt" }, sessionID: "child" })
  await assert.rejects(() => run({ tool: "write", input: { filePath: "/repo/a" }, sessionID: "main" }), /delegate-gate/)
  await assert.rejects(() => run({ tool: "shell", input: { command: "echo x > rel.txt" }, sessionID: "main" }), /delegate-gate/)
})

test("a child session works when the working directory was deleted (real process.cwd failure)", () => {
  const script = `
    import { mkdtempSync, rmdirSync } from "node:fs"
    import { tmpdir } from "node:os"
    import { join } from "node:path"
    const { makeSetup } = await import(${JSON.stringify(join(ocRoot, "plugins/delegate-gate/index.ts"))})
    const hooks = {}
    const ctx = {
      tool: { hook: async (n, f) => void (hooks[n] = f) },
      session: { hook: async () => {}, get: async ({ sessionID }) => (sessionID === "child" ? { id: sessionID, parentID: "main" } : { id: sessionID }) },
    }
    await makeSetup({ env: {}, offFile: ${JSON.stringify(join(tmpdir(), "gate-no-such-off-file"))} })(ctx)
    const dir = mkdtempSync(join(tmpdir(), "gate-gone-"))
    process.chdir(dir)
    rmdirSync(dir)
    let threw = false
    try { process.cwd() } catch { threw = true }
    if (!threw) throw new Error("setup: cwd did not throw")
    await hooks["execute.before"]({ tool: "write", input: { filePath: "/repo/a" }, sessionID: "child" })
    await hooks["execute.before"]({ tool: "shell", input: { command: "echo x > rel.txt" }, sessionID: "child" })
    let blocked = false
    try { await hooks["execute.before"]({ tool: "shell", input: { command: "echo x > rel.txt" }, sessionID: "main" }) } catch { blocked = true }
    if (!blocked) throw new Error("primary relative write was not blocked")
  `
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", cwd: tmpdir() })
  assert.equal(r.status, 0, r.stderr)
})

test("shell comments: # at the start of a word is ignored, # inside a word or quotes is not", () => {
  assert.equal(isShellWrite("# don't do this\necho x > /repo/f"), true)
  assert.equal(isShellWrite("git status # a -> b"), false)
  assert.equal(isShellWrite("echo a#b > /repo/f"), true)
  assert.equal(isShellWrite('echo "# not a comment" > /repo/f'), true)
  assert.equal(isShellWrite("echo '#' ; ls"), false)
  assert.equal(isShellWrite("echo hi # > /repo/f"), false)
  assert.equal(isShellWrite("echo ${#PATH} > /repo/f"), true)
})

test("wrapped writers are detected through find -exec, xargs, timeout, stdbuf, sudo, env, nice and friends", () => {
  for (const command of [
    "find . -name '*.ts' -exec sed -i s/a/b/ {} \\;",
    "find . -name '*.ts' -exec sed -i s/a/b/ {} +",
    "ls | xargs sed -i s/a/b/",
    "ls | xargs -n 1 -P 4 sed -i s/a/b/",
    "ls | xargs -I{} tee {}",
    "sudo -u root tee /repo/f",
    "timeout 5 tee /repo/f",
    "timeout -s KILL 5 tee /repo/f",
    "stdbuf -oL tee /repo/f",
    "stdbuf -o L tee /repo/f",
    "env X=1 sed -i s/a/b/ /repo/f",
    "nice -n 5 tee /repo/f",
    "nohup perl -pi -e s/a/b/ /repo/f",
    "time sed -i s/a/b/ /repo/f",
    "command tee /repo/f",
    "sudo env X=1 timeout 5 tee /repo/f",
  ]) {
    assert.equal(isShellWrite(command), true, command)
  }
  for (const command of [
    "find . -name '*.ts' -exec grep -n foo {} \\;",
    "ls | xargs wc -l",
    "timeout 5 git status",
    "env X=1 git log --oneline",
    "sudo -u root cat /etc/hostname",
    "stdbuf -oL grep x f",
    "nice -n 5 ls",
    "find . -name x -exec cat {} +",
  ]) {
    assert.equal(isShellWrite(command), false, command)
  }
  const reason = blockedShell("ls | xargs sed -i s/a/b/").reason
  assert.match(reason, /cannot be resolved/i)
})

test("perl in-place flag clusters", () => {
  for (const command of ["perl -0777pi -e 's/a/b/' /repo/f", "perl -pi -e s/a/b/ /repo/f", "perl -i.bak -pe s/a/b/ /repo/f", "perl -p -i -e s/a/b/ /repo/f", "perl -lpi -e s/a/b/ /repo/f"]) {
    assert.equal(isShellWrite(command), true, command)
  }
  for (const command of ["perl -I/lib -e 'print 1'", "perl -ne 'print if /x/' f", "perl -e 'print \"-i\"' f", "perl -Mstrict -Mwarnings -e 1 f", "perl -MList::Util -e 1"]) {
    assert.equal(isShellWrite(command), false, command)
  }
})

// Characterization: behaviour that already worked before round 2 and had no test.
test("characterization: read-only commands with > or => stay allowed", () => {
  for (const command of [
    "cmd >&2",
    "jq '.a > 1' f.json",
    "rg '=>' src",
    "awk '$1 > 5' f",
    "test 3 -gt 2",
    "find . -name '*.ts' -newer x",
    "sed -n '1,20p' f",
    "wc -l < f",
    "diff <(sort a) <(sort b)",
    'echo "a -> b"',
  ]) {
    assert.equal(isShellWrite(command), false, command)
    assert.equal(blockedShell(command).block, false, command)
  }
})

test("characterization: the off file clock boundary is 60 seconds ahead", () => {
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW + 59 * 1000 }, NOW), "active")
  assert.equal(offSwitchState({ exists: true, mtimeMs: NOW + 61 * 1000 }, NOW), "invalid")
})

test("characterization: the default writable paths are the plan, memory and temp directories", () => {
  const paths = defaultWritablePaths()
  assert.ok(paths.includes(join(homedir(), ".opencode", "plan")))
  assert.ok(paths.includes(join(homedir(), ".opencode", "memory")))
  assert.ok(paths.includes(tmpdir()))
})
