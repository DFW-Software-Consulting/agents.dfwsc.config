// omp wiring for the free-model watch, main agent only. At session_start:
// 1. show one line from the saved state when there is unseen news (reads one small file, no network);
// 2. when the last successful check is older than 6 hours (and no failure is waiting out its 30 minutes),
//    run the check in this process, in the background: the handler returns first, the check is asynchronous
//    (fetch with a 30 second limit), and startup never waits for it. If it finishes while the session is open and
//    found news, the line is shown then.
// The check runs in-process on purpose: a packaged omp has no separate node or bun, so process.execPath is omp itself
// and a child started from it would be another omp, not a script run (found by tracing a real `omp -p -e` session).
// Nothing is shown for a failure, but a failed check is recorded in state.json and a crashed one in
// extension-error.json, both visible with `cli.mjs status`. It never switches a model; `use` is a manual command.
import { fileURLToPath } from "node:url"
import { clearError, defaultConfigPath, defaultStateDir, loadSeen, loadState, noticeFor, recordError, runCheck, saveSeen, shouldCheck } from "./watch.mjs"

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
        show()
        const now = deps.now ?? Date.now
        if (shouldCheck(loadState(stateDir), now())) {
          const check = deps.check ?? (() => runCheck({ stateDir, configPath: deps.configPath ?? defaultConfigPath(), fetchImpl: deps.fetchImpl ?? globalThis.fetch, now: now() }))
          // Deferred so the handler returns first; everything inside is caught and recorded.
          setTimeout(() => {
            Promise.resolve()
              .then(check)
              .then(() => {
                clearError(stateDir)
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
