#!/usr/bin/env node
// DFWSC workflow preflight for the personal OpenCode coordinators.
//
// Prints one JSON object: { state: "generic" | "dfwsc" | "blocked", operation,
// effectiveRoot, reasons, capabilities, ... }. Exit status: 0 for generic/dfwsc,
// 3 for blocked, 2 for usage errors.
//
// - No DFWSC config and no installation markers anywhere in the cwd's ancestry: generic.
// - Config is resolved in the stack hook resolver's order (git toplevel of cwd, then
//   the main worktree root, then --directory); the first existing config wins,
//   malformed or not.
// - Malformed config, orphaned markers, missing or modified managed files, shadowed
//   or overridden reviewer definitions, a reviewer that is not default-deny
//   read/glob/grep, an unhealthy `dfwsc-stack doctor`, an incompatible reviewer
//   route, git being unavailable where ancestry matters, or (for shipping) no
//   trusted CLI mean blocked.
//
// It writes no files, installs nothing, and contacts no network. Child processes:
// `git rev-parse` (with inherited GIT_* variables removed) and, when a trusted
// preinstalled CLI is found, `dfwsc-stack doctor`. Doctor is executed code: only a
// CLI given by absolute path whose real path lies outside the inspected project is
// trusted, and it is spawned by that absolute real path.

import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

export const OPERATIONS = ["deliver", "review", "ship"]
const CONFIG = ".dfwsc/config.json"
const MANIFEST = ".dfwsc/install-manifest.json"
const REVIEWER = ".opencode/agents/dfwsc-reviewer.md"
const PLUGIN = ".opencode/plugins/dfwsc-safety/index.js"
const HOOK = ".dfwsc/hooks/dfwsc-hook.mjs"
const SKILLS = ["dfwsc", "dfwsc-context", "dfwsc-verify", "dfwsc-review", "dfwsc-ship"]
const REQUIRED_OPENCODE = [REVIEWER, PLUGIN, ...SKILLS.map((name) => `.opencode/skills/${name}/SKILL.md`)]
// Other places OpenCode may load a same-named reviewer agent from.
const REVIEWER_ALIASES = [".opencode/agent/dfwsc-reviewer.md"]
const PROJECT_CONFIGS = ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"]
// Paths whose presence without a config means a partial or orphaned install.
const MARKERS = [CONFIG, MANIFEST, HOOK, REVIEWER, PLUGIN, ".opencode/skills/dfwsc/SKILL.md", ".opencode/skills/dfwsc-ship/SKILL.md"]
// The only actions a project reviewer may allow.
const REVIEWER_READ_ACTIONS = new Set(["read", "glob", "grep"])
const REVIEWER_KEYS = new Set(["description", "mode", "permissions"])
const APPROVED_REVIEWER_MODEL = "claude-agent/sonnet"

const sha256 = (content) => createHash("sha256").update(content).digest("hex")

const isFile = (path) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

const isDirectory = (path) => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const within = (root, path) => {
  const rel = relative(root, path)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

// Inherited GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_PARAMETERS, ... could point resolution at another repository.
const gitEnv = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")))

function gitPath(cwd, env, ...args) {
  const result = spawnSync("git", ["rev-parse", ...args], { cwd, env: gitEnv(env), encoding: "utf8", timeout: 10_000, windowsHide: true })
  if (result.error) return { error: `git could not run (${result.error.code ?? result.error.message})` }
  if (result.status !== 0) return { error: `git rev-parse exited ${result.status}`, notRepo: /not a git repository/i.test(result.stderr ?? "") }
  return { value: result.stdout.trim() || null }
}

/** Same shapes git itself accepts: a `.git` directory with HEAD, or a `gitdir:` file (linked worktree). */
function looksLikeRepository(dir) {
  const path = join(dir, ".git")
  if (isDirectory(path)) return isFile(join(path, "HEAD"))
  try {
    return readFileSync(path, "utf8").startsWith("gitdir:")
  } catch {
    return false
  }
}

const canonicalPath = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

const ancestors = (start) => {
  const list = []
  for (let current = start; ; current = dirname(current)) {
    list.push(current)
    if (dirname(current) === current) return list
  }
}

/** Mirrors stack templates/.dfwsc/hooks/lib/config.mjs loadConfig candidate order. */
export function configCandidates(directory, cwd, env = process.env) {
  const toplevel = gitPath(cwd, env, "--show-toplevel")
  const common = toplevel.value ? gitPath(cwd, env, "--path-format=absolute", "--git-common-dir") : toplevel
  const mainRoot = common.value ? dirname(common.value) : null
  return {
    toplevel: toplevel.value ?? null,
    mainRoot,
    gitError: toplevel.error && !toplevel.notRepo ? toplevel.error : common.error && !common.notRepo ? common.error : null,
    candidates: [...new Set([toplevel.value, mainRoot, directory].filter(Boolean))],
  }
}

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""))
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { error: "root is not a JSON object" }
    return { value }
  } catch (error) {
    return { error: error.code === "ENOENT" ? "missing" : `unreadable or invalid JSON (${error.code ?? "parse error"})` }
  }
}

