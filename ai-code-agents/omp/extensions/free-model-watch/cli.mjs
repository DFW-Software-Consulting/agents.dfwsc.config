#!/usr/bin/env node
// Free-model watch CLI.
//   check [--auto]   fetch the list and docs now and save the result (--auto: only when the last success is old)
//   status           print the saved state
//   use <model> [--allow-trains] [--allow-unknown]   switch sub-small to a free opencode-go model, by hand
// Exit codes: 0 ok, 1 failed or refused, 2 usage.

import { fileURLToPath } from "node:url"
import { clean, defaultConfigPath, defaultStateDir, loadError, loadState, runCheck, shouldCheck, useModel } from "./watch.mjs"

const args = process.argv.slice(2)
const [cmd, ...rest] = args
const flag = (f) => rest.includes(f)
const stateDir = defaultStateDir()
const configPath = defaultConfigPath()

const table = (state) => {
  const rows = Object.entries(state.models ?? {}).map(([id, m]) => `  ${m.terms.padEnd(12)} ${id}`)
  return rows.length ? rows.join("\n") : "  (no free chat models)"
}

if (cmd === "check") {
  if (flag("--auto") && !shouldCheck(loadState(stateDir), Date.now())) process.exit(0)
  const r = await runCheck({ stateDir, configPath })
  if (r.skipped) {
    console.log("another check is already running")
    process.exit(0)
  }
  if (!r.ok) {
    console.error(`check failed: ${clean(r.error)}; the last good state was kept, next automatic try in 30 minutes`)
    process.exit(1)
  }
  console.log(`free chat models (${Object.keys(r.state.models).length}):\n${table(r.state)}`)
  for (const n of r.news) console.log(`news: ${n.kind} ${n.id}${n.terms ? ` (${n.terms})` : ""}${n.status ? ` ${n.status}` : ""}${n.from ? ` ${n.from} -> ${n.to}` : ""}`)
  if (r.state.current) console.log(`current sub-small: ${r.state.current.id} (${r.state.current.status})`)
} else if (cmd === "status") {
  const s = loadState(stateDir)
  if (!s) {
    console.log("no saved state yet; run: check")
    const err = loadError(stateDir)
    if (err) console.log(`extension error: ${err.at ? new Date(err.at).toISOString() : "?"} ${err.where}: ${err.message}`)
  } else {
    console.log(`last success: ${s.checkedAt ? new Date(s.checkedAt).toISOString() : "never"}`)
    if (s.lastFailure) console.log(`last failure: ${s.lastFailure.at ? new Date(s.lastFailure.at).toISOString() : "?"} ${clean(s.lastFailure.message)}`)
    const err = loadError(stateDir)
    if (err) console.log(`extension error: ${err.at ? new Date(err.at).toISOString() : "?"} ${err.where}: ${err.message}`)
    console.log(`free chat models:\n${table(s)}`)
    if (s.current) console.log(`current sub-small: ${s.current.id} (${s.current.status})`)
  }
} else if (cmd === "use" && rest[0] && !rest[0].startsWith("--")) {
  try {
    const r = useModel({ stateDir, configPath, model: rest[0], allowTrains: flag("--allow-trains"), allowUnknown: flag("--allow-unknown") })
    if (!r.changed.length) console.log(r.notes.join("; "))
    else {
      for (const c of r.changed) console.log(`line ${c.line}: ${c.from} -> ${c.to}`)
      console.log(`backup: ${r.backup}`)
      console.log(r.chain ? "fallback chain copied to the new model" : "no fallback chain copied")
    }
    for (const n of r.notes) if (r.changed.length) console.log(`note: ${clean(n)}`)
  } catch (e) {
    console.error(clean(e?.message ?? e))
    process.exit(1)
  }
} else {
  console.error(`usage: node ${fileURLToPath(import.meta.url)} check [--auto] | status | use <model> [--allow-trains] [--allow-unknown]`)
  process.exit(2)
}
