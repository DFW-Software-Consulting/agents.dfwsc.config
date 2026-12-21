// Tests for how the session-slots screen reads the agents' `model:` lines: the way omp parses an agent file
// (YAML list or scalar, comments, quotes, name and description required) and the way it picks between project
// and user agents (a project agent in the nearest .omp/agents overrides a user agent of the same name).
// Temp directories only; nothing outside them is read or written.

import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { readAgentModelLines } = await import(join(ompRoot, "extensions/codex-usage-switch/index.ts"))
const { buildRows } = await import(join(ompRoot, "extensions/session-slots/decide.ts"))

const made = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "agent-lines-"))
  made.push(d)
  return d
}
test.after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })))
const agent = (dir, file, model, extra = "name: NAME\ndescription: 'x'\n") => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), `---\n${extra.replace("NAME", file.replace(/\.md$/, ""))}${model}\n---\nbody\n`)
}
const WORK = "@sub-work, @claude-work"

test("reader: scalar, quoted, YAML block list, inline list and trailing comments all give the same line", () => {
  const d = tmp()
  agent(d, "plain.md", `model: ${WORK}`)
  agent(d, "dq.md", `model: "${WORK}"`)
  agent(d, "sq.md", `model: '${WORK}'`)
  agent(d, "block.md", 'model:\n  - "@sub-work"\n  - "@claude-work"')
  agent(d, "block2.md", "model:\n- '@sub-work'\n- @claude-work   # fallback")
  agent(d, "inline.md", 'model: ["@sub-work", "@claude-work"]')
  agent(d, "comment.md", `model: "${WORK}"   # the tier pair`)
  agent(d, "comment2.md", `model: ${WORK} # the tier pair`)
  const lines = readAgentModelLines(d)
  for (const name of ["plain", "dq", "sq", "block", "block2", "inline", "comment", "comment2"]) assert.equal(lines[name], WORK, name)
})

test("reader: a '#' inside quotes or glued to a word is part of the value, not a comment", () => {
  const d = tmp()
  agent(d, "hashq.md", 'model: "@sub-work#x, @claude-work"  # real comment')
  agent(d, "hashplain.md", "model: @sub-work#x, @claude-work")
  agent(d, "hashlist.md", 'model: ["@sub-work#x", "@claude-work"]')
  const lines = readAgentModelLines(d)
  assert.equal(lines.hashq, "@sub-work#x, @claude-work")
  assert.equal(lines.hashplain, "@sub-work#x, @claude-work")
  assert.equal(lines.hashlist, "@sub-work#x, @claude-work")
})

test("reader: malformed model values, files omp would drop, and the agent's own name", () => {
  const d = tmp()
  agent(d, "unterminated.md", 'model: ["@sub-work", "@claude-work')
  agent(d, "unclosed-quote.md", 'model: "@sub-work')
  agent(d, "empty.md", "model:")
  agent(d, "nodesc.md", `model: ${WORK}`, "name: nodesc\n")
  agent(d, "noname.md", `model: ${WORK}`, "description: 'x'\n")
  agent(d, "filename.md", `model: ${WORK}`, "name: renamed\ndescription: 'x'\n")
  writeFileSync(join(d, "notes.txt"), "model: x")
  writeFileSync(join(d, "nofront.md"), "model: x\n")
  const lines = readAgentModelLines(d)
  for (const dropped of ["unterminated", "unclosed-quote", "empty", "nodesc", "noname", "filename", "notes", "nofront"]) assert.equal(lines[dropped], undefined, dropped)
  assert.equal(lines.renamed, WORK) // keyed by the frontmatter name, which is what omp matches on
})

test("reader: a project agent in the nearest .omp/agents overrides a user agent of the same name", () => {
  const user = tmp()
  agent(user, "executor.md", `model: ${WORK}`)
  agent(user, "other.md", `model: ${WORK}`)
  const proj = tmp()
  agent(join(proj, ".omp", "agents"), "executor.md", "model: @sub-work, @claude-deep")
  mkdirSync(join(proj, "src", "deep"), { recursive: true })
  const lines = readAgentModelLines(user, join(proj, "src", "deep"))
  assert.equal(lines.executor, "@sub-work, @claude-deep")
  assert.equal(lines.other, WORK)
  assert.equal(readAgentModelLines(user).executor, WORK) // no cwd: user agents only
  // a project agent with no usable model line still hides the user's agent of that name, as in omp
  agent(join(proj, ".omp", "agents"), "other.md", 'model: ["@sub-work')
  assert.equal(readAgentModelLines(user, proj).other, undefined)
})

