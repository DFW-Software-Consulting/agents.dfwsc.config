// omp wiring for the free-model watch, main agent only. At session_start:
// 1. show one line from the saved state when there is unseen news (reads one small file, no network);
// 2. when the last successful check is older than 6 hours (and no failure is waiting out its 30 minutes),
//    run the check in this process, in the background: the handler returns first, the check is asynchronous
//    (fetch with a 30 second limit), and startup never waits for it. If it finishes while the session is open and
//    found news, the line is shown then.
// The check runs in-process on purpose: a packaged omp has no separate node or bun, so process.execPath is omp itself
// and a child started from it would be another omp, not a script run (found by tracing a real `omp -p -e` session).
// Nothing is shown for a failure, but a failed check is recorded in state.json and a crashed one in
// extension-error.json, both visible with `cli.mjs status`. When the sub-small or default opencode-go model is no longer free it switches to a no-training free one (`autoSwitch`, opt out with
// `freeModelWatch.autoSwitch: false` in the config) and says so; `use` stays the manual command.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { autoSwitch, clearError, defaultConfigPath, defaultStateDir, eligibleSubSmall, freeModelWatchSettings, loadSeen, loadState, noticeFor, recordError, refreshSubSmall, roleHoldings, runCheck, saveSeen, shouldCheck, syncCachedRoutes, waitForFreshCheck, waitForLockRelease, wasFree } from "./watch.mjs"

export type WatchDeps = {
  stateDir?: string
  now?: () => number
  // The check to run; defaults to runCheck against the public list. Tests inject a fake.
  check?: () => Promise<unknown>
  fetchImpl?: typeof fetch
  configPath?: string
}

type Pi = { on: (event: string, handler: (event: any, ctx: any) => unknown) => void }

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url))

