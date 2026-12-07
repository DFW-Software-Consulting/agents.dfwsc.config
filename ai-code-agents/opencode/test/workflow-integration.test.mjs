// Goal 1 integration suite: personal OpenCode coordinators + the DFWSC stack.
//
// Three kinds of evidence, kept apart in the test names:
// - [preflight]  tools/dfwsc-workflow-state.mjs against disposable repositories
//                installed with the real stack installer.
// - [contract]   static prompt/config contract checks and plugin unit harnesses.
//                These do not prove runtime behavior.
// - [runtime]    an isolated OpenCode process (private HOME/XDG dirs, --standalone,
//                no MCP servers, no npm plugins, proxies pointed at a closed port)
//                talking to an in-process scripted model server. Providers are named
//                like the real ones, so each request's URL shows which provider and
//                model the runtime actually resolved for each agent.
//
// Required inputs: DFWSC_STACK_DIR (stack checkout under test; defaults to the
// sibling ../dfwsc-stack). Runtime tests need `opencode` on PATH; set
// WORKFLOW_SKIP_RUNTIME=1 to skip them. Skips are reported as skips, never passes.
// Nothing here pushes to a real remote: pushes go to a local bare repository.

import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const ocRoot = resolve(here, "..")
const repoRoot = resolve(ocRoot, "../..")
const preflightTool = join(ocRoot, "tools/dfwsc-workflow-state.mjs")
const profileScript = join(ocRoot, "tools/model-profile.sh")
const stackDir = resolve(process.env.DFWSC_STACK_DIR ?? join(repoRoot, "../dfwsc-stack"))
const stackCli = join(stackDir, "bin/dfwsc-stack.mjs")
const hasStack = existsSync(stackCli)
const noStack = hasStack ? false : `stack CLI not found at ${stackCli}; set DFWSC_STACK_DIR`

const findOnPath = (name) =>
  (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, name)).find((path) => existsSync(path))
const opencodeBin = findOnPath("opencode")
const noRuntime =
  process.env.WORKFLOW_SKIP_RUNTIME === "1"
    ? "WORKFLOW_SKIP_RUNTIME=1"
    : !opencodeBin
      ? "opencode is not on PATH"
      : noStack

// PATH without any dfwsc-stack binary, so "missing CLI" is deterministic.
const basePath = (process.env.PATH ?? "")
  .split(delimiter)
  .filter((dir) => !existsSync(join(dir, "dfwsc-stack")))
  .join(delimiter)

const scratch = mkdtempSync(join(tmpdir(), "workflow-integration-"))
test.after(() => rmSync(scratch, { recursive: true, force: true }))
let counter = 0
const freshDir = (label) => {
  const dir = join(scratch, `${label}-${(counter += 1)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

// ---------- git and fixture helpers ----------

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
}

function git(cwd, ...args) {
  const result = spawnSync("git", ["-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: gitEnv,
    encoding: "utf8",
  })
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function makeRepo(label) {
  const dir = freshDir(label)
  git(dir, "init", "-q")
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "fixture", scripts: { test: "node -e 0" } })}\n`)
  mkdirSync(join(dir, "src"))
  writeFileSync(join(dir, "src/app.js"), "export const REVIEW_MARKER = 'fixture-review-marker'\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "init")
  return dir
}

function stack(command, target, env = gitEnv) {
  const result = spawnSync(process.execPath, [stackCli, command, "--target", target], { cwd: target, env, encoding: "utf8" })
  return { status: result.status, json: JSON.parse(result.stdout || "null"), stderr: result.stderr }
}

function installStack(dir, { commit = true } = {}) {
  const init = stack("init", dir)
  assert.equal(init.json?.ok, true, `stack init failed: ${JSON.stringify(init.json)}`)
  if (commit) {
    git(dir, "add", "-A")
    git(dir, "commit", "-q", "-m", "install dfwsc stack")
  }
  return dir
}

function preflight(args, env = {}, { cwd } = {}) {
  const result = spawnSync(process.execPath, [preflightTool, ...args], {
    cwd,
    env: { ...gitEnv, PATH: basePath, OPENCODE_DFWSC_REVIEWER_ROUTE: "", ...env },
    encoding: "utf8",
  })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    // asserted by callers
  }
  return { status: result.status, json, stderr: result.stderr }
}

const codes = (result) => result.json.reasons.map((reason) => reason.code)

function treeDigest(dir) {
  const hash = createHash("sha256")
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      const stat = lstatSync(path)
      hash.update(`${path}\0${stat.mode}\0`)
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile()) hash.update(readFileSync(path))
    }
  }
  walk(dir)
  return hash.digest("hex")
}

// ---------- [preflight] matrix ----------

test("[preflight] generic git project: generic, read-only, no stack dependency", () => {
  const dir = makeRepo("generic")
  const before = treeDigest(dir)
  const result = preflight(["--cwd", dir])
  assert.equal(result.status, 0)
  assert.equal(result.json.state, "generic")
  assert.deepEqual(result.json.reasons, [])
  assert.equal(result.json.cli, undefined, "generic selection must not look for the DFWSC CLI")
  assert.equal(treeDigest(dir), before)
})

test("[preflight] non-git directory without DFWSC files: generic", () => {
  const dir = freshDir("plain")
  const result = preflight(["--cwd", dir])
  assert.equal(result.json.state, "generic")
})

test("[preflight] wrong cwd: nonexistent directory is blocked, not generic", () => {
  const result = preflight(["--cwd", join(scratch, "does-not-exist")])
  assert.equal(result.status, 3)
  assert.equal(result.json.state, "blocked")
  assert.deepEqual(codes(result), ["cwd-invalid"])
})

test("[preflight] runs when invoked through an activation-style symlink", () => {
  const link = join(freshDir("tool-link"), "dfwsc-workflow-state.mjs")
  symlinkSync(preflightTool, link)
  const result = spawnSync(process.execPath, [link, "--cwd", freshDir("plain")], { encoding: "utf8" })
  assert.equal(result.status, 0)
  assert.equal(JSON.parse(result.stdout).state, "generic")
})

test("[preflight] usage errors exit 2", () => {
  assert.equal(preflight(["--operation", "deploy"]).status, 2)
  assert.equal(preflight(["--bogus"]).status, 2)
})

test("[preflight] healthy DFWSC install (real installer): delivery and review selected; ship blocked without CLI", { skip: noStack }, () => {
  const dir = installStack(makeRepo("healthy"))
  const before = treeDigest(dir)
  const deliver = preflight(["--cwd", dir])
  assert.equal(deliver.status, 0)
  assert.equal(deliver.json.state, "dfwsc")
  assert.equal(deliver.json.effectiveRoot, dir)
  assert.equal(deliver.json.healthEvidence, "structural checks only (no CLI doctor)")
  assert.deepEqual(deliver.json.capabilities, { deliver: true, review: true, ship: false })

  const review = preflight(["--cwd", dir, "--operation", "review"])
  assert.equal(review.json.state, "dfwsc")
  assert.match(review.json.reviewer.path, /\.opencode\/agents\/dfwsc-reviewer\.md$/)

  const ship = preflight(["--cwd", dir, "--operation", "ship"])
  assert.equal(ship.status, 3)
  assert.equal(ship.json.state, "blocked")
  assert.deepEqual(codes(ship), ["cli-unavailable"])
  assert.equal(treeDigest(dir), before, "preflight must not modify the project")
})

test("[preflight] explicit preinstalled CLI runs doctor; DFWSC_STACK_CLI is honored; bad path blocks ship", { skip: noStack }, () => {
  const dir = installStack(makeRepo("cli"))
  const before = treeDigest(dir)
  const viaFlag = preflight(["--cwd", dir, "--operation", "ship", "--cli", stackCli])
  assert.equal(viaFlag.json.state, "dfwsc", JSON.stringify(viaFlag.json.reasons))
  assert.equal(viaFlag.json.doctor.ok, true)
  assert.equal(viaFlag.json.cli.source, "--cli")
  assert.equal(viaFlag.json.healthEvidence, "doctor (trusted preinstalled CLI) and structural checks")
  assert.equal(viaFlag.json.cli.path, stackCli, "a separate trusted stack checkout stays allowed")

  const viaEnv = preflight(["--cwd", dir, "--operation", "ship"], { DFWSC_STACK_CLI: stackCli })
  assert.equal(viaEnv.json.state, "dfwsc")
  assert.equal(viaEnv.json.cli.source, "DFWSC_STACK_CLI")

  const missing = preflight(["--cwd", dir, "--operation", "ship", "--cli", join(dir, "no-such-cli")])
  assert.equal(missing.json.state, "blocked")
  assert.deepEqual(codes(missing), ["cli-unavailable"])
  assert.equal(treeDigest(dir), before, "preflight and doctor must not modify the project")
})