const unquote = (value) => {
  const text = value.trim()
  const quoted = /^"([^"]*)"$/.exec(text) ?? /^'([^']*)'$/.exec(text)
  if (quoted) return quoted[1]
  return /^[A-Za-z0-9_*.\-/]+$/.test(text) ? text : null
}

/**
 * Strict parser for the flat frontmatter form the stack emits. Anything else
 * (quoted or unknown keys, inline lists, legacy `permission:`/`tools:`) is reported
 * as unsupported, so the caller fails closed.
 */
export function reviewerPermissions(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!match) return { problems: ["reviewer has no frontmatter"] }
  const problems = []
  const rules = []
  let mode
  let inPermissions = false
  let sawPermissions = false
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim()) continue
    const top = /^([A-Za-z_][\w-]*):(.*)$/.exec(line)
    if (top) {
      const [, key, rest] = top
      inPermissions = false
      if (!REVIEWER_KEYS.has(key)) problems.push(`unsupported frontmatter key ${key}`)
      else if (key === "mode") mode = unquote(rest)
      else if (key === "permissions") {
        if (rest.trim()) problems.push("permissions must be a block list")
        inPermissions = true
        sawPermissions = true
      }
      continue
    }
    if (!inPermissions) {
      if (/^\s/.test(line)) continue // continuation of description, etc.
      problems.push(`unsupported frontmatter line: ${line.trim()}`)
      continue
    }
    const item = /^ {2}- ([a-z]+): (.+)$/.exec(line)
    const field = /^ {4}([a-z]+): (.+)$/.exec(line)
    const entry = item ?? field
    if (!entry || !["action", "resource", "effect"].includes(entry[1])) {
      problems.push(`unsupported permissions line: ${line.trim()}`)
      continue
    }
    const value = unquote(entry[2])
    if (value === null) {
      problems.push(`unsupported value in: ${line.trim()}`)
      continue
    }
    if (item) rules.push({ [entry[1]]: value })
    else if (!rules.length || entry[1] in rules[rules.length - 1]) problems.push(`ambiguous permissions line: ${line.trim()}`)
    else rules[rules.length - 1][entry[1]] = value
  }
  if (!sawPermissions) problems.push("reviewer frontmatter has no V2 permissions list")
  for (const rule of rules) {
    if (!rule.action || !rule.resource || !rule.effect) problems.push(`incomplete permission rule ${JSON.stringify(rule)}`)
  }
  return { mode, rules, problems }
}

/** A reviewer is read-only when its first rule denies everything and every later allow is read/glob/grep. */
export function reviewerProblems(text) {
  const parsed = reviewerPermissions(text)
  const problems = [...parsed.problems]
  if (parsed.mode !== "subagent") problems.push(`reviewer mode is ${parsed.mode ?? "unset"}, expected subagent`)
  const [first] = parsed.rules ?? []
  if (!first || first.action !== "*" || first.resource !== "*" || first.effect !== "deny") {
    problems.push("reviewer permissions do not start with a default deny (* * deny)")
  }
  for (const rule of parsed.rules ?? []) {
    if (rule.effect === "deny") continue
    if (rule.effect !== "allow") problems.push(`reviewer rule effect ${rule.effect} is not allow or deny`)
    else if (!REVIEWER_READ_ACTIONS.has(rule.action)) problems.push(`reviewer allows non-read action ${rule.action}`)
  }
  return problems
}

/**
 * Resolves a preinstalled CLI: --cli, then DFWSC_STACK_CLI, then absolute PATH entries.
 * Never installs or fetches. A candidate whose real path lies inside any inspected
 * project root is refused (and never executed).
 */