export function makeExtension(deps: WatchDeps = {}) {
  return (pi: Pi) => {
    let routes: Record<string, { id: string, efforts: string[] }> = {}
    pi.on("before_subagent_spawn", (event) => {
      if (!Object.keys(routes).length || event?.modelRole !== "sub-small") return undefined
      const patterns = Array.isArray(event.patterns) ? event.patterns : []
      const pattern = patterns[0]
      const m = /^(opencode-go\/[^:]+)(?::([a-z]+))?$/.exec(pattern ?? "")
      const route = m && routes[m[1]]
      if (!route) return undefined
      const effort = m[2] && route.efforts.includes(m[2]) ? `:${m[2]}` : ""
      return { model: [`opencode-go/${route.id}${effort}`, ...patterns.slice(1)] }
    })
    pi.on("session_start", (_event, ctx) => {
      routes = {}
      if (ctx?.agent?.kind === "sub") return
      const stateDir = deps.stateDir ?? defaultStateDir()
      routes = {}
      try {
        const ui = ctx?.ui
        const show = () => {
          try {
            // Print and RPC mode have no notification area: leave the news unseen for an interactive session.
            if (ctx?.hasUI === false) return
            const state = loadState(stateDir)
            const seen = loadSeen(stateDir)
            const line = noticeFor(state, seen, `node ${CLI}`)
            // Mark news as seen only after the line was really shown (notify missing or throwing leaves it unseen).
            if (line) {
              if (typeof ui?.notify !== "function") return
              ui.notify(line, "info")
            }
            if (state && state.newsSeq > seen.seq) saveSeen(stateDir, state.newsSeq)
          } catch (e) {
            recordError(stateDir, "notice", e)
          }
        }
        const configPath = deps.configPath ?? defaultConfigPath()
        let configText = ""
        if (deps.configPath !== undefined || stateDir === defaultStateDir()) {
          try { configText = readFileSync(configPath, "utf8") } catch {}
        }
        const mode = freeModelWatchSettings(configText)
        const startupHoldings = roleHoldings(configText).filter((h) => h.role === "sub-small")
        const refresh = async () => {
          if (!mode.onEveryStart) return
          try {
            if (!mode.autoSwitch) return
            const r = refreshSubSmall({ stateDir, configPath, now: (deps.now ?? Date.now)(), allowTrains: mode.allowTrains, attach: mode.attachWhenFree })
            if (r.reason === "another session is switching") await waitForLockRelease(stateDir)
            const current = roleHoldings(readFileSync(configPath, "utf8")).filter((h) => h.role === "sub-small")
            const state = loadState(stateDir)
            const byKey = new Map(current.map((h) => [`${h.preset ?? ""}:${h.role}`, h]))
            const changed = startupHoldings
              .filter((source) => state && wasFree(state, source.id))
              .map((source) => ({ source, target: byKey.get(`${source.preset ?? ""}:${source.role}`) }))
              .filter(({ source, target }) => target && target.id !== source.id && eligibleSubSmall(state, target.id, mode.allowTrains))
            syncCachedRoutes({ stateDir, configPath })
            // Only opencode-go sources are remapped here. For a move off the paid fallback, omp's own config reload applies it.
            const replaced = (r.changed ?? []).filter((change) => change.from.startsWith("opencode-go/"))
            if (r.to && replaced.length) {
              routes = Object.fromEntries(replaced.map((change) => [
                change.from.split(":")[0],
                { id: change.to.split(":")[0].replace(/^opencode-go\//, ""), efforts: r.efforts ?? [] },
              ]))
            } else {
              for (const { source, target } of changed)
                routes[`opencode-go/${source.id}`] = { id: target.id, efforts: state.models[target.id].efforts ?? [] }
            }
            const later = replaced.length < (r.changed?.length ?? 0) ? " omp reloads the config, so open sessions can use the new model right away." : ""
            if (r.to && r.changed?.length && typeof ctx?.ui?.notify === "function")
              ctx.ui.notify(`Free OpenCode Go models: sub-small switched ${r.from} -> ${r.to} (config backed up to ${r.backup}).${later}`, "info")
          } catch (e) { recordError(stateDir, "refresh", e) }
        }
        const switchIfGone = () => {
          if (mode.onEveryStart) return
          try {
            const r = autoSwitch({ stateDir, configPath, now: (deps.now ?? Date.now)() })
            syncCachedRoutes({ stateDir, configPath })
            if (r.to && typeof ctx?.ui?.notify === "function") {
              const presets = r.presets?.length ? ` (presets changed: ${r.presets.join(", ")})` : ""
              const notes = r.notes?.length ? ` Note: ${r.notes.join("; ")}.` : ""
              ctx.ui.notify(`Free OpenCode Go models: ${(r.roles ?? ["sub-small"]).join(" and ")} switched ${r.from} -> ${r.to}${presets} (config backed up to ${r.backup}).${notes}`, "info")
            }
          } catch (e) {
            recordError(stateDir, "autoswitch", e)
          }
        }
        switchIfGone()
        show()
        const now = deps.now ?? Date.now
        if (mode.onEveryStart || shouldCheck(loadState(stateDir), now())) {
          const check = deps.check ?? (() => runCheck({ stateDir, configPath, fetchImpl: deps.fetchImpl ?? globalThis.fetch, now: now() }))
          // Deferred so the handler returns first; everything inside is caught and recorded.
          setTimeout(() => {
            Promise.resolve()
              .then(check)
              .then(async (result) => {
                if (result?.ok === false) return
                if (result?.skipped === "locked") {
                  const fresh = await waitForFreshCheck(stateDir, result.lockNonce)
                  if (!fresh) return
                } else if (result?.skipped) return
                clearError(stateDir)
                await refresh()
                switchIfGone()
                show()
              })
              .catch((e) => recordError(stateDir, "check", e))
          }, 0)
        }
      } catch (e) {
        recordError(stateDir, "session_start", e)
      }
    })
  }
}

export default makeExtension()