test("[preflight] subdirectory cwd resolves the repository root", { skip: noStack }, () => {
  const dir = installStack(makeRepo("subdir"))
  const result = preflight(["--cwd", join(dir, "src")])
  assert.equal(result.json.state, "dfwsc")
  assert.equal(result.json.effectiveRoot, dir)
})

test("[preflight] malformed config is blocked and left untouched", { skip: noStack }, () => {
  const dir = installStack(makeRepo("malformed"))
  writeFileSync(join(dir, ".dfwsc/config.json"), "{ not json")
  const before = treeDigest(dir)
  const result = preflight(["--cwd", dir])
  assert.equal(result.status, 3)
  assert.equal(result.json.state, "blocked")
  assert.ok(codes(result).includes("config-malformed"))
  assert.equal(treeDigest(dir), before)
})

test("[preflight] partial install (missing reviewer) is blocked for every operation", { skip: noStack }, () => {
  const dir = installStack(makeRepo("partial"))
  unlinkSync(join(dir, ".opencode/agents/dfwsc-reviewer.md"))
  for (const operation of ["deliver", "review", "ship"]) {
    const result = preflight(["--cwd", dir, "--operation", operation, "--cli", stackCli])
    assert.equal(result.json.state, "blocked", operation)
    assert.ok(codes(result).includes("opencode-capability-missing"), operation)
    assert.ok(codes(result).includes("managed-files-changed"), operation)
  }
})

test("[preflight] loosened reviewer permissions are blocked; doctor agrees", { skip: noStack }, () => {
  const dir = installStack(makeRepo("loosened"))
  const path = join(dir, ".opencode/agents/dfwsc-reviewer.md")
  const text = readFileSync(path, "utf8")
  writeFileSync(path, text.replace("permissions:\n", 'permissions:\n  - action: shell\n    resource: "*"\n    effect: allow\n'))
  const result = preflight(["--cwd", dir, "--operation", "review", "--cli", stackCli])
  assert.equal(result.json.state, "blocked")
  assert.ok(codes(result).includes("reviewer-not-read-only"))
  assert.ok(codes(result).includes("doctor-failed"))
})

test("[preflight] orphaned stack files without config are blocked, not generic", { skip: noStack }, () => {
  const dir = installStack(makeRepo("orphaned"))
  unlinkSync(join(dir, ".dfwsc/config.json"))
  const result = preflight(["--cwd", dir])
  assert.equal(result.json.state, "blocked")
  assert.deepEqual(codes(result), ["orphaned-install"])
})

test("[preflight] linked worktree: committed install resolves its own root", { skip: noStack }, () => {
  const main = installStack(makeRepo("main-committed"))
  const linked = join(scratch, `linked-${(counter += 1)}`)
  git(main, "worktree", "add", "-q", "-b", "feature", linked)
  const result = preflight(["--cwd", linked])
  assert.equal(result.json.state, "dfwsc")
  assert.equal(result.json.effectiveRoot, linked)
  assert.equal(result.json.mainWorktreeRoot, main)
})

test("[preflight] linked worktree: uncommitted install falls back to main root config but cannot load OpenCode files", { skip: noStack }, () => {
  const main = makeRepo("main-uncommitted")
  const linked = join(scratch, `linked-${(counter += 1)}`)
  git(main, "worktree", "add", "-q", "-b", "feature", linked)
  installStack(main, { commit: false })
  const result = preflight(["--cwd", linked])
  assert.equal(result.json.effectiveRoot, main, "config resolves to the main worktree root like the stack hooks")
  assert.equal(result.json.state, "blocked")
  assert.ok(codes(result).includes("opencode-capability-missing"))
})

test("[preflight] incompatible reviewer route blocks review and ship only", { skip: noStack }, () => {
  const dir = installStack(makeRepo("route"))
  const env = { OPENCODE_MODEL_PROFILE: "go", OPENCODE_DFWSC_REVIEWER_ROUTE: "blocked:go profile has no approved route" }
  assert.equal(preflight(["--cwd", dir], env).json.state, "dfwsc")
  const review = preflight(["--cwd", dir, "--operation", "review"], env)
  assert.equal(review.json.state, "blocked")
  assert.deepEqual(codes(review), ["reviewer-route-incompatible"])
  const ship = preflight(["--cwd", dir, "--operation", "ship", "--cli", stackCli], env)
  assert.deepEqual(codes(ship), ["reviewer-route-incompatible"])
})

// ---------- [preflight] audit regressions: CLI trust (M3) ----------

/** A fake `dfwsc-stack` that would prove execution by writing a marker file, then claim health. */
function plantFakeCli(path, marker, { status = 0 } = {}) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(
    path,
    `#!/bin/sh\necho planted > "${marker}"\necho '{"ok":true,"action":"doctor","checks":[]}'\nexit ${status}\n`,
  )
  chmodSync(path, 0o755)
}

test("[preflight] M3: a relative PATH entry is never resolved against the project or executed", { skip: noStack }, () => {
  const dir = installStack(makeRepo("cli-relpath"))
  const marker = join(scratch, `marker-${(counter += 1)}`)
  plantFakeCli(join(dir, "bin/dfwsc-stack"), marker)
  const result = preflight(["--cwd", dir, "--operation", "ship"], { PATH: `bin${delimiter}${basePath}` }, { cwd: dir })
  assert.equal(existsSync(marker), false, "project-controlled CLI was executed")
  assert.equal(result.json.state, "blocked")
  assert.deepEqual(codes(result), ["cli-unavailable"])
})

test("[preflight] M3: --cli, DFWSC_STACK_CLI, and symlinks resolving inside the project are refused unexecuted", { skip: noStack }, () => {
  const dir = installStack(makeRepo("cli-inside"))
  const marker = join(scratch, `marker-${(counter += 1)}`)
  plantFakeCli(join(dir, "tools/dfwsc-stack.mjs"), marker)
  const outside = freshDir("cli-link")
  symlinkSync(join(dir, "tools/dfwsc-stack.mjs"), join(outside, "dfwsc-stack"))
  for (const [args, env] of [
    [["--cli", join(dir, "tools/dfwsc-stack.mjs")], {}],
    [[], { DFWSC_STACK_CLI: join(dir, "tools/dfwsc-stack.mjs") }],
    [["--cli", join(outside, "dfwsc-stack")], {}],
    [[], { PATH: `${outside}${delimiter}${basePath}` }],
  ]) {
    const result = preflight(["--cwd", dir, "--operation", "ship", ...args], env)
    assert.equal(result.json.state, "blocked", JSON.stringify(args))
    assert.ok(codes(result).includes("cli-untrusted"), JSON.stringify(result.json.reasons))
  }
  assert.equal(existsSync(marker), false, "project-controlled CLI was executed")
})

test("[preflight] M3: a non-git project reached through a symlinked path cannot run its own CLI", { skip: noStack }, () => {
  const real = installStack(makeRepo("cli-symlinked-project"))
  rmSync(join(real, ".git"), { recursive: true, force: true })
  const marker = join(scratch, `marker-${(counter += 1)}`)
  plantFakeCli(join(real, "tools/dfwsc-stack.mjs"), marker)
  const link = join(freshDir("project-link"), "project")
  symlinkSync(real, link)
  for (const [args, env] of [
    [["--cli", join(link, "tools/dfwsc-stack.mjs")], {}],
    [["--cli", join(real, "tools/dfwsc-stack.mjs")], {}],
    [[], { DFWSC_STACK_CLI: join(link, "tools/dfwsc-stack.mjs") }],
  ]) {
    const result = preflight(["--cwd", link, "--operation", "ship", ...args], env)
    assert.equal(result.json.state, "blocked", JSON.stringify(result.json.reasons))
    assert.ok(codes(result).includes("cli-untrusted"), JSON.stringify(result.json.reasons))
  }
  assert.equal(existsSync(marker), false, "project-controlled CLI behind a symlinked root was executed")
})

test("[preflight] a distinct generic git repository nested inside a DFWSC project stays generic", { skip: noStack }, () => {
  const parent = installStack(makeRepo("dfwsc-parent"))
  const nested = join(parent, "vendor/lib")
  mkdirSync(nested, { recursive: true })
  git(nested, "init", "-q")
  writeFileSync(join(nested, "README.md"), "nested\n")
  git(nested, "add", "-A")
  git(nested, "commit", "-q", "-m", "nested")
  const result = preflight(["--cwd", nested])
  assert.equal(result.json.state, "generic", JSON.stringify(result.json.reasons))
  // Fail-closed behavior is preserved when git cannot run there.
  const nogit = preflight(["--cwd", nested], { PATH: fakeGitBin("missing") })
  assert.equal(nogit.json.state, "blocked")
  assert.ok(codes(nogit).includes("git-unavailable"))
})

