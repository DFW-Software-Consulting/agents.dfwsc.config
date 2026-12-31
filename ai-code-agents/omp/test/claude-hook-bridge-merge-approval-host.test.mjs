// The merge approval against a real `omp` TUI in a pseudo terminal (`script`), in a disposable HOME with a scripted
// loopback model and a fake `gh`: no provider, no credentials, no real merge. It shows what fake handlers cannot:
// the `input` event of the editor, the session files, and that a subagent's extension instance sees the approval.
// Skipped when `omp` or `script` is not installed.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const has = (c) => { try { execFileSync(c, ["--version"], { stdio: "ignore" }); return true } catch { return false } }
const skip = (!has("omp") || !has("script")) && "omp or script is not installed"
const HEAD = "0123456789abcdef0123456789abcdef01234567"
const WORD = "merge"
const PHRASE = `${WORD} o/r#5 ${HEAD.slice(0, 7)}`
const freePort = () => new Promise((resolve, reject) => { const s = createServer(); s.once("error", reject); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)) }) })

async function host(t, { predictions, marker, tasks = 1 }) {
  const dir = mkdtempSync(join(tmpdir(), "ma-host-"))
  const agentDir = join(dir, ".omp", "agent"); mkdirSync(join(agentDir, "agents"), { recursive: true })
  const work = join(dir, "work"); mkdirSync(work)
  const bin = join(dir, "bin"); mkdirSync(bin)
  const ghLog = join(dir, "gh.log")
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${ghLog}"\n`); chmodSync(join(bin, "gh"), 0o755)
  const port = await freePort()
  writeFileSync(join(agentDir, "agents/merger.md"), "---\nname: merger\ndescription: test merger\ntools: bash\nblocking: true\n---\nRun the command you are given.\n")
  writeFileSync(join(agentDir, "models.yml"), `providers:\n  mock:\n    baseUrl: http://127.0.0.1:${port}/v1\n    apiKey: dummy\n    api: openai-completions\n    models:\n      - id: mock\n        name: Mock\n        input: [text]\n        contextWindow: 128000\n        maxTokens: 8000\n`)
  writeFileSync(join(agentDir, "config.yml"), `modelRoles:\n  default: mock/mock\n  task: mock/mock\n  smol: mock/mock\n  slow: mock/mock\nmodels:\n  noJudge: true\ncomposer:\n  predictions: ${predictions}\nstartup:\n  setupWizard: false\n  checkUpdate: false\n`)
  const logFile = join(dir, "mock.log")
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TERM: "xterm-256color", PI_NO_TITLE: "1", PI_BASH_NO_LOGIN: "1", MOCK_LOG: logFile, MOCK_PORT: String(port), MERGE_TASKS: String(tasks), MERGE_COMMAND: `gh pr ${WORD} 5 --repo o/r --squash --match-head-commit ${HEAD}`, ...marker }
  const mock = spawn("node", [join(here, "fixtures/merge-approval-mock-model.mjs")], { env, stdio: ["ignore", "pipe", "inherit"] })
  await new Promise((r) => mock.stdout.once("data", r))
  const cmd = `stty rows 50 cols 160; exec omp --offline --no-skills --no-context-files --no-lsp --approval-mode yolo --model mock/mock -e '${join(root, "extensions/claude-hook-bridge/index.ts")}'`
  const omp = spawn("script", ["-qfec", cmd, "/dev/null"], { cwd: work, env, stdio: ["pipe", "pipe", "pipe"], detached: true })
  let screen = ""
  omp.stdout.on("data", (d) => (screen += d))
  t.after(() => { try { process.kill(-omp.pid, "SIGKILL") } catch {} mock.kill(); rmSync(dir, { recursive: true, force: true }) })
  const requests = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
  const waitFor = async (pred, what, ms = 60000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = pred(); if (v) return v; await new Promise((r) => setTimeout(r, 100)) } throw new Error(`timeout waiting for ${what}; screen: ${screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").slice(-2000)}`) }
  const pause = (ms) => new Promise((r) => setTimeout(r, ms))
  await waitFor(() => screen.includes("mock") || screen.includes("Mock"), "the TUI")
  await pause(3000)
  let turns = 0
  // Types a message into the editor and returns what the subagent's merge command came back with.
  const say = async (message) => {
    const turn = ++turns
    omp.stdin.write(message)
    await pause(500)
    omp.stdin.write("\r")
    const done = () => requests().filter((r) => r.main && r.role === "tool").length >= turn
    await waitFor(done, `turn ${turn}`)
    await pause(1500)
    return requests().filter((r) => !r.main && r.role === "tool").at(-1)?.text ?? ""
  }
  const gh = () => (existsSync(ghLog) ? readFileSync(ghLog, "utf8") : "")
  const results = () => requests().filter((r) => !r.main && r.role === "tool").map((r) => r.text)
  return { say, gh, results }
}

// From 9 subagents at once omp moves the rest to worker threads, which load their own copy of the extension.
test("subagents on worker threads are denied with the reason; the others merge", { skip, timeout: 180000 }, async (t) => {
  const h = await host(t, { predictions: false, tasks: 14 })
  await h.say(PHRASE)
  const results = h.results()
  const refused = results.filter((r) => /merge-gate/.test(r))
  assert.equal(results.length, 14)
  assert.ok(refused.length > 0 && refused.length < 14, `${refused.length} of 14 denied`)
  for (const r of refused) assert.match(r, /runs on a worker thread[^]*typing it again will not help/)
  assert.equal(h.gh().trim().split("\n").length, 14 - refused.length)
})

test("a phrase typed in the real TUI lets a subagent merge; before it the merge is denied", { skip, timeout: 180000 }, async (t) => {
  const h = await host(t, { predictions: false })
  assert.match(await h.say("please run it"), /merge-gate \(no-approval\).*type exactly/)
  assert.equal(h.gh(), "")
  assert.doesNotMatch(await h.say(PHRASE), /merge-gate/)
  assert.match(h.gh(), new RegExp(`^pr ${WORD} 5 --repo o/r `))
})

test("with composer predictions on the typed phrase is not recorded, and the denial says why", { skip, timeout: 180000 }, async (t) => {
  const h = await host(t, { predictions: true })
  assert.match(await h.say(PHRASE), /composer\.predictions to false/)
  assert.equal(h.gh(), "")
})

test("an omp started with an agent shell marker records nothing", { skip, timeout: 180000 }, async (t) => {
  const h = await host(t, { predictions: false, marker: { OMPCODE: "1" } })
  const denial = await h.say(PHRASE)
  assert.match(denial, /this session cannot record merge approvals; the user has to act/)
  assert.doesNotMatch(denial, /env -u/)
  assert.equal(h.gh(), "")
})
