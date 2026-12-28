#!/usr/bin/env node
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

const fail = () => {
  process.stderr.write("commit-proposal-snapshot: unable to compute snapshot\n")
  process.exit(1)
}

const git = (root, args, binary = false) => {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: binary ? "buffer" : "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C", GIT_LITERAL_PATHSPECS: "1" },
      maxBuffer: 32 * 1024 * 1024,
    })
  } catch {
    fail()
  }
}

const input = (() => {
  try {
    const text = readFileSync(0, "utf8").trim()
    if (!text) fail()
    return JSON.parse(text)
  } catch {
    fail()
  }
})()

if (!input || typeof input.worktree !== "string" || !Array.isArray(input.paths)) fail()
let root
try {
  root = realpathSync(input.worktree)
} catch {
  fail()
}
if (!root || !isAbsolute(root)) fail()

const paths = input.paths.map((path) => {
  if (typeof path !== "string" || !path || path.includes("\0") || isAbsolute(path)) fail()
  const normalized = path.replaceAll("\\", "/")
  if (normalized !== path || normalized.split("/").some((part) => part === "." || part === ".." || part === "")) fail()
  return path
})
const unique = new Set(paths)
if (unique.size !== paths.length) fail()
for (const path of paths) {
  try {
    if (lstatSync(join(root, path)).isDirectory()) fail()
  } catch (error) {
    if (error?.code !== "ENOENT") fail()
  }
}
const sorted = [...paths].sort((a, b) => Buffer.from(a).compare(Buffer.from(b)))
const pathArgs = ["--", ...sorted]
const head = git(root, ["rev-parse", "HEAD"]).trim()
const branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim()
if (!head || !branch) fail()
const status = git(root, ["-c", "status.renames=true", "status", "--porcelain=v1", "-z", "--untracked-files=all", ...pathArgs], true)
const diff = git(root, ["-c", "diff.renames=true", "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "HEAD", ...pathArgs], true)

const hash = createHash("sha256")
const add = (value) => hash.update(value)
const nul = () => add(Buffer.from([0]))
const field = (label, value) => { add(Buffer.from(label)); nul(); add(Buffer.isBuffer(value) ? value : Buffer.from(String(value))); nul() }
field("HEAD", head)
field("PATHS", Buffer.concat(sorted.map((path) => Buffer.concat([Buffer.from(path), Buffer.from([0])]))) )
field("STATUS", status)
field("DIFF", diff)

for (const path of sorted) {
  const file = join(root, path)
  let stat
  try { stat = lstatSync(file) } catch { continue }
  const tracked = git(root, ["ls-files", "--stage", "--", path]).length > 0
  if (tracked) continue
  let type
  let bytes
  if (stat.isFile()) {
    type = "file"
    bytes = readFileSync(file)
  } else if (stat.isSymbolicLink()) {
    type = "symlink"
    bytes = readlinkSync(file, { encoding: "buffer" })
  } else {
    fail()
  }
  field("UNTRACKED", path)
  field("TYPE", type)
  field("MODE", (stat.mode & 0o7777).toString(8))
  field("CONTENT", createHash("sha256").update(bytes).digest("hex"))
}

process.stdout.write(JSON.stringify({ root, branch, head, snapshot: hash.digest("hex") }) + "\n")