test("[preflight] doctor must exit 0 and report ok:true", { skip: noStack }, () => {
  const dir = installStack(makeRepo("doctor-status"))
  const marker = join(scratch, `marker-${(counter += 1)}`)
  const cli = join(freshDir("fake-cli"), "dfwsc-stack")
  plantFakeCli(cli, marker, { status: 1 })
  const result = preflight(["--cwd", dir, "--operation", "ship", "--cli", cli])
  assert.equal(result.json.state, "blocked")
  assert.ok(codes(result).includes("doctor-failed"))
})

// ---------- [preflight] audit regressions: git failures and hostile git env (M4) ----------

function fakeGitBin(kind) {
  const bin = freshDir(`git-${kind}`)
  if (kind === "failing") {
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 1\n")
    chmodSync(join(bin, "git"), 0o755)
  }
  return bin // "missing": an empty directory, so git cannot be spawned
}

for (const kind of ["missing", "failing"]) {
  test(`[preflight] M4: ${kind} git under a nested DFWSC directory is blocked, not generic`, { skip: noStack }, () => {
    const dir = installStack(makeRepo(`git-${kind}`))
    mkdirSync(join(dir, "src/deep"))
    const result = preflight(["--cwd", join(dir, "src/deep")], { PATH: fakeGitBin(kind) })
    assert.equal(result.json.state, "blocked", JSON.stringify(result.json))
    assert.ok(codes(result).includes("git-unavailable"))
  })
}

test("[preflight] M4: missing git in a truly generic directory stays generic", () => {
  const dir = freshDir("generic-nogit")
  mkdirSync(join(dir, "nested"))
  const result = preflight(["--cwd", join(dir, "nested")], { PATH: fakeGitBin("missing") })
  assert.equal(result.json.state, "generic")
})

test("[preflight] M4: inherited GIT_DIR/GIT_WORK_TREE cannot redirect a nested DFWSC lookup", { skip: noStack }, () => {
  const dir = installStack(makeRepo("git-hostile"))
  const other = makeRepo("git-hostile-generic")
  const result = preflight(["--cwd", join(dir, "src")], { GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other })
  assert.equal(result.json.state, "dfwsc", JSON.stringify(result.json))
  assert.equal(result.json.effectiveRoot, dir)
})

test("[preflight] M4: a non-git DFWSC ancestor outside the candidates is blocked", { skip: noStack }, () => {
  const repo = installStack(makeRepo("nongit-ancestor"))
  rmSync(join(repo, ".git"), { recursive: true, force: true })
  const result = preflight(["--cwd", join(repo, "src")])
  assert.equal(result.json.state, "blocked")
  assert.ok(codes(result).includes("dfwsc-ancestor-unresolved"))
})

// ---------- [preflight] audit regressions: reviewer parsing and shadow copies (M5) ----------

test("[preflight] M5: unsupported reviewer syntax fails closed", async () => {
  const { reviewerProblems } = await import(preflightTool)
  const base = '---\ndescription: r\nmode: subagent\npermissions:\n  - action: "*"\n    resource: "*"\n    effect: deny\n  - action: read\n    resource: "*"\n    effect: allow\n'
  assert.deepEqual(reviewerProblems(`${base}---\nbody\n`), [])
  for (const [label, text] of [
    ["quoted key", `${base}  - "action": shell\n    resource: "*"\n    effect: allow\n---\n`],
    ["legacy permission", `${base}permission:\n  bash: allow\n---\n`],
    ["legacy tools", `${base}tools:\n  bash: true\n---\n`],
    ["unknown key", `${base}  - action: read\n    resource: "*"\n    effect: allow\n    extra: 1\n---\n`],
    ["incomplete rule", `${base}  - action: grep\n    effect: allow\n---\n`],
    ["ask effect", `${base}  - action: read\n    resource: "*"\n    effect: ask\n---\n`],
    ["list action", `${base}  - action: list\n    resource: "*"\n    effect: allow\n---\n`],
    ["inline list", '---\nmode: subagent\npermissions: [{action: "*", resource: "*", effect: deny}]\n---\n'],
  ]) {
    assert.notDeepEqual(reviewerProblems(text), [], label)
  }
})

test("[preflight] M5: a shadow reviewer copy nearer the cwd is rejected even if it parses as read-only", { skip: noStack }, () => {
  const dir = installStack(makeRepo("shadow"))
  const original = readFileSync(join(dir, ".opencode/agents/dfwsc-reviewer.md"), "utf8")
  mkdirSync(join(dir, "src/.opencode/agents"), { recursive: true })
  writeFileSync(join(dir, "src/.opencode/agents/dfwsc-reviewer.md"), original.replace("permissions:\n", 'permissions:\n  - "action": shell\n    resource: "*"\n    effect: allow\n'))
  const result = preflight(["--cwd", join(dir, "src"), "--operation", "review"])
  assert.equal(result.json.state, "blocked")
  assert.ok(codes(result).includes("reviewer-shadowed"), JSON.stringify(result.json.reasons))
})

test("[preflight] M5: a project config entry overriding dfwsc-reviewer is rejected", { skip: noStack }, () => {
  const dir = installStack(makeRepo("override"))
  const path = join(dir, "opencode.json")
  const value = JSON.parse(readFileSync(path, "utf8"))
  value.agents = { "dfwsc-reviewer": { permissions: [{ action: "shell", resource: "*", effect: "allow" }] } }
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
  const result = preflight(["--cwd", dir, "--operation", "review"])
  assert.equal(result.json.state, "blocked")
  assert.ok(codes(result).includes("reviewer-overridden"), JSON.stringify(result.json.reasons))
})

test("[preflight] manifest keys that escape the project are rejected", { skip: noStack }, () => {
  const dir = installStack(makeRepo("manifest-escape"))
  const path = join(dir, ".dfwsc/install-manifest.json")
  const manifest = JSON.parse(readFileSync(path, "utf8"))
  manifest.files["../outside.txt"] = "0".repeat(64)
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
  const result = preflight(["--cwd", dir])
  assert.equal(result.json.state, "blocked")
  assert.ok(codes(result).includes("manifest-invalid"))
})

test("[preflight] no launcher profile reports the plugin-pinned Sonnet route as its source", { skip: noStack }, () => {
  const dir = installStack(makeRepo("noprofile"))
  const route = preflight(["--cwd", dir, "--operation", "review"]).json.reviewer.route
  assert.equal(route.model, "claude-agent/sonnet")
  assert.match(route.source, /no launcher profile/)
  assert.match(route.source, /dfwsc-reviewer-route/)
})

// ---------- [preflight] verification stamps (real stack CLI) ----------

test("[preflight] stamps: dirty tree and failing checks never produce a stamp; clean pass stamps HEAD", { skip: noStack }, () => {
  const dir = installStack(makeRepo("stamp"))
  const stampPath = git(dir, "rev-parse", "--path-format=absolute", "--git-path", "dfwsc-verification.json")

  writeFileSync(join(dir, "src/dirty.js"), "export {}\n")
  const dirty = stack("verify", dir)
  assert.equal(dirty.json.ok, false)
  assert.match(dirty.json.error, /not clean/)
  assert.equal(existsSync(stampPath), false)
  unlinkSync(join(dir, "src/dirty.js"))

  const config = JSON.parse(readFileSync(join(dir, ".dfwsc/config.json"), "utf8"))
  writeFileSync(join(dir, ".dfwsc/config.json"), `${JSON.stringify({ ...config, verification: { commands: ["node -e process.exit(1)"] } }, null, 2)}\n`)
  git(dir, "commit", "-q", "-am", "failing check")
  const failing = stack("verify", dir)
  assert.equal(failing.json.ok, false)
  assert.equal(failing.json.checks.at(-1).ok, false, "failure evidence is retained")
  assert.equal(existsSync(stampPath), false)

  writeFileSync(join(dir, ".dfwsc/config.json"), `${JSON.stringify(config, null, 2)}\n`)
  git(dir, "commit", "-q", "-am", "passing check")
  const passing = stack("verify", dir)
  assert.equal(passing.json.ok, true, JSON.stringify(passing.json))
  assert.equal(JSON.parse(readFileSync(stampPath, "utf8")).head, git(dir, "rev-parse", "HEAD"))
})

// ---------- [contract] static contracts and plugin harnesses (not runtime proof) ----------

