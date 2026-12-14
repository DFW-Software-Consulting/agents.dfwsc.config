// The main session is always the orchestrator: APPEND_SYSTEM.md imports the orchestrator agent file.
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

test("APPEND_SYSTEM.md exists, imports agents/orchestrator.md on its own line, and that file exists", () => {
  const file = join(root, "APPEND_SYSTEM.md")
  assert.ok(existsSync(file))
  const text = readFileSync(file, "utf8")
  assert.match(text, /^@agents\/orchestrator\.md$/m)
  assert.ok(existsSync(join(root, "agents", "orchestrator.md")))
  assert.match(text, /read-only `bash`/i)
  assert.doesNotMatch(text, /no shell/i)
})

test("the orchestrator definition has no shell, edit or write tool", () => {
  const text = readFileSync(join(root, "agents", "orchestrator.md"), "utf8")
  assert.match(text, /^tools: read, glob, grep, task$/m)
})
