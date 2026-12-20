// omp wiring for the free-model watch, main agent only. At session_start:
// 1. show one line from the saved state when there is unseen news (reads one small file, no network);
// 2. when the last successful check is older than 6 hours (and no failure is waiting out its 30 minutes),
//    start the check in a detached background process. Startup never waits for it. If it finishes while the
//    session is open, the notice is shown then. Every failure is silent here and recorded in the state file.
// It never switches a model; `use` is a manual command (see omp/README.md).
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { defaultStateDir, loadSeen, loadState, noticeFor, saveSeen, shouldCheck } from "./watch.mjs"

export type WatchDeps = { stateDir?: string; now?: () => number; command?: string[] }

type Pi = { on: (event: string, handler: (event: any, ctx: any) => unknown) => void }

const CLI = fileURLToPath(new URL("./cli.mjs", import.meta.url))

export function makeExtension(deps: WatchDeps = {}) {
  return (pi: Pi) => {
    pi.on("session_start", (_event, ctx) => {
      if (ctx?.agent?.kind === "sub") return
      try {
        const stateDir = deps.stateDir ?? defaultStateDir()
        const ui = ctx?.ui
        const show = () => {
          try {
            const state = loadState(stateDir)
            const seen = loadSeen(stateDir)
            const line = noticeFor(state, seen, `node ${CLI}`)
            // Mark news as seen only after the line was really shown (notify missing or throwing leaves it unseen).
            if (line) {
              if (typeof ui?.notify !== "function") return
              ui.notify(line, "info")
            }
            if (state && state.newsSeq > seen.seq) saveSeen(stateDir, state.newsSeq)
          } catch {}
        }
        show()
        if (shouldCheck(loadState(stateDir), (deps.now ?? Date.now)())) {
          const [bin, ...argv] = deps.command ?? [process.execPath, CLI, "check", "--auto"]
          const child = spawn(bin, argv, { detached: true, stdio: "ignore", env: { ...process.env, OMP_FREE_MODELS_STATE_DIR: stateDir } })
          child.on("error", () => {})
          child.on("exit", (code) => {
            if (code === 0) show()
          })
          child.unref()
        }
      } catch {}
    })
  }
}

export default makeExtension()