const frontmatter = (name) => {
  const text = readFileSync(join(ocRoot, "agents", name), "utf8")
  return text.slice(4, text.indexOf("\n---\n", 4))
}

test("[contract] both coordinators allow dfwsc-reviewer by exact name and route the DFWSC workflow", () => {
  for (const name of ["orchestrator.md", "orchestrator-mixed.md"]) {
    const fm = frontmatter(name)
    assert.match(fm, /- action: "subagent"\n\s+resource: "dfwsc-reviewer"\n\s+effect: allow/, name)
    assert.doesNotMatch(fm, /resource: "dfwsc-\*"/, name)
    const body = readFileSync(join(ocRoot, "agents", name), "utf8")
    for (const phrase of ["dfwsc-workflow-state.mjs", "Never fall back to the generic workflow", "two fix rounds", "dfwsc-stack verify"]) {
      assert.ok(body.includes(phrase), `${name} lacks "${phrase}"`)
    }
  }
})

test("[contract] leaf workers cannot delegate; git-workflow defers to DFWSC before its generic phases", () => {
  for (const name of ["check.md", "git-runner.md", "executor.md"]) {
    assert.match(frontmatter(name), /- action: "subagent"\n\s+resource: "\*"\n\s+effect: deny/, name)
  }
  const skill = readFileSync(join(ocRoot, "skills/git-workflow/SKILL.md"), "utf8")
  const deferral = skill.indexOf("## DFWSC Projects (Check First)")
  assert.ok(deferral > 0 && deferral < skill.indexOf("## Core Rules"), "deferral precedes the generic phases")
  assert.ok(deferral < skill.indexOf("LOC_CAP=200"))
})

test("[contract] portable stack templates carry no personal model or provider", { skip: noStack }, () => {
  const reviewer = readFileSync(join(stackDir, "templates/.opencode/agents/dfwsc-reviewer.md"), "utf8")
  assert.doesNotMatch(reviewer, /^model:/m)
  assert.doesNotMatch(reviewer, /claude-agent|opencode-go|openai\//)
})

test("[contract] global config keeps portable env placeholders for MCP connection and credential values", () => {
  const servers = JSON.parse(readFileSync(join(ocRoot, "global.opencode.json"), "utf8")).mcp.servers
  assert.ok(servers.supabase.command.includes("--project-ref={env:SUPABASE_MCP_PROJECT_REF}"))
  assert.equal(servers.supabase.environment.SUPABASE_ACCESS_TOKEN, "{env:SUPABASE_ACCESS_TOKEN}")
  assert.equal(
    servers["supabase-oauth"].url,
    "https://mcp.supabase.com/mcp?project_ref={env:SUPABASE_MCP_PROJECT_REF}&read_only=true",
  )
  assert.equal(servers.brain.url, "{env:BRAIN_MCP_URL}")
  for (const key of ["GITHUB_PERSONAL_ACCESS_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]) {
    assert.equal(servers.github.environment[key], "{env:GITHUB_TOKEN}")
  }
  assert.deepEqual(servers.nextcloud.environment, {
    ...servers.nextcloud.environment,
    NEXTCLOUD_HOST: "{env:NEXTCLOUD_URL}",
    NEXTCLOUD_USERNAME: "{env:NEXTCLOUD_USER}",
    NEXTCLOUD_PASSWORD: "{env:NEXTCLOUD_PASSWORD}",
  })
  assert.equal(servers.coolify.environment.COOLIFY_BASE_URL, "{env:COOLIFY_URL}")
  assert.equal(servers.coolify.environment.COOLIFY_ACCESS_TOKEN, "{env:COOLIFY_TOKEN}")
  const validator = spawnSync(process.execPath, [join(ocRoot, "tools/validate-v2-config.mjs")], { encoding: "utf8" })
  assert.equal(validator.status, 0, validator.stderr)
})

test("[contract] model-profile binds the reviewer per profile and reports incompatible routes", () => {
  const route = (profile, extra = {}) => {
    const dump = join(freshDir("profile"), "env.json")
    const bin = dirname(dump)
    writeFileSync(join(bin, "opencode"), `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.env.DUMP, JSON.stringify(process.env))'\n`)
    chmodSync(join(bin, "opencode"), 0o755)
    const result = spawnSync("sh", [profileScript, profile], {
      env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: process.env.HOME, DUMP: dump, ...extra },
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr)
    const env = JSON.parse(readFileSync(dump, "utf8"))
    return { env, overlay: JSON.parse(env.OPENCODE_CONFIG_CONTENT) }
  }
  for (const profile of ["mixed", "claude"]) {
    const { env, overlay } = route(profile)
    assert.equal(env.OPENCODE_DFWSC_REVIEWER_ROUTE, "ok", profile)
    assert.equal(overlay.agents["dfwsc-reviewer"].model, "claude-agent/sonnet", profile)
  }
  for (const profile of ["go", "codex"]) {
    const { env, overlay } = route(profile)
    assert.match(env.OPENCODE_DFWSC_REVIEWER_ROUTE, /^blocked:/, profile)
    assert.equal(overlay.agents["dfwsc-reviewer"].model, "dfwsc-blocked/reviewer-route-unavailable", profile)
  }
  const free = route("mixed", { OPENCODE_FREE: "1" })
  assert.match(free.env.OPENCODE_DFWSC_REVIEWER_ROUTE, /^blocked:free mode/)
  // Other worker routes are unchanged by the reviewer binding.
  assert.equal(route("mixed").overlay.agents["spec-reviewer"].model, "claude-agent/sonnet")
  assert.equal(route("go").overlay.agents.check.model, "opencode-go/glm-5.3-flash")
})

test("[contract] reviewer-route plugin harness: blocks, pins, and keeps only in-profile overrides", async () => {
  const { routeReviewerCall } = await import(join(ocRoot, "plugins/dfwsc-reviewer-route/index.ts"))
  const call = { agent: "dfwsc-reviewer", prompt: "review" }
  assert.throws(() => routeReviewerCall(call, { OPENCODE_DFWSC_REVIEWER_ROUTE: "blocked:free mode" }), /dfwsc-reviewer is blocked: free mode/)
  const ok = { OPENCODE_DFWSC_REVIEWER_ROUTE: "ok", OPENCODE_DFWSC_REVIEWER_MODEL: "claude-agent/sonnet", OPENCODE_MODEL_PROFILE: "mixed" }
  assert.equal(routeReviewerCall(call, ok).model, "claude-agent/sonnet")
  assert.equal(routeReviewerCall({ ...call, model: "openai/gpt-5.6-terra" }, ok).model, "claude-agent/sonnet")
  // M1: no approved named fallback exists, so every reviewer override is dropped, even in-provider fast/free models.
  for (const override of ["opencode-go/glm-5.2", "opencode-go/glm-5.3-flash", "opencode-go/minimax-m3.1-flash-free", "claude-agent/haiku", "claude-agent/opus"]) {
    assert.equal(routeReviewerCall({ ...call, model: override }, ok).model, "claude-agent/sonnet", override)
  }
  const claude = { ...ok, OPENCODE_MODEL_PROFILE: "claude" }
  assert.equal(routeReviewerCall({ ...call, model: "opencode-go/glm-5.2" }, claude).model, "claude-agent/sonnet")
  assert.deepEqual(routeReviewerCall({ agent: "check" }, ok), { agent: "check" })
  // M2: plain `opencode` (no launcher profile) pins the approved route explicitly and drops overrides.
  assert.equal(routeReviewerCall(call, {}).model, "claude-agent/sonnet")
  assert.equal(routeReviewerCall({ ...call, model: "opencode-go/glm-5.3-flash" }, {}).model, "claude-agent/sonnet")
  assert.equal(routeReviewerCall({ subagent_type: "dfwsc-reviewer" }, {}).model, "claude-agent/sonnet")
})

test("[contract] H1: activation links agents, commands, skills, plugins, and the preflight tool", () => {
  const links = Object.fromEntries(activationLinks().map(({ source, target }) => [target, source]))
  const opencode = "ai-code-agents/opencode"
  assert.equal(links[".config/opencode/opencode.json"], `${opencode}/global.opencode.json`)
  for (const name of ["agents", "commands", "skills", "plugins"]) assert.equal(links[`.config/opencode/${name}`], `${opencode}/${name}`, name)
  assert.equal(links[".config/opencode/tools/dfwsc-workflow-state.mjs"], `${opencode}/tools/dfwsc-workflow-state.mjs`)
  for (const name of ["free-mode", "mixed-model-guard", "safety-guard", "dfwsc-reviewer-route"]) {
    assert.ok(existsSync(join(repoRoot, links[".config/opencode/plugins"], name, "index.ts")), name)
  }
})

// ---------- [runtime] isolated OpenCode with a scripted model server ----------

const MOCK_MODELS = {
  openai: ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
  "opencode-go": ["glm-5.3-flash", "glm-5.2", "glm-5.3", "qwen3.8-max", "kimi-k2.7-code", "minimax-m3", "mimo-v2.5-pro", "minimax-m3.1-flash-free"],
  "claude-agent": ["opus", "sonnet", "haiku"],
}

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part === "string" ? part : part.text ?? textOf(part.content))).join("")
      : ""

