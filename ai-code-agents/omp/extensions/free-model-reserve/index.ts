// omp wiring for the free-model-reserve extension. omp decides "is this model inside the usage reserve" in
// authStorage.health.model(provider, { modelId, reserveFraction }), before a subagent starts and before each
// prompt. There is no per-model setting for it (accountPolicies match OAuth accounts only, and the reserve
// percentage is global), so this wraps that one method, once per registry, and reports a free OpenCode Go
// model inside the reserve as healthy, and also when the plan is spent but the credential has no block (a
// refused request, rate limit or 401 leaves a block, which keeps the fallback). Paid Go models, contributor
// models, Codex and Claude, unknown usage and every error pass through to omp unchanged. It runs in the parent and in each
// subagent session; the wrap is marked so it is applied once.
// Off switch: OMP_FREE_MODEL_RESERVE=keep.
import { readFileSync, statSync } from "node:fs"
import { defaultConfigPath, defaultStateDir, loadState } from "../free-model-watch/watch.mjs"
import { cachedApprovedFreeModels, type ApprovedFreeCache } from "../claude-hook-bridge/task-routing.ts"
import { exemptResult, GO_PROVIDER } from "./decide.ts"

type Pi = { on: (event: string, handler: (event: any, ctx: any) => unknown) => void }
const MARK = Symbol.for("omp.freeModelReserve.wrapped")

export function makeExtension(deps: { env?: Record<string, string | undefined> } = {}) {
  return (pi: Pi) => {
    if ((deps.env ?? process.env).OMP_FREE_MODEL_RESERVE === "keep") return
    pi.on("session_start", (_event, ctx) => {
      try {
        const health = ctx?.modelRegistry?.authStorage?.health
        if (!health || typeof health.model !== "function" || health[MARK]) return
        const original = health.model.bind(health)
        const limits = ctx.modelRegistry.authStorage.limits
        const approvalCache: ApprovedFreeCache = {}
        const approval = (provider: string) => {
          if (provider !== GO_PROVIDER) return new Set<string>()
          const configPath = defaultConfigPath()
          const statePath = `${defaultStateDir()}/state.json`
          const signature = (path: string) => {
            try {
              const stat = statSync(path, { bigint: true })
              return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
            } catch {
              return "missing"
            }
          }
          try {
            return cachedApprovedFreeModels(
              approvalCache,
              signature(configPath),
              signature(statePath),
              () => readFileSync(configPath, "utf8"),
              () => loadState(defaultStateDir()),
            )
          } catch {
            return new Set<string>()
          }
        }
        health.model = async (provider: string, options: any) => {
          const result = await original(provider, options)
          const approved = approval(provider)
          if (result?.state !== "depleted") return exemptResult(provider, options?.modelId, result, undefined, approved)
          let blocks: unknown
          try {
            blocks = limits?.credentialBlocks?.(provider, options?.sessionId, options?.modelId)
          } catch {}
          return exemptResult(provider, options?.modelId, result, blocks, approved)
        }
        Object.defineProperty(health, MARK, { value: true, enumerable: false })
      } catch {
        // silent: omp keeps its own preflight
      }
    })
  }
}

export default makeExtension()
