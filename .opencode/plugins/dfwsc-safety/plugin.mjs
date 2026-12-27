import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

// No static lib imports: a broken lib file must not fail the plugin load (leaving the host ungated).
// If the lib cannot be imported, shell input that mentions git/gh is denied and other tools pass.
const guarded = /(?:^|[^A-Za-z0-9_])(?:git|gh)(?:[^A-Za-z0-9_]|$)/i

// OpenCode's subagent `model` input is "providerID/modelID" or "providerID/modelID#variant" (v2.5.1 schema); bare names like Sonnet are rejected.
const OPENCODE_MODEL = /^[^/#]+\/[^#]+(?:#[^#]+)?$/

// OpenCode Code Mode (`execute`) can schedule shell commands through tools.automation, which the shell
// hook never sees. opencode.json turns both off; this is the backstop. It does not depend on the lib or on
// any safety flag, so it also applies when the lib failed to load.
const automationTool = /^(?:tools\.)?automation(?:[._]|$)/i
// Matched against raw string values (real newlines, not JSON-escaped ones): `tools` followed by `.`, `?.`
// or `[` and `automation` (whitespace and newlines allowed between), destructuring of `automation` out of
// `tools`, or the HTTP route. Aliasing `tools` into another variable is not caught; the config keys are the
// primary control.
const automationCode = /\btools\s*(?:\?\.\s*\[|\?\.|\.|\[)\s*['"`]?\s*automation\b|\{[^{}]*\bautomation\b[^{}]*\}\s*=\s*(?:await\s+)?tools\b|experimental\/automation/i

function stringsOf(value, out = [], depth = 0) {
  if (typeof value === 'string') out.push(value)
  else if (depth < 8 && value && typeof value === 'object') {
    for (const child of Object.values(value)) stringsOf(child, out, depth + 1)
  }
  return out
}

function automationViolation(event) {
  const tool = typeof event.tool === 'string' ? event.tool : ''
  const hit = automationTool.test(tool)
    || (tool === 'execute' && stringsOf(event.input).some((text) => automationCode.test(text)))
  return hit
    ? new Error('[dfwsc-safety:automation] Automations are disabled by the DFWSC safety guard: they schedule commands that bypass the shell checks. Run the command directly with the shell tool.')
    : null
}

// Config is resolved per event from the event's effective cwd (so a linked worktree finds its own or
// the main worktree's .dfwsc/config.json) and cached by path + mtime, reloading when the file changes.
function makeConfigResolver(loadConfig) {
  const cache = new Map()
  return (directory, cwd) => {
    const key = `${directory ?? ''}\0${cwd ?? ''}`
    const hit = cache.get(key)
    if (hit) {
      try {
        if (statSync(hit.path).mtimeMs === hit.mtimeMs) return hit.config
      } catch { /* file gone: reload */ }
      cache.delete(key)
    }
    const config = loadConfig(directory ?? cwd, cwd)
    if (config.path && !config.malformed) {
      try {
        cache.set(key, { path: config.path, mtimeMs: statSync(config.path).mtimeMs, config })
      } catch { /* not cacheable */ }
    }
    return config
  }
}

export async function setup(ctx) {
  let lib = null
  let libError = null
  try {
    const [config, core, delegation] = await Promise.all([import('./lib/config.mjs'), import('./lib/core.mjs'), import('./lib/delegation.mjs')])
    lib = { loadConfig: config.loadConfig, evaluate: core.evaluate, patchFilePaths: core.patchFilePaths, delegationNotice: delegation.delegationNotice, resolveConfigDelegation: delegation.resolveConfigDelegation, pairedModel: delegation.pairedModel }
  } catch (error) {
    libError = error
  }
  if (!lib) {
    await ctx.tool.hook('execute.before', (event) => {
      const automation = automationViolation(event)
      if (automation) throw automation
      const command = event.input?.command
      if (['shell', 'bash'].includes(event.tool) && (typeof command !== 'string' || guarded.test(command))) {
        throw new Error(`[dfwsc-safety:load] The safety guard failed to load (${libError?.message ?? libError}); git and gh commands are blocked until it is repaired.`)
      }
    })
    return
  }
  const { loadConfig, evaluate, patchFilePaths } = lib
  const directory = ctx.location?.directory
  const resolveConfig = makeConfigResolver(loadConfig)
  const effectiveCwd = (input) => {
    // Shell args carry the working dir as `workdir`; when absent the shell runs in the session directory.
    const workdir = input.workdir ?? input.cwd
    return resolve(directory ?? process.cwd(), typeof workdir === 'string' && workdir ? workdir : '.')
  }
  const config = directory ? resolveConfig(directory, directory) : { content: null, value: {} }

  await ctx.tool.hook('execute.before', (event) => {
    const automation = automationViolation(event)
    if (automation) throw automation
    const input = event.input ?? {}
    const shell = ['shell', 'bash'].includes(event.tool)
    const cwd = effectiveCwd(input)
    const eventConfig = resolveConfig(directory, cwd)
    let normalized = input
    if (event.tool === 'edit' || event.tool === 'write') {
      const file = input.path ?? input.filePath
      normalized = { ...input, ...(typeof file === 'string' ? { path: file } : {}) }
    } else if (event.tool === 'patch') {
      const text = typeof input.patchText === 'string' ? input.patchText : ''
      const paths = patchFilePaths(text, cwd)
      normalized = { ...input, path: paths[0], paths }
    }
    let delegation = (event.tool === 'subagent' || event.tool === 'task') && !normalized?.sessionID // resumed sessions keep their model
      ? lib.resolveConfigDelegation(eventConfig.value, normalized, { host: 'opencode' })
      : null
    if (delegation && (delegation.valid === false || delegation.compatible === false)) {
      throw new Error(`[dfwsc-safety:delegation] ${delegation.reason ?? 'Unsupported requested model'}`)
    }
    // OpenCode's subagent `model` input only accepts "providerID/modelID[#variant]"; a bare pool name is rejected at run time.
    // Only the high tier's models are bare for every request; an explicit bare Sonnet/Haiku (the other side of a pair) fails the same way.
    if (delegation && !OPENCODE_MODEL.test(delegation.model)) {
      if (delegation.tier === 'high') {
        throw new Error(`[dfwsc-safety:delegation] The high tier cannot run on OpenCode: its approved models are bare names ("Astra", "Fable"; resolved "${delegation.model}"), and OpenCode requires a providerID/modelID value for a subagent model. Choose the standard or small tier`)
      }
      throw new Error(`[dfwsc-safety:delegation] Model "${delegation.model}" cannot run on OpenCode: it is a bare name, and OpenCode requires a providerID/modelID value for a subagent model. Request its OpenCode pair "${lib.pairedModel(delegation.model, 'opencode')}" instead`)
    }
    if (delegation && (delegation.enforceable === false || event.input?.model !== delegation.model)) {
      try {
        if (!event.input || typeof event.input !== 'object') throw new Error('missing mutable subagent input')
        event.input.model = delegation.model
      } catch {
        throw new Error('[dfwsc-safety:delegation] Resolved model cannot be enforced')
      }
      if (event.input.model !== delegation.model) {
        throw new Error('[dfwsc-safety:delegation] Resolved model cannot be enforced')
      }
      normalized = { ...normalized, model: delegation.model }
      delegation = lib.resolveConfigDelegation(eventConfig.value, normalized, { host: 'opencode' })
    }
    const decision = evaluate({
      kind: shell ? 'shell' : 'tool',
      tool: event.tool,
      input: normalized,
      cwd,
      directory: directory ?? cwd,
    }, { config: eventConfig })
    if (decision.decision === 'deny') throw new Error(`[dfwsc-safety:${decision.gate}] ${decision.reason}`)
    if (delegation) console.error(lib.delegationNotice(delegation))
  })

  // Registered only when the project enables it; each event still re-reads the config for its cwd.
  if (config.value.safety?.subagents?.requireDelegatedEdits === true) {
    await ctx.tool.hook('execute.before', async (event) => {
      if (!['edit', 'write', 'patch'].includes(event.tool)) return
      if (resolveConfig(directory, effectiveCwd(event.input ?? {})).value.safety?.subagents?.requireDelegatedEdits !== true) return
      if (typeof event.sessionID !== 'string') {
        throw new Error('[dfwsc-safety:delegation] Cannot verify that this edit runs in a child session.')
      }
      const response = await ctx.session.get({ sessionID: event.sessionID })
      const session = response?.data ?? response
      if (!session?.parentID) {
        throw new Error('[dfwsc-safety:delegation] Primary-session edits are disabled; delegate this edit to a child agent.')
      }
    })
  }

  const contextIndex = directory ? join(directory, 'docs/context/INDEX.md') : ''
  if (contextIndex && existsSync(contextIndex)) {
    await ctx.session.hook('context', (event) => {
      const content = readFileSync(contextIndex, 'utf8').slice(0, 3_000)
      event.system.push({
        type: 'text',
        text: `Project context index (read the linked topic when it applies):\n\n${content}`,
      })
    })
  }

  const responsePolicy = config.value.safety?.responses
  if (responsePolicy?.requireHandbackChecklist === true || Number.isInteger(responsePolicy?.maxTokens)) {
    await ctx.session.hook('context', (event) => {
      if (responsePolicy.requireHandbackChecklist === true) {
        event.system.push({
          type: 'text',
          text: 'Every subagent handback must include: Acceptance check, verification evidence, remaining uncertainty, and `Context docs:`.',
        })
      }
      if (Number.isInteger(responsePolicy.maxTokens) && responsePolicy.maxTokens > 0) {
        event.options.maxTokens = Math.min(event.options.maxTokens ?? Infinity, responsePolicy.maxTokens)
      }
    })
  }
}

export default { id: 'dfwsc.safety', setup }
