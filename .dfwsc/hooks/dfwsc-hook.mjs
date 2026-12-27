#!/usr/bin/env node
// DFWSC gate entrypoint for the Claude and Codex hosts: node dfwsc-hook.mjs <claude|codex>
import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

// Bootstrap: nothing under lib/ or adapters/ is imported statically. A missing or broken lib
// file would otherwise exit 1 (non-blocking for the hosts) before any fail-closed path runs.
const adapterFiles = { claude: './adapters/claude.mjs', codex: './adapters/codex.mjs' }
const WATCHDOG_MS = 20_000

// Raw input that touches git/gh or SQL must fail closed when the guard itself breaks.
const failClosedInput = /(?:^|[^A-Za-z0-9_])(?:git|gh)(?:[^A-Za-z0-9_]|$)|execute_sql|apply_migration|\bsql\b/i

const isStopInput = (raw) => typeof raw === 'string' && /"hook_event_name"\s*:\s*"Stop"/.test(raw)

// Stop must never exit 2 (the host would block and re-prompt, possibly looping), so a Stop
// failure only warns. Everywhere else a guarded or unreadable input fails closed.
function internalFailure(raw, error, { stop = false } = {}) {
  if (stop) return { code: 0, stdout: '', stderr: `dfwsc-hook: ${error?.message ?? error} (continuing: Stop never blocks on internal errors)\n` }
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { code: 2, stdout: '', stderr: `dfwsc-hook: unreadable or empty stdin (${error?.message ?? error}) (blocking: cannot tell what is being run)\n` }
  }
  const closed = failClosedInput.test(raw)
  const message = `dfwsc-hook: ${error?.message ?? error}${closed ? ' (blocking: guarded command)' : ' (continuing: not a guarded command)'}`
  return { code: closed ? 2 : 0, stdout: '', stderr: `${message}\n` }
}

/** Pure handler: returns { code, stdout, stderr } for the raw stdin text. */
export async function handle(host, raw, { evaluate, load, event: hint } = {}) {
  let payload
  let stop = hint === 'Stop' || isStopInput(raw)
  try {
    const adapterFile = adapterFiles[host]
    if (!adapterFile) throw new Error(`unknown host "${host}"`)
    const { normalize } = await import(adapterFile)
    evaluate ??= (await import('./lib/core.mjs')).evaluate
    load ??= (await import('./lib/config.mjs')).loadConfig
    const { HOST_REVIEWER_MODELS, HOST_REVIEWER_PINS, delegationNotice, normalizeModel, resolveConfigDelegation } = await import('./lib/delegation.mjs')
    payload = JSON.parse(raw)
    if (!payload || typeof payload !== 'object') throw new Error('input is not a JSON object')
    stop = stop || payload.hook_event_name === 'Stop'
    const event = normalize(payload)
    // The resolver sees the model as written: Codex runs only bare slugs, so a provider-prefixed form must stay visible.
    const requestedModel = event.tool === 'subagent' && event.input && Object.hasOwn(event.input, 'model') ? event.input.model : undefined
    if (requestedModel !== undefined) event.input.model = normalizeModel(requestedModel)

    const config = load(event.projectRoot, event.cwd)
    const delegation = event.tool === 'subagent'
      ? resolveConfigDelegation(config.value, requestedModel === undefined ? event.input : { ...event.input, model: requestedModel }, { host })
      : null
    if (delegation && (delegation.valid === false || delegation.compatible === false)) {
      return {
        code: 0,
        stderr: '',
        stdout: `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `[dfwsc-safety:delegation] ${delegation.reason ?? 'Unsupported requested model'}`,
          },
        })}\n`,
      }
    }
    if (delegation && delegation.enforceable === false) {
      // Codex runs only bare OpenAI slugs: hint the runnable form, and say so when the tier has no such model.
      // A cross-pair request (`pair` set) hints the host's own member of the requested model's tier.
      const target = delegation.pair ?? delegation.model
      const codexSlug = host === 'codex' && target === HOST_REVIEWER_MODELS.codex ? HOST_REVIEWER_PINS.codex : null
      const foreign = delegation.pair ? `Requested model "${delegation.requestedModel}" belongs to another host. ` : ''
      const reason = host !== 'codex'
        ? `${foreign}Resolved model cannot be enforced; this host cannot inject it, so request model "${target}" explicitly`
        : codexSlug
          ? `${foreign}Resolved model cannot be enforced; this host cannot inject it, so request model "${codexSlug}" explicitly`
          : `${foreign}The ${delegation.tier} tier cannot run on Codex: its model "${target}" is not a bare OpenAI model slug, and Codex runs only bare OpenAI slugs (the standard tier runs as "${HOST_REVIEWER_PINS.codex}"). Choose the standard tier, or delegate from a host that can run it`
      return {
        code: 0,
        stderr: '',
        stdout: `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `[dfwsc-safety:delegation] ${reason}`,
          },
        })}\n`,
      }
    }
    const result = evaluate(event, { config })
    if (result.decision === 'deny') {
      return {
        code: 0,
        stderr: '',
        stdout: `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `[dfwsc-safety:${result.gate}] ${result.reason}`,
          },
        })}\n`,
      }
    }
    if (result.decision === 'block') {
      return { code: 0, stderr: '', stdout: `${JSON.stringify({ decision: 'block', reason: result.reason })}\n` }
    }
    const notice = delegation ? `${delegationNotice(delegation)}\n` : ''
    return { code: 0, stdout: '', stderr: notice }
  } catch (error) {
    return internalFailure(raw, error, { stop })
  }
}

function emit(result) {
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
}

// gate evaluation is synchronous (git probes), so run it in a worker and keep the watchdog on the main thread
function main() {
  const host = process.argv[2]
  const event = process.argv[3] // optional: lets an empty stdin on Stop still exit 0
  let raw = ''
  try {
    raw = readFileSync(0, 'utf8')
  } catch {
    raw = null // unreadable stdin: handled as an internal failure
  }
  const stop = () => event === 'Stop' || isStopInput(raw)
  let done = false
  const finish = (result) => {
    if (done) return
    done = true
    emit(result)
    process.exit(result.code)
  }
  try {
    const worker = new Worker(new URL(import.meta.url), { workerData: { host, raw, event } })
    const timer = setTimeout(() => finish(internalFailure(raw, new Error(`timed out after ${WATCHDOG_MS / 1000}s`), { stop: stop() })), WATCHDOG_MS)
    worker.on('message', finish)
    worker.on('error', (error) => finish(internalFailure(raw, error, { stop: stop() })))
    worker.on('exit', () => finish(internalFailure(raw, new Error('worker exited without a result'), { stop: stop() })))
    timer.unref()
  } catch (error) {
    finish(internalFailure(raw, error, { stop: stop() }))
  }
}

// Node realpaths the ESM entry but argv[1] keeps symlinks, so compare real paths.
function isEntrypoint() {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (!isMainThread) {
  handle(workerData.host, workerData.raw, { event: workerData.event }).then((result) => parentPort.postMessage(result))
} else if (isEntrypoint()) main()