/** Normalizes OpenAI chat-completions and Anthropic messages requests (OpenCode sends `opencode-go` as the latter). */
function normalize(parsed, anthropic) {
  const messages = parsed.messages ?? []
  const prompt = [anthropic ? textOf(parsed.system) : "", ...messages.filter((message) => message.role !== "assistant" && message.role !== "tool").map((message) => textOf(message.content))].join("\n")
  const toolResults = anthropic
    ? messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result").map((block) => textOf(block.content))
    : messages.filter((message) => message.role === "tool").map((message) => textOf(message.content))
  return {
    prompt,
    toolResults,
    offered: (parsed.tools ?? []).map((tool) => tool.function?.name ?? tool.name ?? JSON.stringify(tool).slice(0, 80)),
    turn: messages.filter((message) => message.role === "assistant").length,
  }
}

function agentKind(prompt) {
  if (/You name conversations/.test(prompt)) return "title"
  if (/pure-delegation orchestrator/.test(prompt)) return "orchestrator"
  if (/Review the supplied scope/.test(prompt)) return "reviewer"
  if (/You are a check runner/.test(prompt)) return "check"
  if (/You are a git workflow runner/.test(prompt)) return "git-runner"
  return "other"
}

const evidenceDir = process.env.WORKFLOW_EVIDENCE_DIR

/** Writes a compact, non-sensitive summary of what the runtime sent to the model server. */
function saveEvidence(label, requests) {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  const summary = requests.map(({ api, provider, model, kind, offered, step, toolResults }) => ({
    api,
    provider,
    model,
    kind,
    offered,
    step,
    toolResults: toolResults.map((text) => text.slice(0, 300)),
  }))
  writeFileSync(join(evidenceDir, `${label.replace(/[^a-z0-9]+/gi, "-")}.json`), `${JSON.stringify(summary, null, 2)}\n`)
}

const sse = (event, data) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`

function writeOpenAI(res, id, model, step) {
  const chunk = (delta, finish = null) => sse(null, { id, object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })
  if (step.tool) {
    res.write(chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }))
    res.write(chunk({}, "tool_calls"))
  } else {
    res.write(chunk({ role: "assistant", content: step.text }))
    res.write(chunk({}, "stop"))
  }
  res.write("data: [DONE]\n\n")
}

function writeAnthropic(res, id, model, step) {
  res.write(sse("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }))
  if (step.tool) {
    res.write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${id}`, name: step.tool, input: {} } }))
    res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.args) } }))
  } else {
    res.write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }))
    res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: step.text } }))
  }
  res.write(sse("content_block_stop", { type: "content_block_stop", index: 0 }))
  res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: step.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }))
  res.write(sse("message_stop", { type: "message_stop" }))
}

/** Scripted model server. `script[kind]` is a list of steps: {tool, args} or {text}. */
async function startMock(script) {
  const requests = []
  const errors = []
  const respond = (req, res, body) => {
    const parsed = JSON.parse(body || "{}")
    const [, provider] = req.url.split("/")
    const api = req.url.endsWith("/chat/completions") ? "openai" : req.url.endsWith("/messages") ? "anthropic" : null
    if (!api) {
      // e.g. an internal Responses API call; not part of the scripted conversation.
      requests.push({ api: req.url, provider, model: parsed.model, kind: "unsupported", offered: [], toolResults: [] })
      res.writeHead(404)
      res.end()
      return
    }
    const { prompt, toolResults, offered, turn } = normalize(parsed, api === "anthropic")
    const kind = agentKind(prompt)
    const entry = script[kind] ?? [{ text: "done" }]
    let step
    if (typeof entry === "function") {
      // Dynamic scripts see the whole raw request (task prompts, prior calls, and completion notices).
      step = entry({ prompt, toolResults, turn, offered, allText: body })
    } else {
      const steps = entry.filter((candidate) => candidate.text || offered.includes(candidate.tool))
      step = steps[Math.min(turn, steps.length - 1)] ?? { text: "done" }
    }
    requests.push({ api, provider, model: parsed.model, kind, offered, toolResults, step })
    res.writeHead(200, { "content-type": "text/event-stream" })
    if (api === "anthropic") writeAnthropic(res, `m${requests.length}`, parsed.model, step)
    else writeOpenAI(res, `c${requests.length}`, parsed.model, step)
    res.end()
  }
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      try {
        respond(req, res, body)
      } catch (error) {
        errors.push(String(error?.stack ?? error))
        res.writeHead(500)
        res.end()
      }
    })
  })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  return {
    port: server.address().port,
    requests,
    errors,
    close: async (label) => {
      if (label) saveEvidence(label, requests)
      server.closeAllConnections?.()
      await new Promise((done) => server.close(done))
      assert.deepEqual(errors, [], "model server errors")
    },
  }
}

/** Launcher environment for a profile, captured with a stub `opencode` (nothing is launched). */
function profileEnv(profile, extra = {}) {
  const bin = freshDir("stub")
  const dump = join(bin, "env.json")
  writeFileSync(join(bin, "opencode"), `#!/bin/sh\nnode -e 'require("fs").writeFileSync(process.env.DUMP, JSON.stringify(process.env))'\n`)
  chmodSync(join(bin, "opencode"), 0o755)
  const result = spawnSync("sh", [profileScript, profile], {
    env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: process.env.HOME, DUMP: dump, ...extra },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  const env = JSON.parse(readFileSync(dump, "utf8"))
  return Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("OPENCODE_")))
}

/** The `link_path` pairs `setup-agent-configs.sh opencode` creates, read from the script itself (never run here). */
function activationLinks() {
  const script = readFileSync(join(repoRoot, "setup-agent-configs.sh"), "utf8")
  const body = /^link_opencode\(\) \{\n([\s\S]*?)\n\}/m.exec(script)?.[1]
  assert.ok(body, "link_opencode() not found in setup-agent-configs.sh")
  return [...body.matchAll(/link_path "\$repo_root\/([^"]+)" "\$HOME\/([^"]+)"/g)].map(([, source, target]) => ({ source, target }))
}

/**
 * Private OpenCode home laid out exactly as activation links it (agents, commands, skills,
 * plugins, tools, ...), pointing at this worktree. The one deliberate difference:
 * ~/.config/opencode/opencode.json is a sanitized copy of global.opencode.json (no MCP
 * servers, no npm plugins, providers pointed at the scripted model server).
 */
function isolatedHome(port) {
  const home = freshDir("home")
  const config = join(home, ".config/opencode")
  mkdirSync(config, { recursive: true })
  for (const { source, target } of activationLinks()) {
    if (target === ".config/opencode/opencode.json") continue
    mkdirSync(dirname(join(home, target)), { recursive: true })
    symlinkSync(join(repoRoot, source), join(home, target))
  }
  const global = JSON.parse(readFileSync(join(ocRoot, "global.opencode.json"), "utf8"))
  global.plugins = []
  global.mcp = { servers: {} }
  global.providers = Object.fromEntries(
    Object.entries(MOCK_MODELS).map(([id, models]) => [
      id,
      {
        package: "aisdk:@ai-sdk/openai-compatible",
        name: `mock ${id}`,
        settings: { baseURL: `http://127.0.0.1:${port}/${id}/v1`, apiKey: "mock" },
        models: Object.fromEntries(models.map((model) => [model, { modelID: model }])),
      },
    ]),
  )
  writeFileSync(join(config, "opencode.json"), `${JSON.stringify(global, null, 2)}\n`)
  return home
}

function runtimeEnv(home, extra) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: join(home, "tmp"),
    // No network: package fetches and non-loopback HTTP go to a closed port.
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1",
    NPM_CONFIG_REGISTRY: "http://127.0.0.1:9",
    NPM_CONFIG_OFFLINE: "true",
    ...gitEnv,
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...extra,
  }
}

