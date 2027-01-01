// The shortened hand-back against a real `omp --mode rpc --no-ui` in a disposable HOME, with a scripted loopback model
// (fixtures/report-overflow-mock-model.mjs): no provider, no credentials, no metered call. The real host runs the real
// `task` tool, the real subagent and the bridge with the real hand-back script. Skipped when `omp` is not installed.
// HO_OMP_DIR points at another copy of the omp folder (its sibling `claude` folder supplies the scripts).
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = process.env.HO_OMP_DIR ?? join(here, "..")
const hasOmp = (() => { try { execFileSync("omp", ["--version"], { stdio: "ignore" }); return true } catch { return false } })()
const made = []
test.after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })))
const freePort = () => new Promise((resolve, reject) => { const s = createServer(); s.once("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)) }) })

// One task call by the main model; returns what the parent model was sent, the report files and the session files.
async function runTask(mode) {
  const dir = mkdtempSync(join(tmpdir(), "ho-host-")); made.push(dir)
  const port = await freePort()
  const agentDir = join(dir, ".omp", "agent"); mkdirSync(join(agentDir, "agents"), { recursive: true })
  const work = join(dir, "work"); mkdirSync(work)
  writeFileSync(join(agentDir, "agents/worker.md"), "---\nname: worker\ndescription: test worker\ntools: read\nblocking: true\n---\nReport.\n")
  writeFileSync(join(agentDir, "models.yml"), `providers:\n  mock:\n    baseUrl: http://127.0.0.1:${port}/v1\n    apiKey: dummy\n    api: openai-completions\n    models:\n      - id: mock\n        name: Mock\n        input: [text]\n        contextWindow: 128000\n        maxTokens: 8000\n`)
  writeFileSync(join(agentDir, "config.yml"), "modelRoles:\n  default: mock/mock\n  task: mock/mock\n  smol: mock/mock\n  slow: mock/mock\n  sub-work: mock/mock\n  claude-work: mock/mock\nmodels:\n  noJudge: true\n" + (mode === "yield" ? "task:\n  structured: true\n" : ""))
  const logFile = join(dir, "mock.log")
  const env = { PATH: process.env.PATH, HOME: dir, PI_NO_TITLE: "1", MOCK_LOG: logFile, MOCK_PORT: String(port), CLAUDE_HANDBACK_MAX_CHARS: "1200" }
  const mock = spawn("node", [join(here, "fixtures/report-overflow-mock-model.mjs")], { env, stdio: ["ignore", "pipe", "inherit"] })
  await new Promise((r) => mock.stdout.once("data", r))
  const args = ["--mode", "rpc", "--no-ui", "--offline", "--no-skills", "--no-context-files", "--no-lsp", "--model", "mock/mock", "-e", join(root, "extensions/claude-hook-bridge/index.ts")]
  const omp = spawn("omp", args, { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] })
  const events = []
  let buf = ""
  omp.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { events.push(JSON.parse(line)) } catch {} } })
  const waitFor = async (pred, what, ms = 90000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const e = events.find(pred); if (e) return e; await new Promise((r) => setTimeout(r, 50)) } throw new Error(`timeout waiting for ${what}`) }
  try {
    await waitFor((e) => e.type === "ready", "ready")
    omp.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: `go:${mode}` })}\n`)
    await waitFor((e) => e.type === "agent_end", "agent_end")
  } finally { omp.kill(); mock.kill() }
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
  const text = (m) => (typeof m.content === "string" ? m.content : m.content.map((b) => b.text ?? "").join(""))
  const results = events.filter((e) => e.type === "message_end" && e.message.role === "toolResult" && e.message.toolName === "task").map((e) => text(e.message))
  const requests = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l))
  let reports = []
  try { reports = walk(join(dir, ".local/state/dfwsc-handback")).map((f) => readFileSync(f, "utf8")) } catch {}
  const session = walk(join(agentDir, "sessions")).map((f) => [f, readFileSync(f, "utf8")])
  return { results, requests, reports, session }
}

for (const [mode, what] of [["plain", "a plain final message"], ["yield", "a yield with an output schema"]]) {
  test(`real omp, ${what}: the parent gets the marked short copy and the file holds the full report`, { skip: !hasOmp && "omp is not installed", timeout: 180000 }, async (t) => {
    const r = await runTask(mode)
    assert.equal(r.results.length, 1, JSON.stringify(r.results))
    const parent = r.requests.filter((q) => q.tools.includes("task")).at(-1).text
    for (const seen of [r.results[0], parent]) {
      assert.ok(seen.includes("[Shortened by a hook"), seen.slice(0, 600))
      assert.ok(seen.includes("Acceptance check") && seen.includes("blocked by merge gate") && seen.includes("Context docs: none in this repo"))
      assert.ok(!seen.includes("MIDMARK-7c1e"), "the cut middle did not reach the parent")
    }
    assert.equal(r.reports.length, 1)
    assert.ok(r.reports[0].includes("MIDMARK-7c1e") && r.reports[0].includes("Context docs: none in this repo"))
    const kept = r.session.filter(([, body]) => body.includes("MIDMARK-7c1e")).length
    t.diagnostic(`omp session files that still hold the original: ${kept}`)
    assert.equal(kept > 0, mode === "yield")
  })
}
