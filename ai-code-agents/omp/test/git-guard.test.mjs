// Focused tests for the native /git-guard command and its shared Claude hook file.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import test from "node:test"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(root, "extensions", "git-guard", "index.ts"))
const { readStatus, turnOff, turnOn, GIT_GUARD_TTL_MS, formatRemaining } = await import(join(root, "extensions", "git-guard", "state.ts"))
const HOUR = 60 * 60 * 1000
const T0 = Date.UTC(2026, 11, 22, 12, 0, 0)

function harness(extra = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "git-guard-")), "home", ".claude", "git-guard.off")
  const notes = []
  const commands = {}
  makeExtension({ offPath: path, now: () => harness.clock, ...extra })(
    { registerCommand: (name, def) => { commands[name] = def } },
  )
  const run = (args) => (notes.length = 0, commands["git-guard"].handler(args, { ui: { notify: (message) => notes.push(message) } }), notes.join("\n"))
  return { path, notes, commands, run }
}
harness.clock = T0

// A repository whose default branch is main, whatever the branches of the checkout under test.
function mainRepo() {
  const repo = mkdtempSync(join(tmpdir(), "git-guard-repo-"))
  for (const args of [["init", "-q"], ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]])
    assert.equal(spawnSync("git", ["-C", repo, ...args]).status, 0)
  return repo
}

function hook(path, command = "git push origin main") {
  const repo = mainRepo()
  try {
    return spawnSync("bash", [join(root, "..", "claude", "local-hooks", "git-guard.sh")], {
      input: JSON.stringify({ cwd: repo, tool_input: { command } }),
      encoding: "utf8",
      env: { ...process.env, HOME: dirname(dirname(path)), CLAUDE_GIT_GUARD_OFF_FILE: path },
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

test("registers /git-guard and supports off, status, restart, and on", () => {
  const h = harness()
  assert.equal(typeof h.commands["git-guard"].handler, "function")
  assert.match(h.commands["git-guard"].description, /one hour/)
  assert.match(h.run("off"), /git guard: off/)
  assert.equal(readStatus(h.path, T0).off, true)
  const bareStatus = h.run("")
  assert.match(bareStatus, /off \((60m|1h) remaining\)/)
  assert.equal(h.run("status"), bareStatus)
  harness.clock = T0 + 2 * HOUR
  assert.match(h.run("off"), /off/)
  assert.equal(readStatus(h.path, harness.clock).until, T0 + 3 * HOUR)
  assert.match(h.run("on"), /git guard: on/)
  assert.equal(readStatus(h.path, harness.clock).off, false)
  harness.clock = T0
})

test("status expires after one hour without a timer", () => {
  const h = harness()
  turnOff(h.path, T0)
  assert.equal(readStatus(h.path, T0 + HOUR - 1).off, true)
  assert.deepEqual(readStatus(h.path, T0 + HOUR), { off: false, remainingMs: 0 })
  assert.equal(JSON.parse(JSON.stringify({ ttl: GIT_GUARD_TTL_MS })).ttl, 12 * HOUR)
})
test("a future off-file mtime does not switch the guard off", () => {
  const h = harness()
  turnOff(h.path, T0)
  const future = T0 + 5 * HOUR
  utimesSync(h.path, future / 1000, future / 1000)
  assert.deepEqual(readStatus(h.path, T0), { off: false, remainingMs: 0 })
})

test("existing git-guard hook sees the bypass for one hour and ignores it afterward", () => {
  const h = harness()
  turnOff(h.path, Date.now())
  const active = hook(h.path)
  assert.equal(active.status, 0)
  assert.equal(active.stdout, "") // bypass is active: no denial JSON
  // The hook judges mtime with its existing 12-hour TTL; age it beyond that TTL.
  const old = Math.floor((Date.now() - 13 * HOUR) / 1000)
  utimesSync(h.path, old, old)
  const expired = hook(h.path)
  assert.equal(expired.status, 0)
  assert.match(expired.stdout, /permissionDecision.*deny|git-guard \(/s)
})

test("invalid arguments do not alter the bypass file", () => {
  const h = harness()
  h.run("off")
  const before = readFileSync(h.path)
  assert.match(h.run("off now"), /Usage: \/git-guard/)
  assert.deepEqual(readFileSync(h.path), before)
})

test("remaining time rounds to the nearest truthful minute", () => {
  assert.equal(formatRemaining(61 * 60 * 1000), "1h 1m remaining")
  assert.equal(formatRemaining(60 * 60 * 1000 - 1), "1h remaining")
})

test("failed atomic writes remove their temporary file", () => {
  const h = harness()
  assert.throws(() => turnOff(h.path, Number.NaN))
  assert.throws(() => readFileSync(`${h.path}.${process.pid}.tmp`), { code: "ENOENT" })
})

test("status reports an environment-forced bypass", () => {
  const h = harness({ env: { CLAUDE_GIT_GUARD: "off" } })
  const bareStatus = h.run("")
  assert.match(bareStatus, /off \(CLAUDE_GIT_GUARD=off\)/)
  assert.equal(h.run("status"), bareStatus)
})
test("off reports that an environment-forced bypass does not expire", () => {
  const h = harness({ env: { CLAUDE_GIT_GUARD: "off" } })
  assert.match(h.run("off"), /environment bypass is permanent and does not expire/)
})
test("on removes the file but reports an environment-forced bypass", () => {
  const h = harness({ env: { CLAUDE_GIT_GUARD: "off" } })
  h.run("off")
  assert.match(h.run("on"), /still off \(CLAUDE_GIT_GUARD=off\).*environment bypass remains active/)
  assert.throws(() => readFileSync(h.path), { code: "ENOENT" })
})

test("notifications fall back to stderr when UI is unavailable", () => {
  const h = harness()
  let output = ""
  const write = process.stderr.write
  process.stderr.write = (chunk) => { output += String(chunk); return true }
  try {
    h.commands["git-guard"].handler("bogus", {})
  } finally {
    process.stderr.write = write
  }
  assert.match(output, /Usage: \/git-guard/)
})
