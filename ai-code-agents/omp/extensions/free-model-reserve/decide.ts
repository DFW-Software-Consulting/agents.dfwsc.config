// Pure rules for the free-model-reserve extension. omp counts the free OpenCode Go models as part of the Go plan
// (the usage report is per API key, not per model), so a plan above 90% used puts them inside the usage reserve
// and omp falls back before the first request. The free models stay usable at the limit (opencode.ai/docs/go),
// so this one case is reported healthy. Everything else keeps the reserve.

export const GO_PROVIDER = "opencode-go"

// Only a free opencode-go model. A contributor model is not exempt.
export function isExemptModel(provider: unknown, modelId: unknown, approvedFreeModels?: ReadonlySet<string>): boolean {
  if (provider !== GO_PROVIDER || typeof modelId !== "string") return false
  const id = modelId.split(":", 1)[0].toLowerCase()
  return id === "subq-savant-1.4-free" || Boolean(approvedFreeModels?.has(`${GO_PROVIDER}/${id}`))
}

type Health = { state?: string; accounts?: { state?: string }[] } & Record<string, unknown>
type Block = { blockedUntilMs?: number }

// The plan is spent and nothing else blocks the key: omp's credential block list is non-empty and has no entry
// with a blockedUntilMs. A refused request, a rate limit or a 401 puts a block on the credential, so any block
// means "real failure"; an unreadable or empty list means we cannot tell, and the answer is no.
export function planOnlyDepleted(blocks: unknown): boolean {
  return Array.isArray(blocks) && blocks.length > 0 && blocks.every((b: Block) => b && b.blockedUntilMs === undefined)
}

// A free model inside the reserve is healthy. A spent plan (depleted) is healthy too, but only when no real
// block exists on the credential (`blocks`, from authStorage.limits.credentialBlocks), because OpenCode says a
// free model still works at the limit. Unknown stays unknown, and anything blocked stays depleted, so the
// normal fallback chain still runs when the free model itself fails.
export function exemptResult<T extends Health | undefined>(provider: unknown, modelId: unknown, result: T, blocks?: unknown, approvedFreeModels?: ReadonlySet<string>): T {
  if (!result || !isExemptModel(provider, modelId, approvedFreeModels)) return result
  const open = result.state === "reserve" || (result.state === "depleted" && planOnlyDepleted(blocks))
  if (!open) return result
  const accounts = Array.isArray(result.accounts) ? result.accounts.map((a) => (a?.state === "reserve" || a?.state === "depleted" ? { ...a, state: "healthy" } : a)) : result.accounts
  return { ...result, state: "healthy", ...(accounts === undefined ? {} : { accounts }) } as T
}
