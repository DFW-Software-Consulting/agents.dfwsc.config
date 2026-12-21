// The main agent may message a live subagent with `write agent://<id>` and plain text, and nothing else
// newly. Calls go through the handler the extension registers, with the event shape omp sent on
// 2026-12-21T04:09:59Z (a refused real call: input keys `i`, `path`, `content`).
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(root, "extensions/delegate-gate/index.ts"))

const handlers = {}
makeExtension({ env: {}, offFile: join(mkdtempSync(join(tmpdir(), "gate-msg-")), "delegate-gate.off") })({ on: (e, fn) => (handlers[e] = fn) })
const ctx = (kind) => ({ agent: { kind, id: "x", name: kind, depth: kind === "sub" ? 1 : 0 }, cwd: tmpdir() })
const run = (toolName, input, kind = "main") => handlers.tool_call({ type: "tool_call", toolName, toolCallId: "call_1|fc_1", input }, ctx(kind))
const write = (path, content = "Please publish the final concise handback now.", extra = {}) => run("write", { i: "Requesting handback", path, content, ...extra })

test("the real refused call now passes", async () => {
  assert.equal(await write("agent://UpstreamSources", "Please publish the final concise handback now, including an Acceptance check section with commands/inspection and results, plus a Context docs: line."), undefined)
  assert.equal(await run("write", { path: "agent://Reviewer", content: "hi" }), undefined)
  for (const id of ["a", "Issue273Fix", "my-agent_2", "A1"]) assert.equal(await write(`agent://${id}`), undefined, id)
})

test("every other agent:// target stays refused", async () => {
  const bad = [
    "agent://UpstreamSources/model", "agent://UpstreamSources/effort", "agent://UpstreamSources/x", "agent://UpstreamSources/",
    "agent://UpstreamSources?progress", "agent://UpstreamSources?x=1", "agent://UpstreamSources#frag", "agent://UpstreamSources:1",
    "agent://parent", "agent://Parent", "agent://MAIN", "agent://main", "agent://all", "agent://ALL", "agent://All", "agent://peers", "agent://Peers", "agent://peers?all", "agent://model", "agent://effort",
    "agent://123", "agent://123/Reviewer", "agent://4242/model", "agent://1abc", "agent://", "agent://Parent.Child", "agent://Parent.",
    "agent://%41bc", "agent://a%2Fb", "agent://a%00", "agent://../x", "agent://a/../b", "agent://..", "agent://.a",
    "agent://a b", "agent://a\tb", "agent://a\nb", "agent://a\u0000b", "agent://a\u00e9", "agent://\u0430bc", "agent://a\u200bb",
    " agent://a", "agent://a ", "AGENT://a", "Agent://a", "agent:/a", "agent:a", "agent:///a", "agent://a@b", "agent://a:b@c", "agent://-a", "agent://_a",
    "agent://" + "a".repeat(200), "proc://a", "proc://UpstreamSources", "local://../x", "/tmp/x.txt", "relative.txt", "https://x/y",
  ]
  for (const path of bad) {
    const r = await write(path)
    assert.equal(r?.block, true, JSON.stringify(path))
  }
})

test("only a single target with non-empty plain text and no other fields passes", async () => {
  for (const content of ["", "   ", "\n\t", 5, null, ["x"], { a: 1 }]) assert.equal((await write("agent://A", content))?.block, true, String(content))
  assert.equal((await run("write", { path: "agent://A" }))?.block, true)
  for (const extra of [{ paths: ["agent://B"] }, { model: "x" }, { edits: [] }, { input: "x" }, { old_string: "a" }, { _path: "/tmp/x" }, { append: true }]) assert.equal((await write("agent://A", "hi", extra))?.block, true, Object.keys(extra)[0])
  for (const i of [5, null, ["x"], { a: 1 }]) assert.equal((await run("write", { i, path: "agent://A", content: "hi" }))?.block, true, String(i))
  for (const path of [["agent://A"], ["agent://A", "agent://B"], { a: 1 }, 5, "agent://A\nagent://B", "agent://A,agent://B", "agent://A agent://B"]) assert.equal((await write(path))?.block, true, JSON.stringify(path))
  assert.equal((await run("write", { path: "agent://A", content: "touch ~/.omp/agent/delegate-gate.off" }))?.block, true)
})

test("no other tool gets an agent:// target through", async () => {
  for (const [tool, input] of [
    ["edit", { path: "agent://A", old_string: "a", new_string: "b" }],
    ["edit", { input: "@@:open agent://A\n@@:find a\n@@:rep b" }],
    ["edit", { path: "agent://A", edits: [{ op: "x" }] }],
    ["ast_edit", { ops: [], paths: ["agent://A"] }],
    ["bash", { command: "echo hi > agent://A" }],
    ["bash", { command: "cat agent://A" }],
    ["eval", { code: "1" }],
    ["apply_patch", { input: "*** Begin Patch\n*** Add File: agent://A\n*** End Patch" }],
    ["send", { to: "A", message: "hi" }],
  ]) assert.equal((await run(tool, input))?.block, true, tool)
})

test("local:// plan writes behave as before", async () => {
  assert.equal(await run("write", { path: "local://my-plan.md", content: "x" }), undefined)
  assert.equal((await run("write", { path: "local://../x", content: "x" }))?.block, true)
  assert.equal((await run("write", { path: "/repo/a.txt", content: "x" }))?.block, true)
})

test("a subagent is unaffected, and the refusal text names the new exception", async () => {
  assert.equal(await run("write", { path: "agent://a/model", content: "x" }, "sub"), undefined)
  const r = await write("agent://A/model")
  assert.match(r.reason, /local:\/\/ plan files/)
  assert.match(r.reason, /agent:\/\/<id>/)
})

test("the parent instructions say how to message a worker and stay no larger than before", async () => {
  const { readFileSync } = await import("node:fs")
  const text = readFileSync(join(root, "APPEND_SYSTEM.md"), "utf8")
  assert.match(text, /`write` plain text to `agent:\/\/<id>`/)
  assert.ok(Buffer.byteLength(text) <= 3025, `${Buffer.byteLength(text)} bytes`)
})

test("path, content and i are read once, from own properties only", async () => {
  const ok = { path: "agent://A", content: "hi" }
  assert.equal(await run("write", ok), undefined)
  // An inherited field is not an own property: the call has no content, so it is refused.
  const inherited = Object.create({ content: "hi" })
  inherited.path = "agent://A"
  assert.equal((await run("write", inherited))?.block, true)
  // A getter that answers differently the second time is judged by its first answer.
  let reads = 0
  const flip = { i: "x", content: "hi" }
  Object.defineProperty(flip, "path", { enumerable: true, get: () => (reads++ === 0 ? "agent://A" : "agent://all") })
  const r = await run("write", flip)
  assert.ok(r === undefined || r.block === true)
  assert.ok(reads <= 1, `path read ${reads} times`)
  let contentReads = 0
  const c = { path: "agent://A" }
  Object.defineProperty(c, "content", { enumerable: true, get: () => (contentReads++ === 0 ? "hi" : "") })
  await run("write", c)
  assert.ok(contentReads <= 1, `content read ${contentReads} times`)
})
