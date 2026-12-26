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
import { autoSwitch, clearError, defaultConfigPath, defaultStateDir, freeModelWatchSettings, loadSeen, loadState, noticeFor, recordError, runCheck, saveSeen, shouldCheck, syncCachedRoutes } from "./watch.mjs"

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
    pi.on("session_start", (_event, ctx) => {
      if (ctx?.agent?.kind === "sub") return
      const stateDir = deps.stateDir ?? defaultStateDir()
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
        const settings = freeModelWatchSettings(configText)
        const switchIfGone = () => {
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
        if (settings.onEveryStart || shouldCheck(loadState(stateDir), now())) {
          const check = deps.check ?? (() => runCheck({ stateDir, configPath, fetchImpl: deps.fetchImpl ?? globalThis.fetch, now: now() }))
          // Deferred so the handler returns first; everything inside is caught and recorded.
          setTimeout(() => {
            Promise.resolve()
              .then(check)
              .then((result) => {
                if (result?.ok === false) return
                clearError(stateDir)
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