export function resolveCli(explicit, env, untrustedRoots) {
  const trust = (candidate, source) => {
    if (!isAbsolute(candidate)) return { path: null, source, error: `${source} must be an absolute path (got ${candidate})` }
    let real
    try {
      real = realpathSync(candidate)
    } catch {
      return { path: null, source, error: `${candidate} does not exist` }
    }
    if (!isFile(real)) return { path: null, source, error: `${candidate} is not a file` }
    const root = untrustedRoots.find((dir) => within(dir, real))
    if (root) return { path: null, source, untrusted: true, error: `${candidate} resolves to ${real}, inside the inspected project ${root}; refusing to execute it` }
    return { path: real, source }
  }
  if (explicit) return trust(explicit, "--cli")
  if (env.DFWSC_STACK_CLI) return trust(env.DFWSC_STACK_CLI, "DFWSC_STACK_CLI")
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!directory || !isAbsolute(directory)) continue
    const candidate = join(directory, "dfwsc-stack")
    try {
      accessSync(candidate, constants.X_OK)
    } catch {
      continue
    }
    return trust(candidate, "PATH")
  }
  return { path: null, source: null, error: "dfwsc-stack is not installed (no absolute PATH entry has it; no --cli or DFWSC_STACK_CLI)" }
}

function runDoctor(cli, root, env) {
  const viaNode = /\.(?:m?js|cjs)$/.test(cli)
  const [command, args] = viaNode ? [process.execPath, [cli, "doctor", "--target", root]] : [cli, ["doctor", "--target", root]]
  const result = spawnSync(command, args, { cwd: root, env: gitEnv(env), encoding: "utf8", timeout: 60_000, windowsHide: true })
  let report = null
  try {
    report = JSON.parse(result.stdout)
  } catch {
    // reported below
  }
  if (!report || typeof report !== "object") {
    return { ran: true, ok: false, exitStatus: result.status, failing: [`doctor produced no JSON report (exit ${result.status ?? result.error?.message})`] }
  }
  const failing = (report.checks ?? []).filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`)
  if (result.status !== 0) failing.push(`doctor exited ${result.status}`)
  if (report.ok !== true) failing.push("doctor did not report ok:true")
  return { ran: true, ok: failing.length === 0, failing, exitStatus: result.status }
}

/** Reviewer route as exported by tools/model-profile.sh. Without a launcher profile the route plugin pins Sonnet. */
export function reviewerRoute(env = process.env) {
  const route = env.OPENCODE_DFWSC_REVIEWER_ROUTE
  if (!route) {
    return {
      status: "ok",
      model: APPROVED_REVIEWER_MODEL,
      source: "no launcher profile: plugins/dfwsc-reviewer-route pins claude-agent/sonnet (not verified loaded by this preflight)",
    }
  }
  if (route === "ok" && env.OPENCODE_DFWSC_REVIEWER_MODEL) {
    return { status: "ok", model: env.OPENCODE_DFWSC_REVIEWER_MODEL, source: `launcher profile ${env.OPENCODE_MODEL_PROFILE ?? "unknown"}` }
  }
  return {
    status: "blocked",
    model: null,
    source: `launcher profile ${env.OPENCODE_MODEL_PROFILE ?? "unknown"}`,
    detail: route.startsWith("blocked:") ? route.slice("blocked:".length) : `invalid route ${route}`,
  }
}

/** Directories OpenCode searches for project `.opencode/` content: cwd up to the worktree root. */
function loadDirectories(cwd, stop) {
  const directories = []
  for (let current = cwd; ; current = dirname(current)) {
    directories.push(current)
    if (!stop || current === stop || !within(stop, current) || dirname(current) === current) return directories
  }
}

const safeManifestKey = (name) =>
  typeof name === "string" && !isAbsolute(name) && !name.includes("\\") && name.split("/").every((part) => part && part !== "." && part !== "..")

export function inspect({ cwd = process.cwd(), directory, operation = "deliver", cli, env = process.env } = {}) {
  const reasons = []
  const block = (code, detail, scope) => reasons.push({ code, detail, scope })
  const result = { state: "generic", operation, cwd: resolve(cwd), effectiveRoot: null, configPath: null, reasons }
  const blocked = () => {
    result.state = "blocked"
    return result
  }

  if (!OPERATIONS.includes(operation)) throw new Error(`unknown operation ${operation}; expected ${OPERATIONS.join(", ")}`)
  if (!isDirectory(result.cwd)) {
    block("cwd-invalid", `${result.cwd} is not a directory`, "all")
    return blocked()
  }
  const projectDirectory = resolve(directory ?? result.cwd)
  const { toplevel, mainRoot, gitError, candidates } = configCandidates(projectDirectory, result.cwd, env)
  result.gitToplevel = toplevel
  result.mainWorktreeRoot = mainRoot

  // Ancestry evidence independent of git: repositories and DFWSC files above the cwd.
  const lineage = ancestors(result.cwd)
  const repoAncestors = lineage.filter(looksLikeRepository)
  // When git resolved a repository, its toplevel is the boundary: like the stack's hook
  // resolver and OpenCode's project loading, nothing above a distinct nested repository
  // applies to it. Without a resolved repository (git failed or no repo), scan all ancestors.
  const markerAncestors = lineage
    .filter((dir) => !toplevel || within(canonicalPath(toplevel), canonicalPath(dir)))
    .filter((dir) => MARKERS.some((marker) => existsSync(join(dir, marker))))
  if (gitError && (repoAncestors.length || markerAncestors.length)) {
    block("git-unavailable", `${gitError}; cannot establish the repository and worktree roots above ${result.cwd} (found ${[...repoAncestors, ...markerAncestors].join(", ")})`, "all")
    result.effectiveRoot = markerAncestors[0] ?? repoAncestors[0]
    return blocked()
  }

  let configRoot = null
  for (const candidate of candidates) {
    const path = join(candidate, CONFIG)
    if (!existsSync(path)) continue
    configRoot = candidate
    result.configPath = path
    break
  }

  if (!configRoot) {
    const orphaned = candidates.flatMap((candidate) =>
      MARKERS.filter((marker) => existsSync(join(candidate, marker))).map((marker) => join(candidate, marker)),
    )
    if (orphaned.length) {
      result.effectiveRoot = toplevel ?? projectDirectory
      block("orphaned-install", `DFWSC files exist without ${CONFIG}: ${orphaned.join(", ")}`, "all")
      return blocked()
    }
    const outside = markerAncestors.filter((dir) => !candidates.includes(dir))
    if (outside.length) {
      result.effectiveRoot = outside[0]
      block("dfwsc-ancestor-unresolved", `DFWSC files above the cwd at ${outside.join(", ")} are outside the resolved roots; rerun with --directory <project root>`, "all")
      return blocked()
    }
    return result
  }

  result.effectiveRoot = configRoot
  // Compare real paths: a project reached through a symlink must not hide a CLI inside it.
  const untrustedRoots = [...new Set([...candidates, configRoot, result.cwd].flatMap((path) => [resolve(path), canonicalPath(path)]))]
  const config = readJson(result.configPath)
  if (config.error) block("config-malformed", `${result.configPath}: ${config.error}`, "all")
  else if (!Array.isArray(config.value.verification?.commands)) {
    block("config-invalid", `${result.configPath}: verification.commands must be an array`, "all")
  }

  const manifestPath = join(configRoot, MANIFEST)
  const manifest = readJson(manifestPath)
  let managedHashes = {}
  if (manifest.error) block("manifest-unavailable", `${manifestPath}: ${manifest.error}`, "all")
  else if (manifest.value.schemaVersion !== 1 || manifest.value.owner !== "dfwsc-stack" || !manifest.value.files || typeof manifest.value.files !== "object") {
    block("manifest-invalid", `${manifestPath} is not a DFWSC Stack manifest`, "all")
  } else if (Object.keys(manifest.value.files).some((name) => !safeManifestKey(name))) {
    block("manifest-invalid", `${manifestPath} names paths outside the project: ${Object.keys(manifest.value.files).filter((name) => !safeManifestKey(name)).join(", ")}`, "all")
  } else {
    managedHashes = manifest.value.files
    const changed = Object.entries(managedHashes)
      .filter(([name]) => name !== CONFIG)
      .filter(([name, expected]) => {
        const path = join(configRoot, name)
        return !isFile(path) || sha256(readFileSync(path)) !== expected
      })
      .map(([name]) => name)
    if (changed.length) block("managed-files-changed", `missing or modified managed files: ${changed.join(", ")}`, "all")
  }
  if (!isFile(join(configRoot, HOOK))) block("hook-missing", `${join(configRoot, HOOK)} is missing`, "all")

  // OpenCode loads project agents, skills, and plugins from every directory between the
  // session cwd and its worktree root. Each loaded copy must be the managed file.
  const searchRoots = loadDirectories(result.cwd, toplevel ?? projectDirectory)
  const missing = REQUIRED_OPENCODE.filter((name) => !searchRoots.some((root) => isFile(join(root, name))))
  if (missing.length) block("opencode-capability-missing", `OpenCode cannot load: ${missing.join(", ")}`, "all")
  const shadows = []
  for (const root of searchRoots) {
    for (const name of [...REQUIRED_OPENCODE, ...REVIEWER_ALIASES]) {
      const path = join(root, name)
      if (!isFile(path)) continue
      const expected = managedHashes[name === REVIEWER_ALIASES[0] ? REVIEWER : name]
      if (!expected || sha256(readFileSync(path)) !== expected) shadows.push(path)
    }
  }
  const reviewerShadows = shadows.filter((path) => path.endsWith("dfwsc-reviewer.md"))
  const otherShadows = shadows.filter((path) => !reviewerShadows.includes(path))
  if (reviewerShadows.length) block("reviewer-shadowed", `loaded reviewer copies differ from the managed file: ${reviewerShadows.join(", ")}`, "all")
  if (otherShadows.length) block("managed-file-shadowed", `loaded copies differ from the managed files: ${otherShadows.join(", ")}`, "all")

  const overrides = searchRoots.flatMap((root) =>
    PROJECT_CONFIGS.map((name) => join(root, name)).filter((path) => isFile(path) && readFileSync(path, "utf8").includes("dfwsc-reviewer")),
  )
  if (overrides.length) block("reviewer-overridden", `project config redefines dfwsc-reviewer: ${overrides.join(", ")}`, "review")

  const reviewerPath = searchRoots.map((root) => join(root, REVIEWER)).find(isFile)
  for (const path of searchRoots.map((root) => join(root, REVIEWER)).filter(isFile)) {
    const problems = reviewerProblems(readFileSync(path, "utf8"))
    if (problems.length) block("reviewer-not-read-only", `${path}: ${problems.join("; ")}`, "review")
  }

  const route = reviewerRoute(env)
  result.reviewer = { path: reviewerPath ?? null, route }
  if (route.status !== "ok") block("reviewer-route-incompatible", `${route.source}: ${route.detail}`, "review")

  const resolved = resolveCli(cli, env, untrustedRoots)
  result.cli = resolved
  if (resolved.path) {
    result.doctor = runDoctor(resolved.path, configRoot, env)
    if (!result.doctor.ok) block("doctor-failed", result.doctor.failing.join("; "), "all")
  } else {
    result.doctor = { ran: false }
    block(resolved.untrusted ? "cli-untrusted" : "cli-unavailable", resolved.error, "ship")
  }
  result.healthEvidence = result.doctor.ran ? "doctor (trusted preinstalled CLI) and structural checks" : "structural checks only (no CLI doctor)"

  // Delivery work that needs independent review must also pass the `review` operation.
  const applies = (scope, op) => scope === "all" || scope === op || (scope === "review" && op === "ship")
  result.capabilities = Object.fromEntries(
    OPERATIONS.map((op) => [op, reasons.filter((reason) => applies(reason.scope, op)).length === 0]),
  )
  result.state = result.capabilities[operation] ? "dfwsc" : "blocked"
  result.reasons = reasons.filter((reason) => applies(reason.scope, operation))
  result.otherReasons = reasons.filter((reason) => !applies(reason.scope, operation))
  return result
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    const take = (key) => {
      if (value === undefined) throw new Error(`${flag} requires a value`)
      options[key] = value
      index += 1
    }
    if (flag === "--cwd") take("cwd")
    else if (flag === "--directory") take("directory")
    else if (flag === "--operation") take("operation")
    else if (flag === "--cli") take("cli")
    else throw new Error(`unknown argument ${flag}`)
  }
  return options
}

// Activation runs this through a symlink (~/.config/opencode/tools/...), so compare real paths.
const invokedPath = (() => {
  try {
    return realpathSync(process.argv[1] ?? "")
  } catch {
    return process.argv[1] ?? ""
  }
})()
if (import.meta.url === pathToFileURL(invokedPath).href) {
  let output
  try {
    output = inspect(parseArgs(process.argv.slice(2)))
  } catch (error) {
    console.error(`dfwsc-workflow-state: ${error.message}`)
    console.error("usage: dfwsc-workflow-state.mjs [--cwd DIR] [--directory DIR] [--operation deliver|review|ship] [--cli ABSOLUTE_PATH]")
    process.exit(2)
  }
  console.log(JSON.stringify(output, null, 2))
  process.exit(output.state === "blocked" ? 3 : 0)
}
