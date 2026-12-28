import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"

const root = resolve(import.meta.dirname, "..")
const script = join(root, "scripts", "commit-proposal-snapshot.mjs")
const commitFile = (repo, path, content = "one\n") => {
  writeFileSync(join(repo, path), content)
  git(repo, "add", "--", path)
  git(repo, "commit", "-m", `add ${path}`)
}
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim()
const invoke = (worktree, paths) => {
  const r = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ worktree, paths }),
    encoding: "utf8",
  })
  return { ...r, json: r.status === 0 ? JSON.parse(r.stdout) : null }
}

const makeRepo = () => {
  const repo = mkdtempSync(join(tmpdir(), "proposal-snapshot-"))
  git(repo, "init", "-b", "main")
  git(repo, "config", "user.email", "test@example.invalid")
  git(repo, "config", "user.name", "Snapshot Test")
  writeFileSync(join(repo, "tracked.txt"), "one\n")
  git(repo, "add", "tracked.txt")
  git(repo, "commit", "-m", "initial")
  return repo
}

test("snapshot is stable and changes for tracked, untracked, and symlink content", () => {
  const repo = makeRepo()
  try {
    writeFileSync(join(repo, "tracked.txt"), "two\n")
    writeFileSync(join(repo, "untracked.txt"), "alpha\n")
    symlinkSync("untracked.txt", join(repo, "link.txt"))
    const paths = ["untracked.txt", "tracked.txt", "link.txt"]
    const first = invoke(repo, paths)
    assert.equal(first.status, 0, first.stderr)
    assert.equal(first.json.root, repo)
    assert.equal(first.json.branch, "main")
    assert.equal(invoke(repo, paths).json.snapshot, first.json.snapshot)
    writeFileSync(join(repo, "untracked.txt"), "beta\n")
    assert.notEqual(invoke(repo, paths).json.snapshot, first.json.snapshot)
    rmSync(join(repo, "link.txt"))
    symlinkSync("different-target", join(repo, "link.txt"))
    assert.notEqual(invoke(repo, paths).json.snapshot, first.json.snapshot)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("tracked deletion and executable-bit drift change the snapshot", () => {
  const repo = makeRepo()
  try {
    const baseline = invoke(repo, ["tracked.txt"]).json.snapshot
    rmSync(join(repo, "tracked.txt"))
    assert.notEqual(invoke(repo, ["tracked.txt"]).json.snapshot, baseline)
    writeFileSync(join(repo, "tracked.txt"), "one\n")
    const beforeMode = invoke(repo, ["tracked.txt"]).json.snapshot
    chmodSync(join(repo, "tracked.txt"), 0o755)
    assert.notEqual(invoke(repo, ["tracked.txt"]).json.snapshot, beforeMode)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("tracked rename and literal bracket pathspec are fingerprinted", () => {
  const repo = makeRepo()
  try {
    commitFile(repo, "old.txt")
    const beforeRename = invoke(repo, ["old.txt"]).json.snapshot
    git(repo, "mv", "old.txt", "new.txt")
    const afterRename = invoke(repo, ["old.txt", "new.txt"])
    assert.notEqual(afterRename.json.snapshot, beforeRename)
    commitFile(repo, "[id].tsx", "component\n")
    const beforeLiteral = invoke(repo, ["[id].tsx"]).json.snapshot
    writeFileSync(join(repo, "[id].tsx"), "changed\n")
    assert.notEqual(invoke(repo, ["[id].tsx"]).json.snapshot, beforeLiteral)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("same content in different worktrees has distinct root metadata", () => {
  const first = makeRepo()
  const second = mkdtempSync(join(tmpdir(), "proposal-snapshot-clone-"))
  rmSync(second, { recursive: true, force: true })
  execFileSync("git", ["clone", first, second], { stdio: "ignore" })
  try {
    const firstResult = invoke(first, ["tracked.txt"]).json
    const secondResult = invoke(second, ["tracked.txt"]).json
    assert.notEqual(firstResult.root, secondResult.root)
    assert.equal(firstResult.head, secondResult.head)
    assert.equal(firstResult.snapshot, secondResult.snapshot)
  } finally {
    rmSync(first, { recursive: true, force: true })
    rmSync(second, { recursive: true, force: true })
  }
})

test("literal tracked and untracked bracket names are not glob-expanded", () => {
  const repo = makeRepo()
  try {
    commitFile(repo, "i.tsx", "tracked-a\n")
    writeFileSync(join(repo, "[id].tsx"), "untracked-a\n")
    const before = invoke(repo, ["i.tsx", "[id].tsx"])
    assert.equal(before.status, 0, before.stderr)
    writeFileSync(join(repo, "[id].tsx"), "untracked-b\n")
    const after = invoke(repo, ["i.tsx", "[id].tsx"])
    assert.notEqual(after.json.snapshot, before.json.snapshot)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("directory pathspecs are rejected", () => {
  const repo = makeRepo()
  try {
    execFileSync("mkdir", [join(repo, "folder")])
    assert.notEqual(invoke(repo, ["folder"]).status, 0)
    assert.notEqual(invoke(repo, ["./tracked.txt"]).status, 0)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("large tracked diff is accepted", () => {
  const repo = makeRepo()
  try {
    writeFileSync(join(repo, "tracked.txt"), "x".repeat(2 * 1024 * 1024))
    const result = invoke(repo, ["tracked.txt"])
    assert.equal(result.status, 0, result.stderr)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("unsupported untracked types and malformed input fail closed", () => {
  const repo = makeRepo()
  try {
    const fifo = join(repo, "pipe")
    execFileSync("mkfifo", [fifo])
    assert.notEqual(invoke(repo, ["pipe"]).status, 0)
    const malformed = spawnSync(process.execPath, [script], { input: "{}", encoding: "utf8" })
    assert.notEqual(malformed.status, 0)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
