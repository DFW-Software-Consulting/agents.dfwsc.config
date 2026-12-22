// The bridge publishes a process-global marker so a per-repo dfwsc-safety
// extension can defer to the global bridge instead of double-running gates.
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ompRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const { makeExtension } = await import(join(ompRoot, "extensions/claude-hook-bridge/bridge.ts"))

const MARKER = Symbol.for("dfwsc.omp.gate-owner")
const pi = { on() {} }

test.after(() => delete globalThis[MARKER])

test("an active bridge publishes the gate-owner marker", () => {
  delete globalThis[MARKER]
  makeExtension({ env: {} })(pi)
  assert.deepEqual(globalThis[MARKER], { owner: "global-bridge", version: 1 })
})

test("OMP_HOOK_BRIDGE=off leaves the gate-owner marker unset", () => {
  delete globalThis[MARKER]
  makeExtension({ env: { OMP_HOOK_BRIDGE: "off" } })(pi)
  assert.equal(globalThis[MARKER], undefined)
})