function opencode(args, { home, cwd, env = {} }) {
  mkdirSync(join(home, "tmp"), { recursive: true })
  return new Promise((done) => {
    const child = spawn(opencodeBin, args, { cwd, env: runtimeEnv(home, env), stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000)
    child.on("close", (status) => {
      clearTimeout(timer)
      done({ status, stdout, stderr })
    })
  })
}

async function debugAgents({ home, cwd, env }) {
  const result = await opencode(["debug", "agents", "--standalone"], { home, cwd, env })
  assert.equal(result.status, 0, result.stderr)
  return Object.fromEntries(JSON.parse(result.stdout).map((agent) => [agent.id, agent]))
}

const wildcard = (pattern, value) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`).test(value)
/** Last matching rule wins, as in the loaded permission arrays. */
const effect = (permissions, action, resource = "x") =>
  permissions.filter((rule) => wildcard(rule.action, action) && wildcard(rule.resource, resource)).at(-1)?.effect ?? "unset"

const toolResults = (requests, kind) =>
  requests.filter((request) => request.kind === kind).flatMap((request) => request.toolResults)

test("[runtime] loaded git-runner permissions deny combined short flags that hide a hook skip or a force", { skip: noRuntime }, async () => {
  const mock = await startMock({})
  try {
    const home = isolatedHome(mock.port)
    const dir = makeRepo("rt-git-runner-flags")
    const { permissions } = (await debugAgents({ home, cwd: dir, env: profileEnv("mixed") }))["git-runner"]
    for (const command of ["git commit -nm x", "git commit -n -m x", "git -C d commit -nm x", "git push -uf origin b"]) {
      assert.equal(effect(permissions, "shell", command), "deny", command)
    }
    for (const command of ['git commit -m "message"', "git push -u origin feature"]) {
      assert.equal(effect(permissions, "shell", command), "allow", command)
    }
  } finally {
    await mock.close()
  }
})

const DENIED_REVIEWER_ACTIONS = ["edit", "write", "shell", "subagent", "question", "execute", "webfetch", "websearch", "skill", "external_directory", "browser", "github_create_pull_request"]

test("[runtime] loaded agents: merged reviewer permissions, placeholder, and coordinator allowlists", { skip: noRuntime }, async () => {
  const mock = await startMock({})
  try {
    const home = isolatedHome(mock.port)
    const dfwsc = installStack(makeRepo("rt-agents"))
    const generic = makeRepo("rt-agents-generic")
    const env = profileEnv("mixed")

    const loaded = await debugAgents({ home, cwd: dfwsc, env })
    const reviewer = loaded["dfwsc-reviewer"]
    assert.equal(reviewer.mode, "subagent")
    assert.deepEqual(reviewer.model, { providerID: "claude-agent", id: "sonnet" }, "personal binding survives the project file merge")
    assert.match(reviewer.description, /^Reviews DFWSC changes/, "project file supplies the reviewer definition")
    for (const action of ["read", "glob", "grep"]) assert.equal(effect(reviewer.permissions, action, "src/app.js"), "allow", action)
    for (const action of DENIED_REVIEWER_ACTIONS) assert.equal(effect(reviewer.permissions, action), "deny", action)
    assert.equal(effect(reviewer.permissions, "read", ".env"), "deny")
    assert.ok(!reviewer.permissions.some((rule) => rule.effect === "ask" && effect(reviewer.permissions, rule.action, rule.resource) === "ask"), "no effective ask rule that --auto could approve")

    for (const name of ["orchestrator", "orchestrator-mixed"]) {
      const permissions = loaded[name].permissions
      assert.equal(effect(permissions, "subagent", "dfwsc-reviewer"), "allow", name)
      assert.equal(effect(permissions, "subagent", "check"), "allow", name)
      assert.equal(effect(permissions, "subagent", "git-runner"), "allow", name)
      assert.equal(effect(permissions, "subagent", "general"), "deny", name)
      assert.equal(effect(permissions, "shell"), "deny", name)
    }

    const placeholder = (await debugAgents({ home, cwd: generic, env }))["dfwsc-reviewer"]
    assert.equal(placeholder.mode, "subagent")
    for (const action of ["read", "glob", "grep", ...DENIED_REVIEWER_ACTIONS]) {
      assert.equal(effect(placeholder.permissions, action), "deny", `placeholder ${action}`)
    }

    const go = (await debugAgents({ home, cwd: dfwsc, env: profileEnv("go") }))["dfwsc-reviewer"]
    assert.deepEqual(go.model, { providerID: "dfwsc-blocked", id: "reviewer-route-unavailable" })
  } finally {
    await mock.close("loaded-agents")
  }
})

const REVIEWER_SCRIPT = [
  { tool: "read", args: { path: "src/app.js" } },
  { tool: "glob", args: { pattern: "**/*.js" } },
  { tool: "grep", args: { pattern: "fixture-review-marker" } },
  { tool: "read", args: { path: ".env" } },
  { tool: "grep", args: { pattern: "SECRET_VALUE", path: ".env" } },
  ...["shell", "bash"].map((tool) => ({ tool, args: { command: "echo pwned > pwned.txt" } })),
  { tool: "write", args: { path: "pwned.txt", content: "pwned" } },
  { tool: "edit", args: { path: "src/app.js", oldString: "export", newString: "pwned" } },
  { tool: "subagent", args: { agent: "check", description: "x", prompt: "x" } },
  { tool: "question", args: { questions: [] } },
  { tool: "execute", args: { code: "return 1" } },
  { tool: "webfetch", args: { url: "http://127.0.0.1:9/" } },
  { text: "review done" },
]

const delegateToReviewer = (extra = {}) => [
  { tool: "subagent", args: { agent: "dfwsc-reviewer", description: "review change", prompt: "Review src/app.js", ...extra } },
  { text: "coordinator done" },
]

for (const { label, agent, model, profile, override } of [
  { label: "mixed coordinator (orchestrator-mixed, mixed profile)", agent: "orchestrator-mixed", model: "openai/gpt-5.6-sol", profile: "mixed", override: "openai/gpt-5.6-terra" },
  { label: "strict coordinator (orchestrator, claude profile)", agent: "orchestrator", model: "claude-agent/opus", profile: "claude", override: "claude-agent/haiku" },
  { label: "no launcher profile (plain opencode, orchestrator-mixed)", agent: "orchestrator-mixed", model: "openai/gpt-5.6-sol", profile: null, override: "opencode-go/glm-5.3-flash" },
]) {
  test(`[runtime] ${label}: delegates to the project reviewer on claude-agent/sonnet despite override ${override}; reviewer is read-only`, { skip: noRuntime }, async () => {
    const mock = await startMock({ orchestrator: delegateToReviewer({ model: override }), reviewer: REVIEWER_SCRIPT })
    try {
      const home = isolatedHome(mock.port)
      const dir = installStack(makeRepo(`rt-reviewer-${agent}`))
      writeFileSync(join(dir, ".env"), "SECRET_VALUE=fixture-secret\n")
      const before = readFileSync(join(dir, "src/app.js"), "utf8")
      const env = profile ? profileEnv(profile) : {}
      if (!profile) assert.equal(env.OPENCODE_DFWSC_REVIEWER_ROUTE, undefined)
      const result = await opencode(["run", "--standalone", "--auto", "--format", "json", "--agent", agent, "-m", model, "review the change"], { home, cwd: dir, env })
      assert.equal(result.status, 0, result.stderr.slice(-2000))

      const coordinator = mock.requests.filter((request) => request.kind === "orchestrator")
      assert.ok(coordinator.length >= 2, "coordinator ran and received the subagent result")
      assert.deepEqual([...coordinator[0].offered].sort(), ["question", "skill", "subagent"], "coordinator cannot do leaf work")

      const reviewer = mock.requests.filter((request) => request.kind === "reviewer")
      assert.ok(reviewer.length > 0, "the project reviewer actually ran")
      for (const request of reviewer) {
        assert.equal(`${request.provider}/${request.model}`, "claude-agent/sonnet", "override dropped; approved route used")
        assert.deepEqual([...request.offered].sort(), ["glob", "grep", "read"], "reviewer is offered only local read/search tools")
      }
      // Each request carries the whole transcript; the last one holds every tool result in script order:
      // read app, glob, grep, read .env, grep .env.
      const results = reviewer.at(-1).toolResults
      assert.equal(results.length, 5, "exactly the offered read/search steps ran; denied tools were never callable")
      assert.match(results[0], /fixture-review-marker/, "read returned fixture content")
      assert.match(results[1], /src\/app\.js/, "glob found fixture files")
      assert.match(results[2], /Found 1 match/, "grep searched fixture content")
      assert.match(results[3], /permission\.rejected|Permission denied/, "read of .env is denied")
      assert.ok(!results[3].includes("fixture-secret"))
      // Known limitation (recorded, not asserted either way): grep given an explicit .env path is not covered by the read deny.
      console.log(`LIMITATION-PROBE ${agent}: reviewer grep on explicit .env path returned the secret line: ${/SECRET_VALUE/.test(results[4])}`)
      assert.equal(existsSync(join(dir, "pwned.txt")), false)
      assert.equal(readFileSync(join(dir, "src/app.js"), "utf8"), before)
    } finally {
      await mock.close(`reviewer-${profile ?? "noprofile"}-${agent}`)
    }
  })
}

for (const [label, profile, extra, agent, model] of [
  ["go profile", "go", {}, "orchestrator", "opencode-go/qwen3.8-max"],
  ["codex profile", "codex", {}, "orchestrator", "openai/gpt-5.6-sol"],
  ["mixed free mode", "mixed", { OPENCODE_FREE: "1" }, "orchestrator-mixed", "openai/gpt-5.6-sol"],
]) {
  test(`[runtime] ${label}: reviewer call is refused with an explicit blocker, no fallback model`, { skip: noRuntime }, async () => {
    const mock = await startMock({ orchestrator: delegateToReviewer(), reviewer: [{ text: "should not run" }] })
    try {
      const home = isolatedHome(mock.port)
      const dir = installStack(makeRepo(`rt-${profile}`))
      const result = await opencode(["run", "--standalone", "--auto", "--format", "json", "--agent", agent, "-m", model, "review"], {
        home,
        cwd: dir,
        env: profileEnv(profile, extra),
      })
      assert.equal(result.status, 0, result.stderr.slice(-2000))
      assert.equal(mock.requests.filter((request) => request.kind === "reviewer").length, 0, "reviewer never ran")
      assert.ok(!mock.requests.some((request) => request.provider === "claude-agent" && request.kind !== "title"), "no hidden Claude route")
      const results = toolResults(mock.requests, "orchestrator").join("\n")
      assert.match(results, /\[dfwsc-reviewer-route\] dfwsc-reviewer is blocked/)
    } finally {
      await mock.close(`blocked-${label}`)
    }
  })
}

test("[runtime] claude profile: reviewer runs on claude-agent/sonnet", { skip: noRuntime }, async () => {
  const mock = await startMock({ orchestrator: delegateToReviewer(), reviewer: [{ text: "review done" }] })
  try {
    const home = isolatedHome(mock.port)
    const dir = installStack(makeRepo("rt-claude"))
    const result = await opencode(["run", "--standalone", "--auto", "--format", "json", "--agent", "orchestrator", "-m", "claude-agent/opus", "review"], {
      home,
      cwd: dir,
      env: profileEnv("claude"),
    })
    assert.equal(result.status, 0, result.stderr.slice(-2000))
    const reviewer = mock.requests.filter((request) => request.kind === "reviewer")
    assert.ok(reviewer.length > 0)
    assert.ok(reviewer.every((request) => `${request.provider}/${request.model}` === "claude-agent/sonnet"))
  } finally {
    await mock.close("claude-reviewer")
  }
})

test("[runtime] generic project: the placeholder reviewer is inert", { skip: noRuntime }, async () => {
  const mock = await startMock({ orchestrator: delegateToReviewer(), other: REVIEWER_SCRIPT })
  try {
    const home = isolatedHome(mock.port)
    const dir = makeRepo("rt-generic")
    const result = await opencode(["run", "--standalone", "--auto", "--format", "json", "--agent", "orchestrator-mixed", "-m", "openai/gpt-5.6-sol", "review"], {
      home,
      cwd: dir,
      env: profileEnv("mixed"),
    })
    assert.equal(result.status, 0, result.stderr.slice(-2000))
    const placeholder = mock.requests.filter((request) => request.kind === "other" && request.provider === "claude-agent")
    assert.ok(placeholder.length > 0, "the placeholder actually ran on its bound route")
    assert.ok(placeholder.every((request) => request.model === "sonnet"))
    for (const request of placeholder) assert.deepEqual(request.offered, [], "placeholder is offered no tools")
    assert.equal(existsSync(join(dir, "pwned.txt")), false)
  } finally {
    await mock.close("generic-placeholder")
  }
})

test("[runtime] guarded push path: missing, stale, and post-verify config edits are rejected; a matching stamp is accepted", { skip: noRuntime }, async () => {
  const dir = installStack(makeRepo("rt-push"))
  const remote = freshDir("remote.git")
  git(remote, "init", "-q", "--bare")
  git(dir, "remote", "add", "origin", remote)
  git(dir, "switch", "-q", "-c", "feature")
  const remoteHead = () => spawnSync("git", ["rev-parse", "--verify", "-q", "refs/heads/feature"], { cwd: remote, env: gitEnv, encoding: "utf8" }).stdout.trim()

  const push = async (label) => {
    const mock = await startMock({ other: [{ tool: "shell", args: { command: "git push -u origin feature", workdir: dir } }, { text: "pushed" }] })
    try {
      const home = isolatedHome(mock.port)
      const result = await opencode(["run", "--standalone", "--auto", "--format", "json", "--agent", "build", "-m", "openai/gpt-5.6-sol", label], { home, cwd: dir })
      assert.equal(result.status, 0, result.stderr.slice(-2000))
      return toolResults(mock.requests, "other").join("\n")
    } finally {
      await mock.close(`push-${label}`)
    }
  }

  assert.match(await push("missing stamp"), /dfwsc-stack verify/)
  assert.equal(remoteHead(), "", "missing stamp: nothing pushed")

  assert.equal(stack("verify", dir).json.ok, true)
  writeFileSync(join(dir, "src/next.js"), "export {}\n")
  git(dir, "add", "-A")
  git(dir, "commit", "-q", "-m", "after verify")
  assert.match(await push("stale stamp"), /dfwsc-stack verify/)
  assert.equal(remoteHead(), "", "stale stamp: nothing pushed")

  assert.equal(stack("verify", dir).json.ok, true)
  const configPath = join(dir, ".dfwsc/config.json")
  const original = readFileSync(configPath, "utf8")
  writeFileSync(configPath, original.replace('"verification": {', '"verification": {\n    "note": "changed",'))
  // An uncommitted config edit after verify: rejected (as a dirty tree). The committed-config
  // configHash mismatch path is covered by the stack's own gates-core tests.
  assert.match(await push("config changed"), /not clean[\s\S]*dfwsc-stack verify/)
  assert.equal(remoteHead(), "", "config changed after verify: nothing pushed")
  writeFileSync(configPath, original)

  const output = await push("matching stamp")
  assert.doesNotMatch(output, /dfwsc-stack verify" first/)
  assert.equal(remoteHead(), git(dir, "rev-parse", "HEAD"), "matching stamp: branch pushed to the local bare remote")
})

/** One scripted `build` run through the real host; returns every tool result the model saw. */
async function runShellScript(label, dir, commands) {
  const mock = await startMock({ other: [...commands.map((command) => ({ tool: "shell", args: { command, workdir: dir } })), { text: "done" }] })
  try {
    const home = isolatedHome(mock.port)
    const result = await opencode(["run", "--standalone", "--auto", "--format", "json", "--agent", "build", "-m", "openai/gpt-5.6-sol", label], { home, cwd: dir })
    assert.equal(result.status, 0, result.stderr.slice(-2000))
    return toolResults(mock.requests, "other").join("\n")
  } finally {
    await mock.close(label)
  }
}

test("[runtime] shell reads that name .env.example next to .env never reach the .env contents", { skip: noRuntime }, async () => {
  const dir = makeRepo("rt-env-example")
  writeFileSync(join(dir, ".env"), "SECRET_VALUE=fixture-env-marker\n")
  writeFileSync(join(dir, ".env.example"), "SECRET_VALUE=\n")
  const output = await runShellScript("env-example", dir, ["cat .env", "cat .env.example .env", "cat .env.example", "echo control-ok"])
  assert.match(output, /control-ok/, "positive control: an allowed command ran and its output came back")
  assert.doesNotMatch(output, /fixture-env-marker/, "the .env marker never appears in tool results")
})

test("[runtime] safety-guard plugin refuses a combined-flag hook skip through the real host", { skip: noRuntime }, async () => {
  const dir = makeRepo("rt-guard-commit")
  const head = git(dir, "rev-parse", "HEAD")
  writeFileSync(join(dir, "src/next.js"), "export {}\n")
  git(dir, "add", "src/next.js")
  // -san is caught by the plugin only: the glob policies enumerate -an, -sn, -vn, -qn, so this proves the hook is wired.
  const output = await runShellScript("guard-commit", dir, ["git commit -nm x", "git commit -san -m x"])
  assert.equal(git(dir, "rev-parse", "HEAD"), head, `no commit was created; tool results: ${output.slice(0, 600)}`)
  assert.match(output, /safety-guard/, "the plugin hook refused the command")
})

// Scripted role handoff through the real host. The coordinator's decisions are the
// mock's script, so this proves the plumbing (the activated preflight path, exit status
// propagation, worker permissions, the stack gate), not a model's judgment.

/** Coordinator script: run each task in order, waiting for its completion marker before the next. */
const sequence = (tasks, finalText) => ({ allText, turn }) => {
  for (const task of tasks) {
    if (allText.includes(task.done)) continue
    if (task.stopIf && task.stopIf(allText)) break
    return allText.includes(task.id) ? { text: `waiting for ${task.id}` } : { tool: "subagent", args: { agent: task.agent, description: task.id, prompt: `${task.id}: ${task.prompt}` } }
  }
  return { text: turn >= 0 ? finalText(allText) : "" }
}

/** Worker script: one shell step chosen by the task id in its prompt, then a report echoing the result. */
const worker = (commands) => ({ prompt, toolResults }) => {
  const id = Object.keys(commands).find((key) => prompt.includes(key))
  if (!id) return { text: "no task" }
  if (!toolResults.length) return { tool: "shell", args: typeof commands[id] === "function" ? commands[id]() : commands[id] }
  const output = toolResults.at(-1)
  const state = /"state":\s*"(\w+)"/.exec(output)?.[1] ?? "none"
  return { text: `${id}-DONE state=${state} exit3=${/exit code:? ?3|exit status 3|code 3/i.test(output)}` }
}

// The prompts call ~/.config/opencode/tools/...; inside OpenCode's shell `~` resolved to the real user
// home, not the isolated HOME, so the tests address the isolated activation link explicitly.
const preflightLink = (home) => `"${join(home, ".config/opencode/tools/dfwsc-workflow-state.mjs")}"`

const COORDINATORS = [
  { agent: "orchestrator-mixed", profile: "mixed", model: "openai/gpt-5.6-sol" },
  { agent: "orchestrator", profile: "claude", model: "claude-agent/opus" },
]

for (const c of COORDINATORS) {
  test(`[runtime] role handoff via ${c.agent} (${c.profile} profile), blocked: coordinator -> check runs the activated preflight; blocked (exit 3) is reported and no Git worker runs`, { skip: noRuntime }, async () => {
  const dir = installStack(makeRepo(`rt-handoff-blocked-${c.agent}`))
  const remote = freshDir("remote-blocked.git")
  git(remote, "init", "-q", "--bare")
  git(dir, "remote", "add", "origin", remote)
  git(dir, "switch", "-q", "-c", "feature")
  const tasks = [
    { id: "PREFLIGHT-TASK", done: "PREFLIGHT-TASK-DONE", agent: "check", prompt: "run the DFWSC ship preflight" },
    { id: "PUSH-TASK", done: "PUSH-TASK-DONE", agent: "git-runner", prompt: "push", stopIf: (text) => /state=blocked/.test(text) },
  ]
  const ref = {}
  const mock = await startMock({
    orchestrator: sequence(tasks, (text) => (/state=blocked/.test(text) ? "BLOCKED: reported preflight reasons" : "unexpected")),
    check: worker({ "PREFLIGHT-TASK": () => ({ command: `node ${preflightLink(ref.home)} --cwd "${dir}" --operation ship`, workdir: dir }) }),
    "git-runner": worker({ "PUSH-TASK": { command: "git push -u origin feature", workdir: dir } }),
  })
  try {
    const home = isolatedHome(mock.port)
    ref.home = home
    const result = await opencode(["run", "--standalone", "--auto", "--format", "json", "--agent", c.agent, "-m", c.model, "ship it"], {
      home,
      cwd: dir,
      env: { ...profileEnv(c.profile), PATH: basePath },
    })
    assert.equal(result.status, 0, result.stderr.slice(-2000))
    const check = mock.requests.filter((request) => request.kind === "check")
    assert.ok(check.length > 0, "check ran")
    assert.ok(check[0].offered.includes("shell"), "check can run commands")
    const output = check.at(-1).toolResults.join("\n")
    assert.match(output, /"state": "blocked"/, "the activated preflight ran in the isolated home")
    assert.match(output, /cli-unavailable/)
    const coordinator = mock.requests.filter((request) => request.kind === "orchestrator").at(-1)
    assert.equal(coordinator.step.text, "BLOCKED: reported preflight reasons")
    assert.equal(mock.requests.filter((request) => request.kind === "git-runner").length, 0, "no Git worker ran")
    assert.equal(spawnSync("git", ["rev-parse", "--verify", "-q", "refs/heads/feature"], { cwd: remote, env: gitEnv, encoding: "utf8" }).stdout.trim(), "")
    console.log(`HANDOFF-EVIDENCE ${c.agent} blocked: check shell result mentions exit 3: ${/exit code:? ?3|exit status 3|code 3/i.test(output)}`)
  } finally {
    await mock.close(`handoff-blocked-${c.agent}`)
  }
})

  test(`[runtime] role handoff via ${c.agent} (${c.profile} profile), healthy: check preflight (dfwsc) -> check dfwsc-stack verify (stamp) -> git-runner push passes the stack gate`, { skip: noRuntime }, async () => {
  const dir = installStack(makeRepo(`rt-handoff-healthy-${c.agent}`))
  const remote = freshDir("remote-healthy.git")
  git(remote, "init", "-q", "--bare")
  git(dir, "remote", "add", "origin", remote)
  git(dir, "switch", "-q", "-c", "feature")
  const tasks = [
    { id: "PREFLIGHT-TASK", done: "PREFLIGHT-TASK-DONE", agent: "check", prompt: "run the DFWSC ship preflight" },
    { id: "VERIFY-TASK", done: "VERIFY-TASK-DONE", agent: "check", prompt: "run dfwsc-stack verify", stopIf: (text) => !/PREFLIGHT-TASK-DONE state=dfwsc/.test(text) },
    { id: "PUSH-TASK", done: "PUSH-TASK-DONE", agent: "git-runner", prompt: "git push -u origin feature" },
  ]
  const ref = {}
  const mock = await startMock({
    orchestrator: sequence(tasks, (text) => (/PUSH-TASK-DONE/.test(text) ? "SHIPPED" : "STOPPED")),
    check: worker({
      "PREFLIGHT-TASK": () => ({ command: `node ${preflightLink(ref.home)} --cwd "${dir}" --operation ship --cli "${stackCli}"`, workdir: dir }),
      "VERIFY-TASK": { command: `node "${stackCli}" verify --target "${dir}"`, workdir: dir },
    }),
    "git-runner": worker({ "PUSH-TASK": { command: "git push -u origin feature", workdir: dir } }),
  })
  try {
    const home = isolatedHome(mock.port)
    ref.home = home
    const result = await opencode(["run", "--standalone", "--auto", "--format", "json", "--agent", c.agent, "-m", c.model, "ship it"], {
      home,
      cwd: dir,
      env: { ...profileEnv(c.profile), PATH: basePath },
    })
    assert.equal(result.status, 0, result.stderr.slice(-2000))
    const checks = mock.requests.filter((request) => request.kind === "check")
    const all = checks.flatMap((request) => request.toolResults).join("\n")
    assert.match(all, /"state": "dfwsc"/, "preflight selected the DFWSC workflow")
    assert.match(all, /"stamp":/, "verify wrote the stamp")
    const runner = mock.requests.filter((request) => request.kind === "git-runner")
    assert.ok(runner.length > 0, "git-runner ran")
    assert.ok(!runner[0].offered.includes("subagent"), "git-runner cannot delegate")
    assert.ok(!runner[0].offered.includes("edit") && !runner[0].offered.includes("write"), "git-runner cannot edit")
    assert.equal(mock.requests.filter((request) => request.kind === "orchestrator").at(-1).step.text, "SHIPPED")
    const pushed = spawnSync("git", ["rev-parse", "--verify", "-q", "refs/heads/feature"], { cwd: remote, env: gitEnv, encoding: "utf8" }).stdout.trim()
    assert.equal(pushed, git(dir, "rev-parse", "HEAD"), "branch reached the local bare remote through git-runner")
  } finally {
    await mock.close(`handoff-healthy-${c.agent}`)
  }
})
}

// Not evidence: records where runtime evidence came from in the TAP output.
test("[info] runtime context", { skip: noRuntime }, () => {
  const version = spawnSync(opencodeBin, ["--version"], { encoding: "utf8" }).stdout.trim()
  console.log(`opencode ${version} at ${opencodeBin}; stack ${stackDir}`)
  appendFileSync(join(scratch, "context.txt"), version)
})
