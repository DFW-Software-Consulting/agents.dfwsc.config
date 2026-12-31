// The omp rules are written from the user's private Claude Code rules. extensions/rules-drift says so, in one line at
// session start, when that file no longer matches the accepted sha256. Temp HOMEs only.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(ompRoot, "extensions/rules-drift/index.ts"))

const made = []
test.after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })))
const sha = (text) => createHash("sha256").update(text).digest("hex")
const SECRET = "SECRET-RULE-TEXT"

function start({ source = SECRET, record, ctx = {}, home } = {}) {
  if (!home) {
    home = mkdtempSync(join(tmpdir(), "drift-"))
    made.push(home)
    mkdirSync(join(home, ".claude", "omp"), { recursive: true })
    if (source !== null) writeFileSync(join(home, ".claude", "CLAUDE.md"), source)
    if (record !== undefined) writeFileSync(join(home, ".claude", "omp", "source.sha256"), record)
  }
  const shown = []
  const handlers = {}
  makeExtension({ home })({ on: (e, fn) => (handlers[e] = fn) })
  const result = handlers.session_start({}, { agent: { kind: "main" }, hasUI: true, ui: { notify: (text, kind) => shown.push({ text, kind }) }, ...ctx })
  return { shown, result, home }
}

test("a matching record is silent, as a bare hash or as sha256sum output", () => {
  assert.equal(start({ record: `${sha(SECRET)}\n` }).shown.length, 0)
  assert.equal(start({ record: `${sha(SECRET)}  /somewhere/CLAUDE.md\n` }).shown.length, 0)
})

test("a changed source or a missing record shows one line without content", () => {
  for (const record of [`${sha("older")}\n`, undefined, "", "not a hash"]) {
    const { shown, result } = start({ record })
    assert.equal(result, undefined, "never blocks")
    assert.equal(shown.length, 1, String(record))
    assert.equal(shown[0].kind, "warning")
    assert.ok(!shown[0].text.includes("\n"))
    assert.ok(!shown[0].text.includes(SECRET) && !shown[0].text.includes(sha(SECRET)))
    assert.match(shown[0].text, /source\.sha256/)
  }
})

test("quiet in subagents, without a UI and without a source file", () => {
  assert.equal(start({ ctx: { agent: { kind: "sub" } } }).shown.length, 0)
  assert.equal(start({ ctx: { hasUI: false } }).shown.length, 0)
  assert.equal(start({ source: null }).shown.length, 0)
})

test("an unreadable source or a failing notify never throws", () => {
  const { home } = start({ record: "x" })
  chmodSync(join(home, ".claude", "CLAUDE.md"), 0o000)
  assert.doesNotThrow(() => start({ home }))
  assert.doesNotThrow(() => start({ ctx: { ui: { notify: () => { throw new Error("no ui") } } } }))
  assert.doesNotThrow(() => start({ ctx: { ui: undefined } }))
})