test("reader: an unreadable or hostile project folder never fails the read", () => {
  const user = tmp()
  agent(user, "executor.md", `model: ${WORK}`)
  const proj = tmp()
  mkdirSync(join(proj, ".omp"), { recursive: true })
  writeFileSync(join(proj, ".omp", "agents"), "not a directory") // .omp/agents is a file
  assert.equal(readAgentModelLines(user, proj).executor, WORK)
  const proj2 = tmp()
  mkdirSync(join(proj2, ".omp", "agents", "loop.md"), { recursive: true }) // a directory named like an agent
  assert.equal(readAgentModelLines(user, proj2).executor, WORK)
  assert.equal(readAgentModelLines(join(user, "missing"), join(proj, "nope")), undefined)
  assert.equal(readAgentModelLines(user, undefined).executor, WORK)
})

test("screen: a project agent changing the slot's line changes that slot's backup", () => {
  const user = tmp()
  agent(user, "executor.md", `model: ${WORK}`)
  const proj = tmp()
  agent(join(proj, ".omp", "agents"), "executor.md", "model: @sub-work, @claude-deep")
  const roles = { default: "openai-codex/a", "sub-work": "openai-codex/gpt-5.6-luna", "claude-work": "anthropic/claude-sonnet-5-5", "claude-deep": "anthropic/claude-opus-5-5:high" }
  const mid = (agentLines) => buildRows({ roles, chains: {}, agentLines, reports: [], now: 0 }).find((r) => r.slot === "Mid").backup
  assert.equal(mid(readAgentModelLines(user)), "anthropic/claude-sonnet-5-5")
  assert.equal(mid(readAgentModelLines(user, proj)), "anthropic/claude-opus-5-5:high")
})

// A read that can block runs in a child process under a short timeout, so a regression fails the test instead of
// hanging the suite.
function readInChild(dir, cwd) {
  const code = `const { readAgentModelLines } = await import(${JSON.stringify(join(ompRoot, "extensions/codex-usage-switch/index.ts"))}); console.log(JSON.stringify(readAgentModelLines(process.env.DIR, process.env.CWD || undefined) ?? null))`
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, DIR: dir, CWD: cwd ?? "" }, timeout: 4000, encoding: "utf8", killSignal: "SIGKILL" })
  assert.equal(r.error, undefined, `the read did not finish in time: ${r.error?.message}`)
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}

test("reader: a FIFO named like an agent never blocks, in the user or the project folder", () => {
  const d = tmp()
  agent(d, "good.md", `model: ${WORK}`)
  execFileSync("mkfifo", [join(d, "aaa-fifo.md")])
  assert.deepEqual(readInChild(d), { good: WORK })
  const proj = tmp()
  mkdirSync(join(proj, ".omp", "agents"), { recursive: true })
  execFileSync("mkfifo", [join(proj, ".omp", "agents", "evil.md")])
  assert.deepEqual(readInChild(d, proj), { good: WORK })
})

test("reader: a symlink to /dev/zero never blocks; a symlink to a regular file is still read", () => {
  const d = tmp()
  agent(d, "good.md", `model: ${WORK}`)
  symlinkSync("/dev/zero", join(d, "aab-zero.md"))
  symlinkSync(join(d, "good.md"), join(d, "zzz-link.md")) // same agent name as good.md, so the first file wins
  const other = tmp()
  agent(other, "real.md", `model: ${WORK}`, "name: linked\ndescription: 'x'\n")
  symlinkSync(join(other, "real.md"), join(d, "link2.md"))
  assert.deepEqual(readInChild(d), { good: WORK, linked: WORK })
})

