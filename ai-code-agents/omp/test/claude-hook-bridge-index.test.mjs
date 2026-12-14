// Wiring tests for the bridge extension: the omp handler maps a bridge result to a tool_call return.
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(ompRoot, "extensions/claude-hook-bridge/bridge.ts"))

function handlerFor(result) {
  const calls = []
  let handler
  makeExtension({ run: async (o) => (calls.push(o), result) })({ on: (e, h) => e === "tool_call" && (handler = h) })
  return { call: (event, ctx = { cwd: "/r", agent: { kind: "main" }, sessionManager: { getSessionId: () => "s" } }) => handler(event, ctx), calls }
}

test("tools no gate covers are ignored", async () => {
  const h = handlerFor({ block: true, reason: "x", notices: [], warnings: [] })
  assert.equal(await h.call({ toolName: "grep", input: { pattern: "a" } }), undefined)
  assert.equal(h.calls.length, 0)
})

test("a block result becomes { block, reason }; the session cwd is the base (bash has no cwd argument)", async () => {
  const h = handlerFor({ block: true, reason: "nope", notices: [], warnings: [] })
  assert.deepEqual(await h.call({ toolName: "bash", input: { command: "git push -f", cwd: "/other" } }), { block: true, reason: "nope" })
  assert.equal(h.calls[0].cwd, "/r")
  assert.equal(h.calls[0].sessionId, "s")
})

test("warnings and context are passed on as additionalContext without blocking", async () => {
  const h = handlerFor({ block: false, additionalContext: "ctx", notices: [], warnings: ["a.sh: timed out"] })
  const r = await h.call({ toolName: "bash", input: { command: "ls" } })
  assert.equal(r.block, undefined)
  assert.match(r.additionalContext, /ctx/)
  assert.match(r.additionalContext, /timed out/)
})

test("an exception in the bridge blocks the call (see the failsafe tests for the switch)", async () => {
  let handler
  makeExtension({ run: async () => { throw new Error("boom") }, env: {} })({ on: (e, h) => (handler = h) })
  const r = await handler({ toolName: "bash", input: { command: "ls" } }, { cwd: "/r" })
  assert.equal(r.block, true)
  assert.match(r.reason, /boom/)
})