test("reader: an oversized file and a flood of files are bounded; a skipped file just has no line", () => {
  const d = tmp()
  agent(d, "good.md", `model: ${WORK}`)
  writeFileSync(join(d, "big.md"), `---\nname: big\ndescription: 'x'\nmodel: ${WORK}\n---\n${"x".repeat(300000)}\n`)
  const lines = readInChild(d)
  assert.equal(lines.good, WORK)
  assert.equal(lines.big, undefined)
  const many = tmp()
  for (let i = 0; i < 400; i++) agent(many, `a${String(i).padStart(3, "0")}.md`, `model: ${WORK}`)
  agent(many, "zzz-last.md", `model: ${WORK}`)
  const got = readInChild(many)
  assert.ok(Object.keys(got).length <= 300, `read ${Object.keys(got).length} files`)
  assert.equal(got["zzz-last"], undefined)
  assert.equal(got.a000, WORK)
})

test("reader: duplicate names keep the first file in localeCompare order; main and sub are not agents", () => {
  const d = tmp()
  agent(d, "B.md", "model: @sub-work, @claude-deep", "name: dup\ndescription: 'x'\n")
  agent(d, "a.md", `model: ${WORK}`, "name: dup\ndescription: 'x'\n")
  agent(d, "m.md", `model: ${WORK}`, "name: main\ndescription: 'x'\n")
  agent(d, "m2.md", `model: ${WORK}`, "name: ' Sub '\ndescription: 'x'\n")
  const lines = readAgentModelLines(d)
  assert.equal(lines.dup, WORK)
  assert.equal(lines.main, undefined)
  assert.equal(lines[" Sub "], undefined)
  assert.equal(lines.Sub, undefined)
  assert.equal(Object.keys(lines).length, 1)
  // a first duplicate with no usable model still hides the later one, as omp keeps the first agent of a name
  const e = tmp()
  agent(e, "a.md", "model:", "name: dup\ndescription: 'x'\n")
  agent(e, "b.md", `model: ${WORK}`, "name: dup\ndescription: 'x'\n")
  assert.equal(readAgentModelLines(e).dup, undefined)
})

test("reader: folded and literal block scalars give the text, not the marker", () => {
  const d = tmp()
  agent(d, "folded.md", "model: >-\n  @sub-work,\n  @claude-work")
  agent(d, "literal.md", `model: |\n  ${WORK}\n`)
  agent(d, "keep.md", `model: |+\n  ${WORK}\n\n`)
  agent(d, "empty.md", "model: >-\n")
  const lines = readAgentModelLines(d)
  for (const n of ["folded", "literal", "keep"]) assert.equal(lines[n], WORK, n)
  assert.equal(lines.empty, undefined)
})

// ---- the folder listing is bounded ----

test("listing: a folder over the entry limit is cut off after limit + 1 entries and gives no agent lines", async () => {
  const { listAgentFiles, MAX_AGENT_DIR_ENTRIES } = await import(join(ompRoot, "extensions/codex-usage-switch/index.ts"))
  const d = tmp()
  for (let i = 0; i < 40; i++) agent(d, `a${String(i).padStart(3, "0")}.md`, `model: ${WORK}`, `name: n${i}\ndescription: 'x'\n`)
  const cut = listAgentFiles(d, 10)
  assert.equal(cut.truncated, true)
  assert.equal(cut.entries, 11) // stopped as soon as the limit was passed, not after reading all 40
  const whole = listAgentFiles(d, 40)
  assert.equal(whole.truncated, false)
  assert.equal(whole.files.length, 40)
  assert.equal(listAgentFiles(join(d, "missing"), 10), undefined)
  assert.ok(MAX_AGENT_DIR_ENTRIES >= 1000)
})

test("listing: a real folder over the default limit has no agent lines; one at the limit still reads (300-file cap unchanged)", async () => {
  const { MAX_AGENT_DIR_ENTRIES, MAX_AGENT_FILES } = await import(join(ompRoot, "extensions/codex-usage-switch/index.ts"))
  const big = tmp()
  agent(big, "good.md", `model: ${WORK}`)
  for (let i = 0; i < MAX_AGENT_DIR_ENTRIES; i++) writeFileSync(join(big, `x${i}.txt`), "")
  assert.equal(readInChild(big)?.good, undefined, "over the limit: no lines")
  const ok = tmp()
  agent(ok, "good.md", `model: ${WORK}`)
  for (let i = 0; i < MAX_AGENT_FILES + 5; i++) writeFileSync(join(ok, `y${i}.txt`), "")
  assert.deepEqual(readInChild(ok), { good: WORK })
})
